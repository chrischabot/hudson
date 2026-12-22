import type { ChildProcess } from "node:child_process";
import { closeSync, readSync } from "node:fs";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { createSha256, hexEncode } from "@hudson/protocol/crypto";
import type { ConversationId, HostId } from "@hudson/protocol/ids";
import {
	DEFAULT_TOOL_OUTPUT_MAX_BYTES,
	OutputBuffer,
	type OutputRetain,
} from "@hudson/shared/output";
import { awaitAbortSignal } from "@hudson/shared/timing";
import type { ProcessIdentity } from "@hudson/store/errors";
import { readProcessIdentitySync } from "@hudson/store/fs";
import {
	type CommandState,
	type JournalOp,
	ThreadJournal,
	type ThreadJournalService,
} from "@hudson/store/journal";
import type { ByteRedactionStream } from "@hudson/telemetry/redact-stream";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import {
	awaitCommandTeeDone,
	type CommandSpillWriter,
	createCommandRedactorStream,
	createCommandSpillWriter,
	DEFAULT_SPILL_TAIL_BYTES,
	defaultIsProcessAlive,
	defaultSignalProcessGroup,
	defaultVerifyProcessIdentity,
	deriveCommandId,
	mapStoreError,
	openExistingCommandOutputReadFd,
	parseJsonRecord,
	readDiskExitReceipt,
	writeDiskCommandMeta,
} from "./command-spill.ts";

export { deriveCommandId };

import {
	attachCommandOutputStreams,
	awaitExternalPidGrace,
	awaitReattachedPidExit,
	inspectStderrWithholding,
	killExternalGroupWithSigkill,
	spawnCommandWithPolicy,
} from "./command-lifecycle.ts";
import {
	type DetachedCommandTee,
	startDetachedCommandTee,
	type TeeSecretInput,
} from "./command-tee.ts";
import { RunnerError } from "./types.ts";

export const DEFAULT_COMMAND_GRACE_MS = 5_000;
export const DEFAULT_FOREGROUND_TTL_MS = 300_000;
export const DEFAULT_BACKGROUND_TTL_MS = 1_800_000;
export const DEFAULT_MAX_TTL_MS = 86_400_000;
export const DEFAULT_COMMAND_SHELL = "/bin/sh";
export const DEFAULT_SPILL_THRESHOLD_BYTES = 32_768;

const textEncoder = new TextEncoder();

export type CommandExecutionMode = "pipe" | "pty";

export type CommandStopReason =
	| "terminate"
	| "stop"
	| "timeout"
	| "archive"
	| "move"
	| "turnover"
	| "host_stop";

export type CommandReconciliationReason =
	| "reattached"
	| "exited_while_detached"
	| "host_restart"
	| "lost_pty"
	| "process_gone";

export interface ThreadCommandRow {
	readonly cmd_id: string;
	readonly conversation_id: number;
	readonly task_id: number;
	readonly call_id: string;
	readonly mode: string;
	readonly background: number;
	readonly host_id: string;
	readonly boot_id: string | null;
	readonly started_ms: number;
	readonly deadline_ms: number | null;
	readonly state: CommandState;
	readonly exit_code: number | null;
	readonly ended_ms: number | null;
	readonly out_bytes: number;
	readonly out_sha256: string | null;
}

export interface CommandProcessMetadata {
	readonly cmdId: string;
	readonly pid: number;
	readonly pgid: number;
	readonly bootId: string;
	readonly processStart: string;
	readonly mode: CommandExecutionMode;
}

export interface CommandRedactor {
	readonly thread: (text: string) => string;
	readonly threadStream?: () => ByteRedactionStream;
	readonly snapshotSecrets?: () => readonly TeeSecretInput[];
	readonly onSecretsChanged?: (listener: () => void) => () => void;
}

export interface CommandBlobSpillInput {
	readonly cmdId: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly mediaType: string;
	readonly sourcePath?: string;
	readonly source?: AsyncIterable<Uint8Array>;
}

export interface CommandBlobSpillResult {
	readonly sha256: string;
	readonly bytes: number;
}

export interface CommandStartRequest {
	readonly cmdId?: string;
	readonly requestId: string;
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly argv?: readonly [string, ...string[]];
	readonly command?: string;
	readonly shellPath?: string;
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly mode?: CommandExecutionMode;
	readonly background?: boolean;
	readonly ttlMs?: number;
	readonly waitMs?: number;
	readonly maxOutputBytes?: number;
	readonly maxOutputLines?: number;
	readonly retainOutput?: OutputRetain;
	readonly signal?: AbortSignal;
}

export interface CommandWriteStdinRequest {
	readonly cmdId: string;
	readonly chars?: string;
	readonly cursorBytes?: number;
	readonly yieldTimeMs?: number;
	readonly terminate?: boolean;
	readonly stopKey?: string;
	readonly stopReason?: CommandStopReason;
	readonly writeKey?: string;
	readonly signal?: AbortSignal;
}

export interface CommandTerminateOptions {
	readonly stopKey?: string;
	readonly stopReason?: CommandStopReason;
	readonly graceMs?: number;
	readonly signal?: AbortSignal;
}

export interface CommandFollowOptions {
	readonly cursorBytes?: number;
	readonly pollIntervalMs?: number;
	readonly onChunk?: (snapshot: CommandSnapshot) => Effect.Effect<void>;
	readonly signal?: AbortSignal;
}

export interface CommandSnapshot {
	readonly cmdId: string;
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly mode: CommandExecutionMode;
	readonly background: boolean;
	readonly hostId: string;
	readonly bootId: string | null;
	readonly pid?: number;
	readonly pgid?: number;
	readonly processStart?: string;
	readonly state: CommandState;
	readonly exitCode: number | null;
	readonly startedMs: number;
	readonly deadlineMs: number | null;
	readonly endedMs: number | null;
	readonly output: string;
	readonly deltaOutput: string;
	readonly cursorBytes: number;
	readonly outBytes: number;
	readonly outSha256: string | null;
	readonly truncated: boolean;
	readonly spilledBlobSha256?: string;
	readonly interruptedBeforeWrite?: boolean;
	readonly stopReason?: CommandStopReason;
	readonly lastSignal?: "SIGTERM" | "SIGKILL";
	readonly reconciliationReason?: CommandReconciliationReason;
}

export interface ReconciledCommandItem {
	readonly cmdId: string;
	readonly previousState: CommandState;
	readonly nextState: CommandState;
	readonly reason: CommandReconciliationReason;
	readonly exitCode: number | null;
}

export interface ReconcileCommandsReport {
	readonly reconciled: readonly ReconciledCommandItem[];
	readonly reattachedCount: number;
	readonly terminatedOrLostCount: number;
}

export interface CommandJournalServiceContract {
	readonly startCommand: (
		request: CommandStartRequest,
	) => Effect.Effect<CommandSnapshot, RunnerError>;
	readonly writeStdin: (
		request: CommandWriteStdinRequest,
	) => Effect.Effect<CommandSnapshot, RunnerError>;
	readonly terminateCommand: (
		cmdId: string,
		options?: CommandTerminateOptions,
	) => Effect.Effect<CommandSnapshot, RunnerError>;
	readonly followBackgroundCommand: (
		cmdId: string,
		options?: CommandFollowOptions,
	) => Effect.Effect<CommandSnapshot, RunnerError>;
	readonly inspectCommand: (
		cmdId: string,
		cursorBytes?: number,
	) => Effect.Effect<CommandSnapshot | undefined, RunnerError>;
	readonly reconcileCommandsOnRestart: () => Effect.Effect<ReconcileCommandsReport, RunnerError>;
}

export class CommandJournalService extends Context.Service<
	CommandJournalService,
	CommandJournalServiceContract
>()("@hudson/runner/CommandJournalService") {}

