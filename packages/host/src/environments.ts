import { chmodSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	derivedKey,
	hexEncode,
	p256Sign,
	p256Verify,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import {
	EXTERNAL_HARNESS_KINDS,
	type ExternalHarnessKind,
	type HarnessKind,
} from "@hudson/protocol/harness-models";
import { hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import {
	KEEPER_BUDGET_ALERT_RATIO,
	KEEPER_BUDGET_PAUSE_RATIO,
	KEEPER_CLOUDFLARE_CHECKPOINT_MS,
	KEEPER_HEARTBEAT_MISSING_MS,
	KEEPER_MODAL_CHECKPOINT_MS,
	KEEPER_PAUSED_RETENTION_REFRESH_RATIO,
	KEEPER_SEALED_RELAY_EXPORT_CADENCE_MS,
	KEEPER_TURNOVER_DEADLINE_RATIO,
	KEEPER_TURNOVER_NOTIFY_RATIO,
	KEEPER_TURNOVER_START_RATIO,
	providerLifetimeFor,
	type SandboxProvider as SandboxProviderName,
	type SandboxState,
	type SandboxSubstate,
} from "@hudson/protocol/keeper";
import { ReleaseManifestSchema, type ReleaseTarget } from "@hudson/protocol/release";
import {
	type TrustedEd25519ReleaseKey,
	verifySignedRelease,
} from "@hudson/protocol/release-signing";
import { assertPrivateDirectorySync } from "@hudson/store/fs";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { HostCallError, HostStoreError, SshProblem, TerminalContainerError } from "./errors.ts";
import type { FleetService } from "./fleet.ts";
import type { GuestParent } from "./guests.ts";
import { type HostIdentityRecord, signHostPayload, verifyHostPayload } from "./identity.ts";
import { FLY_WORKSPACE, FlyMachines, flyDailyQuote } from "./sandbox-fly.ts";
import { makeProviderKeys, type ProviderKeys } from "./sandbox-provider-keys.ts";
import type { HostStoreWorkerService } from "./store.ts";
import { makeTurns } from "./turns.ts";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const sshReconnectSchedule = Object.freeze({
	kind: "exponential" as const,
	initialMs: 1_000,
	factor: 2,
	capMs: 30_000,
	jitter: "full" as const,
	maxAttempts: 5,
	hourlyBudget: 120,
});

export function sshReconnectPolicy(): {
	readonly take: (nowMonoMs: number) => number;
	readonly delay: (attempt: number, random?: () => number) => number;
} {
	const hourMs = 3_600_000;
	const timestamps: number[] = [];
	return {
		take(nowMonoMs: number): number {
			while (timestamps.length > 0 && nowMonoMs - (timestamps[0] ?? 0) >= hourMs) {
				timestamps.shift();
			}
			if (timestamps.length >= sshReconnectSchedule.hourlyBudget) {
				const oldest = timestamps[0] ?? nowMonoMs;
				return Math.max(1, hourMs - (nowMonoMs - oldest));
			}
			timestamps.push(nowMonoMs);
			return 0;
		},
		delay(attempt: number, random: () => number = () => 1): number {
			const idx = Math.max(0, attempt - 1);
			const base = Math.min(
				sshReconnectSchedule.capMs,
				sshReconnectSchedule.initialMs * sshReconnectSchedule.factor ** idx,
			);
			return Math.floor(base * Math.max(0, Math.min(1, random())));
		},
	};
}

export interface SshTargetSpec {
	readonly alias: string;
	readonly hostname?: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
}

const VALID_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const VALID_SSH_HOSTNAME_RE =
	/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\]|[0-9A-Fa-f:.]{2,45})$/u;
const VALID_SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u;

export function validateSshTarget(
	target: SshTargetSpec,
): Effect.Effect<readonly string[], SshProblem> {
	return Effect.try({
		try: () => {
			if (!VALID_SSH_ALIAS_RE.test(target.alias) || target.alias.startsWith("-")) {
				throw new SshProblem({
					step: "resolve",
					code: "invalid_target",
					message: `Invalid OpenSSH alias: ${target.alias}`,
					retryable: false,
				});
			}
			if (target.hostname !== undefined) {
				if (target.hostname.startsWith("-") || !VALID_SSH_HOSTNAME_RE.test(target.hostname)) {
					throw new SshProblem({
						step: "resolve",
						code: "invalid_target",
						message: `Invalid SSH hostname: ${target.hostname}`,
						retryable: false,
					});
				}
			}
			if (target.user !== undefined) {
				if (target.user.startsWith("-") || !VALID_SSH_USER_RE.test(target.user)) {
					throw new SshProblem({
						step: "resolve",
						code: "invalid_target",
						message: `Invalid SSH user: ${target.user}`,
						retryable: false,
					});
				}
			}
			if (target.identityFile !== undefined) {
				if (
					target.identityFile.length === 0 ||
					target.identityFile.startsWith("-") ||
					/[\0\r\n]/u.test(target.identityFile)
				) {
					throw new SshProblem({
						step: "resolve",
						code: "invalid_target",
						message: `Invalid SSH identity file: ${target.identityFile}`,
						retryable: false,
					});
				}
			}
			if (target.port !== undefined) {
				if (!Number.isSafeInteger(target.port) || target.port < 1 || target.port > 65535) {
					throw new SshProblem({
						step: "resolve",
						code: "invalid_target",
						message: `Invalid SSH port: ${String(target.port)}`,
						retryable: false,
					});
				}
			}
			const args: string[] = [];
			if (target.port !== undefined) args.push("-p", String(target.port));
			if (target.identityFile) args.push("-i", target.identityFile);
			const destination = target.user
				? `${target.user}@${target.hostname ?? target.alias}`
				: (target.hostname ?? target.alias);
			args.push("--", destination);
			return args;
		},
		catch: (error) =>
			error instanceof SshProblem
				? error
				: new SshProblem({
						step: "resolve",
						code: "invalid_target",
						message: String(error),
						retryable: false,
					}),
	});
}

export function sshControlPath(controlDir: string, target: SshTargetSpec): string {
	const digest = derivedKey(
		"hudson/ssh-control/v1",
		controlDir,
		target.alias,
		target.hostname ?? "",
		target.user ?? "",
		String(target.port ?? ""),
	);
	const path = join(controlDir, `cm-${digest}.sock`);
	// external(openssh mux.c): the control socket plus its 17-byte temporary suffix must fit the 104-byte sun_path.
	return Buffer.byteLength(path) <= 86
		? path
		: join(realpathSync("/tmp"), `hudson-${process.getuid?.() ?? 0}`, `cm-${digest}`);
}

interface SshProbeObservation {
	readonly os: "linux" | "darwin" | "windows" | string;
	readonly arch: "arm64" | "x64" | string;
	readonly libc?: "glibc" | "musl" | "darwin" | string;
	readonly clockSkewMs: number;
	readonly freeDiskBytes: bigint;
	readonly filesystemType: string;
	readonly shell: string;
	readonly serviceDomain?: "systemd-user" | "launchd-gui" | "launchd-background" | "detached";
	readonly existingVersion?: string | null;
	readonly wakeLatencyMs?: number;
}

interface SshProbeDecision {
	readonly eligible: boolean;
	readonly target: ReleaseTarget | null;
	readonly blockers: readonly string[];
	readonly warnings: readonly string[];
	readonly serviceDomain: "systemd-user" | "launchd-gui" | "launchd-background" | "detached";
}

const NETWORK_FS_SET = new Set(["nfs", "nfs4", "cifs", "smb3", "smbfs", "fuse.sshfs"]);

export function sshProbeScript(marker: string): string {
	return [
		`printf '${marker}:BEGIN\\n'`,
		`printf '${marker}:OS=%s\\n' "$(uname -s | tr '[:upper:]' '[:lower:]')"`,
		`printf '${marker}:ARCH=%s\\n' "$(uname -m)"`,
		`printf '${marker}:EPOCH=%s\\n' "$(date +%s)"`,
		`printf '${marker}:SHELL=%s\\n' "\${SHELL:-/bin/sh}"`,
		`printf '${marker}:HUDSON=%s\\n' "$(command -v hudson 2>/dev/null)"`,
		`H="\${HUDSON_HOME:-$HOME/.hudson}/bin/hudson"; [ -x "$H" ] || H=`,
		`printf '${marker}:MANAGED=%s\\n' "$H"`,
		`printf '${marker}:VERSION=%s\\n' "$( (hudson --version 2>/dev/null || { [ -n "$H" ] && "$H" --version 2>/dev/null; }) | head -n 1)"`,
		`printf '${marker}:DISK=%s\\n' "$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"`,
		`printf '${marker}:LIBC=%s\\n' "$( (ldd --version 2>&1 || true) | head -n 1)"`,
		`printf '${marker}:END\\n'`,
	].join("; ");
}

export function parseSshProbeMarkers(
	output: string,
	marker: string,
): Readonly<Record<string, string>> {
	const result: Record<string, string> = {};
	const prefix = `${marker}:`;
	for (const line of output.split(/\r?\n/u)) {
		if (!line.startsWith(prefix)) continue;
		const rest = line.slice(prefix.length);
		const eq = rest.indexOf("=");
		if (eq > 0) {
			result[rest.slice(0, eq)] = rest.slice(eq + 1);
		}
	}
	return result;
}

export function decideSshProbe(obs: SshProbeObservation): SshProbeDecision {
	const blockers: string[] = [];
	const warnings: string[] = [];

	let target: ReleaseTarget | null = null;
	const normArch =
		obs.arch === "aarch64" || obs.arch === "arm64"
			? "arm64"
			: obs.arch === "x86_64" || obs.arch === "x64"
				? "x64"
				: null;
	if (obs.os === "linux" && normArch === "arm64") target = "linux-arm64";
	else if (obs.os === "linux" && normArch === "x64") target = "linux-x64";
	else if (obs.os === "darwin" && normArch === "arm64") target = "darwin-arm64";
	else if (obs.os === "darwin" && normArch === "x64") target = "darwin-x64";
	else blockers.push(`unsupported_platform:${obs.os}/${obs.arch}`);

	if (obs.os === "linux" && obs.libc === "musl") {
		blockers.push("unsupported_libc:musl");
	}
	if (obs.freeDiskBytes < 256n * 1024n * 1024n) {
		blockers.push("insufficient_disk_space");
	}
	if (Math.abs(obs.clockSkewMs) > 300_000) {
		blockers.push("clock_skew_exceeds_5m");
	} else if (Math.abs(obs.clockSkewMs) > 60_000) {
		warnings.push("clock_skew_warn");
	}
	if (NETWORK_FS_SET.has(obs.filesystemType.toLowerCase())) {
		warnings.push(`network_filesystem:${obs.filesystemType}`);
	}
	if (obs.os === "darwin" && obs.wakeLatencyMs !== undefined && obs.wakeLatencyMs > 5_000) {
		warnings.push(`launchd_wake_latency_high:${obs.wakeLatencyMs}ms`);
	}

	const serviceDomain =
		obs.serviceDomain ??
		(obs.os === "darwin" ? "launchd-background" : obs.os === "linux" ? "systemd-user" : "detached");

	return {
		eligible: blockers.length === 0 && target !== null,
		target,
		blockers,
		warnings,
		serviceDomain,
	};
}

interface SignedSshReleaseInput {
	readonly manifest: unknown;
	readonly signature: string;
	readonly trustedKeys: readonly TrustedEd25519ReleaseKey[];
	readonly channel: string;
	readonly target: ReleaseTarget;
	readonly archiveBytes: Uint8Array;
}

export interface VerifiedSshRelease {
	readonly version: string;
	readonly target: ReleaseTarget;
	readonly sha256: string;
	readonly bytes: number;
	readonly url: string;
	readonly keyId: string;
}

const releaseProblem = (message: string, reason: string) =>
	new SshProblem({
		step: "install",
		code: reason === "missing_target_artifact" ? "unsupported_platform" : "release_invalid",
		message,
		retryable: false,
		details: { reason },
	});

