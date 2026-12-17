import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { encodeUlidAt } from "@hudson/channels/profiles";
import { canonicalJson } from "@hudson/protocol/canonical";
import { decodeEnvelope, type WireHeader } from "@hudson/protocol/codec";
import {
	base64UrlEncode,
	constantTimeEqual,
	hexEncode,
	hmacSha256,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { RP1_WIRE_LIMITS } from "@hudson/protocol/limits";
import { type RpRunnerMode, rpLimits } from "@hudson/protocol/rp";
import { RingQueue } from "@hudson/shared/ring";
import { assertPrivateDirectorySync, readProcessIdentitySync } from "@hudson/store/fs";
import { makeIsolatedReaderService } from "@hudson/store/reader-child";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	type BrokerGrant,
	type BrokerTicketPrincipal,
	isBrokerTicketPrincipal,
} from "./broker-authority.ts";
import type { DeliveryLedgerService } from "./deliveries.ts";
import { issueToolsTokenTx, revokeToolsTokensForThreadTx } from "./environments.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import { hostErrorFromRunnerFault } from "./runner-fault.ts";
import { verifyRunnerProcessIdentity } from "./runner-identity.ts";
import { flushSocketWrites, type SocketWriteState, writeControlFrame } from "./socket-write.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const RUNNER_RECONNECT_GRACE_MS = 60_000;
const RUNNER_SIGTERM_TO_SIGKILL_MS = 10_000;
const RUNNER_SPAWN_TIMEOUT_MS = 30_000;
const RUNNER_REST_ON_SHUTDOWN_MS = 2_000;
const RUNNER_CRASH_BACKOFF_MS: readonly [number, number, number] = [1_000, 5_000, 30_000];
const RUNNER_CRASH_WINDOW_MS = 600_000;
const RUNNER_CRASH_SUSPEND_THRESHOLD = 3;
const RUNNER_STDERR_TAIL_BYTES = 4_096;

const utf8Encoder = new TextEncoder();

export interface SpawnedProcess {
	readonly pid: number;
	readonly bootId: string;
	readonly processStart: string;
	readonly exited: Promise<number>;
	readonly exitSignal?: () => NodeJS.Signals | number | null;
	readonly stderrTail: () => string;
	readonly kill: (signal: "SIGTERM" | "SIGKILL") => void;
	readonly isAlive: () => boolean;
}

interface ProcessSpawnSpec {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly stdin?: string;
}

export type ProcessSpawner = (
	spec: ProcessSpawnSpec,
) => Effect.Effect<SpawnedProcess, HostStoreError>;

const awaitProcessExit = (proc: SpawnedProcess): Effect.Effect<void> =>
	Effect.callback<void>((resume) => {
		let active = true;
		void proc.exited.then(
			() => {
				if (active) resume(Effect.void);
			},
			() => {
				if (active) resume(Effect.void);
			},
		);
		return Effect.sync(() => {
			active = false;
		});
	});