export interface MakeCommandJournalServiceOptions {
	readonly journal: ThreadJournalService;
	readonly hostId: HostId;
	readonly threadDir?: string;
	readonly bootId?: string;
	readonly redactor?: CommandRedactor;
	readonly spillBlob?: (
		input: CommandBlobSpillInput,
	) => Effect.Effect<CommandBlobSpillResult, RunnerError>;
	readonly spillThresholdBytes?: number;
	readonly gracePeriodMs?: number;
	readonly defaultForegroundTtlMs?: number;
	readonly defaultBackgroundTtlMs?: number;
	readonly maxTtlMs?: number;
	readonly verifyProcessIdentity?: (pid: number) => Effect.Effect<ProcessIdentity | undefined>;
	readonly signalProcessGroup?: (
		pgid: number,
		signal: "SIGTERM" | "SIGKILL",
	) => Effect.Effect<boolean>;
	readonly isProcessAlive?: (pid: number) => Effect.Effect<boolean>;
	readonly sandboxArgv?: (
		command: string,
		cwd: string,
	) => Effect.Effect<readonly [string, ...string[]], RunnerError>;
}

const EXIT_RECEIPT_SCRIPT =
	'p="$1"; shift; "$@"; c=$?; printf %s "$c" >"$p.tmp" && mv -f "$p.tmp" "$p"; exit "$c"';

interface LiveCommandHandle {
	readonly cmdId: string;
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly mode: CommandExecutionMode;
	readonly background: boolean;
	readonly hostId: string;
	readonly bootId: string;
	readonly startedMs: number;
	readonly deadlineMs: number | null;
	readonly child?: ChildProcess;
	readonly tee?: DetachedCommandTee;
	readonly outputBuffer: OutputBuffer;
	readonly hasher: ReturnType<typeof createSha256>;
	readonly spill: CommandSpillWriter;
	readonly waiters: Set<Deferred.Deferred<void>>;
	readonly exitDeferred: Deferred.Deferred<{
		readonly exitCode: number | null;
		readonly signal: NodeJS.Signals | null;
	}>;
	readonly redactorStream: ByteRedactionStream;
	readonly committedWriteKeys: Set<string>;
	readonly persistedDeferred: Deferred.Deferred<void>;
	unsubscribeSecrets?: (() => void) | undefined;
	pid?: number;
	pgid?: number;
	processStart?: string;
	state: CommandState;
	exitCode: number | null;
	endedMs: number | null;
	outBytes: number;
	outSha256: string | null;
	spilledBlobSha256?: string;
	stopReason?: CommandStopReason;
	lastSignal?: "SIGTERM" | "SIGKILL";
	reconciliationReason?: CommandReconciliationReason;
	ttlFiber: Fiber.Fiber<void, never> | undefined;
	stdinClosed: boolean;
	finalized: boolean;
	outFd?: number | undefined;
	outPosition: number;
}

function buildSnapshotFromHandle(handle: LiveCommandHandle, cursorBytes = 0): CommandSnapshot {
	const snap = handle.outputBuffer.snapshot();
	const { deltaOutput, nextCursorBytes } = handle.spill.readDelta(cursorBytes);
	return {
		cmdId: handle.cmdId,
		conversationId: handle.conversationId,
		taskId: handle.taskId,
		callId: handle.callId,
		mode: handle.mode,
		background: handle.background,
		hostId: handle.hostId,
		bootId: handle.bootId,
		...(handle.pid !== undefined ? { pid: handle.pid } : {}),
		...(handle.pgid !== undefined ? { pgid: handle.pgid } : {}),
		...(handle.processStart !== undefined ? { processStart: handle.processStart } : {}),
		state: handle.state,
		exitCode: handle.exitCode,
		startedMs: handle.startedMs,
		deadlineMs: handle.deadlineMs,
		endedMs: handle.endedMs,
		output: snap.text,
		deltaOutput,
		cursorBytes: nextCursorBytes,
		outBytes: handle.outBytes,
		outSha256: handle.outSha256,
		truncated: snap.truncated,
		...(handle.spilledBlobSha256 !== undefined
			? { spilledBlobSha256: handle.spilledBlobSha256 }
			: {}),
		...(handle.stopReason !== undefined ? { stopReason: handle.stopReason } : {}),
		...(handle.lastSignal !== undefined ? { lastSignal: handle.lastSignal } : {}),
		...(handle.reconciliationReason !== undefined
			? { reconciliationReason: handle.reconciliationReason }
			: {}),
	};
}

function buildSnapshotFromRow(
	row: ThreadCommandRow,
	meta?: Partial<CommandProcessMetadata>,
	extra?: {
		readonly stopReason?: CommandStopReason;
		readonly lastSignal?: "SIGTERM" | "SIGKILL";
		readonly reconciliationReason?: CommandReconciliationReason;
		readonly interruptedBeforeWrite?: boolean;
	},
): CommandSnapshot {
	return {
		cmdId: row.cmd_id,
		conversationId: row.conversation_id as ConversationId,
		taskId: row.task_id,
		callId: row.call_id,
		mode: row.mode === "pty" ? "pty" : "pipe",
		background: row.background === 1,
		hostId: row.host_id,
		bootId: row.boot_id,
		...(meta?.pid !== undefined ? { pid: meta.pid } : {}),
		...(meta?.pgid !== undefined ? { pgid: meta.pgid } : {}),
		...(meta?.processStart !== undefined ? { processStart: meta.processStart } : {}),
		state: row.state,
		exitCode: row.exit_code,
		startedMs: row.started_ms,
		deadlineMs: row.deadline_ms,
		endedMs: row.ended_ms,
		output: "",
		deltaOutput: "",
		cursorBytes: row.out_bytes,
		outBytes: row.out_bytes,
		outSha256: row.out_sha256,
		truncated: false,
		...(extra?.stopReason !== undefined ? { stopReason: extra.stopReason } : {}),
		...(extra?.lastSignal !== undefined ? { lastSignal: extra.lastSignal } : {}),
		...(extra?.reconciliationReason !== undefined
			? { reconciliationReason: extra.reconciliationReason }
			: {}),
		...(extra?.interruptedBeforeWrite !== undefined
			? { interruptedBeforeWrite: extra.interruptedBeforeWrite }
			: {}),
	};
}

