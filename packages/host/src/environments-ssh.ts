import { realpathSync } from "node:fs";
import { join } from "node:path";
import { derivedKey } from "@hudson/protocol/crypto";
import type { ReleaseTarget } from "@hudson/protocol/release";
import * as Effect from "effect/Effect";
import { SshProblem } from "./errors.ts";

const shellQuote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;

const SH_BASE64_DECODER =
	'B=$1; shift; eval "$((printf %s "$B"; echo) | (base64 -d 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A))"';

export interface SshTargetSpec {
	readonly alias: string;
	readonly hostname?: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly strictHostKeyChecking?: "ask" | "yes";
}

const VALID_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const VALID_SSH_HOSTNAME_RE =
	/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\]|[0-9A-Fa-f:.]{2,45})$/u;
const VALID_SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u;

export function sshTransportOptions(
	controlPath: string,
	strictHostKeyChecking: "ask" | "yes" = "ask",
): readonly string[] {
	return [
		"-o",
		"ConnectTimeout=15",
		"-o",
		`StrictHostKeyChecking=${strictHostKeyChecking}`,
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=3",
		"-o",
		"ControlMaster=auto",
		"-o",
		`ControlPath=${controlPath}`,
		"-o",
		"ControlPersist=300",
	];
}

export function encodeSshBootstrapCommand(
	script: string,
	args: readonly string[] = [],
	arg0 = "sh",
): string {
	const encoded = Buffer.from(script, "utf8").toString("base64");
	return [
		"exec",
		"sh",
		"-c",
		shellQuote(SH_BASE64_DECODER),
		shellQuote(arg0),
		shellQuote(encoded),
		...args,
	].join(" ");
}

export function runSshFenced(
	args: readonly string[],
	options: {
		readonly env?: Readonly<Record<string, string>>;
		readonly marker: string;
		readonly stdinPayload: Uint8Array;
		readonly timeoutMs: number;
		readonly spawn?: typeof Bun.spawn;
	},
): Effect.Effect<
	{ readonly stdout: string; readonly stderr: string; readonly exitCode: number },
	SshProblem
> {
	const spawnFn = options.spawn ?? Bun.spawn;
	return Effect.tryPromise({
		try: async (signal) => {
			const proc = spawnFn(["ssh", ...args], {
				...(options.env !== undefined ? { env: { ...process.env, ...options.env } } : {}),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				signal,
			});
			const readyLine = `${options.marker}:HUDSON_READY`;
			const decoder = new TextDecoder();
			const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
			const stderrPromise = new Response(proc.stderr as ReadableStream<Uint8Array>).text();
			let stdout = "";
			let goSent = false;
			try {
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					stdout += decoder.decode(chunk.value, { stream: true });
					if (!goSent && stdout.split(/\r?\n/u).some((line) => line === readyLine)) {
						goSent = true;
						proc.stdin.write("GO\n");
						proc.stdin.write(options.stdinPayload);
						await proc.stdin.flush();
						proc.stdin.end();
					}
				}
				stdout += decoder.decode();
				if (!goSent) {
					try {
						proc.stdin.end();
					} catch {}
				}
				const [stderr, exitCode] = await Promise.all([stderrPromise, proc.exited]);
				return { stdout, stderr, exitCode };
			} finally {
				reader.releaseLock();
			}
		},
		catch: (error) =>
			new SshProblem({
				step: "install",
				code: "unreachable",
				message: error instanceof Error ? error.message : String(error),
				retryable: true,
			}),
	}).pipe(
		Effect.timeoutOrElse({
			duration: options.timeoutMs,
			orElse: () =>
				Effect.fail(
					new SshProblem({
						step: "install",
						code: "unreachable",
						message: `SSH fenced bootstrap timed out after ${options.timeoutMs}ms`,
						retryable: true,
					}),
				),
		}),
	);
}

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

	if (obs.os === "linux" && obs.libc === "musl") blockers.push("unsupported_libc:musl");
	if (obs.freeDiskBytes < 256n * 1024n * 1024n) blockers.push("insufficient_disk_space");
	if (Math.abs(obs.clockSkewMs) > 300_000) blockers.push("clock_skew_exceeds_5m");
	else if (Math.abs(obs.clockSkewMs) > 60_000) warnings.push("clock_skew_warn");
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
