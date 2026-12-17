import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { type HostId, ThreadId } from "@hudson/protocol/ids";
import { ByteBoundedRing, RingQueue } from "@hudson/shared/ring";
import { Timing } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { diagnosticToolName, type RedactionValue, Redactor } from "./redact.ts";

const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, FATAL: 4 } as const;
export type LogLevel = keyof typeof LEVELS;

export function logLevelRank(value: string): number {
	return Object.hasOwn(LEVELS, value) ? LEVELS[value as LogLevel] : -1;
}

export const POLICY_REGISTRATION_MESSAGE = "Runner policy registration" as const;

const POLICY_HOOK_NAMES = [
	"beforeTool",
	"afterTool",
	"beforeRequest",
	"afterResponse",
	"afterTools",
] as const;

export type PolicyHookName = (typeof POLICY_HOOK_NAMES)[number];

export function isPolicyHook(value: unknown): value is PolicyHookName {
	return POLICY_HOOK_NAMES.some((name) => name === value);
}

const HOST_CALLBACKS = new Set<string>([
	"now",
	"settings",
	"registry",
	"env",
	"models",
	"setTimer",
	"onWake",
	"telemetry",
]);

const isThreadId = Schema.is(ThreadId);

const MIB = 1024 * 1024;
export const LOG_BATCH_BYTES = 64 * 1024;
export const LOG_FLUSH_INTERVAL_MS = 1_000;
export const LOG_DEFAULT_QUEUE_RECORDS = 10_000;
export const LOG_DEFAULT_RING_BYTES = 4 * MIB;
export const LOG_DEFAULT_TOTAL_BYTES = 500 * MIB;
export const LOG_DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export const LOG_SOURCE_DEFAULTS = {
	runner: { fileBytes: 5 * MIB, copies: 2 },
	daemon: { fileBytes: 10 * MIB, copies: 5 },
	broker: { fileBytes: 10 * MIB, copies: 3 },
	service: { fileBytes: 10 * MIB, copies: 5 },
} as const;

export type LogSource =
	| { readonly src: "runner"; readonly thread: ThreadId }
	| { readonly src: "daemon" | "broker" | "service" };

export interface LogFields {
	readonly extension?: string;
	readonly tool?: string;
	readonly taskId?: number;
	readonly hostCallback?: string;
	readonly thread?: ThreadId;
	readonly conv?: number;
	readonly sub?: number;
	readonly trace?: string;
	readonly span?: string;
	readonly durationMs?: number;
	readonly policyHook?: PolicyHookName;
	readonly policyInstalled?: boolean;
	readonly count?: number;
	readonly bytes?: number;
	readonly path?: string;
	readonly err?: { readonly kind: string; readonly message: string };
}

export interface DiagnosticLogConfig<Message extends string = string> {
	readonly home: string;
	readonly threadDirectory?: string;
	readonly host: HostId;
	readonly source: LogSource;
	readonly workspace?: string;
	readonly messages?: readonly Message[];
	readonly level?: LogLevel;
	readonly fileBytes?: number;
	readonly copies?: number;
	readonly totalBytes?: number;
	readonly retentionMs?: number;
	readonly queueRecords?: number;
	readonly ringBytes?: number;
	readonly flushIntervalMs?: number;
	readonly beforeAppend?: (path: string, bytes: number) => Promise<void>;
	readonly onDrop?: (total: number) => void;
}

export interface DebugRingStats {
	readonly size: number;
	readonly usedBytes: number;
	readonly maxBytes: number;
	readonly droppedCount: number;
	readonly droppedBytes: number;
}

export class DiagnosticLogError extends Data.TaggedError("DiagnosticLogError")<{
	readonly code:
		| "invalid_config"
		| "closed"
		| "unregistered_message"
		| "append_failed"
		| "fatal_already_registered";
	readonly message: string;
	readonly committedBytes?: number;
	readonly cause?: unknown;
}> {}

function positiveInt(value: number, label: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`invalid ${label}`);
	}
	return value;
}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
	try {
		return await operation;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return undefined;
	}
}

class LogAppendError extends Error {
	readonly committedBytes: number;
	constructor(cause: unknown, committedBytes: number) {
		super("log append failed", { cause });
		this.committedBytes = committedBytes;
	}
}