export function readSshRelease(
	input: SignedSshReleaseInput,
): Effect.Effect<VerifiedSshRelease, SshProblem> {
	return Schema.decodeUnknownEffect(ReleaseManifestSchema)(input.manifest).pipe(
		Effect.mapError(() =>
			releaseProblem("The signed release manifest failed schema validation", "invalid_manifest"),
		),
		Effect.flatMap((manifest) =>
			verifySignedRelease({
				manifest,
				signature: input.signature,
				trustedPublicKeys: input.trustedKeys,
				expectedChannel: input.channel,
				currentVersion: manifest.minFrom,
				target: input.target,
				bundleBytes: input.archiveBytes,
			}).pipe(Effect.mapError((error) => releaseProblem(error.message, error.code))),
		),
		Effect.map((verified) => ({
			version: verified.manifest.version,
			target: verified.artifact.target,
			sha256: verified.computedSha256,
			bytes: verified.bytes,
			url: verified.artifact.url,
			keyId: verified.verifiedKeyId,
		})),
	);
}

interface SshDiagnostic {
	readonly classification:
		| "host_key_changed"
		| "host_key_unknown"
		| "auth_rejected"
		| "network_unreachable"
		| "permission_denied"
		| "healthy"
		| "unknown";
	readonly summary: string;
	readonly repairActions: readonly string[];
}

export function classifySshPrompt(prompt: string): {
	readonly kind: "host_key" | "passphrase" | "password" | "unknown";
	readonly fingerprint?: string;
} {
	const fpMatch = /SHA256:[A-Za-z0-9+/=]{43,}/u.exec(prompt);
	if (/authenticity of host|are you sure you want to continue connecting/iu.test(prompt)) {
		return { kind: "host_key", ...(fpMatch ? { fingerprint: fpMatch[0] } : {}) };
	}
	if (/enter passphrase for key/iu.test(prompt)) {
		return { kind: "passphrase" };
	}
	if (/password:/iu.test(prompt)) {
		return { kind: "password" };
	}
	return { kind: "unknown" };
}

export function matchesSshFingerprint(observed: string, expected: string): boolean {
	return (
		observed.trim() === expected.trim() && /^SHA256:[A-Za-z0-9+/=]{43,}$/u.test(observed.trim())
	);
}

export function diagnoseSsh(input: {
	readonly stderr: string;
	readonly exitCode: number;
}): SshDiagnostic {
	if (input.exitCode === 0) {
		return { classification: "healthy", summary: "SSH connection succeeded", repairActions: [] };
	}
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED|host key verification failed/iu.test(input.stderr)) {
		return {
			classification: "host_key_changed",
			summary: "Remote SSH host key changed or failed verification",
			repairActions: ["verify_host_fingerprint_out_of_band", "update_known_hosts"],
		};
	}
	if (/Permission denied \(publickey/iu.test(input.stderr)) {
		return {
			classification: "auth_rejected",
			summary: "SSH public key authentication was rejected",
			repairActions: ["check_ssh_agent", "verify_authorized_keys"],
		};
	}
	if (
		/Connection refused|No route to host|Connection timed out|Could not resolve hostname/iu.test(
			input.stderr,
		)
	) {
		return {
			classification: "network_unreachable",
			summary: "Remote SSH host is unreachable",
			repairActions: ["check_network_reachability", "verify_sshd_running"],
		};
	}
	if (/Permission denied/iu.test(input.stderr)) {
		return {
			classification: "permission_denied",
			summary: "Insufficient permissions on remote host",
			repairActions: ["check_remote_home_permissions"],
		};
	}
	return {
		classification: "unknown",
		summary: `SSH failed with exit code ${input.exitCode}`,
		repairActions: ["inspect_ssh_verbose_logs"],
	};
}

interface SshAskpassSocketHandle {
	readonly socketPath: string;
	readonly close: Effect.Effect<void>;
}

const ASKPASS_REQUEST_LIMIT = 8192;

export function openSshAskpassSocket(
	socketPath: string,
	answerPrompt: (prompt: string) => Effect.Effect<string | null>,
): Effect.Effect<SshAskpassSocketHandle, SshProblem> {
	return Effect.try({
		try: () => {
			assertPrivateDirectorySync(dirname(socketPath));
			const existing = lstatSync(socketPath, { throwIfNoEntry: false });
			if (existing !== undefined) unlinkSync(socketPath);
			const requests = new Map<object, string>();
			const answering = new Map<object, Fiber.Fiber<unknown, unknown>>();
			const server = Bun.listen({
				unix: socketPath,
				socket: {
					open(socket) {
						requests.set(socket, "");
					},
					data(socket, chunk) {
						const buffered = requests.get(socket);
						if (buffered === undefined) return;
						const request = buffered + Buffer.from(chunk).toString("utf8");
						const newline = request.indexOf("\n");
						if (newline < 0 && request.length <= ASKPASS_REQUEST_LIMIT) {
							requests.set(socket, request);
							return;
						}
						requests.delete(socket);
						let prompt = "";
						try {
							const parsed = JSON.parse(request.slice(0, newline)) as Record<string, unknown>;
							if (parsed.op === "ssh.askpass" && typeof parsed.prompt === "string")
								prompt = parsed.prompt;
						} catch {}
						if (newline < 0 || newline > ASKPASS_REQUEST_LIMIT || prompt === "") {
							socket.end(JSON.stringify({ accepted: false }));
							return;
						}
						answering.set(
							socket,
							Effect.runFork(
								answerPrompt(prompt).pipe(
									Effect.tap((answer) =>
										Effect.sync(() => {
											answering.delete(socket);
											socket.end(
												JSON.stringify(
													answer === null ? { accepted: false } : { accepted: true, answer },
												),
											);
										}),
									),
								),
							),
						);
					},
					close(socket) {
						requests.delete(socket);
						answering.get(socket)?.interruptUnsafe();
						answering.delete(socket);
					},
				},
			});
			chmodSync(socketPath, 0o600);
			return {
				socketPath,
				close: Effect.sync(() => {
					for (const fiber of answering.values()) fiber.interruptUnsafe();
					answering.clear();
					server.stop(true);
					try {
						unlinkSync(socketPath);
					} catch {}
				}),
			};
		},
		catch: (error) =>
			new SshProblem({
				step: "auth",
				code: "permission_denied",
				message: `Failed binding private askpass socket: ${String(error)}`,
				retryable: false,
			}),
	});
}

interface SshDeviceProof {
	readonly hostId: string;
	readonly deviceId: string;
	readonly nonce: string;
	readonly issuedAtMs: number;
	readonly signatureB64Url: string;
}

export function createSshDeviceProof(input: {
	readonly hostId: string;
	readonly deviceId: string;
	readonly privateKeyP256: Uint8Array;
	readonly nowMs: number;
}): SshDeviceProof {
	const nonce = base64UrlEncode(randomBytes(16));
	const payload = {
		hostId: input.hostId,
		deviceId: input.deviceId,
		nonce,
		issuedAtMs: input.nowMs,
	};
	const sig = p256Sign(
		input.privateKeyP256,
		canonicalBytes({ domain: "hudson/ssh-device-auth/v1", ...payload }),
	);
	return { ...payload, signatureB64Url: base64UrlEncode(sig) };
}

export function authenticateSshDevice(
	proof: SshDeviceProof,
	expectedPublicKeyP256: Uint8Array,
	nowMs: number,
	maxSkewMs = 60_000,
): boolean {
	if (Math.abs(nowMs - proof.issuedAtMs) > maxSkewMs) return false;
	const { signatureB64Url, ...payload } = proof;
	return p256Verify(
		expectedPublicKeyP256,
		canonicalBytes({ domain: "hudson/ssh-device-auth/v1", ...payload }),
		base64UrlDecode(signatureB64Url),
	);
}

type ContainerEngineKind = "docker" | "apple" | "fly";
type ContainerObservedState =
	| "requested"
	| "creating"
	| "bootstrapping"
	| "running"
	| "stopping"
	| "stopped"
	| "starting"
	| "failed"
	| "lost"
	| "destroying"
	| "destroyed";
type ContainerDesiredState = "running" | "stopped" | "destroyed";

interface ContainerEngineFacts {
	readonly engine: ContainerEngineKind;
	readonly product: string;
	readonly version: string;
	readonly apiVersion?: string;
	readonly os: string;
	readonly arch: "arm64" | "x64";
	readonly rootless: boolean;
	readonly supportsLiveLimits: boolean;
	readonly defaultIdleSeconds: number | null;
}

interface ContainerBind {
	readonly source: string;
	readonly target: string;
	readonly readOnly?: boolean;
}

export interface ContainerSpec {
	readonly containerHostId: string;
	readonly imageRef: string;
	readonly homeVolume: string;
	readonly workVolume?: string;
	readonly labels: Readonly<Record<string, string>>;
	readonly binds?: readonly ContainerBind[];
	readonly command?: readonly string[];
	readonly network?: "engine" | "none";
	readonly cpu?: number;
	readonly memoryMb?: number;
	readonly pids?: number;
	readonly privileged?: boolean;
	readonly devices?: readonly string[];
	readonly capabilities?: readonly string[];
	readonly pidMode?: string;
	readonly dockerSocketMount?: boolean;
	readonly sshAgent?: boolean;
	readonly region?: string;
	readonly diskGb?: number;
	readonly env?: Readonly<Record<string, string>>;
}

interface ContainerInspectInfo {
	readonly id: string;
	readonly running: boolean;
	readonly labels: Readonly<Record<string, string>>;
}

interface EngineOutput {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface ContainerEngine {
	readonly kind: ContainerEngineKind;
	readonly probe: () => Effect.Effect<ContainerEngineFacts, TerminalContainerError>;
	readonly create: (spec: ContainerSpec) => Effect.Effect<string, TerminalContainerError>;
	readonly start: (id: string) => Effect.Effect<void, TerminalContainerError>;
	readonly stop: (id: string) => Effect.Effect<void, TerminalContainerError>;
	readonly remove: (id: string) => Effect.Effect<void, TerminalContainerError>;
	readonly removeVolumes: (
		volumes: readonly string[],
	) => Effect.Effect<void, TerminalContainerError>;
	readonly volumeExists: (volume: string) => Effect.Effect<boolean, TerminalContainerError>;
	readonly inspect: (
		id: string,
	) => Effect.Effect<ContainerInspectInfo | null, TerminalContainerError>;
	readonly exec: (
		id: string,
		command: readonly string[],
		workdir?: string,
	) => Effect.Effect<EngineOutput, TerminalContainerError>;
	readonly processes: (id: string) => Effect.Effect<number, TerminalContainerError>;
	readonly update: (
		id: string,
		limits: { readonly cpu?: number; readonly memoryMb?: number },
	) => Effect.Effect<void, TerminalContainerError>;
	readonly attach: (
		containerHostId: string,
		objectId: string | null,
		command: readonly string[],
		workdir?: string,
	) => Effect.Effect<readonly string[], TerminalContainerError>;
}

const IMMUTABLE_IMAGE_RE =
	/^[a-z0-9.-]+(?::[0-9]+)?\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+(?::[0-9A-Za-z._-]+)?@sha256:[a-f0-9]{64}$/u;

export function isQualifiedContainerImage(ref: string): boolean {
	return IMMUTABLE_IMAGE_RE.test(ref);
}

function containerOwnershipLabels(
	parentHostId: string,
	containerHostId: string,
): Readonly<Record<string, string>> {
	return Object.freeze({
		"hudson.managed": "true",
		"hudson.parent_host_id": parentHostId,
		"hudson.container_host_id": containerHostId,
	});
}

function refuseUnsupported(
	engine: ContainerEngineKind,
	spec: ContainerSpec,
): Effect.Effect<void, TerminalContainerError> {
	const unsupported =
		spec.privileged ||
		spec.devices?.length ||
		spec.capabilities?.length ||
		spec.dockerSocketMount ||
		spec.pidMode === "host";
	if (engine !== "apple" || !unsupported) return Effect.void;
	return Effect.fail(
		new TerminalContainerError({
			engine,
			code: "unsupported_feature",
			message:
				"Apple container runtime rejects privileged, device, capability, docker-socket, and host-PID settings",
		}),
	);
}

export const CONTAINER_GUEST_HOME = "/var/lib/hudson";

export const runProcess = (
	argv: readonly string[],
	options: {
		readonly env?: Readonly<Record<string, string | undefined>>;
		readonly stdin?: Uint8Array;
		readonly timeoutMs?: number;
	} = {},
): Effect.Effect<EngineOutput, Error> =>
	Effect.tryPromise({
		try: async (signal) => {
			const proc = Bun.spawn([...argv], {
				env: { ...process.env, ...options.env },
				stdin: options.stdin ?? "ignore",
				stdout: "pipe",
				stderr: "pipe",
				signal,
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { exitCode, stdout, stderr };
		},
		catch: (error) => (error instanceof Error ? error : new Error(String(error))),
	}).pipe(
		Effect.timeoutOrElse({
			duration: options.timeoutMs ?? 120_000,
			orElse: () => Effect.fail(new Error(`${argv[0]} timed out`)),
		}),
	);

const DISALLOWED_MOUNT_PATH_RE = /[,\0\r\n]/u;
// external(https://docs.docker.com/desktop/features/networking/#ssh-agent-forwarding): Docker Desktop exposes the macOS agent inside its VM at this fixed path.
const DOCKER_DESKTOP_AGENT = "/run/host-services/ssh-auth.sock";
const FORWARDED_AGENT = "/run/forwarded-agent";
const NO_SUCH_OBJECT_RE = /no such (?:container|object|volume)|not found|does not exist/iu;

export class CliContainerEngine implements ContainerEngine {
	readonly kind: ContainerEngineKind;
	readonly binary: string;
	readonly #env: Readonly<Record<string, string>>;

	constructor(
		kind: ContainerEngineKind,
		binary: string,
		env: Readonly<Record<string, string>> = {},
	) {
		this.kind = kind;
		this.binary = binary;
		this.#env = env;
	}

	#fail(code: TerminalContainerError["code"], message: string) {
		return new TerminalContainerError({ engine: this.kind, code, message });
	}

	#run(args: readonly string[], code: TerminalContainerError["code"] = "lifecycle_conflict") {
		return runProcess([this.binary, ...args], { env: this.#env }).pipe(
			Effect.mapError((error) =>
				this.#fail(
					"engine_unavailable",
					`${this.kind === "docker" ? "Docker" : "Apple container"} CLI ${this.binary} is unavailable: ${error.message}`,
				),
			),
			Effect.flatMap((out) =>
				out.exitCode === 0
					? Effect.succeed(out)
					: Effect.fail(
							this.#fail(
								code,
								`${this.binary} ${args[0]} failed: ${out.stderr.trim() || `exit ${out.exitCode}`}`,
							),
						),
			),
		);
	}