export function makeCommandJournalService(
	options: MakeCommandJournalServiceOptions,
): Effect.Effect<CommandJournalServiceContract, RunnerError, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const localBootId =
			options.bootId ??
			(yield* Effect.try({
				try: () => readProcessIdentitySync().bootId,
				catch: (err) =>
					new RunnerError({
						code: "invalid_boot",
						message: `Unable to read local bootId: ${err instanceof Error ? err.message : String(err)}`,
					}),
			}));

		const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_COMMAND_GRACE_MS;
		const defaultForegroundTtlMs = options.defaultForegroundTtlMs ?? DEFAULT_FOREGROUND_TTL_MS;
		const defaultBackgroundTtlMs = options.defaultBackgroundTtlMs ?? DEFAULT_BACKGROUND_TTL_MS;
		const maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
		const spillThresholdBytes = options.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
		const verifyProcessIdentity = options.verifyProcessIdentity ?? defaultVerifyProcessIdentity;
		const signalProcessGroup = options.signalProcessGroup ?? defaultSignalProcessGroup;
		const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;

		const liveCommands = new Map<string, LiveCommandHandle>();
		const pendingStops = new Map<string, Deferred.Deferred<CommandSnapshot, RunnerError>>();

		const wakeOutputWaiters = (handle: LiveCommandHandle): void => {
			if (handle.waiters.size === 0) return;
			const toWake = [...handle.waiters];
			handle.waiters.clear();
			for (const waiter of toWake) {
				Deferred.doneUnsafe(waiter, Effect.void);
			}
		};

		const recordRedactedBytes = (handle: LiveCommandHandle, redactedBytes: Uint8Array): void => {
			if (redactedBytes.byteLength === 0) return;
			handle.hasher.update(redactedBytes);
			handle.outputBuffer.pushBytes(redactedBytes);
			handle.outBytes += redactedBytes.byteLength;
			handle.spill.append(redactedBytes);
			wakeOutputWaiters(handle);
		};

		const appendChunk = (handle: LiveCommandHandle, chunk: Uint8Array): void => {
			const rawBytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			recordRedactedBytes(handle, handle.redactorStream.push(rawBytes));
		};

		const drainOutputFile = (handle: LiveCommandHandle): void => {
			if (handle.outFd === undefined) return;
			const buffer = new Uint8Array(65_536);
			for (;;) {
				const read = readSync(handle.outFd, buffer, 0, buffer.byteLength, handle.outPosition);
				if (read <= 0) return;
				handle.outPosition += read;
				appendChunk(handle, buffer.slice(0, read));
			}
		};

		const tailOutputFile = (handle: LiveCommandHandle): Effect.Effect<void> =>
			Effect.forkIn(
				Effect.gen(function* () {
					while (handle.state === "running" || handle.state === "admitted") {
						yield* Effect.sync(() => drainOutputFile(handle)).pipe(Effect.ignore);
						yield* clock.sleep(Duration.millis(25));
					}
				}),
				scope,
			).pipe(Effect.asVoid);

		const readCommandRow = (
			cmdId: string,
		): Effect.Effect<ThreadCommandRow | undefined, RunnerError> =>
			options.journal
				.read((tx) =>
					tx.get<ThreadCommandRow>("SELECT * FROM thread_commands WHERE cmd_id = ?", cmdId),
				)
				.pipe(Effect.mapError(mapStoreError));

		const readRecordedProcessIdentity = (
			cmdId: string,
		): Effect.Effect<CommandProcessMetadata | undefined, RunnerError> =>
			options.journal
				.read((tx) => {
					const row = tx.get<{ readonly detail_json: string }>(
						`SELECT detail_json FROM thread_events
						 WHERE kind = 'command_running' AND json_extract(detail_json, '$.cmdId') = ?
						 ORDER BY id DESC
						 LIMIT 1`,
						cmdId,
					);
					const parsed = parseJsonRecord(row?.detail_json);
					if (
						!parsed ||
						typeof parsed.pid !== "number" ||
						typeof parsed.pgid !== "number" ||
						typeof parsed.bootId !== "string" ||
						typeof parsed.processStart !== "string"
					) {
						return undefined;
					}
					return {
						cmdId,
						pid: parsed.pid,
						pgid: parsed.pgid,
						bootId: parsed.bootId,
						processStart: parsed.processStart,
						mode: parsed.mode === "pty" ? "pty" : "pipe",
					} satisfies CommandProcessMetadata;
				})
				.pipe(Effect.mapError(mapStoreError));

		const persistCommandRecord = (
			op: Extract<JournalOp, { readonly _tag: "RecordCommand" }>,
			extraOps: readonly JournalOp[] = [],
		): Effect.Effect<void, RunnerError> =>
			options.journal
				.commitBatch([op, ...extraOps], () => undefined)
				.pipe(
					Effect.mapError(mapStoreError),
					Effect.flatMap((res) =>
						res._tag === "Committed"
							? Effect.void
							: Effect.fail(
									new RunnerError({
										code: "storage_failed",
										message: `Command journal write refused: ${res.reason.message}`,
									}),
								),
					),
				);

		const finalizeHandleOutput = (
			handle: LiveCommandHandle,
			finalState: CommandState,
			exitCode: number | null,
			endedMs: number,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (handle.finalized) return;
				handle.finalized = true;
				if (handle.unsubscribeSecrets !== undefined) {
					const unsub = handle.unsubscribeSecrets;
					handle.unsubscribeSecrets = undefined;
					unsub();
				}
				handle.tee?.dispose();
				yield* Effect.sync(() => drainOutputFile(handle)).pipe(Effect.ignore);
				if (handle.outFd !== undefined) {
					const fd = handle.outFd;
					handle.outFd = undefined;
					yield* Effect.sync(() => closeSync(fd)).pipe(Effect.ignore);
				}

				const flushed = handle.redactorStream.flush();
				if (flushed.byteLength > 0) {
					recordRedactedBytes(handle, flushed);
				}
				handle.spill.close();

				handle.outputBuffer.finish();
				handle.state = finalState;
				handle.exitCode = exitCode;
				handle.endedMs = endedMs;
				handle.outSha256 = hexEncode(handle.hasher.digest());

				if (options.spillBlob !== undefined && handle.spill.totalBytes() >= spillThresholdBytes) {
					const smallBytes = handle.spill.readSmallBytes(DEFAULT_SPILL_TAIL_BYTES);
					const sourcePath = handle.spill.outPath();
					const source = handle.spill.streamChunks();
					const spilled = yield* options
						.spillBlob({
							cmdId: handle.cmdId,
							bytes: smallBytes ?? new Uint8Array(0),
							mediaType: "text/plain; charset=utf-8",
							...(sourcePath !== undefined ? { sourcePath } : {}),
							...(source !== undefined ? { source } : {}),
						})
						.pipe(Effect.option);
					if (spilled._tag === "Some") {
						handle.spilledBlobSha256 = spilled.value.sha256;
					}
				}

				if (handle.ttlFiber !== undefined) {
					const fiber = handle.ttlFiber;
					handle.ttlFiber = undefined;
					yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
				}

				yield* persistCommandRecord({
					_tag: "RecordCommand",
					cmdId: handle.cmdId,
					conversationId: handle.conversationId,
					taskId: handle.taskId,
					callId: handle.callId,
					mode: handle.mode,
					background: handle.background,
					hostId: handle.hostId,
					bootId: handle.bootId,
					startedMs: handle.startedMs,
					deadlineMs: handle.deadlineMs,
					state: handle.state,
					exitCode: handle.exitCode,
					endedMs: handle.endedMs,
					outBytes: handle.outBytes,
					outSha256: handle.outSha256,
				}).pipe(Effect.ignore);

				wakeOutputWaiters(handle);
				yield* Deferred.succeed(handle.persistedDeferred, undefined).pipe(Effect.ignore);
			});

		const verifiedMatchesProcess = (expected: {
			readonly pid: number;
			readonly bootId: string;
			readonly processStart?: string;
		}): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				const observed = yield* verifyProcessIdentity(expected.pid);
				if (observed === undefined) return false;
				if (observed.bootId !== expected.bootId) return false;
				if (
					expected.processStart !== undefined &&
					observed.processStart !== expected.processStart
				) {
					return false;
				}
				return true;
			});

		const scheduleTtlWatchdog = (handle: LiveCommandHandle): Effect.Effect<void> => {
			if (handle.deadlineMs === null) return Effect.void;
			const nowMs = clock.currentTimeMillisUnsafe();
			const remainingMs = Math.max(0, handle.deadlineMs - nowMs);
			const watchdog = Effect.gen(function* () {
				if (remainingMs > 0) {
					yield* clock.sleep(Duration.millis(remainingMs));
				}
				if (handle.state === "running" || handle.state === "admitted") {
					yield* terminateCommand(handle.cmdId, {
						stopKey: `ttl:${handle.cmdId}`,
						stopReason: "timeout",
					}).pipe(Effect.ignore);
				}
			});
			return Effect.forkIn(watchdog, scope).pipe(
				Effect.tap((fiber) =>
					Effect.sync(() => {
						handle.ttlFiber = fiber;
					}),
				),
				Effect.asVoid,
			);
		};

		const waitForOutputOrExit = (
			handle: LiveCommandHandle,
			cursorBytes: number,
			waitMs: number,
			signal?: AbortSignal,
			waitForExitOnly = false,
			coalesceBurst = false,
		): Effect.Effect<void, RunnerError> =>
			Effect.gen(function* () {
				const aborted = () => new RunnerError({ code: "aborted", message: "Command wait aborted" });
				if (signal?.aborted) return yield* Effect.fail(aborted());
				if (waitMs <= 0 || handle.state !== "running") return;
				const deadline = clock.currentTimeMillisUnsafe() + waitMs;
				if (waitForExitOnly || handle.spill.totalBytes() <= cursorBytes) {
					const sleep = clock.sleep(Duration.millis(waitMs));
					const waiter = waitForExitOnly ? undefined : yield* Deferred.make<void>();
					if (waiter) handle.waiters.add(waiter);
					const race = Effect.raceFirst(
						waiter
							? Deferred.await(waiter)
							: Deferred.await(handle.exitDeferred).pipe(Effect.asVoid),
						sleep,
					).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (waiter) handle.waiters.delete(waiter);
							}),
						),
					);
					yield* signal
						? Effect.raceFirst(race, awaitAbortSignal(signal).pipe(Effect.mapError(aborted)))
						: race;
				}
				if (coalesceBurst && !waitForExitOnly) {
					while (handle.state === "running") {
						const remaining = deadline - clock.currentTimeMillisUnsafe();
						if (remaining <= 0) break;
						const beforeBytes = handle.spill.totalBytes();
						const settle = clock.sleep(Duration.millis(Math.min(15, remaining)));
						yield* signal
							? Effect.raceFirst(settle, awaitAbortSignal(signal).pipe(Effect.mapError(aborted)))
							: settle;
						if (handle.spill.totalBytes() === beforeBytes) break;
					}
				}
				if (
					handle.state === "running" &&
					handle.child !== undefined &&
					(handle.child.exitCode !== null || handle.child.signalCode !== null)
				) {
					yield* Effect.raceFirst(
						Deferred.await(handle.persistedDeferred),
						clock.sleep(Duration.millis(waitMs)),
					);
				}
			});

		const terminateCommand: CommandJournalServiceContract["terminateCommand"] = (
			cmdId,
			termOptions,
		) =>
			Effect.gen(function* () {
				if (termOptions?.signal?.aborted) {
					return yield* Effect.fail(
						new RunnerError({ code: "aborted", message: "Command termination aborted" }),
					);
				}

				const stopReason: CommandStopReason = termOptions?.stopReason ?? "terminate";
				const graceMs = termOptions?.graceMs ?? gracePeriodMs;
				const stopRequestKey =
					termOptions?.stopKey !== undefined
						? `cmd_stop:${cmdId}:${termOptions.stopKey}`
						: undefined;
				const stopDigest = sha256Hex(canonicalJson({ op: "command_stop", cmdId, stopReason }));

				if (stopRequestKey !== undefined) {
					const existingStop = yield* options.journal
						.read((tx) => tx.getRequest(stopRequestKey))
						.pipe(Effect.mapError(mapStoreError));
					if (existingStop && existingStop.state === "committed" && existingStop.result_json) {
						return JSON.parse(existingStop.result_json) as CommandSnapshot;
					}
				}

				const inFlight = pendingStops.get(cmdId);
				if (inFlight !== undefined) {
					return yield* Deferred.await(inFlight);
				}

				const stopDeferred = yield* Deferred.make<CommandSnapshot, RunnerError>();
				pendingStops.set(cmdId, stopDeferred);

				const runStop = Effect.gen(function* () {
					const live = liveCommands.get(cmdId);
					const row = yield* readCommandRow(cmdId);
					if (!live && !row) {
						return yield* Effect.fail(
							new RunnerError({
								code: "wrong_target",
								message: `Unknown command "${cmdId}"`,
							}),
						);
					}

					const recordedIdentity = yield* readRecordedProcessIdentity(cmdId);
					const targetPid = live?.pid ?? recordedIdentity?.pid;
					const targetPgid = live?.pgid ?? recordedIdentity?.pgid ?? targetPid;
					const targetBootId =
						live?.bootId ?? recordedIdentity?.bootId ?? row?.boot_id ?? localBootId;
					const targetProcessStart = live?.processStart ?? recordedIdentity?.processStart;

					if (live !== undefined) {
						live.stopReason = stopReason;
					}

					const alreadyTerminal =
						(live !== undefined && live.state !== "running" && live.state !== "admitted") ||
						(live === undefined &&
							row !== undefined &&
							row.state !== "running" &&
							row.state !== "admitted");

					let lastSignal: "SIGTERM" | "SIGKILL" | undefined = live?.lastSignal;
					const nowMs = clock.currentTimeMillisUnsafe();

					if (!alreadyTerminal && targetPid !== undefined && targetPgid !== undefined) {
						// invariant(commands): verify OS process identity (bootId + processStart) strictly before signaling -pgid so a recycled PID is never signaled.
						const verified = yield* verifiedMatchesProcess({
							pid: targetPid,
							bootId: targetBootId,
							...(targetProcessStart !== undefined ? { processStart: targetProcessStart } : {}),
						});

						if (verified) {
							const sentTerm = yield* signalProcessGroup(targetPgid, "SIGTERM");
							if (sentTerm) {
								lastSignal = "SIGTERM";
								if (live !== undefined) {
									live.lastSignal = "SIGTERM";
								}
							}

							const exitedInGrace = yield* Effect.gen(function* () {
								if (live !== undefined && live.child !== undefined) {
									return yield* Effect.raceFirst(
										Deferred.await(live.exitDeferred).pipe(Effect.as(true)),
										clock.sleep(Duration.millis(graceMs)).pipe(Effect.as(false)),
									);
								}
								return yield* awaitExternalPidGrace(
									targetPid,
									graceMs,
									options.isProcessAlive,
									() => clock.currentTimeMillisUnsafe(),
									(d) => clock.sleep(d),
								);
							});

							if (!exitedInGrace) {
								const stillVerified = yield* verifiedMatchesProcess({
									pid: targetPid,
									bootId: targetBootId,
									...(targetProcessStart !== undefined ? { processStart: targetProcessStart } : {}),
								});
								if (stillVerified) {
									const sentKill = yield* killExternalGroupWithSigkill(
										targetPgid,
										targetPid,
										signalProcessGroup,
										options.signalProcessGroup,
									);
									if (sentKill) {
										lastSignal = "SIGKILL";
										if (live !== undefined) {
											live.lastSignal = "SIGKILL";
										}
									}
									if (live !== undefined && live.child !== undefined) {
										yield* Effect.raceFirst(
											Deferred.await(live.exitDeferred).pipe(Effect.asVoid),
											clock.sleep(Duration.millis(500)),
										);
										if (live.tee !== undefined) {
											yield* Effect.raceFirst(
												Deferred.await(live.tee.doneDeferred),
												clock.sleep(Duration.millis(500)),
											);
										}
									}
								}
							}
						}
					}

					const endMs = clock.currentTimeMillisUnsafe();
					let snapshot: CommandSnapshot;

					if (live !== undefined) {
						if (live.child === undefined && options.threadDir !== undefined) {
							yield* awaitCommandTeeDone(options.threadDir, cmdId, isProcessAlive);
						}
						yield* finalizeHandleOutput(live, "interrupted", live.exitCode, live.endedMs ?? endMs);
						snapshot = buildSnapshotFromHandle(live, 0);
					} else if (row !== undefined) {
						const nextState: CommandState = alreadyTerminal ? row.state : "interrupted";
						if (!alreadyTerminal) {
							yield* persistCommandRecord({
								_tag: "RecordCommand",
								cmdId: row.cmd_id,
								conversationId: row.conversation_id,
								taskId: row.task_id,
								callId: row.call_id,
								mode: row.mode,
								background: row.background === 1,
								hostId: row.host_id,
								bootId: row.boot_id,
								startedMs: row.started_ms,
								deadlineMs: row.deadline_ms,
								state: nextState,
								exitCode: row.exit_code,
								endedMs: endMs,
								outBytes: row.out_bytes,
								outSha256: row.out_sha256,
							});
						}
						snapshot = buildSnapshotFromRow(
							{ ...row, state: nextState, ended_ms: row.ended_ms ?? endMs },
							recordedIdentity,
							{
								stopReason,
								...(lastSignal !== undefined ? { lastSignal } : {}),
							},
						);
					} else {
						return yield* Effect.fail(
							new RunnerError({ code: "wrong_target", message: `Unknown command "${cmdId}"` }),
						);
					}

					if (stopRequestKey !== undefined) {
						yield* options.journal
							.commitBatch(
								[
									{
										_tag: "RecordRequest",
										requestId: stopRequestKey,
										digest: stopDigest,
										state: "committed",
										resultJson: canonicalJson(snapshot),
										createdMs: nowMs,
									},
									{
										_tag: "RecordEvent",
										atMs: endMs,
										kind: "command_stopped",
										detailJson: canonicalJson({
											cmdId,
											stopKey: termOptions?.stopKey,
											stopReason,
											...(lastSignal !== undefined ? { lastSignal } : {}),
										}),
									},
								],
								() => undefined,
							)
							.pipe(Effect.ignore);
					}

					return snapshot;
				});

				const exit = yield* Effect.exit(runStop).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							pendingStops.delete(cmdId);
						}),
					),
				);
				yield* Deferred.done(stopDeferred, exit).pipe(Effect.ignore);
				return yield* exit;
			});

		const startCommand: CommandJournalServiceContract["startCommand"] = (request) =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* Effect.fail(
						new RunnerError({ code: "aborted", message: "Command start aborted" }),
					);
				}

				const argv: readonly [string, ...string[]] =
					request.argv !== undefined
						? request.argv
						: request.command !== undefined
							? options.sandboxArgv
								? yield* options.sandboxArgv(request.command, request.cwd)
								: [request.shellPath ?? DEFAULT_COMMAND_SHELL, "-c", request.command]
							: yield* Effect.fail(
									new RunnerError({
										code: "wrong_target",
										message: "CommandStartRequest requires either argv or command",
									}),
								);

				const cmdId = request.cmdId ?? deriveCommandId(options.journal.threadId, request.requestId);

				const existingLive = liveCommands.get(cmdId);
				if (existingLive !== undefined) {
					if (request.waitMs !== undefined && request.waitMs > 0) {
						yield* waitForOutputOrExit(existingLive, 0, request.waitMs, request.signal);
					}
					return buildSnapshotFromHandle(existingLive, 0);
				}

				const existingRow = yield* readCommandRow(cmdId);
				if (existingRow !== undefined) {
					const meta = yield* readRecordedProcessIdentity(cmdId);
					return buildSnapshotFromRow(existingRow, meta);
				}

				const mode: CommandExecutionMode = request.mode ?? "pipe";
				const background = request.background ?? false;
				const startedMs = clock.currentTimeMillisUnsafe();
				const rawTtl =
					request.ttlMs ?? (background ? defaultBackgroundTtlMs : defaultForegroundTtlMs);
				const effectiveTtlMs = Math.max(1, Math.min(Math.trunc(rawTtl), maxTtlMs));
				const deadlineMs = startedMs + effectiveTtlMs;

				// invariant(commands): persist thread_commands row in state='admitted' durably to SQLite BEFORE spawning any OS child process.
				yield* persistCommandRecord({
					_tag: "RecordCommand",
					cmdId,
					conversationId: request.conversationId,
					taskId: request.taskId,
					callId: request.callId,
					mode,
					background,
					hostId: options.hostId,
					bootId: localBootId,
					startedMs,
					deadlineMs,
					state: "admitted",
					exitCode: null,
					endedMs: null,
					outBytes: 0,
					outSha256: null,
				});

				const outputBuffer = new OutputBuffer({
					maxBytes: request.maxOutputBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
					...(request.maxOutputLines !== undefined ? { maxLines: request.maxOutputLines } : {}),
					retain: request.retainOutput ?? "tail",
				});
				const exitDeferred = yield* Deferred.make<{
					readonly exitCode: number | null;
					readonly signal: NodeJS.Signals | null;
				}>();
				const persistedDeferred = yield* Deferred.make<void>();
				const redactorStream = createCommandRedactorStream(options.redactor);
				const threadDir = options.threadDir;
				const useDetachedTee = threadDir !== undefined && process.platform !== "win32";
				const spill = yield* Effect.try({
					try: () =>
						createCommandSpillWriter({
							cmdId,
							...(threadDir !== undefined ? { threadDir } : {}),
							writeOutFile: !useDetachedTee,
						}),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to open output for command "${cmdId}": ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const exitPath = spill.exitPath();
				const spawnArgv: readonly [string, ...string[]] = exitPath
					? [DEFAULT_COMMAND_SHELL, "-c", EXIT_RECEIPT_SCRIPT, "hudson-command", exitPath, ...argv]
					: argv;
				const failAdmittedCommand = (dispose: () => void) =>
					Effect.sync(dispose).pipe(
						Effect.andThen(
							persistCommandRecord({
								_tag: "RecordCommand",
								cmdId,
								conversationId: request.conversationId,
								taskId: request.taskId,
								callId: request.callId,
								mode,
								background,
								hostId: options.hostId,
								bootId: localBootId,
								startedMs,
								deadlineMs,
								state: "interrupted",
								exitCode: null,
								endedMs: clock.currentTimeMillisUnsafe(),
								outBytes: 0,
								outSha256: null,
							}),
						),
						Effect.ignore,
					);
				const tee =
					useDetachedTee && threadDir !== undefined
						? yield* startDetachedCommandTee({
								threadDir,
								cmdId,
								secrets: options.redactor?.snapshotSecrets?.() ?? [],
							}).pipe(
								Effect.mapError(
									(error) =>
										new RunnerError({
											code: "storage_failed",
											message: `Failed to start command tee "${cmdId}": ${error.message}`,
										}),
								),
								Effect.onExit((exit) =>
									Exit.isFailure(exit) ? failAdmittedCommand(() => spill.dispose()) : Effect.void,
								),
							)
						: undefined;
				const spawnEnv = request.env ? { ...request.env } : process.env;
				const stderrPolicy = inspectStderrWithholding({
					cwd: request.cwd,
					env: spawnEnv,
					...(request.command !== undefined ? { command: request.command } : {}),
					argv,
				});
				const spawnedChild = yield* Effect.try({
					try: () =>
						spawnCommandWithPolicy({
							spawnArgv,
							cwd: request.cwd,
							env: spawnEnv,
							tee,
							withholdStderr: stderrPolicy.withhold,
						}),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to spawn command "${cmdId}": ${error instanceof Error ? error.message : String(error)}`,
						}),
				}).pipe(
					Effect.onExit((exit) =>
						Exit.isFailure(exit)
							? failAdmittedCommand(() => {
									tee?.abort();
									spill.dispose();
								})
							: Effect.void,
					),
				);

				const childPid = spawnedChild.pid;
				const handle: LiveCommandHandle = {
					cmdId,
					conversationId: request.conversationId,
					taskId: request.taskId,
					callId: request.callId,
					mode,
					background,
					hostId: options.hostId,
					bootId: localBootId,
					startedMs,
					deadlineMs,
					child: spawnedChild,
					...(tee !== undefined ? { tee } : {}),
					outputBuffer,
					hasher: createSha256(),
					spill,
					waiters: new Set(),
					exitDeferred,
					persistedDeferred,
					redactorStream,
					committedWriteKeys: new Set(),
					...(childPid !== undefined ? { pid: childPid, pgid: childPid } : {}),
					state: "running",
					exitCode: null,
					endedMs: null,
					outBytes: 0,
					outSha256: null,
					ttlFiber: undefined,
					stdinClosed: false,
					finalized: false,
					outPosition: 0,
				};

				handle.unsubscribeSecrets = attachCommandOutputStreams({
					child: spawnedChild,
					tee,
					stderrPolicy,
					spawnEnv,
					teeAlreadyRedacts:
						options.redactor === undefined || options.redactor.snapshotSecrets !== undefined,
					onChunk: (chunk) => appendChunk(handle, chunk),
					onRedactedBytes: (chunk) => recordRedactedBytes(handle, chunk),
					...(options.redactor?.onSecretsChanged
						? { subscribeSecrets: options.redactor.onSecretsChanged }
						: {}),
					...(options.redactor?.snapshotSecrets
						? { snapshotSecrets: options.redactor.snapshotSecrets }
						: {}),
				});
				spawnedChild.stdin?.on("close", () => {
					handle.stdinClosed = true;
				});
				spawnedChild.stdin?.on("error", () => {
					handle.stdinClosed = true;
				});
				spawnedChild.once("error", () => {
					handle.stdinClosed = true;
					Deferred.doneUnsafe(exitDeferred, Effect.succeed({ exitCode: null, signal: null }));
					if (tee === undefined) wakeOutputWaiters(handle);
				});
				spawnedChild.once("close", (code, sig) => {
					handle.stdinClosed = true;
					drainOutputFile(handle);
					Deferred.doneUnsafe(exitDeferred, Effect.succeed({ exitCode: code, signal: sig }));
					if (tee === undefined) wakeOutputWaiters(handle);
				});

				liveCommands.set(cmdId, handle);

				if (childPid !== undefined) {
					const identity = yield* verifyProcessIdentity(childPid);
					if (identity !== undefined) {
						handle.processStart = identity.processStart;
					}
					const runningEventOps: JournalOp[] = [
						{
							_tag: "RecordEvent",
							atMs: clock.currentTimeMillisUnsafe(),
							kind: "command_running",
							detailJson: canonicalJson({
								cmdId,
								pid: childPid,
								pgid: childPid,
								bootId: localBootId,
								processStart: handle.processStart ?? "",
								mode,
							}),
						},
					];
					yield* persistCommandRecord(
						{
							_tag: "RecordCommand",
							cmdId,
							conversationId: request.conversationId,
							taskId: request.taskId,
							callId: request.callId,
							mode,
							background,
							hostId: options.hostId,
							bootId: localBootId,
							startedMs,
							deadlineMs,
							state: "running",
							exitCode: null,
							endedMs: null,
							outBytes: 0,
							outSha256: null,
						},
						runningEventOps,
					);
					writeDiskCommandMeta(options.threadDir, cmdId, {
						cmdId,
						pid: childPid,
						pgid: childPid,
						bootId: localBootId,
						processStart: handle.processStart ?? "",
						mode,
						startedMs,
						deadlineMs,
					});
				}

				const exitWatcher = Effect.gen(function* () {
					const exitInfo = yield* Deferred.await(exitDeferred);
					if (tee !== undefined) {
						yield* Deferred.await(tee.doneDeferred);
					}
					const endedMs = clock.currentTimeMillisUnsafe();
					const nextState: CommandState =
						handle.stopReason !== undefined || exitInfo.signal !== null ? "interrupted" : "exited";
					yield* finalizeHandleOutput(handle, nextState, exitInfo.exitCode, endedMs);
				});
				yield* Effect.forkIn(exitWatcher, scope);
				yield* scheduleTtlWatchdog(handle);

				const initialWaitMs = request.waitMs ?? (background ? 0 : 100);
				if (initialWaitMs > 0) {
					yield* Effect.raceFirst(
						Deferred.await(handle.persistedDeferred),
						clock.sleep(Duration.millis(initialWaitMs)),
					);
				}

				return buildSnapshotFromHandle(handle, 0);
			});

		const recordInterruptedBeforeWrite = (
			cmdId: string,
			writeKey: string | undefined,
			reason: string,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				const nowMs = clock.currentTimeMillisUnsafe();
				const ops: JournalOp[] = [
					{
						_tag: "RecordEvent",
						atMs: nowMs,
						kind: "command_write_interrupted",
						detailJson: canonicalJson({
							cmdId,
							...(writeKey !== undefined ? { writeKey } : {}),
							reason,
						}),
					},
				];
				if (writeKey !== undefined) {
					ops.push({
						_tag: "RecordRequest",
						requestId: `cmd_write:${cmdId}:${writeKey}`,
						digest: sha256Hex(canonicalJson({ op: "command_write", cmdId, writeKey })),
						state: "refused",
						resultJson: canonicalJson({ interruptedBeforeWrite: true, reason }),
						createdMs: nowMs,
					});
				}
				yield* options.journal.commitBatch(ops, () => undefined).pipe(Effect.ignore);
			});

		const writeStdin: CommandJournalServiceContract["writeStdin"] = (request) =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* Effect.fail(
						new RunnerError({ code: "aborted", message: "write_stdin aborted" }),
					);
				}

				if (request.terminate === true) {
					return yield* terminateCommand(request.cmdId, {
						...(request.stopKey !== undefined ? { stopKey: request.stopKey } : {}),
						stopReason: request.stopReason ?? "terminate",
						...(request.signal !== undefined ? { signal: request.signal } : {}),
					});
				}

				const cursorBytes = request.cursorBytes ?? 0;
				const yieldTimeMs = request.yieldTimeMs ?? 0;
				const live = liveCommands.get(request.cmdId);
				const waitBaselineBytes =
					live !== undefined && request.chars !== undefined && request.chars.length > 0
						? live.spill.totalBytes()
						: cursorBytes;

				if (request.chars !== undefined && request.chars.length > 0) {
					const writeReqKey =
						request.writeKey !== undefined
							? `cmd_write:${request.cmdId}:${request.writeKey}`
							: undefined;

					if (writeReqKey !== undefined) {
						const prior = yield* options.journal
							.read((tx) => tx.getRequest(writeReqKey))
							.pipe(Effect.mapError(mapStoreError));
						if (prior !== undefined) {
							if (live !== undefined) {
								const snap = buildSnapshotFromHandle(live, cursorBytes);
								return prior.state === "refused" ? { ...snap, interruptedBeforeWrite: true } : snap;
							}
							const row = yield* readCommandRow(request.cmdId);
							if (row) {
								const meta = yield* readRecordedProcessIdentity(request.cmdId);
								return buildSnapshotFromRow(row, meta, {
									...(prior.state === "refused" ? { interruptedBeforeWrite: true } : {}),
								});
							}
						}
					}

					if (
						live === undefined ||
						live.state !== "running" ||
						live.stdinClosed ||
						live.child?.stdin === null ||
						live.child?.stdin === undefined ||
						live.child.stdin.destroyed ||
						live.child.stdin.writableEnded
					) {
						// invariant(commands): non-empty write_stdin that arrives after process exit/interrupt persists a durable interrupted-before-write record.
						yield* recordInterruptedBeforeWrite(
							request.cmdId,
							request.writeKey,
							live === undefined ? "command_not_attached" : `command_state_${live.state}`,
						);
						if (live !== undefined) {
							return {
								...buildSnapshotFromHandle(live, cursorBytes),
								interruptedBeforeWrite: true,
							};
						}
						const row = yield* readCommandRow(request.cmdId);
						if (!row) {
							return yield* Effect.fail(
								new RunnerError({
									code: "wrong_target",
									message: `Unknown command "${request.cmdId}"`,
								}),
							);
						}
						const meta = yield* readRecordedProcessIdentity(request.cmdId);
						return buildSnapshotFromRow(row, meta, { interruptedBeforeWrite: true });
					}

					const stdin = live.child.stdin;
					const payloadChars = request.chars;
					const writeOk = yield* Effect.callback<boolean>((resume) => {
						let settled = false;
						const finish = (ok: boolean) => {
							if (settled) return;
							settled = true;
							resume(Effect.succeed(ok));
						};
						try {
							stdin.write(payloadChars, "utf8", (err) => {
								if (err) {
									live.stdinClosed = true;
									finish(false);
								} else {
									finish(true);
								}
							});
						} catch {
							live.stdinClosed = true;
							finish(false);
						}
					});

					if (!writeOk) {
						yield* recordInterruptedBeforeWrite(
							request.cmdId,
							request.writeKey,
							"stdin_write_failed",
						);
						return {
							...buildSnapshotFromHandle(live, cursorBytes),
							interruptedBeforeWrite: true,
						};
					}

					if (request.writeKey !== undefined && writeReqKey !== undefined) {
						live.committedWriteKeys.add(request.writeKey);
						yield* options.journal
							.commitBatch(
								[
									{
										_tag: "RecordRequest",
										requestId: writeReqKey,
										digest: sha256Hex(
											canonicalJson({
												op: "command_write",
												cmdId: request.cmdId,
												writeKey: request.writeKey,
											}),
										),
										state: "committed",
										resultJson: canonicalJson({
											writtenBytes: textEncoder.encode(payloadChars).byteLength,
										}),
										createdMs: clock.currentTimeMillisUnsafe(),
									},
								],
								() => undefined,
							)
							.pipe(Effect.ignore);
					}
				}

				if (live !== undefined) {
					if (yieldTimeMs > 0) {
						yield* waitForOutputOrExit(
							live,
							waitBaselineBytes,
							yieldTimeMs,
							request.signal,
							!request.chars,
							true,
						);
					}
					return buildSnapshotFromHandle(live, cursorBytes);
				}

				const row = yield* readCommandRow(request.cmdId);
				if (!row) {
					return yield* Effect.fail(
						new RunnerError({
							code: "wrong_target",
							message: `Unknown command "${request.cmdId}"`,
						}),
					);
				}
				const meta = yield* readRecordedProcessIdentity(request.cmdId);
				return buildSnapshotFromRow(row, meta);
			});

		const followBackgroundCommand: CommandJournalServiceContract["followBackgroundCommand"] = (
			cmdId,
			followOptions,
		) =>
			Effect.gen(function* () {
				const pollIntervalMs = Math.max(10, followOptions?.pollIntervalMs ?? 100);
				let cursor = followOptions?.cursorBytes ?? 0;

				for (;;) {
					if (followOptions?.signal?.aborted) {
						return yield* Effect.fail(
							new RunnerError({ code: "aborted", message: "Background command follow aborted" }),
						);
					}
					const live = liveCommands.get(cmdId);
					if (live !== undefined) {
						const nowMs = clock.currentTimeMillisUnsafe();
						if (live.state === "running" && live.deadlineMs !== null && nowMs >= live.deadlineMs) {
							return yield* terminateCommand(cmdId, {
								stopKey: `ttl:${cmdId}`,
								stopReason: "timeout",
								...(followOptions?.signal !== undefined ? { signal: followOptions.signal } : {}),
							});
						}

						if (live.state === "running") {
							const remainingToTtl =
								live.deadlineMs !== null ? Math.max(1, live.deadlineMs - nowMs) : pollIntervalMs;
							const waitWindow = Math.min(pollIntervalMs, remainingToTtl);
							yield* waitForOutputOrExit(live, cursor, waitWindow, followOptions?.signal);
						}

						const snap = buildSnapshotFromHandle(live, cursor);
						cursor = snap.cursorBytes;
						if (followOptions?.onChunk !== undefined && snap.deltaOutput.length > 0) {
							yield* followOptions.onChunk(snap);
						}
						if (live.state !== "running" && live.state !== "admitted") {
							yield* Deferred.await(live.persistedDeferred);
							return buildSnapshotFromHandle(live, cursor);
						}
						if (live.child === undefined && live.pid !== undefined) {
							const alive = yield* isProcessAlive(live.pid);
							if (!alive) {
								if (options.threadDir !== undefined) {
									yield* awaitCommandTeeDone(options.threadDir, cmdId, isProcessAlive);
								}
								const diskExit = readDiskExitReceipt(options.threadDir, cmdId);
								const endedMs = clock.currentTimeMillisUnsafe();
								yield* finalizeHandleOutput(
									live,
									diskExit !== undefined ? "exited" : "unknown",
									diskExit ?? null,
									endedMs,
								);
								return buildSnapshotFromHandle(live, cursor);
							}
						}
						continue;
					}

					const row = yield* readCommandRow(cmdId);
					if (!row) {
						return yield* Effect.fail(
							new RunnerError({ code: "wrong_target", message: `Unknown command "${cmdId}"` }),
						);
					}
					const meta = yield* readRecordedProcessIdentity(cmdId);
					return buildSnapshotFromRow(row, meta);
				}
			});

		const inspectCommand: CommandJournalServiceContract["inspectCommand"] = (
			cmdId,
			cursorBytes = 0,
		) =>
			Effect.gen(function* () {
				const live = liveCommands.get(cmdId);
				if (live !== undefined) {
					return buildSnapshotFromHandle(live, cursorBytes);
				}
				const row = yield* readCommandRow(cmdId);
				if (!row) return undefined;
				const meta = yield* readRecordedProcessIdentity(cmdId);
				return buildSnapshotFromRow(row, meta);
			});

		const reconcileCommandsOnRestart: CommandJournalServiceContract["reconcileCommandsOnRestart"] =
			() =>
				Effect.gen(function* () {
					const nowMs = clock.currentTimeMillisUnsafe();
					const activeRows = yield* options.journal
						.read((tx) =>
							tx.all<ThreadCommandRow>(
								`SELECT * FROM thread_commands
								 WHERE state IN ('admitted', 'running')
								 ORDER BY started_ms ASC`,
							),
						)
						.pipe(Effect.mapError(mapStoreError));

					const reconciled: ReconciledCommandItem[] = [];
					const ops: JournalOp[] = [];
					const reconciledEvent = (
						cmdId: string,
						reason: CommandReconciliationReason,
						exitCode?: number,
					): JournalOp => ({
						_tag: "RecordEvent",
						atMs: nowMs,
						kind: "command_reconciled",
						detailJson: canonicalJson({
							cmdId,
							reason,
							...(exitCode !== undefined ? { exitCode } : {}),
						}),
					});
					const toReattach: {
						readonly row: ThreadCommandRow;
						readonly identity: CommandProcessMetadata;
						readonly reason: CommandReconciliationReason;
					}[] = [];
					let reattachedCount = 0;
					let terminatedOrLostCount = 0;

					for (const row of activeRows) {
						if (liveCommands.has(row.cmd_id)) continue;
						const recorded = yield* readRecordedProcessIdentity(row.cmd_id);
						const sameHostAndBoot =
							row.host_id === options.hostId &&
							(row.boot_id === null || row.boot_id === localBootId);

						if (!sameHostAndBoot) {
							terminatedOrLostCount += 1;
							reconciled.push({
								cmdId: row.cmd_id,
								previousState: row.state,
								nextState: "interrupted",
								reason: "host_restart",
								exitCode: null,
							});
							ops.push(
								{
									_tag: "RecordCommand",
									cmdId: row.cmd_id,
									conversationId: row.conversation_id,
									taskId: row.task_id,
									callId: row.call_id,
									mode: row.mode,
									background: row.background === 1,
									hostId: row.host_id,
									bootId: row.boot_id,
									startedMs: row.started_ms,
									deadlineMs: row.deadline_ms,
									state: "interrupted",
									exitCode: null,
									endedMs: nowMs,
									outBytes: row.out_bytes,
									outSha256: row.out_sha256,
								},
								reconciledEvent(row.cmd_id, "host_restart"),
							);
							continue;
						}

						if (row.mode === "pty") {
							if (recorded !== undefined) {
								const stillVerified = yield* verifiedMatchesProcess({
									pid: recorded.pid,
									bootId: recorded.bootId,
									processStart: recorded.processStart,
								});
								if (stillVerified) {
									yield* signalProcessGroup(recorded.pgid, "SIGTERM");
								}
							}
							terminatedOrLostCount += 1;
							reconciled.push({
								cmdId: row.cmd_id,
								previousState: row.state,
								nextState: "interrupted",
								reason: "lost_pty",
								exitCode: null,
							});
							ops.push(
								{
									_tag: "RecordCommand",
									cmdId: row.cmd_id,
									conversationId: row.conversation_id,
									taskId: row.task_id,
									callId: row.call_id,
									mode: row.mode,
									background: row.background === 1,
									hostId: row.host_id,
									bootId: row.boot_id,
									startedMs: row.started_ms,
									deadlineMs: row.deadline_ms,
									state: "interrupted",
									exitCode: null,
									endedMs: nowMs,
									outBytes: row.out_bytes,
									outSha256: row.out_sha256,
								},
								reconciledEvent(row.cmd_id, "lost_pty"),
							);
							continue;
						}

						if (row.state === "admitted" || recorded === undefined) {
							terminatedOrLostCount += 1;
							reconciled.push({
								cmdId: row.cmd_id,
								previousState: row.state,
								nextState: "interrupted",
								reason: "process_gone",
								exitCode: null,
							});
							ops.push({
								_tag: "RecordCommand",
								cmdId: row.cmd_id,
								conversationId: row.conversation_id,
								taskId: row.task_id,
								callId: row.call_id,
								mode: row.mode,
								background: row.background === 1,
								hostId: row.host_id,
								bootId: row.boot_id,
								startedMs: row.started_ms,
								deadlineMs: row.deadline_ms,
								state: "interrupted",
								exitCode: null,
								endedMs: nowMs,
								outBytes: row.out_bytes,
								outSha256: row.out_sha256,
							});
							continue;
						}

						const aliveAndVerified = yield* verifiedMatchesProcess({
							pid: recorded.pid,
							bootId: recorded.bootId,
							processStart: recorded.processStart,
						});

						if (aliveAndVerified) {
							reattachedCount += 1;
							reconciled.push({
								cmdId: row.cmd_id,
								previousState: row.state,
								nextState: "running",
								reason: "reattached",
								exitCode: null,
							});
							toReattach.push({ row, identity: recorded, reason: "reattached" });
							ops.push(reconciledEvent(row.cmd_id, "reattached"));
							continue;
						}

						const diskExit = readDiskExitReceipt(options.threadDir, row.cmd_id);
						if (diskExit !== undefined && options.threadDir) {
							terminatedOrLostCount += 1;
							reconciled.push({
								cmdId: row.cmd_id,
								previousState: row.state,
								nextState: "exited",
								reason: "exited_while_detached",
								exitCode: diskExit,
							});
							toReattach.push({ row, identity: recorded, reason: "exited_while_detached" });
							continue;
						}
						const nextState: CommandState = diskExit !== undefined ? "exited" : "unknown";
						const reason: CommandReconciliationReason =
							diskExit !== undefined ? "exited_while_detached" : "process_gone";
						terminatedOrLostCount += 1;
						reconciled.push({
							cmdId: row.cmd_id,
							previousState: row.state,
							nextState,
							reason,
							exitCode: diskExit ?? null,
						});
						ops.push(
							{
								_tag: "RecordCommand",
								cmdId: row.cmd_id,
								conversationId: row.conversation_id,
								taskId: row.task_id,
								callId: row.call_id,
								mode: row.mode,
								background: row.background === 1,
								hostId: row.host_id,
								bootId: row.boot_id,
								startedMs: row.started_ms,
								deadlineMs: row.deadline_ms,
								state: nextState,
								exitCode: diskExit ?? null,
								endedMs: nowMs,
								outBytes: row.out_bytes,
								outSha256: row.out_sha256,
							},
							reconciledEvent(row.cmd_id, reason, diskExit),
						);
					}

					if (ops.length > 0) {
						yield* options.journal
							.commitBatch(ops, () => undefined)
							.pipe(Effect.mapError(mapStoreError));
					}

					for (const { row, identity, reason } of toReattach) {
						const exitDeferred = yield* Deferred.make<{
							readonly exitCode: number | null;
							readonly signal: NodeJS.Signals | null;
						}>();
						const persistedDeferred = yield* Deferred.make<void>();
						const spill = createCommandSpillWriter({
							cmdId: row.cmd_id,
							...(options.threadDir !== undefined ? { threadDir: options.threadDir } : {}),
							writeOutFile: false,
						});
						const handle: LiveCommandHandle = {
							cmdId: row.cmd_id,
							conversationId: row.conversation_id as ConversationId,
							taskId: row.task_id,
							callId: row.call_id,
							mode: "pipe",
							background: row.background === 1,
							hostId: row.host_id,
							bootId: identity.bootId,
							startedMs: row.started_ms,
							deadlineMs: row.deadline_ms,
							outputBuffer: new OutputBuffer({
								maxBytes: DEFAULT_TOOL_OUTPUT_MAX_BYTES,
								retain: "tail",
							}),
							hasher: createSha256(),
							spill,
							redactorStream: createCommandRedactorStream(options.redactor),
							waiters: new Set(),
							exitDeferred,
							persistedDeferred,
							committedWriteKeys: new Set(),
							pid: identity.pid,
							pgid: identity.pgid,
							processStart: identity.processStart,
							state: "running",
							exitCode: null,
							endedMs: null,
							outBytes: 0,
							outSha256: null,
							reconciliationReason: reason,
							ttlFiber: undefined,
							stdinClosed: true,
							finalized: false,
							outPosition: 0,
						};
						const threadDir = options.threadDir;
						const outFd = threadDir
							? yield* Effect.sync(() =>
									openExistingCommandOutputReadFd(threadDir, row.cmd_id),
								).pipe(
									Effect.map((output) => output.readFd),
									Effect.option,
								)
							: undefined;
						const reattached: LiveCommandHandle = {
							...handle,
							...(outFd?._tag === "Some" ? { outFd: outFd.value } : {}),
						};
						liveCommands.set(row.cmd_id, reattached);
						yield* tailOutputFile(reattached);
						yield* Effect.forkIn(
							Effect.gen(function* () {
								yield* awaitReattachedPidExit(
									identity.pid,
									options.isProcessAlive,
									() => reason === "reattached",
									(d) => clock.sleep(d),
								);
								if (options.threadDir !== undefined) {
									yield* awaitCommandTeeDone(options.threadDir, row.cmd_id, isProcessAlive);
								}
								const diskExit = readDiskExitReceipt(options.threadDir, row.cmd_id);
								yield* finalizeHandleOutput(
									reattached,
									reattached.stopReason !== undefined
										? "interrupted"
										: diskExit !== undefined
											? "exited"
											: "unknown",
									diskExit ?? null,
									clock.currentTimeMillisUnsafe(),
								);
							}),
							scope,
						);
						yield* scheduleTtlWatchdog(reattached);
					}

					return {
						reconciled,
						reattachedCount,
						terminatedOrLostCount,
					};
				});

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				for (const handle of liveCommands.values()) {
					if (handle.ttlFiber !== undefined) {
						yield* Fiber.interrupt(handle.ttlFiber).pipe(Effect.ignore);
					}
					if (!handle.background && handle.state === "running") {
						yield* terminateCommand(handle.cmdId, {
							stopKey: `scope_close:${handle.cmdId}`,
							stopReason: "stop",
						}).pipe(Effect.ignore);
					}
					if (handle.unsubscribeSecrets !== undefined) {
						const unsub = handle.unsubscribeSecrets;
						handle.unsubscribeSecrets = undefined;
						unsub();
					}
					handle.tee?.dispose();
					handle.spill.dispose();
				}
			}),
		);

		return {
			startCommand,
			writeStdin,
			terminateCommand,
			followBackgroundCommand,
			inspectCommand,
			reconcileCommandsOnRestart,
		};
	});
}

export function commandJournalServiceLayer(
	options: Omit<MakeCommandJournalServiceOptions, "journal">,
): Layer.Layer<CommandJournalService, RunnerError, ThreadJournal> {
	return Layer.effect(
		CommandJournalService,
		Effect.gen(function* () {
			const journal = yield* ThreadJournal;
			return yield* makeCommandJournalService({
				...options,
				journal,
			});
		}),
	);
}