async function completeLength(handle: FileHandle, size: number): Promise<number> {
	if (size === 0) return 0;
	const tail = new Uint8Array(1);
	await handle.read(tail, 0, 1, size - 1);
	if (tail[0] === 10) return size;
	// invariant(01-effect-v4-core-layers-protocol-store §DiagnosticLogLive): truncate incomplete trailing NDJSON line on reopen so subsequent appends start on a clean record boundary
	const window = new Uint8Array(Math.min(size, LOG_BATCH_BYTES));
	let complete = 0;
	let end = size;
	while (end > 0) {
		const start = Math.max(0, end - window.length);
		const { bytesRead } = await handle.read(window, 0, end - start, start);
		const newline = window.subarray(0, bytesRead).lastIndexOf(10);
		if (newline !== -1) {
			complete = start + newline + 1;
			break;
		}
		end = start;
	}
	await handle.truncate(complete);
	return complete;
}

interface IndexedLogFile {
	readonly file: string;
	readonly modified: number;
	readonly size: number;
	readonly generation: number;
}

class LogFiles {
	readonly #home: string;
	readonly #threadDirectory: string | undefined;
	readonly #file: string;
	readonly #fileBytes: number;
	readonly #copies: number;
	readonly #retentionMs: number;
	readonly #totalBytes: number;
	readonly #beforeAppend: ((path: string, bytes: number) => Promise<void>) | undefined;

	constructor(options: {
		readonly home: string;
		readonly threadDirectory?: string;
		readonly file: string;
		readonly fileBytes: number;
		readonly copies: number;
		readonly retentionMs: number;
		readonly totalBytes: number;
		readonly beforeAppend?: (path: string, bytes: number) => Promise<void>;
	}) {
		this.#home = options.home;
		this.#threadDirectory = options.threadDirectory;
		this.#file = options.file;
		this.#fileBytes = options.fileBytes;
		this.#copies = options.copies;
		this.#retentionMs = options.retentionMs;
		this.#totalBytes = options.totalBytes;
		this.#beforeAppend = options.beforeAppend;
	}

	get filePath(): string {
		return this.#file;
	}

