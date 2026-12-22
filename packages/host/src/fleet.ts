import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintUuidv7, mintUuidv7Sync } from "@hudson/shared/identity";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import type { DiagnosticLogService } from "@hudson/telemetry/log";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import { mapStoreErr } from "./call-support.ts";
import {
	CliContainerEngine,
	ContainerController,
	type ContainerRow,
	containerJournal,
	type DiscoveredHarness,
	decideSshProbe,
	type ExecutionEnvironmentService,
	parseSshProbeMarkers,
	runProcess,
	SandboxController,
	type SshTargetSpec,
	sshControlPath,
	sshProbeScript,
	validateSshTarget,
} from "./environments.ts";
import {
	encodeSshBootstrapCommand,
	runSshFenced,
	sshTransportOptions,
} from "./environments-ssh.ts";
import { HOST_CALL_ERROR_CODES, HostCallError, type HostStoreError, SshProblem } from "./errors.ts";
import { guestName, makeGuestParent } from "./guests.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostInference } from "./inference.ts";
import type { HostLayout } from "./layout.ts";
import { FlyContainerEngine } from "./sandbox-fly-engine.ts";
import {
	fetchSshRelease,
	SSH_MANAGED_HUDSON,
	signSshInstallerReceipt,
	sshInstallCommand,
	sshReleaseSource,
} from "./ssh-install.ts";
import { makeSshPrompts, SSH_PROMPT_LIFETIME_MS, type SshPromptService } from "./ssh-prompts.ts";
import type { HostStoreWorkerService } from "./store.ts";

type FleetMode = "ssh" | "container" | "sandbox";

export interface GuestEnrolmentFacts {
	readonly epoch: number;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
	readonly principalId: string;
}

const GUEST_UNENROLLED_METHODS = new Set([
	"host.identity",
	"host.facts",
	"host.status",
	"host.logs",
	"host.enrol",
	"host.drain",
	"host.pause",
	"host.resume",
]);

interface FleetHostRow {
	readonly name: string;
	readonly mode: FleetMode;
	readonly host_id: string | null;
	readonly route_json: string;
	readonly facts_json: string;
	readonly state: "ready" | "unreachable" | "stopped" | "removed";
	readonly created_ms: number;
	readonly updated_ms: number;
}

export interface FleetHost {
	readonly name: string;
	readonly mode: FleetMode;
	readonly hostId: string | null;
	readonly route: readonly string[];
	readonly facts: Readonly<Record<string, unknown>>;
	readonly state: FleetHostRow["state"];
	readonly createdMs: number;
	readonly updatedMs: number;
}

const toHost = (row: FleetHostRow): FleetHost => ({
	name: row.name,
	mode: row.mode,
	hostId: row.host_id,
	route: JSON.parse(row.route_json) as string[],
	facts: JSON.parse(row.facts_json) as Record<string, unknown>,
	state: row.state,
	createdMs: row.created_ms,
	updatedMs: row.updated_ms,
});

const KNOWN_CODES = new Set<string>(HOST_CALL_ERROR_CODES);