	probe(): Effect.Effect<ContainerEngineFacts, TerminalContainerError> {
		const self = this;
		return Effect.gen(function* () {
			if (self.kind === "docker") {
				const out = yield* self.#run(["info", "--format", "{{json .}}"], "engine_unavailable");
				const info = JSON.parse(out.stdout) as {
					readonly ServerVersion?: string;
					readonly Architecture?: string;
					readonly OSType?: string;
					readonly OperatingSystem?: string;
					readonly SecurityOptions?: readonly string[];
				};
				return {
					engine: "docker" as const,
					product: info.OperatingSystem ?? "Docker Engine",
					version: info.ServerVersion ?? "unknown",
					os: info.OSType ?? "linux",
					arch: /arm64|aarch64/iu.test(info.Architecture ?? "") ? "arm64" : "x64",
					rootless: (info.SecurityOptions ?? []).some((o) => o.includes("rootless")),
					supportsLiveLimits: true,
					defaultIdleSeconds: null,
				};
			}
			const out = yield* self.#run(["system", "status", "--format", "json"], "engine_unavailable");
			const status = JSON.parse(out.stdout) as {
				readonly version?: string;
				readonly apiVersion?: string;
			};
			return {
				engine: "apple" as const,
				product: "Apple container",
				version: status.version ?? "unknown",
				...(status.apiVersion !== undefined ? { apiVersion: status.apiVersion } : {}),
				os: "linux",
				arch: "arm64" as const,
				rootless: true,
				supportsLiveLimits: false,
				defaultIdleSeconds: 1_800,
			};
		});
	}

	create(spec: ContainerSpec): Effect.Effect<string, TerminalContainerError> {
		const self = this;
		return Effect.gen(function* () {
			if (!isQualifiedContainerImage(spec.imageRef)) {
				return yield* self.#fail(
					"image_invalid",
					`Container image must be digest-pinned: ${spec.imageRef}`,
				);
			}
			const args = ["create", "--name", `hudson-${spec.containerHostId}`];
			for (const [key, value] of Object.entries({
				...spec.labels,
				"hudson.home_volume": spec.homeVolume,
			}))
				args.push("--label", `${key}=${value}`);
			args.push("--volume", `${spec.homeVolume}:${CONTAINER_GUEST_HOME}`);
			if (spec.workVolume) args.push("--volume", `${spec.workVolume}:/work`);
			for (const bind of spec.binds ?? []) {
				if (
					DISALLOWED_MOUNT_PATH_RE.test(bind.source) ||
					DISALLOWED_MOUNT_PATH_RE.test(bind.target)
				) {
					return yield* self.#fail(
						"unsupported_feature",
						"Mount path contains disallowed characters.",
					);
				}
				args.push(
					"--mount",
					`type=bind,source=${bind.source},target=${bind.target}${bind.readOnly ? ",readonly" : ""}`,
				);
			}
			if (spec.dockerSocketMount)
				args.push("--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock");
			if (spec.sshAgent && self.kind === "apple") args.push("--ssh");
			else if (spec.sshAgent) {
				const agent =
					process.platform === "darwin" ? DOCKER_DESKTOP_AGENT : process.env.SSH_AUTH_SOCK;
				if (agent === undefined || !isAbsolute(agent) || DISALLOWED_MOUNT_PATH_RE.test(agent))
					return yield* self.#fail("unsupported_feature", "This host has no SSH agent to forward");
				args.push("--mount", `type=bind,source=${agent},target=${FORWARDED_AGENT},readonly`);
				args.push("--env", `SSH_AUTH_SOCK=${FORWARDED_AGENT}`);
			}
			if (spec.cpu !== undefined) args.push("--cpus", String(spec.cpu));
			if (spec.memoryMb !== undefined) args.push("--memory", `${spec.memoryMb}m`);
			if (spec.pids !== undefined) args.push("--pids-limit", String(spec.pids));
			if (spec.network === "none") args.push("--network", "none");
			if (spec.privileged) args.push("--privileged");
			for (const device of spec.devices ?? []) args.push("--device", device);
			for (const capability of spec.capabilities ?? []) args.push("--cap-add", capability);
			args.push("--env", `HUDSON_HOME=${CONTAINER_GUEST_HOME}`);
			for (const [key, value] of Object.entries(spec.env ?? {}))
				args.push("--env", `${key}=${value}`);
			if (self.kind === "docker") args.push("--restart", "unless-stopped");
			args.push(spec.imageRef, ...(spec.command ?? []));
			const out = yield* self.#run(args);
			const id = out.stdout.trim().split("\n").pop()?.trim();
			if (!id) return yield* self.#fail("lifecycle_conflict", "Engine returned no container id");
			return id;
		});
	}

	start(id: string): Effect.Effect<void, TerminalContainerError> {
		return this.#run(["start", id]).pipe(Effect.asVoid);
	}

	stop(id: string): Effect.Effect<void, TerminalContainerError> {
		return this.#run(["stop", id]).pipe(Effect.asVoid);
	}

	remove(id: string): Effect.Effect<void, TerminalContainerError> {
		return this.#run(this.kind === "docker" ? ["rm", "-f", id] : ["delete", "--force", id]).pipe(
			Effect.asVoid,
			Effect.catchIf(
				(error) => NO_SUCH_OBJECT_RE.test(error.message),
				() => Effect.void,
			),
		);
	}

	removeVolumes(volumes: readonly string[]): Effect.Effect<void, TerminalContainerError> {
		return Effect.forEach(
			volumes,
			(volume) =>
				this.#run(["volume", this.kind === "docker" ? "rm" : "delete", volume]).pipe(
					Effect.asVoid,
					Effect.catchIf(
						(error) => NO_SUCH_OBJECT_RE.test(error.message),
						() => Effect.void,
					),
				),
			{ discard: true },
		);
	}

	volumeExists(volume: string): Effect.Effect<boolean, TerminalContainerError> {
		return this.#run(["volume", "inspect", volume]).pipe(
			Effect.as(true),
			Effect.catchIf(
				(error) => error.code !== "engine_unavailable" && NO_SUCH_OBJECT_RE.test(error.message),
				() => Effect.succeed(false),
			),
		);
	}

	inspect(id: string): Effect.Effect<ContainerInspectInfo | null, TerminalContainerError> {
		const self = this;
		return Effect.gen(function* () {
			const out = yield* self
				.#run(self.kind === "docker" ? ["inspect", "--type", "container", id] : ["inspect", id])
				.pipe(
					Effect.map((o): EngineOutput | null => o),
					Effect.catchIf(
						(error) => error.code !== "engine_unavailable" && NO_SUCH_OBJECT_RE.test(error.message),
						() => Effect.succeed(null),
					),
				);
			if (out === null) return null;
			const [record] = JSON.parse(out.stdout) as readonly {
				readonly Id?: string;
				readonly State?: { readonly Running?: boolean };
				readonly Config?: { readonly Labels?: Record<string, string> | null };
				readonly status?: string;
				readonly configuration?: {
					readonly id?: string;
					readonly labels?: Record<string, string> | null;
				};
			}[];
			if (record === undefined) return null;
			return {
				id: record.Id ?? record.configuration?.id ?? id,
				running: record.State?.Running ?? record.status === "running",
				labels: record.Config?.Labels ?? record.configuration?.labels ?? {},
			};
		});
	}

	exec(
		id: string,
		command: readonly string[],
		workdir?: string,
	): Effect.Effect<EngineOutput, TerminalContainerError> {
		return runProcess(
			[this.binary, "exec", ...(workdir ? ["--workdir", workdir] : []), id, ...command],
			{ env: this.#env },
		).pipe(Effect.mapError((error) => this.#fail("exec_failed", error.message)));
	}

	processes(id: string): Effect.Effect<number, TerminalContainerError> {
		if (this.kind !== "docker")
			return Effect.fail(
				this.#fail("unsupported_feature", "Apple containers do not list their processes"),
			);
		return this.#run(["top", id, "-eo", "pid"]).pipe(
			Effect.map((out) => out.stdout.trim().split("\n").slice(1).filter(Boolean).length),
		);
	}

	update(
		id: string,
		limits: { readonly cpu?: number; readonly memoryMb?: number },
	): Effect.Effect<void, TerminalContainerError> {
		if (this.kind !== "docker")
			return Effect.fail(
				this.#fail("unsupported_feature", "Apple containers cannot change limits while running"),
			);
		return this.#run([
			"update",
			...(limits.cpu !== undefined ? ["--cpus", String(limits.cpu)] : []),
			...(limits.memoryMb !== undefined ? ["--memory", `${limits.memoryMb}m`] : []),
			id,
		]).pipe(Effect.asVoid);
	}

	attach(
		containerHostId: string,
		_objectId: string | null,
		command: readonly string[],
		workdir?: string,
	) {
		return Effect.succeed([
			this.binary,
			"exec",
			"-i",
			...(workdir === undefined ? [] : ["--workdir", workdir]),
			`hudson-${containerHostId}`,
			...command,
		]);
	}
}

export interface SignedContainerEnrollment {
	readonly v: 2;
	readonly accountId: string;
	readonly parentHostId: string;
	readonly containerHostId: string;
	readonly guestPrincipal: string;
	readonly epoch: number;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
	readonly signatureB64Url: string;
}

export function signContainerEnrollment(input: {
	readonly accountId: string;
	readonly parentHostId: string;
	readonly containerHostId: string;
	readonly guestPrincipal: string;
	readonly epoch: number;
	readonly nowMs: number;
	readonly ttlMs?: number;
	readonly parentPrivateKeyPem: string;
}): SignedContainerEnrollment {
	const payload = {
		v: 2 as const,
		accountId: input.accountId,
		parentHostId: input.parentHostId,
		containerHostId: input.containerHostId,
		guestPrincipal: input.guestPrincipal,
		epoch: input.epoch,
		issuedAtMs: input.nowMs,
		expiresAtMs: input.nowMs + (input.ttlMs ?? 3_600_000),
	};
	const sig = signHostPayload(input.parentPrivateKeyPem, "hudson/container-enrollment/v2", payload);
	return { ...payload, signatureB64Url: base64UrlEncode(sig) };
}