	async #rotate(): Promise<void> {
		if (this.#copies === 1) {
			await ifPresent(unlink(this.#file));
			return;
		}
		for (let generation = this.#copies - 1; generation > 0; generation--) {
			const previous = generation === 1 ? this.#file : `${this.#file}.${generation - 1}`;
			await ifPresent(rename(previous, `${this.#file}.${generation}`));
		}
	}

	async append(batch: Uint8Array, now: number): Promise<void> {
		await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
		let offset = 0;
		try {
			while (offset < batch.length) {
				const handle = await open(
					this.#file,
					fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
					0o600,
				);
				let rotate = false;
				try {
					const info = await handle.stat();
					if (!info.isFile() || info.nlink !== 1) {
						throw new Error("invalid log file");
					}
					let size = info.size;
					if (size > 0 && info.mtimeMs < now - this.#retentionMs) {
						await handle.truncate(0);
						size = 0;
					}
					size = await completeLength(handle, size);
					const end = Math.min(offset + Math.max(0, this.#fileBytes - size), batch.length);
					const start = offset;
					let boundary = end;
					while (boundary > offset && batch[boundary - 1] !== 10) {
						boundary--;
					}
					if (boundary === offset && size === 0) {
						throw new Error("log line exceeds rotation limit");
					}
					while (offset < boundary) {
						const length = boundary - offset;
						if (this.#beforeAppend) {
							await this.#beforeAppend(this.#file, length);
						}
						const { bytesWritten } = await handle.write(batch, offset, length);
						if (bytesWritten === 0) {
							throw new Error("log append made no progress");
						}
						offset += bytesWritten;
					}
					if (offset > start) {
						await handle.utimes(now / 1000, now / 1000);
					}
					rotate = offset < batch.length;
				} finally {
					await handle.close();
				}
				if (rotate) {
					await this.#rotate();
				}
			}
		} catch (error) {
			throw new LogAppendError(error, offset);
		}
	}

	async #list(directory: string, pattern: RegExp, files: IndexedLogFile[]): Promise<void> {
		const entries = await ifPresent(readdir(directory, { withFileTypes: true }));
		for (const entry of entries ?? []) {
			if (!entry.isFile()) continue;
			const match = pattern.exec(entry.name);
			if (!match) continue;
			const file = join(directory, entry.name);
			const info = await ifPresent(lstat(file));
			if (info?.isFile()) {
				files.push({
					file,
					modified: info.mtimeMs,
					size: info.size,
					generation: Number(match[1] ?? 0),
				});
			}
		}
	}

	async prune(now: number): Promise<void> {
		const files: IndexedLogFile[] = [];
		await this.#list(
			join(this.#home, "logs"),
			/^(?:daemon|broker|service)\.log(?:\.(\d+))?$/u,
			files,
		);
		const threadsDir = join(this.#home, "threads");
		const directories = await ifPresent(readdir(threadsDir, { withFileTypes: true }));
		const runners = new Set<string>();
		for (const thread of directories ?? []) {
			if (thread.isDirectory() && isThreadId(thread.name)) {
				runners.add(join(threadsDir, thread.name));
			}
		}
		if (this.#threadDirectory) runners.add(this.#threadDirectory);
		for (const runner of runners) {
			await this.#list(runner, /^runner\.log(?:\.(\d+))?$/u, files);
		}
		let total = files.reduce((sum, file) => sum + file.size, 0);
		files.sort(
			(a, b) =>
				a.modified - b.modified ||
				b.generation - a.generation ||
				Number(a.file === this.#file) - Number(b.file === this.#file) ||
				a.file.localeCompare(b.file),
		);
		for (const file of files) {
			if (file.modified >= now - this.#retentionMs && total <= this.#totalBytes) break;
			await ifPresent(unlink(file.file));
			total -= file.size;
		}
	}
}

export class DebugLogRing {
	readonly #ring: ByteBoundedRing<Uint8Array>;
	readonly #capacity: number;
	#oversizeDropped = 0;
	#oversizeDroppedBytes = 0;

	constructor(capacity = LOG_DEFAULT_RING_BYTES) {
		this.#capacity = positiveInt(capacity, "debug ring capacity");
		const maxSlots = Math.min(1 << 18, Math.max(64, Math.ceil(this.#capacity / 48)));
		this.#ring = new ByteBoundedRing<Uint8Array>({
			maxSlots,
			maxBytes: this.#capacity,
			overflow: "dropOldest",
			slabMode: "copyCompact",
			measure: (item) => ({
				overheadBytes: 0,
				logicalBytes: item.byteLength,
				buffers: [item.buffer],
			}),
			compact: (item) => Uint8Array.from(item),
		});
	}

	append(line: Uint8Array): number {
		if (line.byteLength === 0) return 0;
		if (line[line.byteLength - 1] !== 10) {
			throw new TypeError("Expected a newline-terminated debug record");
		}
		if (line.byteLength > this.#capacity) {
			const cleared = this.#ring.size;
			const clearedBytes = this.#ring.logicalBytes;
			this.#ring.clear();
			this.#oversizeDropped += cleared + 1;
			this.#oversizeDroppedBytes += clearedBytes + line.byteLength;
			return cleared + 1;
		}
		const copy = Uint8Array.from(line);
		const result = this.#ring.push(copy);
		if (!result.accepted) {
			this.#oversizeDropped += 1;
			this.#oversizeDroppedBytes += copy.byteLength;
			return 1;
		}
		return result.dropped;
	}

	snapshot(): Uint8Array {
		const total = this.#ring.logicalBytes;
		const ordered = new Uint8Array(total);
		let offset = 0;
		for (const item of this.#ring) {
			ordered.set(item, offset);
			offset += item.byteLength;
		}
		return ordered;
	}

	stats(): DebugRingStats {
		return {
			size: this.#ring.size,
			usedBytes: this.#ring.logicalBytes,
			maxBytes: this.#capacity,
			droppedCount: this.#ring.droppedCount + this.#oversizeDropped,
			droppedBytes: this.#ring.droppedBytes + this.#oversizeDroppedBytes,
		};
	}
}

interface PageBatch {
	readonly data: Uint8Array;
	length: number;
	records: number;
	reportedDrops: number;
}

export interface DiagnosticLogService<Message extends string = string> {
	readonly write: (level: LogLevel, message: Message, fields?: LogFields) => void;
	readonly writeEffect: (
		level: LogLevel,
		message: Message,
		fields?: LogFields,
	) => Effect.Effect<void, DiagnosticLogError>;
	readonly registerExtensions: (extensions: readonly { readonly name: string }[]) => void;
	readonly recordPolicyRegistration: (extensions: readonly { readonly name: string }[]) => boolean;
	readonly debugSnapshot: () => Uint8Array;
	readonly debugRingStats: () => DebugRingStats | undefined;
	readonly dropped: () => number;
	readonly storageFailures: () => number;
	readonly filePath: string;
	readonly flush: () => Effect.Effect<void, DiagnosticLogError>;
	readonly maintainRetention: () => Effect.Effect<void, DiagnosticLogError>;
	readonly close: () => Effect.Effect<void>;
}

export class DiagnosticLog extends Context.Service<DiagnosticLog, DiagnosticLogService>()(
	"@hudson/telemetry/DiagnosticLog",
) {}

export function makeDiagnosticLog<const Message extends string = string>(
	config: DiagnosticLogConfig<Message>,
): Effect.Effect<DiagnosticLogService<Message>, DiagnosticLogError, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);

		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();
		const timerNowMs = Option.isSome(timingOpt)
			? () => Number(timingOpt.value.monotonicNanos() / 1_000_000n)
			: () => clock.currentTimeMillisUnsafe();
		const sleepMs = Option.isSome(timingOpt)
			? timingOpt.value.sleep
			: (ms: number) => clock.sleep(Duration.millis(ms));

		const source = config.source;
		if (source.src === "runner" && !isThreadId(source.thread)) {
			return yield* Effect.fail(
				new DiagnosticLogError({
					code: "invalid_config",
					message: "invalid runner log thread",
				}),
			);
		}

		const preset = LOG_SOURCE_DEFAULTS[source.src];
		let fileBytes: number;
		let copies: number;
		let totalBytes: number;
		let retentionMs: number;
		let queueLimit: number;
		let ringBytes: number;
		let flushIntervalMs: number;
		try {
			fileBytes = positiveInt(config.fileBytes ?? preset.fileBytes, "fileBytes");
			copies = positiveInt(config.copies ?? preset.copies, "copies");
			totalBytes = positiveInt(config.totalBytes ?? LOG_DEFAULT_TOTAL_BYTES, "totalBytes");
			retentionMs = positiveInt(config.retentionMs ?? LOG_DEFAULT_RETENTION_MS, "retentionMs");
			queueLimit = positiveInt(config.queueRecords ?? LOG_DEFAULT_QUEUE_RECORDS, "queueRecords");
			ringBytes = positiveInt(config.ringBytes ?? LOG_DEFAULT_RING_BYTES, "ringBytes");
			flushIntervalMs = positiveInt(
				config.flushIntervalMs ?? LOG_FLUSH_INTERVAL_MS,
				"flushIntervalMs",
			);
		} catch (error) {
			return yield* Effect.fail(
				new DiagnosticLogError({
					code: "invalid_config",
					message: error instanceof Error ? error.message : String(error),
					cause: error,
				}),
			);
		}

		const maxLine = Math.min(LOG_BATCH_BYTES, fileBytes, totalBytes);
		const ring =
			source.src === "runner" || source.src === "daemon" ? new DebugLogRing(ringBytes) : undefined;
		const home = resolve(config.home);
		const threadDirectory =
			source.src === "runner"
				? resolve(config.threadDirectory ?? join(home, "threads", source.thread))
				: undefined;
		const files = new LogFiles({
			home,
			file: threadDirectory
				? join(threadDirectory, "runner.log")
				: join(home, "logs", `${source.src}.log`),
			...(threadDirectory &&
			source.src === "runner" &&
			threadDirectory !== join(home, "threads", source.thread)
				? { threadDirectory }
				: {}),
			fileBytes: Math.min(fileBytes, totalBytes),
			copies,
			totalBytes,
			retentionMs,
			...(config.beforeAppend ? { beforeAppend: config.beforeAppend } : {}),
		});

		const allowedMessages = config.messages ? new Set<string>(config.messages) : undefined;
		const extensions = new Set<string>();
		const encoder = new TextEncoder();
		const scratch = new Uint8Array(LOG_BATCH_BYTES);
		const pendingLines = new RingQueue<Uint8Array>(Math.min(256, queueLimit), queueLimit);

		interface FlushBarrier {
			readonly pruneRequired: boolean;
			readonly done: Deferred.Deferred<void, DiagnosticLogError>;
		}

		const barriers: FlushBarrier[] = [];
		const readyPages: PageBatch[] = [];
		let currentPage: PageBatch | undefined;
		let spareBuffer: Uint8Array | undefined;
		let bufferedRecords = 0;
		let pendingDropped = 0;
		let totalDropped = 0;
		let dropNotificationPending = false;
		let storageFailureCount = 0;
		let closed = false;
		let wakeSignal: Deferred.Deferred<void> = Deferred.makeUnsafe<void>();

		function signalWake(): void {
			Deferred.doneUnsafe(wakeSignal, Effect.void);
		}

		function resetWake(): Deferred.Deferred<void> {
			if (Deferred.isDoneUnsafe(wakeSignal)) {
				wakeSignal = Deferred.makeUnsafe<void>();
			}
			return wakeSignal;
		}

		function recordDrop(count: number): void {
			if (count <= 0) return;
			pendingDropped += count;
			totalDropped += count;
			const onDrop = config.onDrop;
			if (!onDrop || dropNotificationPending) return;
			dropNotificationPending = true;
			queueMicrotask(() => {
				dropNotificationPending = false;
				onDrop(totalDropped);
			});
		}

		function encodeRecord(level: LogLevel, msg: string, fields: LogFields): Uint8Array | undefined {
			const record: Record<string, RedactionValue> = {
				t: nowMs(),
				lvl: level,
				msg,
				src: source.src,
				host: config.host,
			};
			const thread = source.src === "runner" ? source.thread : fields.thread;
			if (thread && isThreadId(thread)) record.thread = thread;
			for (const key of ["conv", "sub", "durationMs", "count", "bytes"] as const) {
				const value = fields[key];
				if (typeof value === "number" && Number.isFinite(value)) record[key] = value;
			}
			if (fields.tool && diagnosticToolName(fields.tool)) {
				record.tool = redactor.diagnostic(fields.tool);
			}
			if (fields.extension && extensions.has(fields.extension)) {
				record.extension = redactor.diagnostic(fields.extension);
			}
			if (
				fields.taskId !== undefined &&
				Number.isSafeInteger(fields.taskId) &&
				fields.taskId >= 0
			) {
				record.taskId = fields.taskId;
			}
			if (fields.hostCallback && HOST_CALLBACKS.has(fields.hostCallback)) {
				record.hostCallback = fields.hostCallback;
			}
			if (fields.policyHook !== undefined && isPolicyHook(fields.policyHook)) {
				record.policyHook = fields.policyHook;
			}
			if (typeof fields.policyInstalled === "boolean") {
				record.policyInstalled = fields.policyInstalled;
			}
			if (fields.trace && /^[0-9a-f]{32}$/u.test(fields.trace)) record.trace = fields.trace;
			if (fields.span && /^[0-9a-f]{16}$/u.test(fields.span)) record.span = fields.span;
			if (config.workspace && fields.path) {
				const rel = relative(resolve(config.workspace), resolve(config.workspace, fields.path));
				if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
					record.path = rel || ".";
				}
			}
			if (fields.err && level !== "DEBUG") {
				record.err = {
					kind: redactor.diagnostic(fields.err.kind),
					message: redactor.diagnostic(fields.err.message).slice(0, 500),
				};
			}
			const serialized = `${JSON.stringify(redactor.diagnostic(record))}\n`;
			const { read, written } = encoder.encodeInto(serialized, scratch);
			if (read < serialized.length || written > maxLine) return undefined;
			return Uint8Array.from(scratch.subarray(0, written));
		}

		function sealCurrentPage(): void {
			if (!currentPage) return;
			readyPages.push(currentPage);
			currentPage = undefined;
		}

		function appendToPage(line: Uint8Array, reportedDrops: number): void {
			if (currentPage && currentPage.length + line.byteLength > LOG_BATCH_BYTES) {
				sealCurrentPage();
			}
			if (!currentPage) {
				currentPage = {
					data: spareBuffer ?? new Uint8Array(LOG_BATCH_BYTES),
					length: 0,
					records: 0,
					reportedDrops: 0,
				};
				spareBuffer = undefined;
			}
			currentPage.data.set(line, currentPage.length);
			currentPage.length += line.byteLength;
			currentPage.records += reportedDrops > 0 ? 0 : 1;
			currentPage.reportedDrops += reportedDrops;
			if (currentPage.length === LOG_BATCH_BYTES) {
				sealCurrentPage();
			}
		}

		function emitDroppedSummary(): void {
			if (pendingDropped === 0) return;
			const dropped = pendingDropped;
			let summary = encodeRecord("WARN", "log.records.dropped", { count: dropped });
			if (!summary) {
				const compact = `{"lvl":"WARN","msg":"log.records.dropped","count":${dropped}}\n`;
				const { read, written } = encoder.encodeInto(compact, scratch);
				if (read === compact.length && written <= maxLine) {
					summary = Uint8Array.from(scratch.subarray(0, written));
				}
			}
			pendingDropped = 0;
			if (summary) {
				appendToPage(summary, dropped);
			}
		}

		function drainLinesIntoPages(): void {
			while (!pendingLines.empty) {
				const line = pendingLines.shift();
				if (!line) break;
				appendToPage(line, 0);
			}
		}

		// invariant(01-effect-v4-core-layers-protocol-store §DiagnosticLogLive): single serialized writer fiber owns all page packing and disk I/O so flush/abort/close never reorder, drop, or overlap appends
		const writerLoop: Effect.Effect<void> = Effect.gen(function* () {
			let flushDue = false;
			let flushDeadlineMs: number | null = null;
			let closeDropSummaryAttempted = false;
			while (true) {
				const isClosingPass = closed;
				const activeBarriers = barriers.splice(0, barriers.length);
				const pruneRequested = activeBarriers.some((b) => b.pruneRequired);
				drainLinesIntoPages();

				if ((currentPage !== undefined || pendingDropped > 0) && flushDeadlineMs === null) {
					flushDeadlineMs = timerNowMs() + flushIntervalMs;
				}
				if (flushDeadlineMs !== null && timerNowMs() >= flushDeadlineMs) {
					flushDue = true;
				}

				if (isClosingPass || activeBarriers.length > 0 || flushDue) {
					flushDue = false;
					if (!isClosingPass || !closeDropSummaryAttempted) {
						if (isClosingPass && pendingDropped > 0) {
							closeDropSummaryAttempted = true;
						}
						emitDroppedSummary();
					}
					sealCurrentPage();
				}

				let wroteAny = false;
				let appendFailed = false;
				while (readyPages.length > 0) {
					const batch = readyPages.shift();
					if (!batch) break;
					if (isClosingPass && appendFailed) {
						recordDrop(batch.records);
						pendingDropped += batch.reportedDrops;
						bufferedRecords = Math.max(0, bufferedRecords - batch.records);
						spareBuffer = batch.data;
						continue;
					}
					const at = nowMs();
					let written = false;
					const result = yield* Effect.result(
						Effect.tryPromise({
							try: () => files.append(batch.data.subarray(0, batch.length), at),
							catch: (error) => error,
						}),
					);
					if (result._tag === "Success") {
						written = true;
						wroteAny = true;
					} else {
						appendFailed = true;
						storageFailureCount += 1;
						const error = result.failure;
						const offset = error instanceof LogAppendError ? error.committedBytes : 0;
						if (offset < batch.length) {
							let lost = 0;
							for (let i = offset; i < batch.length; i++) {
								if (batch.data[i] === 10) lost += 1;
							}
							recordDrop(Math.max(0, lost - Number(batch.reportedDrops > 0)));
							pendingDropped += batch.reportedDrops;
						}
					}
					bufferedRecords = Math.max(0, bufferedRecords - batch.records);
					spareBuffer = batch.data;
					if (written && pendingDropped > 0 && (!isClosingPass || !closeDropSummaryAttempted)) {
						if (isClosingPass) closeDropSummaryAttempted = true;
						emitDroppedSummary();
						sealCurrentPage();
					}
				}

				if (currentPage === undefined && pendingDropped === 0) {
					flushDeadlineMs = null;
				} else if (appendFailed) {
					flushDeadlineMs = timerNowMs() + flushIntervalMs;
				}

				let pruneError: DiagnosticLogError | undefined;
				if (wroteAny || pruneRequested) {
					const pruneResult = yield* Effect.result(
						Effect.tryPromise({
							try: () => files.prune(nowMs()),
							catch: (error) => error,
						}),
					);
					if (pruneResult._tag === "Failure") {
						storageFailureCount += 1;
						pruneError = new DiagnosticLogError({
							code: "append_failed",
							message:
								pruneResult.failure instanceof Error
									? pruneResult.failure.message
									: String(pruneResult.failure),
							cause: pruneResult.failure,
						});
					}
				}

				for (const barrier of activeBarriers) {
					if (barrier.pruneRequired && pruneError) {
						Deferred.doneUnsafe(barrier.done, Effect.fail(pruneError));
					} else {
						Deferred.doneUnsafe(barrier.done, Effect.void);
					}
				}

				if (isClosingPass) {
					for (const barrier of barriers.splice(0, barriers.length)) {
						Deferred.doneUnsafe(barrier.done, Effect.void);
					}
					return;
				}

				if (!pendingLines.empty || readyPages.length > 0 || barriers.length > 0 || closed) {
					continue;
				}

				const wake = resetWake();
				if (currentPage !== undefined || pendingDropped > 0) {
					const deadline = flushDeadlineMs ?? timerNowMs() + flushIntervalMs;
					flushDeadlineMs = deadline;
					const remaining = deadline - timerNowMs();
					if (remaining <= 0) {
						flushDue = true;
						continue;
					}
					const winner = yield* Effect.raceFirst(
						Deferred.await(wake).pipe(Effect.as("wake" as const)),
						sleepMs(remaining).pipe(Effect.as("timer" as const)),
					);
					if (winner === "timer") {
						flushDue = true;
					}
				} else {
					flushDeadlineMs = null;
					yield* Deferred.await(wake);
				}
			}
		});

		const writerFiber = yield* Effect.forkDetach(writerLoop, { startImmediately: true });

		function writeSync(level: LogLevel, message: Message, fields: LogFields = {}): void {
			if (closed) {
				throw new DiagnosticLogError({ code: "closed", message: "log writer is closed" });
			}
			if (allowedMessages && !allowedMessages.has(message)) {
				throw new DiagnosticLogError({
					code: "unregistered_message",
					message: `unregistered log message: ${message}`,
				});
			}
			const onDisk = LEVELS[level] >= LEVELS[config.level ?? "INFO"];
			if (!onDisk && !(level === "DEBUG" && ring !== undefined)) return;
			if (onDisk && bufferedRecords >= queueLimit && !(level === "DEBUG" && ring !== undefined)) {
				recordDrop(1);
				signalWake();
				return;
			}
			const line = encodeRecord(level, message, fields);
			if (level === "DEBUG" && line && ring) {
				ring.append(line);
			}
			if (!onDisk) return;
			if (!line || bufferedRecords >= queueLimit) {
				recordDrop(1);
				signalWake();
				return;
			}
			if (pendingLines.push(line)) {
				bufferedRecords += 1;
			} else {
				recordDrop(1);
			}
			signalWake();
		}

		function enqueueBarrier(pruneRequired: boolean): Effect.Effect<void, DiagnosticLogError> {
			return Effect.suspend(() => {
				if (closed) return Fiber.await(writerFiber).pipe(Effect.asVoid);
				const done = Deferred.makeUnsafe<void, DiagnosticLogError>();
				barriers.push({ pruneRequired, done });
				signalWake();
				return Deferred.await(done);
			});
		}

		const closeEffect: Effect.Effect<void> = Effect.uninterruptible(
			Effect.gen(function* () {
				if (closed) {
					yield* Fiber.await(writerFiber);
					return;
				}
				closed = true;
				signalWake();
				yield* Fiber.await(writerFiber);
			}),
		);

		yield* Scope.addFinalizer(scope, closeEffect);

		const service: DiagnosticLogService<Message> = {
			write: writeSync,
			writeEffect: (level, message, fields) =>
				Effect.try({
					try: () => writeSync(level, message, fields),
					catch: (error) =>
						error instanceof DiagnosticLogError
							? error
							: new DiagnosticLogError({
									code: "invalid_config",
									message: error instanceof Error ? error.message : String(error),
									cause: error,
								}),
				}),
			registerExtensions(list) {
				extensions.clear();
				for (const ext of list) extensions.add(ext.name);
			},
			recordPolicyRegistration(list) {
				if (allowedMessages && !allowedMessages.has(POLICY_REGISTRATION_MESSAGE)) {
					return false;
				}
				try {
					writeSync("INFO", POLICY_REGISTRATION_MESSAGE as Message, {
						policyInstalled: list.some((ext) => ext.name === "hudson-policy"),
					});
					return true;
				} catch {
					return false;
				}
			},
			debugSnapshot: () => ring?.snapshot() ?? new Uint8Array(0),
			debugRingStats: () => ring?.stats(),
			dropped: () => totalDropped,
			storageFailures: () => storageFailureCount,
			filePath: files.filePath,
			flush: () => enqueueBarrier(false),
			maintainRetention: () => enqueueBarrier(true),
			close: () => closeEffect,
		};

		return service;
	});
}

export function DiagnosticLogLive<const Message extends string = string>(
	config: DiagnosticLogConfig<Message>,
): Layer.Layer<DiagnosticLog, DiagnosticLogError, Redactor> {
	return Layer.effect(
		DiagnosticLog,
		makeDiagnosticLog(config) as Effect.Effect<
			DiagnosticLogService,
			DiagnosticLogError,
			Scope.Scope | Redactor
		>,
	);
}

const FATAL_SIGNALS = ["SIGHUP", "SIGQUIT", "SIGABRT", "SIGALRM", "SIGXCPU", "SIGXFSZ"] as const;
type FatalSignal = (typeof FATAL_SIGNALS)[number];

export interface FatalFlushTarget {
	readonly flush: (signal: AbortSignal) => Promise<void>;
}

let activeFatalOwner: FatalFlushTarget | undefined;

function makeClockScheduleTimer(
	sleepMs: (ms: number) => Effect.Effect<void>,
): (ms: number, callback: () => void) => Disposable {
	return (ms: number, callback: () => void): Disposable => {
		let cancelled = false;
		const fiber = Effect.runFork(
			sleepMs(ms).pipe(
				Effect.andThen(
					Effect.sync(() => {
						if (!cancelled) {
							callback();
						}
					}),
				),
			),
		);
		return {
			[Symbol.dispose]() {
				if (cancelled) return;
				cancelled = true;
				fiber.interruptUnsafe();
			},
		};
	};
}

export function installFatalLogFlush(
	target: FatalFlushTarget,
	deadlineMs: number,
	options?: {
		readonly clock?: Clock.Clock;
		readonly scheduleTimer?: (ms: number, callback: () => void) => Disposable;
		readonly onTerminate?: (signal?: FatalSignal) => void;
	},
): Disposable {
	if (activeFatalOwner !== undefined) {
		throw new DiagnosticLogError({
			code: "fatal_already_registered",
			message: "A process log writer already owns fatal flushing",
		});
	}
	if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
		throw new RangeError("Invalid fatal log flush deadline");
	}
	const scheduleTimer =
		options?.scheduleTimer ??
		makeClockScheduleTimer((ms) =>
			options?.clock ? options.clock.sleep(Duration.millis(ms)) : Effect.sleep(Duration.millis(ms)),
		);

	const cleanups: (() => void)[] = [];
	let disposed = false;
	const lifetime = new AbortController();
	let finishing: (() => void) | undefined;

	function disposeListeners(): void {
		if (disposed) return;
		disposed = true;
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			fn?.();
		}
	}