export const routeCall = (
	route: readonly string[],
	method: string,
	params: Record<string, unknown>,
	timeoutMs = 30_000,
): Effect.Effect<Record<string, unknown>, HostCallError> =>
	Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
		Effect.tryPromise({
			try: async (signal) => {
				const proc = Bun.spawn([...route], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					signal,
				});
				const stderr = new Response(proc.stderr).text();
				const decoder = new FrameDecoder();
				const reader = proc.stdout.getReader();
				proc.stdin.write(
					encodeFramedEnvelope({
						t: "hello",
						protocol: SSP_PROTOCOL_MAJOR,
						minor: SSP_PROTOCOL_MINOR,
						role: "client",
						features: [],
						compression: [],
						calls: 4,
						limits: sspSessionDefaults.limits,
						time: nowMs,
					}),
				);
				await proc.stdin.flush();
				try {
					for (;;) {
						const next = await reader.read();
						if (next.done)
							throw new HostCallError({
								code: "unavailable",
								message: (await stderr).trim() || `The route to the host closed during ${method}`,
							});
						let settled: { ok: boolean; result?: unknown; error?: unknown } | undefined;
						const writes: Uint8Array[] = [];
						decoder.push(Uint8Array.from(next.value), (raw) => {
							const header = decodeEnvelope(raw).header as Record<string, unknown>;
							if (header.t === "hello.ack")
								writes.push(
									encodeFramedEnvelope({
										t: "call",
										id: 1,
										method,
										params,
										requestId: mintUuidv7Sync(),
									}),
								);
							if (header.t === "res")
								settled = {
									ok: header.ok === true,
									result: header.result,
									error: header.error,
								};
							if (header.t === "bye")
								settled = {
									ok: false,
									error: { code: "unavailable", message: String(header.reason) },
								};
						});
						for (const bytes of writes) proc.stdin.write(bytes);
						if (writes.length > 0) await proc.stdin.flush();
						if (settled === undefined) continue;
						if (settled.ok) return (settled.result ?? {}) as Record<string, unknown>;
						const error = (settled.error ?? {}) as { code?: unknown; message?: unknown };
						const code = typeof error.code === "string" ? error.code : "unavailable";
						throw new HostCallError({
							code: (KNOWN_CODES.has(code) ? code : "unavailable") as HostCallError["code"],
							message: typeof error.message === "string" ? error.message : `${method} failed`,
						});
					}
				} finally {
					proc.kill();
				}
			},
			catch: (error) =>
				error instanceof HostCallError
					? error
					: new HostCallError({
							code: "unavailable",
							message: error instanceof Error ? error.message : String(error),
						}),
		}).pipe(
			Effect.timeoutOrElse({
				duration: timeoutMs,
				orElse: () =>
					Effect.fail(
						new HostCallError({
							code: "unavailable",
							message: `The host did not answer ${method}`,
						}),
					),
			}),
		),
	);