export const GUEST_PARENT_FILE = "parent.json";
export const GUEST_ENROLMENT_KEY = "guest:enrolment";
export const GUEST_ENROLMENT_TTL_MS = 24 * 3_600_000;

export interface GuestParentPin {
	readonly parentHostId: string;
	readonly parentKeyPem: string;
	readonly containerHostId: string;
	readonly parentNoiseKey?: string;
}

const guestParentEnv = (pin: GuestParentPin): Readonly<Record<string, string>> => ({
	HUDSON_PARENT_HOST_ID: pin.parentHostId,
	HUDSON_PARENT_KEY: base64UrlEncode(utf8Encoder.encode(pin.parentKeyPem)),
	HUDSON_CONTAINER_HOST_ID: pin.containerHostId,
});

export const guestParentFromEnv = (
	env: Readonly<Record<string, string | undefined>>,
): GuestParentPin | undefined => {
	const {
		HUDSON_PARENT_HOST_ID,
		HUDSON_PARENT_KEY,
		HUDSON_CONTAINER_HOST_ID,
		HUDSON_PARENT_NOISE,
	} = env;
	if (!HUDSON_PARENT_HOST_ID || !HUDSON_PARENT_KEY || !HUDSON_CONTAINER_HOST_ID) return undefined;
	return {
		parentHostId: HUDSON_PARENT_HOST_ID,
		parentKeyPem: utf8Decoder.decode(base64UrlDecode(HUDSON_PARENT_KEY)),
		containerHostId: HUDSON_CONTAINER_HOST_ID,
		...(HUDSON_PARENT_NOISE ? { parentNoiseKey: HUDSON_PARENT_NOISE } : {}),
	};
};

export function acceptGuestEnrolment(input: {
	readonly grant: SignedContainerEnrollment;
	readonly pin: GuestParentPin;
	readonly guestPrincipal: string;
	readonly nowMs: number;
	readonly prior?: SignedContainerEnrollment;
}): string | undefined {
	const { grant, pin } = input;
	if (grant.parentHostId !== pin.parentHostId) return "it was issued by another parent host";
	if (grant.containerHostId !== pin.containerHostId) return "it names another container";
	if (grant.guestPrincipal !== input.guestPrincipal) return "it names another guest principal";
	if (!verifyContainerGrant(grant, pin.parentKeyPem, input.nowMs))
		return "its parent signature is invalid or it has expired";
	if (input.prior !== undefined && grant.epoch < input.prior.epoch)
		return `its epoch ${grant.epoch} is older than the current epoch ${input.prior.epoch}`;
	return undefined;
}

export function verifyContainerGrant(
	grant: SignedContainerEnrollment,
	parentPublicKeyPem: string,
	nowMs: number,
	expectedEpoch?: number,
): boolean {
	if (grant.expiresAtMs <= nowMs) return false;
	if (expectedEpoch !== undefined && grant.epoch !== expectedEpoch) return false;
	const { signatureB64Url, ...payload } = grant;
	return verifyHostPayload(
		parentPublicKeyPem,
		"hudson/container-enrollment/v2",
		payload,
		base64UrlDecode(signatureB64Url),
	);
}

export interface ContainerRow {
	readonly container_host_id: string;
	readonly engine: ContainerEngineKind;
	readonly engine_object_id: string | null;
	readonly image_ref: string;
	readonly desired_state: ContainerDesiredState;
	readonly observed_state: ContainerObservedState;
	readonly epoch: number;
	readonly home_volume: string;
	readonly work_volume: string | null;
	readonly last_request_id: string | null;
	readonly last_digest: string | null;
	readonly journal_json: string;
	readonly created_ms: number;
	readonly updated_ms: number;
}

interface ContainerJournal {
	readonly name: string;
	readonly kind: "host" | "sandbox";
	readonly spec: ContainerSpec;
	readonly step: string;
	readonly error?: string;
	readonly lostAtMs?: number;
}

export const containerJournal = (row: ContainerRow): ContainerJournal =>
	JSON.parse(row.journal_json) as ContainerJournal;

type ControllerError = TerminalContainerError | HostStoreError | HostCallError;

export class ContainerController {
	readonly #store: HostStoreWorkerService;
	readonly #engines: ReadonlyMap<ContainerEngineKind, ContainerEngine>;
	readonly #parentHostId: string;
	readonly #parentKeyPem: string;
	readonly #turn = makeTurns();

	constructor(
		store: HostStoreWorkerService,
		parent: { readonly hostId: string; readonly keyPem: string },
		engines: readonly ContainerEngine[],
	) {
		this.#store = store;
		this.#parentHostId = parent.hostId;
		this.#parentKeyPem = parent.keyPem;
		this.#engines = new Map(engines.map((e) => [e.kind, e]));
	}

	engine(kind: ContainerEngineKind): Effect.Effect<ContainerEngine, TerminalContainerError> {
		const eng = this.#engines.get(kind);
		return eng
			? Effect.succeed(eng)
			: Effect.fail(
					new TerminalContainerError({
						engine: kind,
						code: "engine_unavailable",
						message: `Container engine ${kind} is not registered`,
					}),
				);
	}

	get engines(): readonly ContainerEngine[] {
		return [...this.#engines.values()];
	}

	row(containerHostId: string): Effect.Effect<ContainerRow, HostStoreError | HostCallError> {
		return this.#store
			.read((tx) =>
				tx.get<ContainerRow>(
					"SELECT * FROM containers WHERE container_host_id = ?",
					containerHostId,
				),
			)
			.pipe(
				Effect.flatMap((row) =>
					row && row.observed_state !== "destroyed"
						? Effect.succeed(row)
						: Effect.fail(
								new HostCallError({
									code: "not_found",
									message: `Unknown container host ${containerHostId}`,
								}),
							),
				),
			);
	}

	list(): Effect.Effect<readonly ContainerRow[], HostStoreError> {
		return this.#store.read((tx) =>
			tx.all<ContainerRow>(
				"SELECT * FROM containers WHERE observed_state != 'destroyed' ORDER BY created_ms",
			),
		);
	}

	#record(
		containerHostId: string,
		patch: {
			readonly observed: ContainerObservedState;
			readonly desired?: ContainerDesiredState;
			readonly objectId?: string | null;
			readonly imageRef?: string;
			readonly bumpEpoch?: boolean;
			readonly journal: ContainerJournal;
		},
	): Effect.Effect<ContainerRow, HostStoreError> {
		return this.#store.write((tx, nowMs) => {
			tx.run(
				`UPDATE containers SET observed_state = ?, desired_state = coalesce(?, desired_state),
				   engine_object_id = CASE WHEN ? THEN ? ELSE engine_object_id END,
				   image_ref = coalesce(?, image_ref), epoch = epoch + ?, journal_json = ?, updated_ms = ?
				 WHERE container_host_id = ?`,
				patch.observed,
				patch.desired ?? null,
				patch.objectId !== undefined ? 1 : 0,
				patch.objectId ?? null,
				patch.imageRef ?? null,
				patch.bumpEpoch ? 1 : 0,
				canonicalJson(patch.journal),
				nowMs,
				containerHostId,
			);
			const row = tx.get<ContainerRow>(
				"SELECT * FROM containers WHERE container_host_id = ?",
				containerHostId,
			);
			if (!row)
				throw new HostStoreError({
					code: "not_found",
					message: `Container ${containerHostId} disappeared`,
				});
			return row;
		});
	}

	#failed(row: ContainerRow, journal: ContainerJournal) {
		return (error: ControllerError) =>
			this.#record(row.container_host_id, {
				observed: "failed",
				journal: { ...journal, step: "failed", error: error.message },
			}).pipe(Effect.andThen(Effect.fail(error)));
	}

	#launch(
		row: ContainerRow,
		journal: ContainerJournal,
		bumpEpoch: boolean,
	): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const engine = yield* self.engine(row.engine);
			const objectId = yield* engine.create({
				...journal.spec,
				labels: {
					...journal.spec.labels,
					...containerOwnershipLabels(self.#parentHostId, row.container_host_id),
				},
				...(journal.spec.command?.[0] === "hudson"
					? {
							env: {
								...journal.spec.env,
								...guestParentEnv({
									parentHostId: self.#parentHostId,
									parentKeyPem: self.#parentKeyPem,
									containerHostId: row.container_host_id,
								}),
							},
						}
					: {}),
			});
			yield* self.#record(row.container_host_id, {
				observed: "bootstrapping",
				objectId,
				journal: { ...journal, step: "created" },
			});
			yield* engine.start(objectId);
			return yield* self.#record(row.container_host_id, {
				observed: "running",
				desired: "running",
				objectId,
				imageRef: journal.spec.imageRef,
				bumpEpoch,
				journal: { ...journal, step: "running" },
			});
		}).pipe(Effect.catch(self.#failed(row, journal)));
	}

	create(input: {
		readonly requestId: string;
		readonly containerHostId: string;
		readonly name: string;
		readonly kind: "host" | "sandbox";
		readonly engine: ContainerEngineKind;
		readonly spec: Omit<ContainerSpec, "containerHostId" | "homeVolume" | "workVolume">;
	}): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const digest = hexEncode(
				sha256(utf8Encoder.encode(canonicalJson({ engine: input.engine, ...input.spec }))),
			);
			const prior = yield* self.#store.read((tx) =>
				tx.get<ContainerRow>("SELECT * FROM containers WHERE last_request_id = ?", input.requestId),
			);
			if (prior) {
				if (prior.last_digest !== digest)
					return yield* new HostCallError({
						code: "idempotency_conflict",
						message: `Container request ${input.requestId} conflicts with its earlier arguments`,
					});
				return prior;
			}
			const taken = yield* self.#store.read((tx) =>
				tx.get<{ readonly id: string }>(
					`SELECT container_host_id AS id FROM containers
					 WHERE observed_state != 'destroyed' AND json_extract(journal_json, '$.name') = ?`,
					input.name,
				),
			);
			if (taken)
				return yield* new HostCallError({
					code: "conflict",
					message: `A container named ${input.name} already exists (${taken.id})`,
				});
			const spec: ContainerSpec = {
				...input.spec,
				containerHostId: input.containerHostId,
				homeVolume: `hudson-${input.containerHostId}-home`,
				workVolume: `hudson-${input.containerHostId}-work`,
			};
			yield* refuseUnsupported(input.engine, spec);
			const journal: ContainerJournal = {
				name: input.name,
				kind: input.kind,
				spec,
				step: "requested",
			};
			const row = yield* self.#store.write((tx, nowMs) => {
				tx.run(
					`INSERT INTO containers(
						container_host_id, engine, engine_object_id, image_ref, desired_state, observed_state,
						epoch, home_volume, work_volume, last_request_id, last_digest, journal_json, created_ms, updated_ms
					) VALUES(?, ?, NULL, ?, 'running', 'creating', 1, ?, ?, ?, ?, ?, ?, ?)`,
					input.containerHostId,
					input.engine,
					spec.imageRef,
					spec.homeVolume,
					spec.workVolume ?? null,
					input.requestId,
					digest,
					canonicalJson(journal),
					nowMs,
					nowMs,
				);
				return tx.get<ContainerRow>(
					"SELECT * FROM containers WHERE container_host_id = ?",
					input.containerHostId,
				) as ContainerRow;
			});
			return yield* self.#launch(row, journal, false);
		}).pipe(this.#turn(input.containerHostId));
	}

	start(containerHostId: string): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(containerHostId);
			const journal = containerJournal(row);
			const engine = yield* self.engine(row.engine);
			const live = row.engine_object_id ? yield* engine.inspect(row.engine_object_id) : null;
			if (live === null) {
				if (!(yield* engine.volumeExists(row.home_volume)))
					return yield* self.#markLost(row, journal);
				return yield* self.#launch(row, journal, true);
			}
			if (!live.running) yield* engine.start(live.id);
			return yield* self.#record(containerHostId, {
				observed: "running",
				desired: "running",
				journal: { ...journal, step: "running" },
			});
		}).pipe(this.#turn(containerHostId));
	}

	stop(containerHostId: string): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(containerHostId);
			const journal = containerJournal(row);
			const engine = yield* self.engine(row.engine);
			yield* self.#record(containerHostId, {
				observed: "stopping",
				desired: "stopped",
				journal: { ...journal, step: "stopping" },
			});
			const live = row.engine_object_id ? yield* engine.inspect(row.engine_object_id) : null;
			if (live?.running) yield* engine.stop(live.id);
			return yield* self.#record(containerHostId, {
				observed: "stopped",
				journal: { ...journal, step: "stopped" },
			});
		}).pipe(this.#turn(containerHostId));
	}

	recreate(
		containerHostId: string,
		changes: Partial<
			Pick<
				ContainerSpec,
				| "imageRef"
				| "network"
				| "cpu"
				| "memoryMb"
				| "pids"
				| "binds"
				| "privileged"
				| "devices"
				| "capabilities"
				| "dockerSocketMount"
			>
		> = {},
	): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(containerHostId);
			const prior = containerJournal(row);
			const engine = yield* self.engine(row.engine);
			const journal: ContainerJournal = {
				...prior,
				spec: { ...prior.spec, ...changes },
				step: "recreating",
			};
			yield* refuseUnsupported(engine.kind, journal.spec);
			if (!(yield* engine.volumeExists(row.home_volume))) return yield* self.#markLost(row, prior);
			const limitsOnly = Object.keys(changes).every((key) => key === "cpu" || key === "memoryMb");
			if (limitsOnly && engine.kind === "docker" && row.engine_object_id) {
				const live = yield* engine.inspect(row.engine_object_id);
				if (live?.running) {
					yield* engine.update(live.id, {
						...(changes.cpu !== undefined ? { cpu: changes.cpu } : {}),
						...(changes.memoryMb !== undefined ? { memoryMb: changes.memoryMb } : {}),
					});
					return yield* self.#record(containerHostId, {
						observed: "running",
						journal: { ...journal, step: "running" },
					});
				}
			}
			if (row.engine_object_id) yield* engine.remove(row.engine_object_id);
			yield* self.#record(containerHostId, {
				observed: "creating",
				objectId: null,
				journal,
			});
			return yield* self.#launch(row, journal, true);
		}).pipe(this.#turn(containerHostId));
	}

	destroy(
		containerHostId: string,
		keepVolumes = false,
	): Effect.Effect<ContainerRow, ControllerError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(containerHostId);
			const journal = containerJournal(row);
			const engine = yield* self.engine(row.engine);
			yield* self.#record(containerHostId, {
				observed: "destroying",
				desired: "destroyed",
				journal: { ...journal, step: "destroying" },
			});
			if (row.engine_object_id) yield* engine.remove(row.engine_object_id);
			if (!keepVolumes)
				yield* engine.removeVolumes(
					[row.home_volume, row.work_volume].filter((v): v is string => v !== null),
				);
			return yield* self.#record(containerHostId, {
				observed: "destroyed",
				objectId: null,
				journal: { ...journal, step: keepVolumes ? "destroyed_volumes_kept" : "destroyed" },
			});
		}).pipe(this.#turn(containerHostId));
	}

	#markLost(row: ContainerRow, journal: ContainerJournal) {
		const self = this;
		return Effect.gen(function* () {
			const lostAtMs = yield* Clock.currentTimeMillis;
			return yield* self.#record(row.container_host_id, {
				observed: "lost",
				bumpEpoch: true,
				journal: { ...journal, step: "home_volume_lost", lostAtMs },
			});
		});
	}

	reconcile(containerHostId: string): Effect.Effect<
		{
			readonly status: "ok" | "home_volume_lost" | "restarted" | "recreated" | "engine_unavailable";
			readonly row: ContainerRow;
		},
		ControllerError
	> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(containerHostId);
			const journal = containerJournal(row);
			if (row.observed_state === "lost") return { status: "home_volume_lost" as const, row };
			const engine = yield* self.engine(row.engine);
			const live = yield* (
				row.engine_object_id ? engine.inspect(row.engine_object_id) : Effect.succeed(null)
			).pipe(
				Effect.map((info) => ({ available: true as const, info })),
				Effect.catchIf(
					(error) => error.code === "engine_unavailable",
					() => Effect.succeed({ available: false as const, info: null }),
				),
			);
			if (!live.available) return { status: "engine_unavailable" as const, row };
			if (live.info === null) {
				if (!(yield* engine.volumeExists(row.home_volume)))
					return { status: "home_volume_lost" as const, row: yield* self.#markLost(row, journal) };
				if (row.desired_state !== "running") return { status: "ok" as const, row };
				return {
					status: "recreated" as const,
					row: yield* self.#launch(row, journal, true),
				};
			}
			if (row.desired_state === "running" && !live.info.running) {
				yield* engine.start(live.info.id);
				return {
					status: "restarted" as const,
					row: yield* self.#record(containerHostId, {
						observed: "running",
						journal: { ...journal, step: "running" },
					}),
				};
			}
			return { status: "ok" as const, row };
		}).pipe(this.#turn(containerHostId));
	}

	reconcileAll(): Effect.Effect<void, HostStoreError> {
		const self = this;
		return Effect.gen(function* () {
			const rows = yield* self.list();
			yield* Effect.forEach(
				rows,
				(row) => self.reconcile(row.container_host_id).pipe(Effect.ignore),
				{ discard: true },
			);
		});
	}
}