export function defaultProcessSpawner(
	spec: ProcessSpawnSpec,
): Effect.Effect<SpawnedProcess, HostStoreError> {
	return Effect.try({
		try: () => {
			// invariant(R12/runners): spawn child with narrow clean environment (never inheriting ambient secrets) and retain only last 4 KiB of stderr.
			const proc = Bun.spawn([spec.executable, ...spec.args], {
				...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
				env: { ...spec.env },
				stdin: spec.stdin === undefined ? "ignore" : new Blob([spec.stdin]),
				stdout: "ignore",
				stderr: "pipe",
			});
			const ident = readProcessIdentitySync(proc.pid);
			let stderrBuf = "";
			let alive = true;
			void (async () => {
				try {
					const reader = proc.stderr.getReader();
					const decoder = new TextDecoder();
					while (true) {
						const step = await reader.read();
						if (step.done) break;
						stderrBuf += decoder.decode(step.value, { stream: true });
						if (stderrBuf.length > RUNNER_STDERR_TAIL_BYTES) {
							stderrBuf = stderrBuf.slice(stderrBuf.length - RUNNER_STDERR_TAIL_BYTES);
						}
					}
				} catch {}
			})();
			const exited = proc.exited.then((code) => {
				alive = false;
				return code;
			});
			return {
				pid: proc.pid,
				bootId: ident.bootId,
				processStart: ident.processStart,
				exited,
				stderrTail: () => stderrBuf,
				exitSignal: () => proc.signalCode,
				kill: (signal) => {
					try {
						proc.kill(signal);
					} catch {}
				},
				isAlive: () => alive,
			};
		},
		catch: (error) =>
			new HostStoreError({
				code: "io",
				message: `Failed spawning OS process ${spec.executable}: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			}),
	});
}

interface RunnerRecord {
	readonly runner_instance_id: string;
	readonly thread_id: string;
	readonly mode: "work" | "view" | "maint" | "custody";
	readonly pid: number;
	readonly boot_id: string;
	readonly process_start: string;
	readonly writer_epoch: number;
	readonly placement_epoch: number;
	readonly secret_hash: string;
	readonly state: "spawning" | "connected" | "detached" | "draining" | "exited";
	readonly release_version: string;
	readonly started_ms: number;
	readonly detached_ms: number | null;
	readonly updated_ms: number;
}

interface RunnerLaunchRequest {
	readonly threadId: string;
	readonly mode: Exclude<RpRunnerMode, "unknown">;
	readonly placementEpoch: number;
	readonly writerEpoch?: number;
	readonly releaseVersion?: string;
	readonly directoryPath: string;
	readonly extraArgs?: readonly string[];
	readonly whileHalted?: "read";
}

interface RunnerExitClassification {
	readonly runnerInstanceId: string;
	readonly threadId: string;
	readonly exitCode: number;
	readonly kind: "clean" | "damaged_exit_70" | "oom" | "incompatible" | "crashed";
	readonly suspended: boolean;
	readonly retryAfterMs: number | null;
	readonly reclaimedDeliveries: number;
}

interface RunnerSupervisorOptions {
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly runnerExecutable: string;
	readonly runnerExecutableArgs?: readonly string[];
	readonly inferenceBaseURL?: string;
	readonly resolveRole?: (thread: string, epoch: number) => Effect.Effect<string, HostCallError>;
	readonly runnerSocketPath: string;
	readonly homeDir?: string;
	readonly releaseVersion: string;
	readonly spawner?: ProcessSpawner;
	readonly reconnectGraceMs?: number;
	readonly sigkillDelayMs?: number;
	readonly spawnTimeoutMs?: number;
	readonly verifyProcessIdentity?: (pid: number) => {
		readonly alive: boolean;
		readonly bootId?: string;
		readonly processStart?: string;
	};
	readonly recovery?: {
		readonly damaged: (
			threadId: string,
			reason: string,
			runnerInstanceId: string,
		) => Effect.Effect<void>;
		readonly rested: (threadId: string) => Effect.Effect<void>;
		readonly unload: (threadId: string) => Effect.Effect<boolean>;
	};
}

export interface RunnerSupervisorService {
	readonly spawnRunner: (
		request: RunnerLaunchRequest,
	) => Effect.Effect<
		{ readonly record: RunnerRecord; readonly secret: string },
		HostCallError | HostStoreError
	>;
	readonly ensureRunner: (
		request: RunnerLaunchRequest,
	) => Effect.Effect<
		{ readonly record: RunnerRecord; readonly spawned: boolean; readonly secret?: string },
		HostCallError | HostStoreError
	>;
	readonly authenticateHello: (input: {
		readonly runnerInstanceId: string;
		readonly threadId: string;
		readonly secret: string;
		readonly pid: number;
		readonly bootId: string;
		readonly processStart: string;
		readonly writerEpoch: number;
		readonly placementEpoch: number;
	}) => Effect.Effect<RunnerRecord, HostCallError | HostStoreError>;
	readonly handleRunnerExit: (
		runnerInstanceId: string,
		exitCode: number,
		damageMarker?: { readonly damaged: true; readonly reason: string },
	) => Effect.Effect<RunnerExitClassification, HostStoreError>;
	readonly detachForSwap: () => Effect.Effect<number, HostStoreError>;
	readonly reconcileOnStartup: () => Effect.Effect<
		{
			readonly survivingDetached: number;
			readonly reapedDead: number;
			readonly reclaimedDeliveries: number;
		},
		HostStoreError
	>;
	readonly enforceReconnectDeadlines: () => Effect.Effect<
		{
			readonly terminated: readonly string[];
			readonly killed: readonly string[];
		},
		HostStoreError
	>;
	readonly getActiveRunner: (
		threadId: string,
	) => Effect.Effect<RunnerRecord | undefined, HostStoreError>;
	readonly listRunners: () => Effect.Effect<readonly RunnerRecord[], HostStoreError>;
	readonly fenceThread: (
		thread: string,
		writer: number,
	) => Effect.Effect<void, HostStoreError | HostCallError>;
	readonly stopAllForShutdown: (rest?: "rest") => Effect.Effect<void, HostStoreError>;
	readonly readmitAfterHalt: () => Effect.Effect<void>;
}

export function makeRunnerSupervisor(options: RunnerSupervisorOptions): RunnerSupervisorService {
	const spawner = options.spawner ?? defaultProcessSpawner;
	const verifyIdentity = options.verifyProcessIdentity ?? verifyRunnerProcessIdentity;
	const reconnectGraceMs = options.reconnectGraceMs ?? RUNNER_RECONNECT_GRACE_MS;
	const sigkillDelayMs = options.sigkillDelayMs ?? RUNNER_SIGTERM_TO_SIGKILL_MS;
	const spawnTimeoutMs = options.spawnTimeoutMs ?? RUNNER_SPAWN_TIMEOUT_MS;

	const liveProcesses = new Map<string, SpawnedProcess>();
	const spawnedProcesses = new Set<SpawnedProcess>();
	let shuttingDown = false;
	let daemonStopping = false;
	const detachedAtMonoMs = new Map<string, number>();
	const termSentAtMonoMs = new Map<string, number>();

	const spawnRunner: RunnerSupervisorService["spawnRunner"] = (request) =>
		Effect.gen(function* () {
			const runnerInstanceId = `rnr_${encodeUlidAt(yield* Clock.currentTimeMillis)}`;
			const secret = base64UrlEncode(randomBytes(24));
			const secretHash = hexEncode(sha256(utf8Encoder.encode(secret)));
			const releaseVersion = request.releaseVersion ?? options.releaseVersion;
			let spawnedProc: SpawnedProcess | null = null;
			let committed = false;
			let reservationRolledBack = false;

			return yield* Effect.gen(function* () {
				// invariant(P0-3/M11): reserve the active runner row atomically inside BEGIN IMMEDIATE before spawning any OS process so concurrent callers are serialized by idx_runners_single_active_work.
				const reservation = yield* options.store
					.write(
						(tx, txNowMs) => {
							if (request.mode === "work") {
								const existing = tx.get<RunnerRecord>(
									`SELECT * FROM runners
									 WHERE thread_id = ? AND mode = 'work' AND state IN ('spawning', 'connected', 'detached')`,
									request.threadId,
								);
								if (existing) {
									throw new HostCallError({
										code: "busy",
										message: `Thread ${request.threadId} already has active work runner ${existing.runner_instance_id}`,
									});
								}
							}

							const thread = tx.get<{
								readonly placement_state: string;
								readonly placement_epoch: number;
								readonly writer_epoch: number;
								readonly host_id: string;
								readonly role: string;
								readonly harness: string;
								readonly model_id: string | null;
								readonly project_id: string | null;
								readonly account_id: string | null;
							}>("SELECT * FROM threads WHERE thread_id = ?", request.threadId);
							if (thread && thread.placement_state !== "here" && request.mode === "work") {
								throw new HostCallError({
									code: "stale_owner",
									message: `Thread ${request.threadId} placement is ${thread.placement_state}, not here`,
								});
							}
							if (thread && thread.placement_epoch !== request.placementEpoch) {
								throw new HostCallError({
									code: "stale_owner",
									message: `Placement epoch mismatch for ${request.threadId}: expected ${request.placementEpoch}, stored ${thread.placement_epoch}`,
								});
							}

							const nextWriterEpoch =
								(request.writerEpoch ?? thread?.writer_epoch ?? 0) +
								(request.mode === "work" ? 1 : 0);

							tx.run(
								`INSERT INTO runners(
									runner_instance_id, thread_id, mode, pid, boot_id, process_start,
									writer_epoch, placement_epoch, secret_hash, state, release_version,
									started_ms, detached_ms, updated_ms
								) VALUES(?, ?, ?, 0, '', '', ?, ?, ?, 'spawning', ?, ?, NULL, ?)`,
								runnerInstanceId,
								request.threadId,
								request.mode,
								nextWriterEpoch,
								request.placementEpoch,
								secretHash,
								releaseVersion,
								txNowMs,
								txNowMs,
							);

							const launch = tx.get<{ value_json: string }>(
								"SELECT value_json FROM kv WHERE key=?",
								`runner_launch:${request.threadId}`,
							);
							const assignment = tx.get<{ role: string; active: number; contract_json: string }>(
								"SELECT role,active,contract_json FROM host_mission_assignments WHERE thread_id=? ORDER BY active DESC,rowid DESC LIMIT 1",
								request.threadId,
							);
							const contract = assignment ? JSON.parse(assignment.contract_json) : {};
							const scope = thread?.project_id ?? thread?.account_id;
							const opsBound =
								thread?.role === "ops" &&
								tx.get(
									"SELECT 1 FROM kv WHERE key=? AND json_extract(value_json,'$.ops.threadId')=? AND json_extract(value_json,'$.ops.hostId')=? AND json_extract(value_json,'$.ops.epoch')=?",
									`mission_network:${scope}`,
									request.threadId,
									thread.host_id,
									request.placementEpoch,
								);
							const executiveRole = opsBound
								? "ops"
								: assignment?.active &&
										["mission", "staff", "leaf", "reviewer"].includes(assignment.role)
									? assignment.role
									: undefined;
							const boot: Record<string, unknown> = {
								threadDir: request.directoryPath,
								hostId: thread?.host_id,
								runnerInstanceId,
								placementEpoch: request.placementEpoch,
								writerEpoch: nextWriterEpoch,
								mode: request.mode,
								model: thread?.model_id ?? undefined,
								harness: thread?.harness ?? "native",
								...(launch ? JSON.parse(launch.value_json) : {}),
								...(executiveRole ? { executiveRole } : {}),
								...(assignment
									? {
											remainingDepth:
												assignment.role === "mission" ? 2 : (contract.remainingDepth ?? 0),
											...(contract.standingSeat ? { standingSeat: contract.standingSeat } : {}),
											assignmentWritePaths:
												assignment.active && assignment.role !== "mission"
													? (contract.write_paths ?? [])
													: [],
										}
									: {}),
								...(scope ? { privacyScope: scope } : {}),
								spawnSecret: secret,
								socketPath: options.runnerSocketPath,
								...(options.inferenceBaseURL ? { inferenceBaseURL: options.inferenceBaseURL } : {}),
							};
							if (boot.inferenceBaseURL === undefined && typeof boot.profileId !== "string") {
								const activeProfile = tx.get<{ id: string | null }>(
									`SELECT json_extract(p.value_json,'$.profileId') AS id
									 FROM kv p
									 LEFT JOIN kv s ON s.key = 'inference_profile_settings:' || json_extract(p.value_json,'$.profileId')
									 WHERE p.key >= ? AND p.key < ?
									   AND json_extract(p.value_json,'$.connection') = 'connected'
									   AND json_extract(p.value_json,'$.planUsage') = 'enabled'
									 ORDER BY CASE WHEN json_extract(s.value_json,'$.defaultProfile') = 1 THEN 0 ELSE 1 END, p.updated_ms DESC
									 LIMIT 1`,
									...kvPrefixBounds("inference_profile:"),
								)?.id;
								if (typeof activeProfile === "string") {
									boot.profileId = activeProfile;
									const launchKey = `runner_launch:${request.threadId}`;
									const existingLaunch = launch
										? (JSON.parse(launch.value_json) as Record<string, unknown>)
										: {};
									tx.run(
										"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
										launchKey,
										JSON.stringify({ ...existingLaunch, profileId: activeProfile }),
										txNowMs,
									);
								}
							}
							const borrowed =
								boot.inferenceBaseURL === undefined && typeof boot.profileId === "string"
									? tx.get<{ endpoint: string | null }>(
											"SELECT json_extract(value_json,'$.endpoint') AS endpoint FROM kv WHERE key=?",
											`${INFERENCE_BORROW_PREFIX}${boot.profileId}`,
										)
									: undefined;
							if (typeof borrowed?.endpoint === "string") boot.inferenceBaseURL = borrowed.endpoint;
							if (
								request.mode === "work" &&
								boot.toolsRoute &&
								typeof boot.toolsRoute === "object"
							) {
								const route = boot.toolsRoute as Record<string, unknown>;
								const activeSandbox =
									typeof route.sandboxId === "string"
										? tx.get<{ readonly sandbox_id: string }>(
												`SELECT sandbox_id FROM sandboxes
												 WHERE sandbox_id = ? AND thread_id = ? AND custody = 'tools_only'
												   AND state NOT IN ('released', 'destroyed', 'failed', 'lost')`,
												route.sandboxId,
												request.threadId,
											)
										: undefined;
								if (activeSandbox) {
									const toolsToken = issueToolsTokenTx(tx, txNowMs, {
										threadId: request.threadId,
										sandboxId: activeSandbox.sandbox_id,
									});
									boot.toolsRoute = { ...route, token: toolsToken };
								} else {
									delete boot.toolsRoute;
								}
							}
							return { nextWriterEpoch, startedMs: txNowMs, boot };
						},
						{ priority: "priority" },
					)
					.pipe(
						Effect.catchTag("HostStoreError", (err) =>
							Effect.fail(
								err.cause instanceof HostCallError
									? err.cause
									: /UNIQUE constraint failed/iu.test(err.message)
										? new HostCallError({
												code: "busy",
												message: `Thread ${request.threadId} already has an active work runner`,
											})
										: err,
							),
						),
						Effect.onError((cause) =>
							Cause.hasInterrupts(cause)
								? Effect.void
								: Effect.sync(() => {
										reservationRolledBack = true;
									}),
						),
					);

				const role =
					request.mode === "work" && options.resolveRole
						? yield* options.resolveRole(request.threadId, request.placementEpoch).pipe(
								Effect.catchIf(
									(e) => e.code === "unavailable",
									() => Effect.succeed("quarantined_reader"),
								),
							)
						: "ordinary";

				return yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const proc = yield* restore(
							spawner({
								executable: options.runnerExecutable,
								...(request.mode === "work"
									? {
											stdin: JSON.stringify(
												role === "ordinary"
													? reservation.boot
													: { ...reservation.boot, executiveRole: role },
											),
										}
									: {}),
								args:
									request.mode === "work"
										? [
												...(options.runnerExecutableArgs ?? []),
												"runner",
												"--thread",
												request.threadId,
												...(request.extraArgs ?? []),
											]
										: [
												"--role=runner",
												`--mode=${request.mode}`,
												`--thread=${request.threadId}`,
												`--instance=${runnerInstanceId}`,
												`--placement-epoch=${request.placementEpoch}`,
												`--writer-epoch=${reservation.nextWriterEpoch}`,
												`--socket=${options.runnerSocketPath}`,
												`--dir=${request.directoryPath}`,
												...(request.extraArgs ?? []),
											],
								env: {
									PATH: process.env.PATH ?? "/usr/bin:/bin",
									...(request.mode === "work" ? {} : { HUDSON_RUNNER_SECRET: secret }),
									...(options.homeDir !== undefined ? { HUDSON_HOME: options.homeDir } : {}),
									HUDSON_RUNNER_INSTANCE: runnerInstanceId,
									HUDSON_THREAD_ID: request.threadId,
									HUDSON_RUNNER_SOCKET: options.runnerSocketPath,
								},
							}),
						);
						spawnedProc = proc;
						spawnedProcesses.add(proc);
						void proc.exited.finally(() => spawnedProcesses.delete(proc));
						if (shuttingDown && (daemonStopping || request.whileHalted !== "read")) {
							return yield* Effect.fail(
								new HostCallError({ code: "unavailable", message: "Daemon is shutting down" }),
							);
						}

						const recordOrExpired = yield* restore(
							options.store.write(
								(tx, txNowMs): RunnerRecord | null => {
									const currentRow = tx.get<{ readonly state: string }>(
										"SELECT state FROM runners WHERE runner_instance_id = ?",
										runnerInstanceId,
									);
									if (currentRow?.state !== "spawning") {
										return null;
									}
									tx.run(
										`UPDATE runners
										 SET pid = ?, boot_id = ?, process_start = ?, updated_ms = ?
										 WHERE runner_instance_id = ? AND state = 'spawning'`,
										proc.pid,
										proc.bootId,
										proc.processStart,
										txNowMs,
										runnerInstanceId,
									);
									if (request.mode === "work") {
										tx.run(
											"UPDATE threads SET writer_epoch = ?, updated_ms = ? WHERE thread_id = ? AND placement_epoch = ?",
											reservation.nextWriterEpoch,
											txNowMs,
											request.threadId,
											request.placementEpoch,
										);
									}
									return {
										runner_instance_id: runnerInstanceId,
										thread_id: request.threadId,
										mode: request.mode,
										pid: proc.pid,
										boot_id: proc.bootId,
										process_start: proc.processStart,
										writer_epoch: reservation.nextWriterEpoch,
										placement_epoch: request.placementEpoch,
										secret_hash: secretHash,
										state: "spawning",
										release_version: releaseVersion,
										started_ms: reservation.startedMs,
										detached_ms: null,
										updated_ms: txNowMs,
									};
								},
								{ priority: "priority" },
							),
						);

						if (recordOrExpired === null) {
							return yield* Effect.fail(
								new HostCallError({
									code: "busy",
									message: `Runner reservation ${runnerInstanceId} expired before process PID was recorded`,
								}),
							);
						}
						const record = recordOrExpired;

						liveProcesses.set(runnerInstanceId, proc);
						committed = true;
						// invariant(P0-4/M11): immediately attach proc.exited watcher so an unexpected runner crash transitions out of active state and returns handed deliveries to pending.
						void proc.exited.then(
							(exitCode) => {
								if (!liveProcesses.has(runnerInstanceId)) return;
								void Effect.runPromise(
									handleRunnerExit(runnerInstanceId, exitCode).pipe(Effect.ignore),
								);
							},
							() => {
								if (!liveProcesses.has(runnerInstanceId)) return;
								void Effect.runPromise(handleRunnerExit(runnerInstanceId, 1).pipe(Effect.ignore));
							},
						);
						return { record, secret };
					}),
				);
			}).pipe(
				Effect.onExit(() => {
					if (committed || reservationRolledBack) return Effect.void;
					return Effect.uninterruptible(
						Effect.gen(function* () {
							const proc = spawnedProc;
							liveProcesses.delete(runnerInstanceId);
							if (proc !== null) {
								try {
									proc.kill("SIGKILL");
								} catch {}
								spawnedProcesses.delete(proc);
							}
							const cleaned = yield* options.store
								.write(
									(tx, txNowMs) => {
										const delRes = tx.run(
											"DELETE FROM runners WHERE runner_instance_id = ? AND pid = 0 AND state != 'exited'",
											runnerInstanceId,
										);
										const updRes = tx.run(
											"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ? AND state != 'exited'",
											txNowMs,
											runnerInstanceId,
										);
										const changed = delRes.changes > 0 || updRes.changes > 0;
										if (request.mode === "work" && changed) {
											revokeToolsTokensForThreadTx(tx, request.threadId);
										}
										return changed;
									},
									{ priority: "priority" },
								)
								.pipe(Effect.orElseSucceed(() => false));
							if (cleaned) {
								yield* options.deliveries
									.reclaimHandedForRunner(runnerInstanceId)
									.pipe(Effect.ignore);
							}
						}),
					);
				}),
			);
		});

	const authenticateHello: RunnerSupervisorService["authenticateHello"] = (input) =>
		Effect.gen(function* () {
			const providedHash = hexEncode(sha256(utf8Encoder.encode(input.secret)));
			const updated = yield* options.store
				.write((tx, nowMs) => {
					const stored = tx.get<RunnerRecord>(
						"SELECT * FROM runners WHERE runner_instance_id = ?",
						input.runnerInstanceId,
					);
					if (!stored || stored.state === "exited") {
						throw new HostCallError({
							code: "not_authorised",
							message: `Unknown or exited runner instance ${input.runnerInstanceId}`,
						});
					}
					// invariant(M11/runners): constant-time comparison of spawn secret hash and strict PID + bootId + processStart + epoch fencing.
					if (
						!constantTimeEqual(
							utf8Encoder.encode(providedHash),
							utf8Encoder.encode(stored.secret_hash),
						)
					) {
						throw new HostCallError({
							code: "not_authorised",
							message: `Invalid runner spawn secret for ${input.runnerInstanceId}`,
						});
					}
					if (
						stored.thread_id !== input.threadId ||
						stored.pid !== input.pid ||
						stored.boot_id !== input.bootId ||
						stored.process_start !== input.processStart ||
						stored.placement_epoch !== input.placementEpoch ||
						stored.writer_epoch !== input.writerEpoch
					) {
						throw new HostCallError({
							code: "fenced",
							message: `Runner hello identity or epoch mismatch for ${input.runnerInstanceId}`,
						});
					}
					const res = tx.run(
						`UPDATE runners SET state = 'connected', detached_ms = NULL, updated_ms = ?
						 WHERE runner_instance_id = ? AND state != 'exited'`,
						nowMs,
						input.runnerInstanceId,
					);
					if (res.changes !== 1) {
						throw new HostCallError({
							code: "not_authorised",
							message: `Runner instance ${input.runnerInstanceId} exited before hello completion`,
						});
					}
					tx.run(
						"UPDATE kv SET value_json=json_remove(value_json,'$.initialize'),revision=revision+1,updated_ms=? WHERE key=?",
						nowMs,
						`runner_launch:${stored.thread_id}`,
					);
					return {
						...stored,
						state: "connected" as const,
						detached_ms: null,
						updated_ms: nowMs,
					};
				})
				.pipe(
					Effect.catchTag("HostStoreError", (err) =>
						Effect.fail(err.cause instanceof HostCallError ? err.cause : err),
					),
				);

			detachedAtMonoMs.delete(input.runnerInstanceId);
			termSentAtMonoMs.delete(input.runnerInstanceId);
			return updated;
		});

	const verifiedDamage = (threadId: string) =>
		Effect.gen(function* () {
			const thread = yield* options.store.read((tx) =>
				tx.get<{ readonly directory_path: string }>(
					"SELECT directory_path FROM threads WHERE thread_id = ?",
					threadId,
				),
			);
			if (!thread) return undefined;
			const check = yield* makeIsolatedReaderService()
				.quickCheck({ databasePath: join(thread.directory_path, "thread.sqlite") })
				.pipe(Effect.option);
			return check._tag === "Some" && check.value.kind === "damaged"
				? { damaged: true as const, reason: check.value.code }
				: undefined;
		});

	const handleRunnerExit: RunnerSupervisorService["handleRunnerExit"] = (
		runnerInstanceId,
		exitCode,
		damage,
	) =>
		Effect.gen(function* () {
			let damageMarker = damage;
			liveProcesses.delete(runnerInstanceId);
			detachedAtMonoMs.delete(runnerInstanceId);
			termSentAtMonoMs.delete(runnerInstanceId);

			const runner = yield* options.store.read((tx) =>
				tx.get<RunnerRecord>(
					"SELECT * FROM runners WHERE runner_instance_id = ?",
					runnerInstanceId,
				),
			);
			let threadId = runner?.thread_id ?? "";
			const alreadyExited = runner?.state === "exited";
			const reclaimed = yield* options.deliveries.reclaimHandedForRunner(runnerInstanceId);
			if (
				exitCode === processExitCodes.storageFailure &&
				damageMarker === undefined &&
				threadId &&
				!alreadyExited
			)
				damageMarker = yield* verifiedDamage(threadId);

			let kind: RunnerExitClassification["kind"] = "crashed";
			if (exitCode === processExitCodes.clean) {
				kind = "clean";
			} else if (exitCode === processExitCodes.storageFailure && damageMarker?.damaged) {
				kind = "damaged_exit_70";
			} else if (exitCode === 137) {
				kind = "oom";
			} else if (exitCode === processExitCodes.incompatible) {
				kind = "incompatible";
			}

			if (alreadyExited) {
				return {
					runnerInstanceId,
					threadId,
					exitCode,
					kind,
					suspended: false,
					retryAfterMs: null,
					reclaimedDeliveries: reclaimed,
				};
			}

			let suspended = false;
			let retryAfterMs: number | null = null;

			const transitioned = yield* options.store.write((tx, nowMs) => {
				const res = tx.run(
					"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ? AND state != 'exited'",
					nowMs,
					runnerInstanceId,
				);
				if (res.changes === 0) return false;
				const runnerRow = tx.get<Pick<RunnerRecord, "thread_id" | "mode">>(
					"SELECT thread_id, mode FROM runners WHERE runner_instance_id = ?",
					runnerInstanceId,
				);
				const txThreadId = runnerRow?.thread_id ?? threadId;
				if (!txThreadId) return true;
				threadId = txThreadId;
				if (runnerRow?.mode === "work") {
					revokeToolsTokensForThreadTx(tx, txThreadId);
				}

				if (kind === "clean") {
					tx.run(
						"UPDATE threads SET crash_count = 0, crash_window_start_ms = NULL, retry_after_ms = NULL, updated_ms = ? WHERE thread_id = ?",
						nowMs,
						txThreadId,
					);
					return true;
				}

				if (kind === "damaged_exit_70" || kind === "incompatible") {
					suspended = true;
					tx.run(
						`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
						 VALUES('thread', ?, ?, ?, 1, ?, ?)
						 ON CONFLICT(scope, target, reason) DO UPDATE SET
						   detail_json = excluded.detail_json,
						   revision = suspensions.revision + 1,
						   updated_ms = excluded.updated_ms`,
						txThreadId,
						kind === "damaged_exit_70" ? "damaged" : "incompatible",
						canonicalJson({ exitCode, reason: damageMarker?.reason ?? kind }),
						nowMs,
						nowMs,
					);
					return true;
				}

				const threadRow = tx.get<{
					readonly crash_count: number;
					readonly crash_window_start_ms: number | null;
				}>(
					"SELECT crash_count, crash_window_start_ms FROM threads WHERE thread_id = ?",
					txThreadId,
				);
				const prevStart = threadRow?.crash_window_start_ms ?? null;
				const inWindow = prevStart !== null && nowMs - prevStart <= RUNNER_CRASH_WINDOW_MS;
				const nextCount = inWindow ? (threadRow?.crash_count ?? 0) + 1 : 1;
				const windowStart = inWindow ? prevStart : nowMs;

				if (nextCount >= RUNNER_CRASH_SUSPEND_THRESHOLD) {
					suspended = true;
					tx.run(
						`UPDATE threads SET crash_count = ?, crash_window_start_ms = ?, retry_after_ms = NULL, updated_ms = ?
						 WHERE thread_id = ?`,
						nextCount,
						windowStart,
						nowMs,
						txThreadId,
					);
					tx.run(
						`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
						 VALUES('thread', ?, 'crash_loop', ?, 1, ?, ?)
						 ON CONFLICT(scope, target, reason) DO UPDATE SET
						   detail_json = excluded.detail_json,
						   revision = suspensions.revision + 1,
						   updated_ms = excluded.updated_ms`,
						txThreadId,
						canonicalJson({ crashCount: nextCount, exitCode, kind }),
						nowMs,
						nowMs,
					);
				} else {
					const backoffIdx = Math.min(nextCount - 1, RUNNER_CRASH_BACKOFF_MS.length - 1);
					const delay = RUNNER_CRASH_BACKOFF_MS[backoffIdx] ?? 30_000;
					retryAfterMs = nowMs + delay;
					tx.run(
						`UPDATE threads SET crash_count = ?, crash_window_start_ms = ?, retry_after_ms = ?, updated_ms = ?
						 WHERE thread_id = ?`,
						nextCount,
						windowStart,
						retryAfterMs,
						nowMs,
						txThreadId,
					);
				}
				return true;
			});
			if (!transitioned) {
				return {
					runnerInstanceId,
					threadId,
					exitCode,
					kind,
					suspended: false,
					retryAfterMs: null,
					reclaimedDeliveries: reclaimed,
				};
			}
			if (options.recovery && threadId && kind === "damaged_exit_70")
				yield* Effect.forkDetach(
					options.recovery.damaged(threadId, damageMarker?.reason ?? kind, runnerInstanceId),
				);
			if (options.recovery && threadId && kind === "clean")
				yield* Effect.forkDetach(options.recovery.rested(threadId));

			return {
				runnerInstanceId,
				threadId,
				exitCode,
				kind,
				suspended,
				retryAfterMs,
				reclaimedDeliveries: reclaimed,
			};
		});

	const detachForSwap: RunnerSupervisorService["detachForSwap"] = () =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const monoMs = Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
			// invariant(UJ-21/swap): live daemon swap detaches runner links WITHOUT killing OS runner processes so active work survives daemon replacement.
			const detachedCount = yield* options.store.write((tx, nowMs) => {
				const rows = tx.all<{ readonly runner_instance_id: string }>(
					"SELECT runner_instance_id FROM runners WHERE state IN ('spawning', 'connected')",
				);
				for (const r of rows) {
					detachedAtMonoMs.set(r.runner_instance_id, monoMs);
				}
				const res = tx.run(
					`UPDATE runners SET state = 'detached', detached_ms = ?, updated_ms = ?
					 WHERE state IN ('spawning', 'connected')`,
					nowMs,
					nowMs,
				);
				return res.changes;
			});
			liveProcesses.clear();
			return detachedCount;
		});

	const reconcileOnStartup: RunnerSupervisorService["reconcileOnStartup"] = () =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const monoMs = Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
			const rows = yield* options.store.read((tx) =>
				tx.all<RunnerRecord>(
					"SELECT * FROM runners WHERE state IN ('spawning', 'connected', 'detached') ORDER BY runner_instance_id ASC",
				),
			);

			let survivingDetached = 0;
			let reapedDead = 0;
			let reclaimedDeliveries = 0;

			for (const row of rows) {
				const observed = row.pid > 0 ? verifyIdentity(row.pid) : { alive: false };
				const sameProcess =
					row.pid > 0 &&
					observed.alive &&
					observed.bootId === row.boot_id &&
					observed.processStart === row.process_start;

				reclaimedDeliveries += yield* options.deliveries.reclaimHandedForRunner(
					row.runner_instance_id,
				);
				if (sameProcess) {
					survivingDetached += 1;
					detachedAtMonoMs.set(row.runner_instance_id, monoMs);
					yield* options.store.write((tx, nowMs) => {
						tx.run(
							`UPDATE runners SET state = 'detached', detached_ms = COALESCE(detached_ms, ?), updated_ms = ?
							 WHERE runner_instance_id = ?`,
							nowMs,
							nowMs,
							row.runner_instance_id,
						);
					});
				} else {
					reapedDead += 1;
					yield* options.store.write((tx, nowMs) => {
						tx.run(
							"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ?",
							nowMs,
							row.runner_instance_id,
						);
						if (row.mode === "work") {
							revokeToolsTokensForThreadTx(tx, row.thread_id);
						}
					});
				}
			}

			reclaimedDeliveries += yield* options.deliveries.reclaimOrphanedHanded();

			return { survivingDetached, reapedDead, reclaimedDeliveries };
		});

	const enforceReconnectDeadlines: RunnerSupervisorService["enforceReconnectDeadlines"] = () =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();
			const monoMs = Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
			const terminated: string[] = [];
			const killed: string[] = [];

			const activeRows = yield* options.store.read((tx) =>
				tx.all<RunnerRecord>(
					"SELECT * FROM runners WHERE state IN ('spawning', 'connected', 'detached')",
				),
			);

			for (const row of activeRows) {
				if (row.pid <= 0) {
					// invariant(P2-4/M11): sweep stuck spawning runners whose PID was never recorded after spawnTimeoutMs (via injected Clock) so threads never stay busy until restart.
					const stuckSinceMs = Math.max(row.started_ms, row.updated_ms);
					if (row.state !== "spawning" || nowMs - stuckSinceMs >= spawnTimeoutMs) {
						liveProcesses.delete(row.runner_instance_id);
						detachedAtMonoMs.delete(row.runner_instance_id);
						termSentAtMonoMs.delete(row.runner_instance_id);
						yield* options.deliveries.reclaimHandedForRunner(row.runner_instance_id);
						yield* options.store.write((tx, writeNowMs) => {
							tx.run(
								"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ? AND pid <= 0",
								writeNowMs,
								row.runner_instance_id,
							);
							if (row.mode === "work") {
								revokeToolsTokensForThreadTx(tx, row.thread_id);
							}
						});
						killed.push(row.runner_instance_id);
					}
					continue;
				}

				// invariant(M11/reconciliation): re-prove {pid, bootId, processStart} on spawning, connected, and detached runners so dead processes always release their handed deliveries and reused PIDs are never signaled.
				const observed = verifyIdentity(row.pid);
				const sameProcess =
					observed.alive &&
					observed.bootId === row.boot_id &&
					observed.processStart === row.process_start;

				if (!sameProcess) {
					liveProcesses.delete(row.runner_instance_id);
					detachedAtMonoMs.delete(row.runner_instance_id);
					termSentAtMonoMs.delete(row.runner_instance_id);
					yield* options.deliveries.reclaimHandedForRunner(row.runner_instance_id);
					yield* options.store.write((tx, nowMs) => {
						tx.run(
							"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ?",
							nowMs,
							row.runner_instance_id,
						);
						if (row.mode === "work") {
							revokeToolsTokensForThreadTx(tx, row.thread_id);
						}
					});
					continue;
				}

				if (row.state !== "detached") {
					continue;
				}

				const startedDetach = detachedAtMonoMs.get(row.runner_instance_id) ?? monoMs;
				if (!detachedAtMonoMs.has(row.runner_instance_id)) {
					detachedAtMonoMs.set(row.runner_instance_id, startedDetach);
				}
				const elapsed = monoMs - startedDetach;
				if (elapsed < reconnectGraceMs) continue;

				const termAt = termSentAtMonoMs.get(row.runner_instance_id);
				const proc = liveProcesses.get(row.runner_instance_id);
				if (termAt === undefined) {
					termSentAtMonoMs.set(row.runner_instance_id, monoMs);
					if (proc) {
						proc.kill("SIGTERM");
					} else {
						try {
							process.kill(row.pid, "SIGTERM");
						} catch {}
					}
					terminated.push(row.runner_instance_id);
				} else if (monoMs - termAt >= sigkillDelayMs) {
					if (proc) {
						proc.kill("SIGKILL");
					} else {
						try {
							process.kill(row.pid, "SIGKILL");
						} catch {}
					}
					killed.push(row.runner_instance_id);
					liveProcesses.delete(row.runner_instance_id);
					detachedAtMonoMs.delete(row.runner_instance_id);
					termSentAtMonoMs.delete(row.runner_instance_id);
					yield* options.deliveries.reclaimHandedForRunner(row.runner_instance_id);
					yield* options.store.write((tx, nowMs) => {
						tx.run(
							"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ?",
							nowMs,
							row.runner_instance_id,
						);
						if (row.mode === "work") {
							revokeToolsTokensForThreadTx(tx, row.thread_id);
						}
					});
				}
			}

			yield* options.deliveries.reclaimOrphanedHanded();

			return { terminated, killed };
		});

	const getActiveRunner: RunnerSupervisorService["getActiveRunner"] = (threadId) =>
		options.store.read((tx) =>
			tx.get<RunnerRecord>(
				`SELECT * FROM runners
				 WHERE thread_id = ? AND state IN ('spawning', 'connected', 'detached')
				 ORDER BY started_ms DESC LIMIT 1`,
				threadId,
			),
		);

	const ensureRunner: RunnerSupervisorService["ensureRunner"] = (request) =>
		Effect.gen(function* () {
			const existing = yield* getActiveRunner(request.threadId);
			if (existing !== undefined && existing.mode === request.mode) {
				return { record: existing, spawned: false };
			}
			const spawnedExit = yield* Effect.exit(spawnRunner(request));
			if (spawnedExit._tag === "Success") {
				return {
					record: spawnedExit.value.record,
					spawned: true,
					secret: spawnedExit.value.secret,
				};
			}
			const raced = yield* getActiveRunner(request.threadId);
			if (raced !== undefined && raced.mode === request.mode) {
				return { record: raced, spawned: false };
			}
			return yield* Effect.failCause(spawnedExit.cause);
		});

	const listRunners: RunnerSupervisorService["listRunners"] = () =>
		options.store.read((tx) =>
			tx.all<RunnerRecord>("SELECT * FROM runners ORDER BY started_ms DESC"),
		);

	const fenceThread: RunnerSupervisorService["fenceThread"] = (thread, writer) =>
		Effect.gen(function* () {
			yield* options.store.write((tx) => {
				const active = tx.get<{ readonly writer_epoch: number }>(
					`SELECT writer_epoch FROM runners
					 WHERE thread_id = ? AND mode = 'work' AND state IN ('spawning', 'connected', 'detached')
					 ORDER BY started_ms DESC LIMIT 1`,
					thread,
				);
				if (!active || active.writer_epoch <= writer) {
					revokeToolsTokensForThreadTx(tx, thread);
				}
			});
			const end = (yield* Clock.currentTimeMillis) + 5000;
			while ((yield* Clock.currentTimeMillis) < end) {
				const row = yield* getActiveRunner(thread);
				if (!row || row.writer_epoch > writer) return;
				const proc = liveProcesses.get(row.runner_instance_id);
				if (proc) {
					proc.kill("SIGKILL");
					yield* Effect.promise(() => proc.exited);
				} else if (row.pid > 0) {
					const id = verifyIdentity(row.pid);
					if (id.alive && id.bootId === row.boot_id && id.processStart === row.process_start) {
						let killed = true;
						try {
							process.kill(row.pid, "SIGKILL");
						} catch (error) {
							if (error instanceof Error && "code" in error && error.code === "ESRCH") {
								killed = false;
							} else {
								throw error;
							}
						}
						if (!killed) {
							yield* handleRunnerExit(row.runner_instance_id, 1);
							continue;
						}
					} else {
						yield* handleRunnerExit(row.runner_instance_id, 1);
						continue;
					}
				}
				yield* Effect.sleep(20);
			}
			return yield* new HostCallError({
				code: "busy",
				message: "The previous runner still holds the seat.",
			});
		});
	const stopAllForShutdown: RunnerSupervisorService["stopAllForShutdown"] = (rest) =>
		Effect.gen(function* () {
			shuttingDown = true;
			if (rest) daemonStopping = true;
			const recovery = options.recovery;
			const live = [...liveProcesses.entries()];
			if (rest && recovery && live.length > 0) {
				const working = yield* options.store.read((tx) =>
					tx.all<{ readonly runner_instance_id: string; readonly thread_id: string }>(
						"SELECT runner_instance_id, thread_id FROM runners WHERE mode = 'work' AND state = 'connected'",
					),
				);
				yield* Effect.forEach(
					working,
					(row) => {
						const proc = liveProcesses.get(row.runner_instance_id);
						if (!proc) return Effect.void;
						return recovery.unload(row.thread_id).pipe(
							Effect.flatMap((accepted) => (accepted ? awaitProcessExit(proc) : Effect.void)),
							Effect.asVoid,
						);
					},
					{ concurrency: "unbounded", discard: true },
				).pipe(Effect.timeout(RUNNER_REST_ON_SHUTDOWN_MS), Effect.ignore);
			}
			const allLive = new Map<string, SpawnedProcess>([...live, ...liveProcesses.entries()]);
			for (const [id, proc] of allLive) {
				if (proc.isAlive()) proc.kill("SIGTERM");
				yield* options.deliveries.reclaimHandedForRunner(id);
				yield* options.store.write((tx, nowMs) => {
					const runnerRow = tx.get<{ readonly mode: string; readonly thread_id: string }>(
						"SELECT mode, thread_id FROM runners WHERE runner_instance_id = ?",
						id,
					);
					tx.run(
						"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ?",
						nowMs,
						id,
					);
					if (runnerRow?.mode === "work") {
						revokeToolsTokensForThreadTx(tx, runnerRow.thread_id);
					}
				});
			}
			const remaining = new Set<SpawnedProcess>([
				...[...allLive.values()].filter((proc) => proc.isAlive()),
				...[...spawnedProcesses].filter((proc) => proc.isAlive()),
			]);
			for (const proc of remaining) {
				proc.kill("SIGTERM");
			}
			if (remaining.size > 0) {
				yield* Effect.forEach([...remaining], awaitProcessExit, {
					concurrency: "unbounded",
					discard: true,
				}).pipe(Effect.timeout(1_000), Effect.ignore);
				for (const proc of remaining) {
					if (proc.isAlive()) proc.kill("SIGKILL");
				}
				const stubborn = [...remaining].filter((proc) => proc.isAlive());
				if (stubborn.length > 0) {
					yield* Effect.forEach(stubborn, awaitProcessExit, {
						concurrency: "unbounded",
						discard: true,
					}).pipe(Effect.timeout(1_000), Effect.ignore);
				}
			}
			liveProcesses.clear();
		});

	return {
		spawnRunner,
		ensureRunner,
		authenticateHello,
		handleRunnerExit,
		detachForSwap,
		reconcileOnStartup,
		enforceReconnectDeadlines,
		getActiveRunner,
		listRunners,
		fenceThread,
		stopAllForShutdown,
		readmitAfterHalt: () =>
			Effect.sync(() => {
				if (!daemonStopping) shuttingDown = false;
			}),
	};
}

export const INFERENCE_BORROW_PREFIX = "inference_borrow:";

interface BrokerTicketPayload {
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch: number;
	readonly brokerEpoch: number;
	readonly nonce: string;
	readonly principal: BrokerTicketPrincipal;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
}

interface BrokerTicketVerificationContext {
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch?: number;
	readonly brokerEpoch?: number;
}

export const RunnerWake = Schema.Struct({
	active: Schema.Boolean,
	at: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
interface HostBrokerSupervisorOptions {
	readonly brokerArgs?: readonly string[];
	readonly authorize?: (
		thread: string,
		runner: string,
		epoch: number,
	) => Effect.Effect<BrokerGrant, HostCallError>;
	readonly brokerExecutable: string;
	readonly brokerSocketPath: string;
	readonly homeDir: string;
	readonly spawner?: ProcessSpawner;
	readonly ticketTtlMs?: number;
	readonly ticketKey?: Uint8Array<ArrayBuffer>;
	readonly brokerEpoch?: number;
}

export interface HostBrokerSupervisorService {
	readonly authorizeRunner: (
		thread: string,
		runner: string,
		epoch: number,
	) => Effect.Effect<boolean>;
	readonly invalidateThread: (thread: string, writer: number) => Effect.Effect<void>;
	readonly ticketKey: Uint8Array<ArrayBuffer>;
	readonly brokerEpoch: number;
	readonly ensureRunning: () => Effect.Effect<
		{ readonly pid: number; readonly socketPath: string },
		HostStoreError
	>;
	readonly issueTicket: (input: {
		readonly threadId: string;
		readonly runnerInstanceId: string;
		readonly placementEpoch: number;
		readonly principal?: BrokerTicketPrincipal;
	}) => Effect.Effect<
		{ readonly ticket: string; readonly payload: BrokerTicketPayload },
		HostStoreError | HostCallError
	>;
	readonly verifyTicket: (
		ticket: string,
		expected?: BrokerTicketVerificationContext,
	) => Effect.Effect<BrokerTicketPayload | null>;
	readonly beginCall: (callId: string) => void;
	readonly endCall: (callId: string) => void;
	readonly outstandingCalls: () => number;
	readonly isRunning: () => boolean;
	readonly stopIfIdle: () => Effect.Effect<boolean>;
	readonly stop: () => Effect.Effect<void>;
}

function signHostBrokerTicketMac(
	key: Uint8Array,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch: number | undefined,
	expiresAt: number,
	nonce: string,
	principal: BrokerTicketPrincipal,
): string {
	// invariant(BP-1/broker-ticket): match @hudson/broker transport.ts signBrokerTicketMac canonical input byte-for-byte
	const payload = utf8Encoder.encode(
		`hudson/bp1/ticket/v1:${brokerEpoch}:${threadId}:${runnerInstanceId}:${placementEpoch ?? 0}:${expiresAt}:${nonce}:${principal}`,
	);
	return hexEncode(hmacSha256(key, payload));
}

export function formatHostBrokerSessionTicket(input: {
	readonly key: Uint8Array;
	readonly brokerEpoch: number;
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch?: number;
	readonly expiresAt: number;
	readonly nonce: string;
	readonly principal: BrokerTicketPrincipal;
}): string {
	const mac = signHostBrokerTicketMac(
		input.key,
		input.brokerEpoch,
		input.threadId,
		input.runnerInstanceId,
		input.placementEpoch,
		input.expiresAt,
		input.nonce,
		input.principal,
	);
	return `v1.${input.expiresAt}.${input.nonce}.${input.principal}.${mac}`;
}

function parseAndVerifyHostBrokerTicket(input: {
	readonly key: Uint8Array;
	readonly ticket: string;
	readonly brokerEpoch: number;
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch?: number;
	readonly nowMs: number;
}):
	| {
			readonly valid: true;
			readonly principal: BrokerTicketPrincipal;
			readonly expiresAt: number;
			readonly nonce: string;
	  }
	| {
			readonly valid: false;
			readonly reason: "malformed" | "expired" | "bad_signature";
	  } {
	const parts = input.ticket.split(".");
	if (parts.length !== 5) return { valid: false, reason: "malformed" };
	const [version, expiresAtStr, nonce, principalStr, providedMac] = parts;
	if (
		version !== "v1" ||
		!expiresAtStr ||
		!/^\d+$/u.test(expiresAtStr) ||
		!nonce ||
		!/^[0-9a-f]{16,128}$/iu.test(nonce) ||
		!principalStr ||
		!isBrokerTicketPrincipal(principalStr) ||
		!providedMac ||
		!/^[0-9a-f]{64}$/iu.test(providedMac)
	) {
		return { valid: false, reason: "malformed" };
	}
	const expiresAt = Number(expiresAtStr);
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
		return { valid: false, reason: "malformed" };
	}
	const expectedMac = signHostBrokerTicketMac(
		input.key,
		input.brokerEpoch,
		input.threadId,
		input.runnerInstanceId,
		input.placementEpoch,
		expiresAt,
		nonce,
		principalStr,
	);
	// invariant(BP-1/broker-ticket): constant-time HMAC verification against broker session ticket MAC
	if (!constantTimeEqual(utf8Encoder.encode(expectedMac), utf8Encoder.encode(providedMac))) {
		return { valid: false, reason: "bad_signature" };
	}
	if (input.nowMs > expiresAt) {
		return { valid: false, reason: "expired" };
	}
	return { valid: true, principal: principalStr, expiresAt, nonce };
}

export function makeHostBrokerSupervisor(
	options: HostBrokerSupervisorOptions,
): HostBrokerSupervisorService {
	const spawner = options.spawner ?? defaultProcessSpawner;
	const ticketTtlMs = options.ticketTtlMs ?? 300_000;
	const ticketKey: Uint8Array<ArrayBuffer> =
		options.ticketKey !== undefined
			? (() => {
					const copy = new Uint8Array(new ArrayBuffer(options.ticketKey.byteLength));
					copy.set(options.ticketKey);
					return copy;
				})()
			: randomBytes(32);
	const brokerEpoch = options.brokerEpoch ?? 1;
	const inFlightCalls = new Set<string>();
	const fences = new Map<string, number>();
	const issuedByNonce = new Map<string, BrokerTicketPayload & { writer: number }>();
	let brokerProc: SpawnedProcess | undefined;

	const pruneExpiredIssued = (nowMs: number): void => {
		if (issuedByNonce.size <= 256) return;
		for (const [nonce, payload] of issuedByNonce.entries()) {
			if (payload.expiresAtMs < nowMs) {
				issuedByNonce.delete(nonce);
			}
		}
	};

	const startup = Semaphore.makeUnsafe(1);
	const ensureRunning: HostBrokerSupervisorService["ensureRunning"] = () =>
		startup.withPermit(
			Effect.gen(function* () {
				if (brokerProc?.isAlive()) {
					return { pid: brokerProc.pid, socketPath: options.brokerSocketPath };
				}
				brokerProc = yield* spawner({
					executable: options.brokerExecutable,
					args: [
						...(options.brokerArgs ?? []),
						"--role=broker",
						`--socket=${options.brokerSocketPath}`,
						`--home=${options.homeDir}`,
					],
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						HUDSON_BROKER_SOCKET: options.brokerSocketPath,
						HUDSON_BROKER_TICKET_KEY: hexEncode(ticketKey),
						HUDSON_BROKER_EPOCH: String(brokerEpoch),
						HUDSON_HOME: options.homeDir,
						...(process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS
							? { HUDSON_BROKER_HEALTH_INTERVAL_MS: process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS }
							: {}),
						...(process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS
							? { HUDSON_BROKER_PROBE_TIMEOUT_MS: process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS }
							: {}),
						...(process.env.HUDSON_BROKER_SYNC_RETRY_MS
							? { HUDSON_BROKER_SYNC_RETRY_MS: process.env.HUDSON_BROKER_SYNC_RETRY_MS }
							: {}),
						...(process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS
							? { HUDSON_BROKER_CONNECT_TIMEOUT_MS: process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS }
							: {}),
						...(process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS
							? {
									HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS:
										process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS,
								}
							: {}),
					},
				});
				return { pid: brokerProc.pid, socketPath: options.brokerSocketPath };
			}),
		);

	const issueTicket: HostBrokerSupervisorService["issueTicket"] = (input) =>
		Effect.gen(function* () {
			yield* ensureRunning();
			const { writer, principal } = options.authorize
				? yield* options.authorize(input.threadId, input.runnerInstanceId, input.placementEpoch)
				: { writer: 0, principal: input.principal ?? "runner" };
			const nowMs = yield* Clock.currentTimeMillis;
			if (writer <= (fences.get(input.threadId) ?? -1))
				return yield* new HostCallError({
					code: "forbidden",
					message: "Principal changed during ticket issuance.",
				});
			pruneExpiredIssued(nowMs);
			const nonce = hexEncode(randomBytes(16));
			const expiresAtMs = nowMs + ticketTtlMs;
			const payload: BrokerTicketPayload = {
				threadId: input.threadId,
				runnerInstanceId: input.runnerInstanceId,
				placementEpoch: input.placementEpoch,
				brokerEpoch,
				nonce,
				principal,
				issuedAtMs: nowMs,
				expiresAtMs,
			};
			const ticket = formatHostBrokerSessionTicket({
				key: ticketKey,
				brokerEpoch,
				threadId: input.threadId,
				runnerInstanceId: input.runnerInstanceId,
				placementEpoch: input.placementEpoch,
				expiresAt: expiresAtMs,
				nonce,
				principal,
			});
			issuedByNonce.set(nonce, { ...payload, writer });
			return { ticket, payload };
		});

	const verifyTicket: HostBrokerSupervisorService["verifyTicket"] = (ticket, expected) =>
		Effect.gen(function* () {
			const parts = ticket.split(".");
			if (parts.length !== 5) return null;
			const nonce = parts[2];
			if (!nonce) return null;
			const remembered = issuedByNonce.get(nonce);
			if (!remembered) return null;
			const threadId = expected?.threadId ?? remembered.threadId;
			const runnerInstanceId = expected?.runnerInstanceId ?? remembered.runnerInstanceId;
			const placementEpoch = expected?.placementEpoch ?? remembered.placementEpoch;
			const effectiveBrokerEpoch = expected?.brokerEpoch ?? remembered.brokerEpoch;
			if (!threadId || !runnerInstanceId) return null;

			const nowMs = yield* Clock.currentTimeMillis;
			const verified = parseAndVerifyHostBrokerTicket({
				key: ticketKey,
				ticket,
				brokerEpoch: effectiveBrokerEpoch,
				threadId,
				runnerInstanceId,
				placementEpoch,
				nowMs,
			});
			if (!verified.valid) return null;
			if (
				options.authorize &&
				!(yield* Effect.isSuccess(options.authorize(threadId, runnerInstanceId, placementEpoch)))
			)
				return null;
			return {
				threadId,
				runnerInstanceId,
				placementEpoch,
				brokerEpoch: effectiveBrokerEpoch,
				nonce: verified.nonce,
				principal: verified.principal,
				issuedAtMs: remembered.issuedAtMs,
				expiresAtMs: verified.expiresAt,
			};
		});

	const stopIfIdle: HostBrokerSupervisorService["stopIfIdle"] = () =>
		Effect.sync(() => {
			if (inFlightCalls.size > 0 || !brokerProc) return false;
			brokerProc.kill("SIGTERM");
			brokerProc = undefined;
			return true;
		});

	const stop: HostBrokerSupervisorService["stop"] = () =>
		Effect.gen(function* () {
			const proc = brokerProc;
			brokerProc = undefined;
			inFlightCalls.clear();
			if (!proc) return;
			proc.kill("SIGTERM");
			if (proc.isAlive()) {
				yield* awaitProcessExit(proc).pipe(Effect.timeout(1_000), Effect.ignore);
				if (proc.isAlive()) {
					proc.kill("SIGKILL");
					yield* awaitProcessExit(proc).pipe(Effect.timeout(1_000), Effect.ignore);
				}
			}
		});

	return {
		authorizeRunner: (thread, runner, epoch) =>
			options.authorize
				? Effect.isSuccess(options.authorize(thread, runner, epoch))
				: Effect.succeed(false),
		invalidateThread: (thread, writer) =>
			Effect.sync(() => {
				fences.set(thread, Math.max(fences.get(thread) ?? -1, writer));
				for (const [nonce, ticket] of issuedByNonce)
					if (ticket.threadId === thread && ticket.writer <= writer) issuedByNonce.delete(nonce);
			}),
		ticketKey,
		brokerEpoch,
		ensureRunning,
		issueTicket,
		verifyTicket,
		beginCall: (callId) => {
			inFlightCalls.add(callId);
		},
		endCall: (callId) => {
			inFlightCalls.delete(callId);
		},
		outstandingCalls: () => inFlightCalls.size,
		isRunning: () => brokerProc?.isAlive() === true,
		stopIfIdle,
		stop,
	};
}

interface BoundRpRunnerInfo {
	readonly runnerInstanceId: string;
	readonly threadId: string;
	readonly placementEpoch: number;
	readonly writerEpoch: number;
	readonly mode: string;
}

interface RpReplyPayload {
	readonly __rpReply: true;
	readonly result: unknown;
	readonly body?: Uint8Array<ArrayBuffer>;
	readonly bodyField?: string;
}

export type RpFrameHandlerResult = Record<string, unknown> | RpReplyPayload;

export interface RpConnectionContext {
	readonly wireMode: "framed" | "ndjson";
	readonly bindRunner: (info: BoundRpRunnerInfo) => void;
	readonly getRunnerInfo: () => BoundRpRunnerInfo | undefined;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
		options?: { readonly body?: Uint8Array<ArrayBuffer>; readonly timeoutMs?: number },
	) => Effect.Effect<
		{ readonly result: unknown; readonly body: Uint8Array<ArrayBuffer> },
		HostCallError
	>;
	readonly notify: (
		method: string,
		params: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<void, HostCallError>;
	readonly isClosed: () => boolean;
}

export interface RpSocketListenerHandle {
	readonly socketPath: string;
	readonly inode: bigint;
	readonly getConnectionForThread: (threadId: string) => RpConnectionContext | undefined;
	readonly getConnectionForRunner: (runnerInstanceId: string) => RpConnectionContext | undefined;
	readonly callRunner: (
		threadId: string,
		method: string,
		params: Record<string, unknown>,
		options?: { readonly body?: Uint8Array<ArrayBuffer>; readonly timeoutMs?: number },
	) => Effect.Effect<
		{ readonly result: unknown; readonly body: Uint8Array<ArrayBuffer> },
		HostCallError
	>;
	readonly notifyRunner: (
		threadId: string,
		method: string,
		params: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<void, HostCallError>;
	readonly close: Effect.Effect<void>;
}

const EMPTY_RP_BODY: Uint8Array<ArrayBuffer> = new Uint8Array(0);
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function mapHostCallErrorToJsonRpcCode(code: HostCallError["code"]): number {
	switch (code) {
		case "invalid":
			return -32602;
		case "unsupported":
			return -32601;
		default:
			return -32000;
	}
}

function isRpReplyPayload(value: RpFrameHandlerResult): value is RpReplyPayload {
	return "__rpReply" in value && value.__rpReply === true;
}

export function startRpSocketListener(options: {
	readonly socketPath: string;
	readonly onFrame: (
		header: Readonly<Record<string, unknown>>,
		body: Uint8Array<ArrayBuffer>,
		connection: RpConnectionContext,
	) => Effect.Effect<RpFrameHandlerResult, HostCallError>;
	readonly onDisconnect?: (info: BoundRpRunnerInfo) => Effect.Effect<void>;
}): Effect.Effect<RpSocketListenerHandle, HostStoreError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				assertPrivateDirectorySync(dirname(options.socketPath));
				const existing = lstatSync(options.socketPath, { throwIfNoEntry: false });
				if (existing !== undefined) unlinkSync(options.socketPath);

				const connsByThread = new Map<string, RpConnectionContext>();
				const connsByRunner = new Map<string, RpConnectionContext>();
				const openSockets = new Set<Bun.Socket<SocketState>>();

				interface SocketState extends SocketWriteState {
					wireMode: "unknown" | "framed" | "ndjson";
					readonly decoder: FrameDecoder;
					ndjsonBuf: string;
					closed: boolean;
					nextCallId: number;
					boundInfo: BoundRpRunnerInfo | undefined;
					readonly pendingCalls: Map<
						number,
						Deferred.Deferred<
							{ readonly result: unknown; readonly body: Uint8Array<ArrayBuffer> },
							HostCallError
						>
					>;
					ctx: RpConnectionContext;
				}

				const unregisterConnection = (state: SocketState): void => {
					const info = state.boundInfo;
					if (!info) return;
					if (connsByRunner.get(info.runnerInstanceId) === state.ctx) {
						connsByRunner.delete(info.runnerInstanceId);
					}
					if (connsByThread.get(info.threadId) === state.ctx) {
						connsByThread.delete(info.threadId);
					}
				};

				const writeFramedJsonRpc = (
					socket: Bun.Socket<SocketState>,
					header: WireHeader,
					body?: Uint8Array<ArrayBuffer>,
				): void => {
					writeControlFrame(
						socket,
						encodeFramedEnvelope(
							{ jsonrpc: "2.0", ...header },
							body,
							"none",
							RP1_WIRE_LIMITS,
							rpLimits.frameBytes,
						),
					);
				};

				const handleDecodedEnvelope = (
					socket: Bun.Socket<SocketState>,
					header: Record<string, unknown>,
					body: Uint8Array<ArrayBuffer>,
					isNdjson: boolean,
				): void => {
					const state = socket.data;
					const isJsonRpc = header.jsonrpc === "2.0";
					const id = header.id;
					const method = typeof header.method === "string" ? header.method : undefined;

					if (isJsonRpc && method === undefined && typeof id === "number") {
						const waiter = state.pendingCalls.get(id);
						if (!waiter) return;
						state.pendingCalls.delete(id);
						if ("error" in header && header.error !== undefined) {
							void Effect.runPromise(
								Deferred.fail(waiter, hostErrorFromRunnerFault(header.error)).pipe(Effect.ignore),
							);
						} else {
							const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
							copy.set(body);
							void Effect.runPromise(
								Deferred.succeed(waiter, { result: header.result, body: copy }).pipe(Effect.ignore),
							);
						}
						return;
					}

					if (isJsonRpc && method === "$/cancel") {
						return;
					}

					const isNotification = isJsonRpc && method !== undefined && id === undefined;

					void Effect.runPromise(
						options.onFrame(header, body, state.ctx).pipe(
							Effect.match({
								onSuccess: (reply) => {
									if (state.closed || isNotification) return;
									if (isNdjson) {
										const payload = isRpReplyPayload(reply) ? reply.result : reply;
										if (isJsonRpc && typeof id === "number") {
											writeControlFrame(
												socket,
												`${JSON.stringify({ jsonrpc: "2.0", id, result: payload })}\n`,
											);
										} else {
											writeControlFrame(socket, `${JSON.stringify(payload)}\n`);
										}
										return;
									}
									if (isJsonRpc && typeof id === "number") {
										if (isRpReplyPayload(reply)) {
											writeFramedJsonRpc(
												socket,
												{
													id,
													result: reply.result,
													...(reply.bodyField !== undefined ? { body: reply.bodyField } : {}),
												},
												reply.body,
											);
										} else {
											writeFramedJsonRpc(socket, { id, result: reply });
										}
										return;
									}
									const plain = isRpReplyPayload(reply)
										? ((reply.result as Record<string, unknown>) ?? {})
										: reply;
									writeControlFrame(socket, encodeFramedEnvelope(plain));
								},
								onFailure: (error) => {
									if (state.closed || isNotification) return;
									if (isNdjson) {
										if (isJsonRpc && typeof id === "number") {
											writeControlFrame(
												socket,
												`${JSON.stringify({
													jsonrpc: "2.0",
													id,
													error: {
														code: mapHostCallErrorToJsonRpcCode(error.code),
														message: error.message,
														data: { code: error.code },
													},
												})}\n`,
											);
										} else {
											writeControlFrame(
												socket,
												`${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`,
											);
										}
										return;
									}
									if (isJsonRpc && typeof id === "number") {
										writeFramedJsonRpc(socket, {
											id,
											error: {
												code: mapHostCallErrorToJsonRpcCode(error.code),
												message: error.message,
												data: { code: error.code },
											},
										});
										return;
									}
									writeControlFrame(
										socket,
										encodeFramedEnvelope({
											error: { code: error.code, message: error.message },
										}),
									);
								},
							}),
						),
					);
				};

				const listener = Bun.listen<SocketState>({
					unix: options.socketPath,
					socket: {
						open(socket) {
							const pendingCalls = new Map<
								number,
								Deferred.Deferred<
									{ readonly result: unknown; readonly body: Uint8Array<ArrayBuffer> },
									HostCallError
								>
							>();
							const state: SocketState = {
								pendingWrites: new RingQueue<Uint8Array<ArrayBuffer>>(4),
								pendingOffset: 0,
								queuedBytes: 0,
								wireMode: "unknown",
								decoder: new FrameDecoder(rpLimits.frameBytes),
								ndjsonBuf: "",
								closed: false,
								nextCallId: 1,
								boundInfo: undefined,
								pendingCalls,
								ctx: undefined as unknown as RpConnectionContext,
							};
							const ctx: RpConnectionContext = {
								get wireMode() {
									return state.wireMode === "ndjson" ? "ndjson" : "framed";
								},
								bindRunner: (info) => {
									unregisterConnection(state);
									state.boundInfo = info;
									connsByRunner.set(info.runnerInstanceId, ctx);
									connsByThread.set(info.threadId, ctx);
								},
								getRunnerInfo: () => state.boundInfo,
								call: (method, params, callOptions) =>
									Effect.gen(function* () {
										if (state.closed) {
											return yield* Effect.fail(
												new HostCallError({
													code: "unavailable",
													message: "Runner RP/1 connection is closed",
												}),
											);
										}
										const callId = state.nextCallId++;
										const waiter = yield* Deferred.make<
											{ readonly result: unknown; readonly body: Uint8Array<ArrayBuffer> },
											HostCallError
										>();
										state.pendingCalls.set(callId, waiter);
										yield* Effect.try({
											try: () => {
												if (state.wireMode === "ndjson") {
													writeControlFrame(
														socket,
														`${JSON.stringify({ jsonrpc: "2.0", id: callId, method, params })}\n`,
													);
												} else {
													writeFramedJsonRpc(
														socket,
														{ id: callId, method, params },
														callOptions?.body,
													);
												}
											},
											catch: (error) => {
												state.pendingCalls.delete(callId);
												return new HostCallError({
													code: "unavailable",
													message: `Failed writing RP/1 call ${method}: ${error instanceof Error ? error.message : String(error)}`,
												});
											},
										});
										const timeoutMs = callOptions?.timeoutMs ?? 30_000;
										const res = yield* Deferred.await(waiter).pipe(
											Effect.timeoutOption(Duration.millis(timeoutMs)),
										);
										if (res._tag === "None") {
											state.pendingCalls.delete(callId);
											return yield* Effect.fail(
												new HostCallError({
													code: "unavailable",
													message: `RP/1 call ${method} timed out after ${timeoutMs}ms`,
												}),
											);
										}
										return res.value;
									}),
								notify: (method, params, body) =>
									Effect.try({
										try: () => {
											if (state.closed) {
												throw new HostCallError({
													code: "unavailable",
													message: "Runner RP/1 connection is closed",
												});
											}
											if (state.wireMode === "ndjson") {
												writeControlFrame(
													socket,
													`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
												);
											} else {
												writeFramedJsonRpc(socket, { method, params }, body);
											}
										},
										catch: (error) =>
											error instanceof HostCallError
												? error
												: new HostCallError({
														code: "unavailable",
														message: `Failed writing RP/1 notification ${method}: ${error instanceof Error ? error.message : String(error)}`,
													}),
									}),
								isClosed: () => state.closed,
							};
							state.ctx = ctx;
							socket.data = state;
							openSockets.add(socket);
						},
						drain(socket) {
							flushSocketWrites(socket);
						},
						data(socket, chunk) {
							const state = socket.data;
							if (state.closed || chunk.byteLength === 0) return;
							const view = new Uint8Array(
								chunk.buffer as ArrayBuffer,
								chunk.byteOffset,
								chunk.byteLength,
							);
							if (state.wireMode === "unknown") {
								const first = view[0] ?? 0;
								// invariant(RP-1/framing): RP/1 4-byte length prefix is bounded by 64 MiB (0x04000000), so first byte <= 0x04 while raw NDJSON starts with '{' (0x7b) or whitespace.
								state.wireMode =
									first === 0x7b ||
									first === 0x20 ||
									first === 0x09 ||
									first === 0x0a ||
									first === 0x0d
										? "ndjson"
										: "framed";
							}
							if (state.wireMode === "ndjson") {
								state.ndjsonBuf += utf8Decoder.decode(view, { stream: true });
								while (true) {
									const nl = state.ndjsonBuf.indexOf("\n");
									if (nl < 0) break;
									const line = state.ndjsonBuf.slice(0, nl).trim();
									state.ndjsonBuf = state.ndjsonBuf.slice(nl + 1);
									if (line.length === 0) continue;
									try {
										const parsed = JSON.parse(line) as Record<string, unknown>;
										const normalized: Record<string, unknown> =
											typeof parsed.method === "string"
												? parsed
												: typeof parsed.type === "string"
													? { method: parsed.type, params: parsed }
													: parsed;
										handleDecodedEnvelope(socket, normalized, EMPTY_RP_BODY, true);
									} catch {
										writeControlFrame(
											socket,
											`${JSON.stringify({ error: { code: "invalid", message: "Malformed NDJSON RP message" } })}\n`,
										);
									}
								}
								return;
							}

							try {
								state.decoder.push(view, (frame) => {
									const env = decodeEnvelope(frame, RP1_WIRE_LIMITS);
									handleDecodedEnvelope(
										socket,
										env.header as Record<string, unknown>,
										env.body,
										false,
									);
								});
							} catch (error) {
								const msg = error instanceof Error ? error.message : String(error);
								writeControlFrame(
									socket,
									encodeFramedEnvelope({
										jsonrpc: "2.0",
										id: null,
										error: { code: -32600, message: msg, data: { code: "invalid" } },
									}),
								);
								socket.end();
							}
						},
						close(socket) {
							openSockets.delete(socket);
							const state = socket.data;
							if (!state || state.closed) return;
							state.closed = true;
							const boundInfo = state.boundInfo;
							unregisterConnection(state);
							const err = new HostCallError({
								code: "unavailable",
								message: "Runner RP/1 connection closed",
							});
							for (const waiter of state.pendingCalls.values()) {
								void Effect.runPromise(Deferred.fail(waiter, err).pipe(Effect.ignore));
							}
							state.pendingCalls.clear();
							if (boundInfo && options.onDisconnect) {
								void Effect.runPromise(options.onDisconnect(boundInfo).pipe(Effect.ignore));
							}
						},
					},
				});
				chmodSync(options.socketPath, 0o600);
				const st = lstatSync(options.socketPath, { bigint: true });
				let closed = false;
				const getConnectionForThread = (threadId: string) => {
					const conn = connsByThread.get(threadId);
					return conn && !conn.isClosed() ? conn : undefined;
				};
				const getConnectionForRunner = (runnerInstanceId: string) => {
					const conn = connsByRunner.get(runnerInstanceId);
					return conn && !conn.isClosed() ? conn : undefined;
				};
				return {
					socketPath: options.socketPath,
					inode: st.ino,
					getConnectionForThread,
					getConnectionForRunner,
					callRunner: (threadId, method, params, callOptions) => {
						const conn = getConnectionForThread(threadId);
						if (!conn) {
							return Effect.fail(
								new HostCallError({
									code: "unavailable",
									message: `No connected RP/1 runner for thread ${threadId}`,
								}),
							);
						}
						return conn.call(method, params, callOptions);
					},
					notifyRunner: (threadId, method, params, body) => {
						const conn = getConnectionForThread(threadId);
						if (!conn) {
							return Effect.fail(
								new HostCallError({
									code: "unavailable",
									message: `No connected RP/1 runner for thread ${threadId}`,
								}),
							);
						}
						return conn.notify(method, params, body);
					},
					close: Effect.sync(() => {
						if (closed) return;
						closed = true;
						connsByThread.clear();
						connsByRunner.clear();
						for (const socket of [...openSockets]) {
							openSockets.delete(socket);
							try {
								socket.end();
							} catch {}
						}
						listener.stop(true);
						try {
							const cur = lstatSync(options.socketPath, { bigint: true, throwIfNoEntry: false });
							if (cur && cur.ino === st.ino && cur.dev === st.dev) {
								unlinkSync(options.socketPath);
							}
						} catch {}
					}),
				};
			},
			catch: (error) =>
				new HostStoreError({
					code: "io",
					message: `Failed starting RP socket listener at ${options.socketPath}: ${error instanceof Error ? error.message : String(error)}`,
					cause: error,
				}),
		}),
		(handle) => handle.close,
	);
}