	function terminate(signal?: FatalSignal): void {
		disposeListeners();
		activeFatalOwner = undefined;
		if (options?.onTerminate) {
			options.onTerminate(signal);
			return;
		}
		if (signal) {
			try {
				process.kill(process.pid, signal);
			} catch {
				process.exit(128 + osConstants.signals[signal]);
			}
		} else {
			const code = Number(process.exitCode);
			process.exit(Number.isInteger(code) && code > 0 ? code : 1);
		}
	}

	function triggerFatal(signal?: FatalSignal): void {
		if (finishing) {
			finishing();
			return;
		}
		if (!signal && !Number(process.exitCode)) {
			process.exitCode = 1;
		}
		let complete = false;
		let deadlineTimer: Disposable | undefined;
		const finish = () => {
			if (complete) return;
			complete = true;
			deadlineTimer?.[Symbol.dispose]();
			lifetime.abort();
			terminate(signal);
		};
		deadlineTimer = scheduleTimer(deadlineMs, finish);
		finishing = finish;
		void target.flush(lifetime.signal).then(finish, finish);
	}

	const onUncaught = () => triggerFatal();
	activeFatalOwner = target;
	try {
		process.on("uncaughtException", onUncaught);
		cleanups.push(() => process.off("uncaughtException", onUncaught));
		for (const signal of FATAL_SIGNALS) {
			if (!(signal in osConstants.signals) || process.listenerCount(signal) > 0) continue;
			const handler = () => {
				if (process.listenerCount(signal) === 1) {
					triggerFatal(signal);
				}
			};
			process.on(signal, handler);
			cleanups.push(() => process.off(signal, handler));
		}
	} catch (error) {
		disposeListeners();
		activeFatalOwner = undefined;
		throw error;
	}