interface SealedSandboxSecretGrant {
	readonly kind: "secret";
	readonly sandboxId: string;
	readonly epoch: number;
	readonly name: string;
	readonly allowedVaults?: readonly string[];
	readonly encB64Url: string;
	readonly ciphertextB64Url: string;
}

export function sealSandboxSecretGrant(input: {
	readonly accountId: string;
	readonly hostId: string;
	readonly sandboxId: string;
	readonly epoch: number;
	readonly name: string;
	readonly recipientPublicKey: CryptoKey | Uint8Array;
	readonly token: Uint8Array;
	readonly allowedVaults?: readonly string[];
}): Effect.Effect<SealedSandboxSecretGrant, HostCallError> {
	return Effect.gen(function* () {
		const tokenText = utf8Decoder.decode(input.token);
		const plaintext = utf8Encoder.encode(
			JSON.stringify({
				token: tokenText,
				...(input.allowedVaults ? { allowedVaults: [...input.allowedVaults] } : {}),
			}),
		);
		const aad = canonicalBytes({
			accountId: input.accountId,
			hostId: input.hostId,
			sandboxId: input.sandboxId,
			epoch: input.epoch,
			name: input.name,
		});
		const box = yield* hpkeSeal({
			recipientPublicKey: input.recipientPublicKey,
			info: "hudson/sandbox-secret-grant/v1",
			aad,
			plaintext,
			kem: "x25519",
			aead: "aes-256-gcm",
		}).pipe(
			Effect.mapError(
				(err) =>
					new HostCallError({ code: "invalid", message: `HPKE seal failed: ${err.message}` }),
			),
		);
		plaintext.fill(0);
		return {
			kind: "secret",
			sandboxId: input.sandboxId,
			epoch: input.epoch,
			name: input.name,
			...(input.allowedVaults ? { allowedVaults: [...input.allowedVaults] } : {}),
			encB64Url: base64UrlEncode(box.enc),
			ciphertextB64Url: base64UrlEncode(box.ciphertext),
		};
	});
}

export function openSandboxSecretGrant(input: {
	readonly accountId: string;
	readonly hostId: string;
	readonly sandboxId: string;
	readonly epoch: number;
	readonly recipientPrivateKey: CryptoKey | Uint8Array;
	readonly grant: SealedSandboxSecretGrant;
}): Effect.Effect<
	{ readonly token: string; readonly allowedVaults?: readonly string[] },
	HostCallError
> {
	return Effect.gen(function* () {
		if (input.grant.sandboxId !== input.sandboxId || input.grant.epoch !== input.epoch) {
			return yield* Effect.fail(
				new HostCallError({
					code: "not_authorised",
					message: "Secret grant sandboxId or epoch does not match placement",
				}),
			);
		}
		const aad = canonicalBytes({
			accountId: input.accountId,
			hostId: input.hostId,
			sandboxId: input.sandboxId,
			epoch: input.epoch,
			name: input.grant.name,
		});
		const plain = yield* hpkeOpen({
			recipientKey: input.recipientPrivateKey,
			info: "hudson/sandbox-secret-grant/v1",
			aad,
			box: {
				enc: base64UrlDecode(input.grant.encB64Url),
				ciphertext: base64UrlDecode(input.grant.ciphertextB64Url),
			},
			kem: "x25519",
			aead: "aes-256-gcm",
		}).pipe(
			Effect.mapError(
				(err) =>
					new HostCallError({
						code: "not_authorised",
						message: `HPKE open failed: ${err.message}`,
					}),
			),
		);
		const parsed = JSON.parse(utf8Decoder.decode(plain)) as {
			readonly token: string;
			readonly allowedVaults?: readonly string[];
		};
		plain.fill(0);
		return parsed;
	});
}

export interface SandboxRow {
	readonly sandbox_id: string;
	readonly thread_id: string;
	readonly provider: SandboxProviderName;
	readonly custody: "tools_only" | "host_kept" | "self_kept";
	readonly provider_handle: string | null;
	readonly state: SandboxState;
	readonly substate: SandboxSubstate | null;
	readonly epoch: number;
	readonly journal_json: string;
	readonly created_ms: number;
	readonly updated_ms: number;
}

interface SandboxJournal {
	readonly requestId: string;
	readonly mode: "tools" | "host";
	readonly engine?: ContainerEngineKind;
	readonly fly?: { readonly machine: string; readonly volume: string; readonly region: string };
	readonly workspace: string | null;
	readonly step: string;
	readonly pendingResize?: { readonly cpu: number; readonly memoryMb: number };
	readonly error?: string;
}

export interface ToolsRoute {
	readonly socket: string;
	readonly threadId: string;
	readonly sandboxId: string;
	readonly hostRoot: string;
	readonly guestRoot: string;
}

interface ToolsStream {
	readonly sandboxId: string;
	readonly argv: readonly string[];
	readonly preamble?: string;
}

export const toolsSocketPath = (home: string) => join(home, "tools.sock");

const TOOLS_TOKEN_PREFIX = "sandbox_tools_token:";
const TOOLS_TOKEN_HEX_RE = /^[a-f0-9]{64}$/u;
const toolsTokenKey = (sandboxId: string) => `${TOOLS_TOKEN_PREFIX}${sandboxId}`;

interface ToolsTokenRecord {
	readonly threadId: string;
	readonly sandboxId: string;
	readonly hash: string;
}

const hashToolsToken = (token: string) => hexEncode(sha256(utf8Encoder.encode(token)));