const VERSION_RE = /Hudson (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u;

const sshFailure = (step: SshProblem["step"], stderr: string, exitCode: number) => {
	const code: SshProblem["code"] =
		/REMOTE HOST IDENTIFICATION HAS CHANGED|host key verification failed/iu.test(stderr)
			? "host_key_mismatch"
			: /Permission denied/iu.test(stderr)
				? "auth_failed"
				: /Connection refused|No route to host|timed out|Could not resolve hostname/iu.test(stderr)
					? "unreachable"
					: "probe_failed";
	return new SshProblem({
		step,
		code,
		message: stderr.trim() || `ssh exited with code ${exitCode}`,
		retryable: code === "unreachable",
	});
};

const sshError = (problem: SshProblem) =>
	new HostCallError({
		code:
			problem.code === "unsupported_platform"
				? "unsupported"
				: problem.code === "auth_failed" ||
						problem.code === "host_key_mismatch" ||
						problem.code === "release_invalid"
					? "not_authorised"
					: "unavailable",
		message: problem.message,
		details: { step: problem.step, problem: problem.code, ...problem.details },
	});

export interface FleetService {
	readonly list: () => Effect.Effect<readonly FleetHost[], HostCallError>;
	readonly resolve: (ref: string) => Effect.Effect<FleetHost, HostCallError>;
	readonly call: (
		ref: string,
		method: string,
		params: Record<string, unknown>,
		timeoutMs?: number,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly addSsh: (target: SshTargetSpec) => Effect.Effect<FleetHost, HostCallError>;
	readonly prompts: SshPromptService;
	readonly registerGuest: (
		name: string,
		mode: "container" | "sandbox",
		route: readonly string[],
	) => Effect.Effect<FleetHost, HostCallError>;
	readonly identify: (
		name: string,
		admit?: (
			host: FleetHost,
			identity: Record<string, unknown>,
		) => Effect.Effect<Readonly<Record<string, unknown>>, HostCallError>,
	) => Effect.Effect<FleetHost, HostCallError>;
	readonly setFacts: (
		name: string,
		facts: Readonly<Record<string, unknown>>,
	) => Effect.Effect<FleetHost, HostCallError>;
	readonly setState: (
		name: string,
		state: FleetHostRow["state"],
	) => Effect.Effect<void, HostCallError>;
}

const makeFleet = (deps: {
	readonly store: HostStoreWorkerService;
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
}): FleetService => {
	const { store, layout } = deps;
	const prompts = makeSshPrompts();
	const read = (name: string) =>
		store
			.read((tx) => tx.get<FleetHostRow>("SELECT * FROM fleet_hosts WHERE name = ?", name))
			.pipe(Effect.mapError(mapStoreErr));
	const upsert = (input: {
		readonly name: string;
		readonly mode: FleetMode;
		readonly route: readonly string[];
		readonly hostId?: string | null;
		readonly facts?: Readonly<Record<string, unknown>>;
		readonly state: FleetHostRow["state"];
	}) =>
		store
			.write((tx, nowMs) => {
				tx.run(
					`INSERT INTO fleet_hosts(name, mode, host_id, route_json, facts_json, state, created_ms, updated_ms)
					 VALUES(?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(name) DO UPDATE SET
					   mode = excluded.mode,
					   host_id = coalesce(excluded.host_id, fleet_hosts.host_id),
					   route_json = excluded.route_json,
					   facts_json = json_patch(fleet_hosts.facts_json, excluded.facts_json),
					   state = excluded.state,
					   updated_ms = excluded.updated_ms`,
					input.name,
					input.mode,
					input.hostId ?? null,
					JSON.stringify(input.route),
					canonicalJson(input.facts ?? {}),
					input.state,
					nowMs,
					nowMs,
				);
				return toHost(
					tx.get<FleetHostRow>(
						"SELECT * FROM fleet_hosts WHERE name = ?",
						input.name,
					) as FleetHostRow,
				);
			})
			.pipe(Effect.mapError(mapStoreErr));

	const enrolled = (host: FleetHost, method: string) =>
		Effect.gen(function* () {
			if (host.mode === "ssh" || GUEST_UNENROLLED_METHODS.has(method)) return;
			const enrolment = (host.facts.enrolment ?? {}) as Partial<GuestEnrolmentFacts>;
			const containerHostId = host.facts.containerHostId;
			const current =
				typeof containerHostId === "string"
					? yield* store
							.read((tx) =>
								tx.get<{ readonly epoch: number }>(
									"SELECT epoch FROM containers WHERE container_host_id = ? AND observed_state != 'destroyed'",
									containerHostId,
								),
							)
							.pipe(Effect.mapError(mapStoreErr))
					: undefined;
			const nowMs = yield* Clock.currentTimeMillis;
			const reason =
				current === undefined
					? "it is not a guest of this host"
					: typeof enrolment.expiresAtMs !== "number"
						? typeof host.facts.enrolmentProblem === "string"
							? `it refused its certificate: ${host.facts.enrolmentProblem}`
							: "it holds no certificate from this host"
						: enrolment.expiresAtMs <= nowMs
							? "its certificate has expired"
							: enrolment.epoch !== current.epoch
								? `its certificate is for epoch ${enrolment.epoch}, not ${current.epoch}`
								: undefined;
			if (reason !== undefined)
				return yield* new HostCallError({
					code: "not_authorised",
					message: `${host.name} is not enrolled: ${reason}`,
					details: { host: host.name, method },
				});
		});

	const resolve: FleetService["resolve"] = (ref) =>
		store
			.read((tx) =>
				tx.get<FleetHostRow>(
					"SELECT * FROM fleet_hosts WHERE (name = ? OR host_id = ?) AND state != 'removed'",
					ref,
					ref,
				),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((row) =>
					row
						? Effect.succeed(toHost(row))
						: Effect.fail(
								new HostCallError({
									code: "not_found",
									message: `No host named ${ref} on this host`,
								}),
							),
				),
			);

	const identify: FleetService["identify"] = (name, admit) =>
		Effect.gen(function* () {
			const row = yield* read(name);
			if (!row) return yield* new HostCallError({ code: "not_found", message: `No host ${name}` });
			const host = toHost(row);
			const identity = yield* routeCall(host.route, "host.identity", {}, 20_000).pipe(
				Effect.tapError(() => upsert({ ...host, state: "unreachable" }).pipe(Effect.ignore)),
			);
			const facts = yield* routeCall(host.route, "host.facts", {}, 20_000).pipe(
				Effect.orElseSucceed(() => ({}) as Record<string, unknown>),
			);
			if (typeof identity.hostId !== "string")
				return yield* new HostCallError({
					code: "incompatible",
					message: `${name} answered host.identity without a host id`,
				});
			const admitted = admit ? yield* admit(host, identity) : {};
			return yield* upsert({
				...host,
				hostId: identity.hostId,
				facts: {
					principalId: identity.principalId ?? null,
					version: facts.version ?? null,
					platform: facts.platform ?? null,
					...admitted,
				},
				state: "ready",
			});
		});

	const addSsh: FleetService["addSsh"] = (target) =>
		Effect.gen(function* () {
			const targetArgs = yield* validateSshTarget(target).pipe(Effect.mapError(sshError));
			const controlPath = sshControlPath(join(layout.configDir, "ssh"), target);
			yield* Effect.try({
				try: () => ensurePrivateDirectorySync(dirname(controlPath), { recursive: true }),
				catch: (error) =>
					new HostCallError({
						code: "unavailable",
						message: `The SSH control directory is not private: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const options = [
				...sshTransportOptions(controlPath, target.strictHostKeyChecking ?? "ask"),
				...targetArgs,
			];
			const askpass = yield* prompts
				.foreground(target.alias, dirname(controlPath))
				.pipe(Effect.mapError(sshError));
			const remote = (step: SshProblem["step"], script: string, stdin?: Uint8Array) =>
				runProcess(["ssh", "-T", ...options, script], {
					env: askpass,
					timeoutMs: SSH_PROMPT_LIFETIME_MS + 60_000,
					...(stdin !== undefined ? { stdin } : {}),
				}).pipe(
					Effect.mapError(
						(error) =>
							new SshProblem({
								step,
								code: "unreachable",
								message: error.message,
								retryable: true,
							}),
					),
					Effect.flatMap((out) =>
						out.exitCode === 0
							? Effect.succeed(out.stdout)
							: Effect.fail(sshFailure(step, out.stderr, out.exitCode)),
					),
					Effect.mapError(sshError),
				);
			const marker = `HUDSON_PROBE_${(yield* mintUuidv7).replaceAll("-", "")}`;
			const startedMs = yield* Clock.currentTimeMillis;
			const markers = parseSshProbeMarkers(
				yield* remote("probe", encodeSshBootstrapCommand(sshProbeScript(marker))),
				marker,
			);
			if (markers.OS === undefined)
				return yield* new HostCallError({
					code: "incompatible",
					message: `${target.alias} did not answer the Hudson probe`,
				});
			const decision = decideSshProbe({
				os: markers.OS,
				arch: markers.ARCH ?? "",
				...(markers.LIBC !== undefined
					? {
							libc: /musl/iu.test(markers.LIBC)
								? "musl"
								: markers.OS === "darwin"
									? "darwin"
									: "glibc",
						}
					: {}),
				clockSkewMs: Number(markers.EPOCH ?? 0) * 1000 - startedMs,
				freeDiskBytes: BigInt(Number.parseInt(markers.DISK ?? "0", 10) || 0) * 1024n,
				filesystemType: markers.FS ?? "unknown",
				shell: markers.SHELL ?? "/bin/sh",
				existingVersion: VERSION_RE.exec(markers.VERSION ?? "")?.[1] ?? null,
			});
			if (!decision.eligible || decision.target === null)
				return yield* new HostCallError({
					code: "incompatible",
					message: `${target.alias} cannot run Hudson: ${decision.blockers.join(", ")}`,
					details: { blockers: decision.blockers },
				});
			let hudson = markers.HUDSON ? "hudson" : SSH_MANAGED_HUDSON;
			let installer: ReturnType<typeof signSshInstallerReceipt> | undefined;
			if (!markers.HUDSON && !markers.MANAGED) {
				const source = sshReleaseSource(layout);
				if (source === undefined)
					return yield* new HostCallError({
						code: "unavailable",
						message: `Hudson is not installed on ${target.alias}, and this host has no update origin (HUDSON_UPDATE_ORIGIN) and pinned release keys (HUDSON_UPDATE_PUBLIC_KEYS) to install the signed ${decision.target} release from`,
						details: { step: "install", problem: "release_source_missing" },
					});
				const { release, bytes } = yield* fetchSshRelease(source, decision.target).pipe(
					Effect.mapError(sshError),
				);
				installer = signSshInstallerReceipt(deps.identity, {
					installer: deps.identity.hostId,
					alias: target.alias,
					version: release.version,
					target: release.target,
					sha256: release.sha256,
					bytes: release.bytes,
					releaseKeyId: release.keyId,
					installedAtMs: yield* Clock.currentTimeMillis,
				});
				const installMarker = `HUDSON_INSTALL_${(yield* mintUuidv7).replaceAll("-", "")}`;
				const installed = parseSshProbeMarkers(
					yield* runSshFenced(
						["-T", ...options, sshInstallCommand(installMarker, release, installer)],
						{
							env: askpass,
							marker: installMarker,
							stdinPayload: bytes,
							timeoutMs: SSH_PROMPT_LIFETIME_MS + 60_000,
						},
					).pipe(
						Effect.flatMap((out) =>
							out.exitCode === 0
								? Effect.succeed(out.stdout)
								: Effect.fail(sshFailure("install", out.stderr, out.exitCode)),
						),
						Effect.mapError(sshError),
						Effect.catchTag("HostCallError", (error) =>
							Effect.fail(
								new HostCallError({
									code: error.code,
									message: `Installing Hudson ${release.version} on ${target.alias} failed: ${error.message}`,
									...(error.details !== undefined ? { details: error.details } : {}),
								}),
							),
						),
					),
					installMarker,
				);
				if (installed.INSTALLED === undefined)
					return yield* new HostCallError({
						code: "unavailable",
						message: `${target.alias} did not confirm the installation of Hudson ${release.version}`,
						details: { step: "install", problem: "install_failed" },
					});
				hudson = SSH_MANAGED_HUDSON;
			}
			const running = (out: string) => {
				try {
					return (JSON.parse(out) as { running?: unknown }).running === true;
				} catch {
					return false;
				}
			};
			const status = encodeSshBootstrapCommand(`${hudson} daemon status --json || true`);
			if (!running(yield* remote("enrol", status))) {
				yield* remote(
					"enrol",
					encodeSshBootstrapCommand(`nohup ${hudson} daemon run >/dev/null 2>&1 </dev/null &`),
				);
				yield* remote("enrol", status).pipe(
					Effect.flatMap((out) =>
						running(out)
							? Effect.void
							: Effect.fail(
									new HostCallError({
										code: "unavailable",
										message: `The Hudson daemon on ${target.alias} did not start`,
									}),
								),
					),
					Effect.retry({ times: 40, schedule: Schedule.spaced(500) }),
				);
			}
			const nonInteractiveOptions = [...sshTransportOptions(controlPath, "yes"), ...targetArgs];
			yield* upsert({
				name: target.alias,
				mode: "ssh",
				route: [
					"ssh",
					"-T",
					"-o",
					"BatchMode=yes",
					...nonInteractiveOptions,
					encodeSshBootstrapCommand(`${hudson} proxy`),
				],
				facts: {
					os: markers.OS,
					arch: markers.ARCH ?? null,
					target: decision.target,
					serviceDomain: decision.serviceDomain,
					warnings: decision.warnings,
					...(installer !== undefined ? { installer } : {}),
					...(target.hostname !== undefined ? { hostname: target.hostname } : {}),
					...(target.user !== undefined ? { user: target.user } : {}),
					...(target.port !== undefined ? { port: target.port } : {}),
				},
				state: "unreachable",
			});
			return yield* identify(target.alias).pipe(
				Effect.retry({ times: 20, schedule: Schedule.spaced(500) }),
			);
		}).pipe(Effect.scoped);

	return {
		list: () =>
			store
				.read((tx) =>
					tx.all<FleetHostRow>(
						"SELECT * FROM fleet_hosts WHERE state != 'removed' ORDER BY created_ms",
					),
				)
				.pipe(
					Effect.mapError(mapStoreErr),
					Effect.map((rows) => rows.map(toHost)),
				),
		resolve,
		call: (ref, method, params, timeoutMs) =>
			resolve(ref).pipe(
				Effect.tap((host) => enrolled(host, method)),
				Effect.flatMap((host) => routeCall(host.route, method, params, timeoutMs)),
			),
		addSsh,
		prompts,
		registerGuest: (name, mode, route) => upsert({ name, mode, route, state: "unreachable" }),
		identify,
		setFacts: (name, facts) =>
			read(name).pipe(
				Effect.flatMap((row) =>
					row
						? upsert({ ...toHost(row), facts })
						: Effect.fail(new HostCallError({ code: "not_found", message: `No host ${name}` })),
				),
			),
		setState: (name, state) =>
			read(name).pipe(
				Effect.flatMap((row) =>
					row ? upsert({ ...toHost(row), state }).pipe(Effect.asVoid) : Effect.void,
				),
			),
	};
};

export const readHostLogs = <M extends string>(
	log: DiagnosticLogService<M>,
	options: { readonly threadId?: string; readonly limit: number },
) =>
	log.flush().pipe(
		Effect.ignore,
		Effect.andThen(
			Effect.sync(() => {
				let text = "";
				try {
					text = readFileSync(log.filePath, "utf8");
				} catch {}
				const records: Record<string, unknown>[] = [];
				for (const line of text.split("\n").reverse()) {
					if (records.length >= options.limit) break;
					if (!line) continue;
					try {
						const record = JSON.parse(line) as Record<string, unknown>;
						if (options.threadId === undefined || record.thread === options.threadId)
							records.push(record);
					} catch {}
				}
				return records.reverse();
			}),
		),
	);

export const makeExecutionEnvironment = (deps: {
	readonly store: HostStoreWorkerService;
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly inference: HostInference;
	readonly discoverHarnesses: () => readonly DiscoveredHarness[];
}): Effect.Effect<ExecutionEnvironmentService, HostStoreError, Scope.Scope> =>
	Effect.gen(function* () {
		const settings = ((yield* deps.store.getKv("host:settings")) ?? {}) as Record<string, unknown>;
		const dockerEndpoint = settings["container.docker.endpoint"];
		const applePath = settings["container.apple.path"];
		const whichPath = process.env.PATH ? { PATH: process.env.PATH } : undefined;
		const engines = [
			new CliContainerEngine(
				"docker",
				Bun.which("docker", whichPath) ?? "docker",
				typeof dockerEndpoint === "string" ? { DOCKER_HOST: dockerEndpoint } : {},
			),
			new CliContainerEngine(
				"apple",
				typeof applePath === "string"
					? applePath
					: (Bun.which("container", whichPath) ?? "container"),
			),
		];
		const containers = new ContainerController(
			deps.store,
			{ hostId: deps.identity.hostId, keyPem: deps.identity.ed25519PublicKeyPem },
			[...engines, new FlyContainerEngine(deps.store, deps.identity, deps.layout.home)],
		);
		const sandboxes = new SandboxController(deps.store, containers, deps.identity);
		const fleet = makeFleet(deps);
		const scope = yield* Effect.scope;
		const guests = yield* makeGuestParent({ ...deps, fleet, containers, scope });
		const syncGuest = (row: ContainerRow) =>
			Effect.gen(function* () {
				const engine = yield* containers.engine(row.engine);
				const journal = containerJournal(row);
				const name = guestName(row);
				if (journal.kind === "sandbox" && journal.spec.command?.[0] !== "hudson") return;
				yield* fleet.registerGuest(
					name,
					journal.kind === "sandbox" ? "sandbox" : "container",
					yield* engine.attach(row.container_host_id, row.engine_object_id, ["hudson", "proxy"]),
				);
				if (row.observed_state !== "running") {
					if (row.observed_state === "destroyed") yield* guests.release(row).pipe(Effect.ignore);
					else yield* guests.dropLink(row.container_host_id);
					yield* fleet.setState(name, row.observed_state === "destroyed" ? "removed" : "stopped");
					return;
				}
				const host = yield* fleet
					.identify(name, guests.admit(row))
					.pipe(Effect.retry({ times: 60, schedule: Schedule.spaced(500) }));
				yield* guests.attach(row, host);
			}).pipe(Effect.ignore);
		yield* containers.reconcileAll().pipe(
			Effect.andThen(containers.list()),
			Effect.flatMap((rows) => Effect.forEach(rows, syncGuest, { discard: true })),
			Effect.ignore,
			Effect.forkScoped,
		);
		yield* Effect.gen(function* () {
			const current = ((yield* deps.store.getKv("host:settings")) ?? {}) as Record<string, unknown>;
			const minutes = current["sandbox.idlePauseMin"];
			yield* sandboxes.pauseIdle(
				(typeof minutes === "number" && minutes >= 0 ? minutes : 30) * 60_000,
			);
		}).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(5_000)), Effect.forkScoped);
		yield* guests.renew.pipe(
			Effect.ignore,
			Effect.repeat(Schedule.spaced(30_000)),
			Effect.delay(30_000),
			Effect.forkScoped,
		);
		return {
			modes: ["local", "ssh", "container", "sandbox"],
			containers,
			sandboxes,
			fleet,
			guests,
			syncGuest: (row) => syncGuest(row).pipe(Effect.forkIn(scope), Effect.asVoid),
			discoverHarnesses: deps.discoverHarnesses,
		};
	});