	return {
		[Symbol.dispose]() {
			if (finishing || disposed) return;
			disposeListeners();
			activeFatalOwner = undefined;
		},
	};
}

export function installScopedFatalLogFlush(
	log: Pick<DiagnosticLogService, "flush">,
	deadlineMs: number,
	options?: {
		readonly onTerminate?: (signal?: FatalSignal) => void;
	},
): Effect.Effect<void, DiagnosticLogError, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const sleepMs = Option.isSome(timingOpt)
			? timingOpt.value.sleep
			: (ms: number) => clock.sleep(Duration.millis(ms));
		const scheduleTimer = makeClockScheduleTimer(sleepMs);
		const target: FatalFlushTarget = {
			flush: (signal) => Effect.runPromise(log.flush(), { signal }).catch(() => undefined),
		};
		const handle = yield* Effect.try({
			try: () =>
				installFatalLogFlush(target, deadlineMs, {
					scheduleTimer,
					...(options?.onTerminate !== undefined ? { onTerminate: options.onTerminate } : {}),
				}),
			catch: (error) =>
				error instanceof DiagnosticLogError
					? error
					: new DiagnosticLogError({
							code: "invalid_config",
							message: error instanceof Error ? error.message : String(error),
							cause: error,
						}),
		});
		yield* Scope.addFinalizer(
			scope,
			Effect.sync(() => {
				handle[Symbol.dispose]();
			}),
		);
	});
}