export const issueToolsTokenTx = (
	tx: SqliteSyncTx,
	nowMs: number,
	input: { readonly threadId: string; readonly sandboxId: string },
): string => {
	const token = hexEncode(randomBytes(32));
	const value: ToolsTokenRecord = {
		threadId: input.threadId,
		sandboxId: input.sandboxId,
		hash: hashToolsToken(token),
	};
	tx.run(
		`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)
		 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
		toolsTokenKey(input.sandboxId),
		canonicalJson(value),
		nowMs,
	);
	return token;
};

const revokeToolsTokenTx = (tx: SqliteSyncTx, sandboxId: string): void => {
	tx.run("DELETE FROM kv WHERE key = ?", toolsTokenKey(sandboxId));
};

export const revokeToolsTokensForThreadTx = (tx: SqliteSyncTx, threadId: string): void => {
	tx.run(
		"DELETE FROM kv WHERE key IN (SELECT ? || sandbox_id FROM sandboxes WHERE thread_id = ?)",
		TOOLS_TOKEN_PREFIX,
		threadId,
	);
};

const SANDBOX_ENGINES: Readonly<Partial<Record<SandboxProviderName, ContainerEngineKind>>> = {
	docker: "docker",
};

export const sandboxEngineFor = (provider: SandboxProviderName) => SANDBOX_ENGINES[provider];

export const REGISTERED_SANDBOX_PROVIDERS: readonly SandboxProviderName[] = ["docker", "fly"];

export const unregisteredSandboxProvider = (provider: string) =>
	new HostCallError({
		code: "unsupported",
		message: `Hudson has no ${provider} sandbox adapter: the parity baseline registers only the Docker and Fly daemon sandbox mounts, so place the sandbox on docker or fly`,
		details: { provider, problem: "provider_unavailable" },
	});

export const CLI_SELF = /(?:^|\/)bun(?:\.exe)?$/u.test(process.execPath)
	? [process.execPath, new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname]
	: [process.execPath];

type SandboxError = ControllerError;

export class SandboxController {
	readonly #store: HostStoreWorkerService;
	readonly #containers: ContainerController;
	readonly keys: ProviderKeys;
	readonly #active = new Map<string, number>();

	constructor(
		store: HostStoreWorkerService,
		containers: ContainerController,
		identity: HostIdentityRecord,
	) {
		this.#store = store;
		this.#containers = containers;
		this.keys = makeProviderKeys(store, identity);
	}

	get containers(): ContainerController {
		return this.#containers;
	}

	row(sandboxId: string): Effect.Effect<SandboxRow, HostStoreError | HostCallError> {
		return this.#store
			.read((tx) => tx.get<SandboxRow>("SELECT * FROM sandboxes WHERE sandbox_id = ?", sandboxId))
			.pipe(
				Effect.flatMap((row) =>
					row
						? Effect.succeed(row)
						: Effect.fail(
								new HostCallError({ code: "not_found", message: `Unknown sandbox ${sandboxId}` }),
							),
				),
			);
	}

	list(): Effect.Effect<readonly SandboxRow[], HostStoreError> {
		return this.#store.read((tx) =>
			tx.all<SandboxRow>("SELECT * FROM sandboxes ORDER BY updated_ms DESC"),
		);
	}

	#set(
		sandboxId: string,
		state: SandboxState,
		substate: SandboxSubstate | null,
		journal: SandboxJournal,
		bumpEpoch = false,
		handle: string | null = null,
	): Effect.Effect<SandboxRow, HostStoreError> {
		return this.#store.write((tx, nowMs) => {
			tx.run(
				`UPDATE sandboxes SET state = ?, substate = ?, epoch = epoch + ?, journal_json = ?, updated_ms = ?,
				   provider_handle = COALESCE(?, provider_handle)
				 WHERE sandbox_id = ?`,
				state,
				substate,
				bumpEpoch ? 1 : 0,
				canonicalJson(journal),
				nowMs,
				handle,
				sandboxId,
			);
			if (
				state === "releasing" ||
				state === "destroying" ||
				state === "released" ||
				state === "destroyed" ||
				state === "failed" ||
				state === "lost"
			) {
				revokeToolsTokenTx(tx, sandboxId);
			}
			return tx.get<SandboxRow>(
				"SELECT * FROM sandboxes WHERE sandbox_id = ?",
				sandboxId,
			) as SandboxRow;
		});
	}

	create(input: {
		readonly requestId: string;
		readonly sandboxId: string;
		readonly threadId: string;
		readonly provider: SandboxProviderName;
		readonly mode: "tools" | "host";
		readonly imageRef: string;
		readonly workspace: string | null;
		readonly cpu?: number;
		readonly memoryMb?: number;
		readonly diskGb?: number;
		readonly region?: string;
	}): Effect.Effect<SandboxRow, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const engine =
				input.provider === "fly" && input.mode === "host"
					? "fly"
					: sandboxEngineFor(input.provider);
			if (engine === undefined && input.provider !== "fly")
				return yield* unregisteredSandboxProvider(input.provider);
			const prior = yield* self.#store.read((tx) =>
				tx.get<SandboxRow>(
					"SELECT * FROM sandboxes WHERE json_extract(journal_json, '$.requestId') = ?",
					input.requestId,
				),
			);
			if (prior) return prior;
			const access = input.provider === "fly" ? yield* self.keys.flyAccess() : undefined;
			const fly = access && engine === undefined ? new FlyMachines(access) : undefined;
			const region = input.region ?? "iad";
			const size = { cpu: input.cpu ?? 2, memoryMb: input.memoryMb ?? 4096 };
			if (input.provider === "fly" && flyDailyQuote(size, region) === null)
				return yield* new HostCallError({
					code: "invalid",
					message: `Fly has no shared machine with ${size.cpu} CPUs and ${size.memoryMb} MiB in ${region}`,
				});
			const journal: SandboxJournal = {
				requestId: input.requestId,
				mode: input.mode,
				...(engine === undefined ? {} : { engine }),
				workspace: input.workspace,
				step: "provisioning",
			};
			yield* self.#store.write((tx, nowMs) => {
				tx.run(
					`INSERT INTO sandboxes(sandbox_id, thread_id, provider, custody, provider_handle, state, substate,
					   epoch, journal_json, created_ms, updated_ms)
					 VALUES(?, ?, ?, ?, ?, 'provisioning', NULL, 1, ?, ?, ?)`,
					input.sandboxId,
					input.threadId,
					input.provider,
					input.mode === "tools" ? "tools_only" : "host_kept",
					engine === undefined ? null : `cth_${input.sandboxId.slice(4)}`,
					canonicalJson(journal),
					nowMs,
					nowMs,
				);
			});
			const provisioned: Effect.Effect<Partial<SandboxJournal>, SandboxError> = fly
				? fly.ensureApp("personal").pipe(
						Effect.andThen(
							fly.provision({
								owner: { key: "hudson_sandbox", value: input.sandboxId },
								volume: input.sandboxId.toLowerCase(),
								mount: FLY_WORKSPACE,
								image: input.imageRef,
								region,
								...size,
								diskGb: input.diskGb ?? 1,
								command: ["sleep", "infinity"],
								restart: "no",
							}),
						),
						Effect.map((ids) => ({ fly: { ...ids, region } })),
					)
				: self.#containers
						.create({
							requestId: `sandbox:${input.requestId}`,
							containerHostId: `cth_${input.sandboxId.slice(4)}`,
							name: input.sandboxId,
							kind: "sandbox",
							engine: engine ?? "docker",
							spec: {
								imageRef: input.imageRef,
								labels: { "hudson.sandbox_id": input.sandboxId },
								command:
									input.mode === "tools" ? ["sleep", "infinity"] : ["hudson", "container-init"],
								...(input.workspace !== null
									? { binds: [{ source: input.workspace, target: input.workspace }] }
									: {}),
								...(engine === "fly"
									? {
											...size,
											region,
											...(input.diskGb !== undefined ? { diskGb: input.diskGb } : {}),
										}
									: {
											...(input.cpu !== undefined ? { cpu: input.cpu } : {}),
											...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
										}),
							},
						})
						.pipe(Effect.as({}));
			return yield* provisioned.pipe(
				Effect.matchEffect({
					onFailure: (error) =>
						self
							.#set(input.sandboxId, "failed", null, {
								...journal,
								step: "failed",
								error: error.message,
							})
							.pipe(Effect.andThen(Effect.fail(error))),
					onSuccess: (extra) =>
						self.#set(
							input.sandboxId,
							"running",
							"idle",
							{ ...journal, ...extra, step: "running" },
							false,
							extra.fly?.machine ?? null,
						),
				}),
			);
		});
	}

	#container(row: SandboxRow) {
		return row.provider_handle ?? `cth_${row.sandbox_id.slice(4)}`;
	}

	#provider(row: SandboxRow, journal: SandboxJournal) {
		const container = this.#container(row);
		if (journal.fly === undefined)
			return Effect.succeed({
				stop: this.#containers.stop(container).pipe(Effect.asVoid),
				start: (resize?: { readonly cpu: number; readonly memoryMb: number }) =>
					(resize
						? this.#containers.recreate(container, resize)
						: this.#containers.start(container)
					).pipe(Effect.asVoid),
				destroy: this.#containers.destroy(container).pipe(
					Effect.catchIf(
						(error) => error instanceof HostCallError && error.code === "not_found",
						() => Effect.void,
					),
					Effect.asVoid,
				),
			});
		const machine = journal.fly.machine;
		return this.keys.flyAccess().pipe(
			Effect.map((access) => {
				const api = new FlyMachines(access);
				return {
					stop: api.suspend(machine),
					start: (resize?: { readonly cpu: number; readonly memoryMb: number }) =>
						api.start(machine, resize),
					destroy: api.destroy(
						{ key: "hudson_sandbox", value: row.sandbox_id },
						row.sandbox_id.toLowerCase(),
					),
				};
			}),
		);
	}

	pause(sandboxId: string): Effect.Effect<SandboxRow, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(sandboxId);
			const journal = JSON.parse(row.journal_json) as SandboxJournal;
			if (row.state !== "running") return row;
			const provider = yield* self.#provider(row, journal);
			yield* self.#set(sandboxId, "pausing", null, { ...journal, step: "pausing" });
			yield* provider.stop;
			return yield* self.#set(sandboxId, "paused", null, { ...journal, step: "paused" });
		});
	}

	resume(sandboxId: string): Effect.Effect<SandboxRow, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(sandboxId);
			const journal = JSON.parse(row.journal_json) as SandboxJournal;
			if (row.state === "running") return row;
			if (row.state !== "paused" && row.state !== "pausing")
				return yield* new HostCallError({
					code: "conflict",
					message: `Sandbox ${sandboxId} is ${row.state} and cannot resume`,
				});
			const provider = yield* self.#provider(row, journal);
			yield* self.#set(sandboxId, "resuming", "resume_after_pause", {
				...journal,
				step: "resuming",
			});
			yield* provider.start(journal.pendingResize);
			const { pendingResize: _applied, ...rest } = journal;
			return yield* self.#set(sandboxId, "running", "idle", { ...rest, step: "running" }, true);
		});
	}

	release(
		sandboxId: string,
		outcome: "released" | "destroyed" = "released",
	): Effect.Effect<SandboxRow, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(sandboxId);
			const journal = JSON.parse(row.journal_json) as SandboxJournal;
			if (row.state === "released" || row.state === "destroyed") return row;
			if (outcome === "released" && (row.state === "failed" || row.state === "lost"))
				return yield* new HostCallError({
					code: "conflict",
					message: `Sandbox ${sandboxId} is ${row.state}; reclaim it instead`,
				});
			const provider = yield* self.#provider(row, journal);
			yield* self.#set(sandboxId, outcome === "released" ? "releasing" : "destroying", null, {
				...journal,
				step: outcome === "released" ? "releasing" : "reclaiming",
			});
			yield* provider.destroy;
			return yield* self.#set(sandboxId, outcome, null, { ...journal, step: outcome });
		});
	}

	resize(input: {
		readonly sandboxId: string;
		readonly expectEpoch: number;
		readonly cpu: number;
		readonly memoryMb: number;
		readonly turnover: "next" | "now";
	}): Effect.Effect<SandboxRow, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.row(input.sandboxId);
			if (row.epoch !== input.expectEpoch)
				return yield* new HostCallError({
					code: "fenced",
					message: `Sandbox ${input.sandboxId} is at epoch ${row.epoch}, not ${input.expectEpoch}`,
				});
			const journal = JSON.parse(row.journal_json) as SandboxJournal;
			const size = { cpu: input.cpu, memoryMb: input.memoryMb };
			if (journal.fly && flyDailyQuote(size, journal.fly.region) === null)
				return yield* new HostCallError({
					code: "invalid",
					message: `Fly has no shared machine with ${size.cpu} CPUs and ${size.memoryMb} MiB`,
				});
			if (input.turnover === "next" || row.state !== "running")
				return yield* self.#set(input.sandboxId, row.state, row.substate, {
					...journal,
					pendingResize: size,
				});
			yield* (yield* self.#provider(row, journal)).start(size);
			return yield* self.#set(input.sandboxId, "running", row.substate, journal, true);
		});
	}

	forThread(threadId: string): Effect.Effect<SandboxRow | undefined, HostStoreError> {
		return this.#store.read((tx) =>
			tx.get<SandboxRow>(
				`SELECT * FROM sandboxes WHERE thread_id = ?
				   AND state NOT IN ('released', 'destroyed', 'failed', 'lost')
				 ORDER BY created_ms DESC LIMIT 1`,
				threadId,
			),
		);
	}

	toolsRoute(row: SandboxRow): Omit<ToolsRoute, "socket"> {
		const journal = JSON.parse(row.journal_json) as SandboxJournal;
		const hostRoot = journal.workspace ?? "/";
		return {
			threadId: row.thread_id,
			sandboxId: row.sandbox_id,
			hostRoot,
			guestRoot: journal.fly ? FLY_WORKSPACE : hostRoot,
		};
	}

	issueToolsToken(
		threadId: string,
		sandboxId?: string,
	): Effect.Effect<string, HostCallError | HostStoreError> {
		const self = this;
		return Effect.gen(function* () {
			const token = yield* self.#store.write((tx, nowMs) => {
				const row = tx.get<SandboxRow>(
					`SELECT * FROM sandboxes WHERE thread_id = ?
					   AND custody = 'tools_only'
					   AND state NOT IN ('released', 'destroyed', 'failed', 'lost')
					 ORDER BY created_ms DESC LIMIT 1`,
					threadId,
				);
				if (row === undefined || (sandboxId !== undefined && row.sandbox_id !== sandboxId)) {
					return undefined;
				}
				return issueToolsTokenTx(tx, nowMs, {
					threadId: row.thread_id,
					sandboxId: row.sandbox_id,
				});
			});
			if (token === undefined) {
				return yield* new HostCallError({
					code: "not_found",
					message: `Thread ${threadId} has no active tools sandbox`,
				});
			}
			return token;
		});
	}

	revokeToolsToken(sandboxId: string): Effect.Effect<void, HostStoreError> {
		return this.#store.write((tx) => {
			revokeToolsTokenTx(tx, sandboxId);
		});
	}

	revokeToolsTokensForThread(threadId: string): Effect.Effect<void, HostStoreError> {
		return this.#store.write((tx) => {
			revokeToolsTokensForThreadTx(tx, threadId);
		});
	}

	openTools(input: { readonly threadId: string; readonly token: string; readonly pin?: string }) {
		const self = this;
		return Effect.gen(function* () {
			const auth = yield* self.#store.read((tx) => {
				const found = tx.get<SandboxRow>(
					`SELECT * FROM sandboxes WHERE thread_id = ?
					   AND state NOT IN ('released', 'destroyed', 'failed', 'lost')
					 ORDER BY created_ms DESC LIMIT 1`,
					input.threadId,
				);
				if (found === undefined || found.custody !== "tools_only") {
					return {
						ok: false as const,
						code: "not_found" as const,
						message: `Thread ${input.threadId} has no tools sandbox`,
					};
				}
				if (input.pin !== undefined && input.pin !== found.sandbox_id) {
					return {
						ok: false as const,
						code: "not_authorised" as const,
						message: `Thread ${input.threadId} is not placed on sandbox ${input.pin}`,
					};
				}
				const thread = tx.get<{ readonly placement_state: string; readonly lifecycle: string }>(
					"SELECT placement_state, lifecycle FROM threads WHERE thread_id = ?",
					input.threadId,
				);
				if (
					thread !== undefined &&
					(thread.placement_state !== "here" ||
						thread.lifecycle === "deleted" ||
						thread.lifecycle === "erasing")
				) {
					return {
						ok: false as const,
						code: "not_authorised" as const,
						message: "Invalid tools sandbox token",
					};
				}
				const record = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					toolsTokenKey(found.sandbox_id),
				);
				return { ok: true as const, found, tokenJson: record?.value_json };
			});
			if (!auth.ok) {
				return yield* new HostCallError({ code: auth.code, message: auth.message });
			}
			const found = auth.found;
			let authorized = false;
			if (auth.tokenJson !== undefined && TOOLS_TOKEN_HEX_RE.test(input.token)) {
				try {
					const parsed = JSON.parse(auth.tokenJson) as Partial<ToolsTokenRecord>;
					if (
						parsed.threadId === input.threadId &&
						parsed.sandboxId === found.sandbox_id &&
						typeof parsed.hash === "string" &&
						TOOLS_TOKEN_HEX_RE.test(parsed.hash)
					) {
						const providedHash = hashToolsToken(input.token);
						authorized = constantTimeEqual(
							utf8Encoder.encode(providedHash),
							utf8Encoder.encode(parsed.hash),
						);
					}
				} catch {
					authorized = false;
				}
			}
			if (!authorized) {
				return yield* new HostCallError({
					code: "not_authorised",
					message: "Invalid tools sandbox token",
				});
			}
			yield* Effect.acquireRelease(
				Effect.sync(() =>
					self.#active.set(found.sandbox_id, (self.#active.get(found.sandbox_id) ?? 0) + 1),
				),
				() =>
					Effect.sync(() => {
						const left = (self.#active.get(found.sandbox_id) ?? 1) - 1;
						if (left > 0) self.#active.set(found.sandbox_id, left);
						else self.#active.delete(found.sandbox_id);
					}).pipe(
						Effect.andThen(
							self.#store.write((tx, nowMs) =>
								tx.run(
									"UPDATE sandboxes SET updated_ms = ? WHERE sandbox_id = ?",
									nowMs,
									found.sandbox_id,
								),
							),
						),
						Effect.ignore,
					),
			);
			const row = yield* self.resume(found.sandbox_id);
			const journal = JSON.parse(row.journal_json) as SandboxJournal;
			const serve = ["sandbox", "tools-proxy", "serve", "--token-stdin"];
			if (journal.fly) {
				const access = yield* self.keys.flyAccess();
				return {
					sandboxId: row.sandbox_id,
					argv: [...CLI_SELF, ...serve, "--provider", "fly"],
					preamble: `${JSON.stringify({
						token: input.token,
						fly: { ...access, machine: journal.fly.machine, root: FLY_WORKSPACE },
					})}\n`,
				} satisfies ToolsStream;
			}
			const engine = yield* self.#containers.engine(journal.engine ?? "docker");
			return {
				sandboxId: row.sandbox_id,
				argv: yield* engine.attach(
					self.#container(row),
					null,
					["hudson", ...serve],
					journal.workspace ?? undefined,
				),
				preamble: `${JSON.stringify({ token: input.token })}\n`,
			} satisfies ToolsStream;
		});
	}

	wake(threadId: string): Effect.Effect<void, SandboxError> {
		const self = this;
		return Effect.gen(function* () {
			const row = yield* self.forThread(threadId);
			if (row?.state === "paused" || row?.state === "pausing") yield* self.resume(row.sandbox_id);
		});
	}

	pauseIdle(graceMs: number): Effect.Effect<readonly string[], HostStoreError> {
		const self = this;
		return Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const candidates = yield* self.#store.read((tx) =>
				tx.all<SandboxRow>(
					`SELECT * FROM sandboxes s
					 WHERE s.state = 'running' AND s.custody = 'tools_only' AND s.updated_ms <= ?1
					   AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.thread_id = s.thread_id
					     AND (d.state IN ('pending', 'handed') OR d.updated_ms > ?1))`,
					nowMs - graceMs,
				),
			);
			const paused: string[] = [];
			for (const row of candidates) {
				if (self.#active.has(row.sandbox_id)) continue;
				const journal = JSON.parse(row.journal_json) as SandboxJournal;
				const quiet =
					journal.engine === undefined ||
					(yield* self.#containers.engine(journal.engine).pipe(
						Effect.flatMap((engine) => engine.processes(`hudson-${self.#container(row)}`)),
						Effect.map((count) => count <= 1),
						Effect.orElseSucceed(() => false),
					));
				if (!quiet) continue;
				const ok = yield* self.pause(row.sandbox_id).pipe(
					Effect.as(true),
					Effect.catch(() => Effect.succeed(false)),
				);
				if (ok) paused.push(row.sandbox_id);
			}
			return paused;
		});
	}
}

interface SandboxLifecycleEvaluation {
	readonly action:
		| "none"
		| "start_turnover"
		| "notify_turnover"
		| "force_turnover"
		| "refresh_paused_retention"
		| "revive_after_heartbeat_loss"
		| "emit_relay_export"
		| "emit_checkpoint"
		| "budget_alert_80"
		| "budget_pause_100";
	readonly nextEpoch?: number;
}

export function evaluateSandboxLifecycle(input: {
	readonly provider: SandboxProviderName;
	readonly custody: "tools_only" | "host_kept" | "self_kept";
	readonly state: SandboxState;
	readonly epoch: number;
	readonly nowMs: number;
	readonly startedAtMs: number;
	readonly leaseMs?: number;
	readonly lastHeartbeatMs?: number;
	readonly lastRelayExportMs?: number;
	readonly lastCheckpointMs?: number;
	readonly pausedAtMs?: number;
	readonly spentMicro?: number;
	readonly budgetLimitMicro?: number;
}): SandboxLifecycleEvaluation {
	const caps = providerLifetimeFor(input.provider);

	if (
		input.budgetLimitMicro !== undefined &&
		input.budgetLimitMicro > 0 &&
		input.spentMicro !== undefined
	) {
		const ratio = input.spentMicro / input.budgetLimitMicro;
		if (ratio >= KEEPER_BUDGET_PAUSE_RATIO) return { action: "budget_pause_100" };
		if (ratio >= KEEPER_BUDGET_ALERT_RATIO) return { action: "budget_alert_80" };
	}

	if (
		input.state === "paused" &&
		caps.pausedRetentionMs !== undefined &&
		input.pausedAtMs !== undefined
	) {
		if (
			input.nowMs - input.pausedAtMs >=
			caps.pausedRetentionMs * KEEPER_PAUSED_RETENTION_REFRESH_RATIO
		) {
			return { action: "refresh_paused_retention" };
		}
	}

	if (input.custody === "self_kept" && input.state === "running") {
		if (
			input.lastHeartbeatMs !== undefined &&
			input.nowMs - input.lastHeartbeatMs >= KEEPER_HEARTBEAT_MISSING_MS
		) {
			return { action: "revive_after_heartbeat_loss", nextEpoch: input.epoch + 1 };
		}
		if (
			input.lastRelayExportMs !== undefined &&
			input.nowMs - input.lastRelayExportMs >= KEEPER_SEALED_RELAY_EXPORT_CADENCE_MS
		) {
			return { action: "emit_relay_export" };
		}
	}

	const effectiveLeaseMs = input.leaseMs ?? caps.maxSessionMs ?? undefined;
	if (input.state === "running" && effectiveLeaseMs !== undefined && effectiveLeaseMs > 0) {
		const elapsed = input.nowMs - input.startedAtMs;
		const ratio = elapsed / effectiveLeaseMs;
		if (ratio >= KEEPER_TURNOVER_DEADLINE_RATIO)
			return { action: "force_turnover", nextEpoch: input.epoch + 1 };
		if (ratio >= KEEPER_TURNOVER_NOTIFY_RATIO) return { action: "notify_turnover" };
		if (ratio >= KEEPER_TURNOVER_START_RATIO) return { action: "start_turnover" };
	}

	const checkpointInterval =
		input.provider === "cloudflare"
			? KEEPER_CLOUDFLARE_CHECKPOINT_MS
			: input.provider === "modal"
				? KEEPER_MODAL_CHECKPOINT_MS
				: caps.checkpointIntervalMs;
	if (
		input.state === "running" &&
		checkpointInterval !== undefined &&
		input.lastCheckpointMs !== undefined &&
		input.nowMs - input.lastCheckpointMs >= checkpointInterval
	) {
		return { action: "emit_checkpoint" };
	}

	return { action: "none" };
}

export interface DiscoveredHarness {
	readonly harness: ExternalHarnessKind;
	readonly installed: boolean;
	readonly eligible: boolean;
	readonly executablePath: string | null;
	readonly authMode:
		| "consumer_subscription"
		| "unauthenticated"
		| "auth_unverified"
		| "forbidden_api_key";
	readonly reason?: string;
}

const FORBIDDEN_HARNESS_ENV_VARS: Readonly<Record<ExternalHarnessKind, readonly string[]>> = {
	codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
	claude: [
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
		"ANTHROPIC_CUSTOM_HEADERS",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_CODE_USE_VERTEX",
		"CLAUDE_CODE_USE_FOUNDRY",
	],
	antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"],
};

const CLOUD_BILLING_TOGGLE_VARS = new Set([
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
	"GOOGLE_GENAI_USE_VERTEXAI",
]);

const FORBIDDEN_AUTH_MODE_KEYS = new Set([
	"authmode",
	"auth_mode",
	"authmethod",
	"auth_method",
	"preferredauthmethod",
	"preferred_auth_method",
	"forceloginmethod",
	"force_login_method",
	"forcedloginmethod",
	"forced_login_method",
	"loginmethod",
	"login_method",
	"selectedtype",
	"selected_type",
	"auth",
	"mode",
	"provider",
	"billingmode",
	"billing_mode",
]);

const FORBIDDEN_API_KEY_CONFIG_KEYS = new Set([
	"apikey",
	"api_key",
	"apikeyhelper",
	"api_key_helper",
	"authtoken",
	"auth_token",
	"envkey",
	"env_key",
	"experimental_bearer_token",
	"openai_api_key",
	"codex_api_key",
	"anthropic_api_key",
	"anthropic_auth_token",
	"anthropic_base_url",
	"anthropicbaseurl",
	"anthropic_custom_headers",
	"anthropiccustomheaders",
	"gemini_api_key",
	"google_api_key",
]);

const SCOPED_HEADER_OR_QUERY_CONFIG_KEYS = new Set([
	"env_http_headers",
	"envhttpheaders",
	"http_headers",
	"httpheaders",
	"query_params",
	"queryparams",
]);

const MCP_SERVERS_SECTION_KEYS = new Set(["mcp_servers", "mcpservers"]);

const MODEL_PROVIDER_SECTION_KEYS = new Set([
	"model_providers",
	"modelproviders",
	"provider",
	"providers",
]);

const BASE_URL_CONFIG_KEYS = new Set(["base_url", "baseurl"]);

const FORBIDDEN_AUTH_MODE_EXACT_RE =
	/^(?:api|apikey|api_key|api-key|console|bedrock|vertex|foundry|bearer_token|api_token|auth_token|token)$/iu;
const FORBIDDEN_AUTH_MODE_SUBSTR_RE = /api[_-]?key|bedrock|vertex|foundry|console/iu;
const PROVIDER_API_KEY_HEADER_RE = /(?:x-api-key|anthropic|openai|sk-ant-|sk-proj-|sk-live-)/iu;

const FORBIDDEN_CLOUD_TOGGLE_CONFIG_KEYS = new Set([
	"usebedrock",
	"use_bedrock",
	"claude_code_use_bedrock",
	"usevertex",
	"use_vertex",
	"claude_code_use_vertex",
	"usefoundry",
	"use_foundry",
	"claude_code_use_foundry",
	"usevertexai",
	"use_vertex_ai",
	"google_genai_use_vertexai",
]);

function isTruthyCloudBillingToggle(val: unknown): boolean {
	if (typeof val === "boolean") return val;
	if (typeof val === "number") return Number.isFinite(val) && val !== 0;
	if (typeof val === "string") {
		const norm = val.trim().toLowerCase();
		return norm.length > 0 && norm !== "0" && norm !== "false" && norm !== "no" && norm !== "off";
	}
	return false;
}

function isNonEmptySecretOrHelperValue(val: unknown): boolean {
	if (typeof val === "string") return val.trim().length > 0;
	if (Array.isArray(val)) return val.length > 0;
	if (typeof val === "boolean") return val;
	if (typeof val === "number") return Number.isFinite(val) && val !== 0;
	if (val !== null && typeof val === "object") {
		return Object.keys(val).length > 0;
	}
	return false;
}

function containsProviderApiKeyMarker(val: unknown, seen = new WeakSet<object>()): boolean {
	if (typeof val === "string") {
		return PROVIDER_API_KEY_HEADER_RE.test(val);
	}
	if (val === null || typeof val !== "object") return false;
	if (seen.has(val)) return false;
	seen.add(val);
	if (Array.isArray(val)) {
		return val.some((entry) => containsProviderApiKeyMarker(entry, seen));
	}
	for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
		if (PROVIDER_API_KEY_HEADER_RE.test(k) || containsProviderApiKeyMarker(v, seen)) {
			return true;
		}
	}
	return false;
}

function isConsumerSubscriptionBaseUrl(urlText: string): boolean {
	const parsed = URL.parse(urlText);
	if (parsed === null || parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase();
	return host === "chatgpt.com" || host === "claude.ai";
}

function detectForbiddenConfigReason(
	config: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
	if (!config) return undefined;
	const seen = new WeakSet<object>();

	const walk = (
		node: unknown,
		path: string,
		inMcpServers: boolean,
		inModelProvider: boolean,
	): string | undefined => {
		if (node === null || typeof node !== "object") return undefined;
		if (seen.has(node)) return undefined;
		seen.add(node);

		if (Array.isArray(node)) {
			for (let idx = 0; idx < node.length; idx++) {
				const reason = walk(node[idx], `${path}[${idx}]`, inMcpServers, inModelProvider);
				if (reason !== undefined) return reason;
			}
			return undefined;
		}

		for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
			const lower = key.toLowerCase();
			const fieldPath = path.length > 0 ? `${path}.${key}` : key;
			const childInMcpServers = inMcpServers || MCP_SERVERS_SECTION_KEYS.has(lower);
			const childInModelProvider =
				!childInMcpServers && (inModelProvider || MODEL_PROVIDER_SECTION_KEYS.has(lower));

			if (FORBIDDEN_AUTH_MODE_KEYS.has(lower)) {
				if (typeof val === "string") {
					const trimmed = val.trim();
					if (
						FORBIDDEN_AUTH_MODE_EXACT_RE.test(trimmed) ||
						FORBIDDEN_AUTH_MODE_SUBSTR_RE.test(trimmed)
					) {
						return `Forbidden API-key or cloud-billing config ${fieldPath}=${val}`;
					}
				}
			}

			if (FORBIDDEN_API_KEY_CONFIG_KEYS.has(lower) && isNonEmptySecretOrHelperValue(val)) {
				return `Forbidden API key or helper field "${fieldPath}" present in harness config`;
			}

			if (SCOPED_HEADER_OR_QUERY_CONFIG_KEYS.has(lower) && isNonEmptySecretOrHelperValue(val)) {
				// invariant(AD-46/P2-20): allow benign MCP tool-server headers under mcp_servers/mcpServers unless they inject LLM provider API key markers.
				if (!inMcpServers || containsProviderApiKeyMarker(val)) {
					return `Forbidden API key or header auth field "${fieldPath}" present in harness config`;
				}
			}

			if (
				BASE_URL_CONFIG_KEYS.has(lower) &&
				inModelProvider &&
				!inMcpServers &&
				typeof val === "string" &&
				val.trim().length > 0 &&
				!isConsumerSubscriptionBaseUrl(val.trim())
			) {
				return `Forbidden custom model provider endpoint "${fieldPath}=${val}" present in harness config`;
			}

			if (FORBIDDEN_CLOUD_TOGGLE_CONFIG_KEYS.has(lower) && isTruthyCloudBillingToggle(val)) {
				return `Forbidden cloud billing toggle "${fieldPath}" enabled in harness config`;
			}

			if (val !== null && typeof val === "object") {
				const nestedReason = walk(val, fieldPath, childInMcpServers, childInModelProvider);
				if (nestedReason !== undefined) return nestedReason;
			}
		}
		return undefined;
	};

	return walk(config, "", false, false);
}

export interface ExternalHarnessDiscoveryOptions {
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly lookupExecutable?: (name: string) => string | null;
	readonly probeSubscriptionAuth?: (harness: ExternalHarnessKind) => boolean;
	readonly harnessConfig?: Readonly<
		Partial<Record<ExternalHarnessKind, Readonly<Record<string, unknown>>>>
	>;
}

export function discoverExternalHarnesses(
	options?: ExternalHarnessDiscoveryOptions,
): readonly DiscoveredHarness[] {
	const env = options?.env ?? process.env;
	const whichFn = options?.lookupExecutable ?? ((name: string) => Bun.which(name) ?? null);
	const results: DiscoveredHarness[] = [];

	for (const harness of EXTERNAL_HARNESS_KINDS) {
		const binName = harness === "antigravity" ? "agy" : harness;
		const executablePath = whichFn(binName);
		const forbiddenVars = FORBIDDEN_HARNESS_ENV_VARS[harness];
		const presentForbiddenVar = forbiddenVars.find((k) => {
			const val = env[k]?.trim();
			if (!val) return false;
			if (CLOUD_BILLING_TOGGLE_VARS.has(k)) {
				return isTruthyCloudBillingToggle(val);
			}
			return true;
		});

		// invariant(AD-46): external CLI harnesses must authenticate via owner consumer subscriptions only and NEVER via ambient API keys or cloud billing endpoints.
		if (presentForbiddenVar !== undefined) {
			results.push({
				harness,
				installed: executablePath !== null,
				eligible: false,
				executablePath,
				authMode: "forbidden_api_key",
				reason: `Forbidden API key or cloud billing variable ${presentForbiddenVar} present; subscription sign-in only`,
			});
			continue;
		}

		const configReason = detectForbiddenConfigReason(options?.harnessConfig?.[harness]);
		if (configReason !== undefined) {
			results.push({
				harness,
				installed: executablePath !== null,
				eligible: false,
				executablePath,
				authMode: "forbidden_api_key",
				reason: configReason,
			});
			continue;
		}

		if (executablePath === null) {
			results.push({
				harness,
				installed: false,
				eligible: false,
				executablePath: null,
				authMode: "unauthenticated",
				reason: `${binName} executable not found`,
			});
			continue;
		}

		// invariant(AD-46/fail-closed): never assume consumer subscription auth without an explicit passing probe.
		if (!options?.probeSubscriptionAuth) {
			results.push({
				harness,
				installed: true,
				eligible: false,
				executablePath,
				authMode: "auth_unverified",
				reason: "Consumer subscription auth unverified; explicit subscription probe required",
			});
			continue;
		}

		const subscribed = options.probeSubscriptionAuth(harness);
		results.push({
			harness,
			installed: true,
			eligible: subscribed,
			executablePath,
			authMode: subscribed ? "consumer_subscription" : "unauthenticated",
			...(!subscribed ? { reason: "Consumer subscription sign-in required" } : {}),
		});
	}

	return results;
}

export function resolveHarnessPlacement(input: {
	readonly requested: HarnessKind;
	readonly role: "direct" | "staff" | "manager" | "chief" | "errand";
	readonly discovered: readonly DiscoveredHarness[];
}): Effect.Effect<
	{ readonly harness: HarnessKind; readonly executablePath: string | null },
	HostCallError
> {
	if (input.role === "manager" || input.role === "chief") {
		if (input.requested !== "native") {
			return Effect.fail(
				new HostCallError({
					code: "unsupported",
					message: `Role "${input.role}" is pinned to native Hudson inference`,
				}),
			);
		}
		return Effect.succeed({ harness: "native", executablePath: null });
	}
	if (input.requested === "native") {
		return Effect.succeed({ harness: "native", executablePath: null });
	}
	const entry = input.discovered.find((d) => d.harness === input.requested);
	if (!entry?.installed) {
		return Effect.fail(
			new HostCallError({
				code: "unavailable",
				message: `External harness ${input.requested} is not installed on this host`,
			}),
		);
	}
	if (entry.authMode === "forbidden_api_key") {
		return Effect.fail(
			new HostCallError({
				code: "not_authorised",
				message: entry.reason ?? `API key billing is forbidden for ${input.requested}`,
			}),
		);
	}
	if (!entry.eligible || entry.authMode !== "consumer_subscription") {
		return Effect.fail(
			new HostCallError({
				code: "not_authorised",
				message: entry.reason ?? `Consumer subscription sign-in is required for ${input.requested}`,
			}),
		);
	}
	return Effect.succeed({ harness: entry.harness, executablePath: entry.executablePath });
}

type ExecutionMode = "local" | "ssh" | "container" | "sandbox";

export interface ExecutionEnvironmentService {
	readonly modes: readonly ExecutionMode[];
	readonly containers: ContainerController;
	readonly sandboxes: SandboxController;
	readonly fleet: FleetService;
	readonly guests: GuestParent;
	readonly syncGuest: (row: ContainerRow) => Effect.Effect<void>;
	readonly discoverHarnesses: () => readonly DiscoveredHarness[];
}
