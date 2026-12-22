import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	readFileSync,
	readSync,
	rmSync,
	statfsSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import { CROCKFORD_ULID } from "@hudson/shared/identity";
import {
	FenceSupersededError,
	type ProcessIdentity,
	type StorageFailure,
	StoreError,
} from "@hudson/store/errors";
import {
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	readProcessIdentitySync,
} from "@hudson/store/fs";
import {
	type ByteRedactionStream,
	createByteRedactionStream,
} from "@hudson/telemetry/redact-stream";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { RunnerError } from "./types.ts";

const MAX_SPILL_DISK_FLOOR_BYTES = 5 * 1024 * 1024 * 1024;
const SPILL_DISK_FLOOR_RATIO = 0.01;
export const DEFAULT_SPILL_TAIL_BYTES = 262_144;
const DEFAULT_SPILL_SEGMENT_BYTES = 1_048_576;
export const DEFAULT_MAX_SPILL_TOTAL_BYTES = 256 * 1024 * 1024;
const FLOOR_CHECK_INTERVAL_BYTES = 65_536;
const READ_CHUNK_BYTES = 65_536;

interface StatfsLike {
	readonly bsize: number;
	readonly blocks: number;
	readonly bavail: number;
}

interface SpillDiskFloorStatus {
	readonly ok: boolean;
	readonly availableBytes: number;
	readonly totalBytes: number;
	readonly floorBytes: number;
}

function computeSpillDiskFloorBytes(stats: StatfsLike, incomingBytes = 0): SpillDiskFloorStatus {
	const bsize = Math.max(0, Number(stats.bsize) || 0);
	const blocks = Math.max(0, Number(stats.blocks) || 0);
	const bavail = Math.max(0, Number(stats.bavail) || 0);
	const totalBytes = bsize * blocks;
	const availableBytes = bsize * bavail;
	const floorBytes = Math.min(
		MAX_SPILL_DISK_FLOOR_BYTES,
		Math.floor(totalBytes * SPILL_DISK_FLOOR_RATIO),
	);
	const remainingAfter = availableBytes - Math.max(0, incomingBytes);
	return {
		ok: availableBytes > floorBytes && remainingAfter >= floorBytes,
		availableBytes,
		totalBytes,
		floorBytes,
	};
}

export function checkSpillDiskFloor(
	path: string,
	incomingBytes = 0,
	statfsFn: (target: string) => StatfsLike = statfsSync,
): SpillDiskFloorStatus {
	try {
		return computeSpillDiskFloorBytes(statfsFn(path), incomingBytes);
	} catch {
		return { ok: false, availableBytes: 0, totalBytes: 0, floorBytes: 0 };
	}
}

export function ensureCommandDiskPaths(
	threadDir: string,
	cmdId: string,
): { readonly dir: string; readonly outPath: string; readonly exitPath: string } {
	const root = ensurePrivateDirectorySync(join(threadDir, "commands"), {
		recursive: true,
		stopAt: threadDir,
	});
	const dir = ensurePrivateDirectorySync(join(root.canonicalPath, cmdId), {
		stopAt: root.canonicalPath,
	}).canonicalPath;
	return {
		dir,
		outPath: join(dir, "out"),
		exitPath: join(dir, "exit"),
	};
}

export function openExistingCommandOutputReadFd(
	threadDir: string,
	cmdId: string,
): { readonly readFd: number; readonly exitPath: string } {
	const paths = ensureCommandDiskPaths(threadDir, cmdId);
	return {
		readFd: openPrivateFileSync(paths.outPath, fsConstants.O_RDONLY, paths.dir),
		exitPath: paths.exitPath,
	};
}

export function readDiskExitReceipt(
	threadDir: string | undefined,
	cmdId: string,
): number | undefined {
	if (!threadDir) return undefined;
	const exitPath = join(threadDir, "commands", cmdId, "exit");
	const st = lstatSync(exitPath, { throwIfNoEntry: false });
	if (!st?.isFile()) return undefined;
	try {
		const raw = readFileSync(exitPath, "utf8").trim();
		if (!/^\d+$/u.test(raw)) return undefined;
		const parsed = Number(raw);
		return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 255 ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function mapStoreError(error: StorageFailure | unknown): RunnerError {
	if (error instanceof RunnerError) return error;
	if (error instanceof FenceSupersededError) {
		return new RunnerError({ code: "fence_lost", message: error.message });
	}
	if (error instanceof StoreError) {
		if (error.code === "aborted") {
			return new RunnerError({ code: "aborted", message: error.message });
		}
		return new RunnerError({ code: "storage_failed", message: error.message });
	}
	return new RunnerError({
		code: "storage_failed",
		message: error instanceof Error ? error.message : String(error),
	});
}

export function parseJsonRecord(
	raw: string | null | undefined,
): Record<string, unknown> | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function isEsrchError(error: unknown): boolean {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		(error as { readonly code?: unknown }).code === "ESRCH"
	);
}

export function defaultVerifyProcessIdentity(
	pid: number,
): Effect.Effect<ProcessIdentity | undefined> {
	return Effect.sync(() => {
		try {
			return readProcessIdentitySync(pid);
		} catch {
			return undefined;
		}
	});
}

export function defaultIsProcessAlive(pid: number): Effect.Effect<boolean> {
	return Effect.sync(() => {
		if (!Number.isSafeInteger(pid) || pid <= 1) return false;
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			return !isEsrchError(error);
		}
	});
}

export function defaultSignalProcessGroup(
	pgid: number,
	signal: "SIGTERM" | "SIGKILL",
): Effect.Effect<boolean> {
	return Effect.sync(() => {
		if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
		try {
			process.kill(-pgid, signal);
			return true;
		} catch (error) {
			if (isEsrchError(error)) return false;
			try {
				process.kill(pgid, signal);
				return true;
			} catch {
				return false;
			}
		}
	});
}

export function createPrivateFifo(fifoPath: string): void {
	const existing = lstatSync(fifoPath, { throwIfNoEntry: false });
	if (existing !== undefined) {
		if (existing.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink at ${fifoPath}`);
		rmSync(fifoPath, { force: true });
	}
	const mkfifoBin = existsSync("/usr/bin/mkfifo")
		? "/usr/bin/mkfifo"
		: existsSync("/bin/mkfifo")
			? "/bin/mkfifo"
			: "mkfifo";
	execFileSync(mkfifoBin, ["-m", "0600", fifoPath], { stdio: ["ignore", "ignore", "pipe"] });
	chmodSync(fifoPath, 0o600);
	const st = lstatSync(fifoPath, { bigint: true });
	if (!st.isFIFO() || st.isSymbolicLink()) throw new Error(`Expected a named FIFO at ${fifoPath}`);
}

export function awaitCommandTeeDone(
	threadDir: string,
	cmdId: string,
	isProcessAlive: (pid: number) => Effect.Effect<boolean>,
): Effect.Effect<void> {
	const hasDone = (): boolean =>
		lstatSync(join(threadDir, "commands", cmdId, "tee.done"), {
			throwIfNoEntry: false,
		})?.isFile() === true;
	const readTeePid = (): number | undefined => {
		const pidPath = join(threadDir, "commands", cmdId, "tee.pid");
		if (!lstatSync(pidPath, { throwIfNoEntry: false })?.isFile()) return undefined;
		try {
			const raw = readFileSync(pidPath, "utf8").trim();
			if (!/^\d+$/u.test(raw)) return undefined;
			const parsed = Number(raw);
			return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : undefined;
		} catch {
			return undefined;
		}
	};
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		if (hasDone()) return;
		const teePid = readTeePid();
		if (teePid === undefined) return;
		const deadline = clock.currentTimeMillisUnsafe() + 5_000;
		while (!hasDone()) {
			if (!(yield* isProcessAlive(teePid))) break;
			if (clock.currentTimeMillisUnsafe() >= deadline) break;
			yield* clock.sleep(Duration.millis(20));
		}
	});
}

const RFC32 = "abcdefghijklmnopqrstuvwxyz234567";

export function deriveCommandId(threadId: string, requestId: string): string {
	const seed = derivedKey("hudson.command.id.v1", threadId, requestId);
	let out = "cmd_";
	for (let i = 0; i < seed.length; i++) {
		const idx = RFC32.indexOf(seed.charAt(i));
		const mapped = idx < 0 ? 0 : i === 0 ? idx & 7 : idx;
		out += CROCKFORD_ULID.charAt(mapped);
	}
	return out;
}

const textEncoder = new TextEncoder();

export function createCommandRedactorStream(
	redactor:
		| {
				readonly thread: (text: string) => string;
				readonly threadStream?: () => ByteRedactionStream;
		  }
		| undefined,
): ByteRedactionStream {
	if (redactor?.threadStream !== undefined) {
		return createByteRedactionStream(redactor.threadStream());
	}
	const patternStream = createByteRedactionStream();
	if (redactor === undefined) return patternStream;
	const streamDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
	return {
		push(chunk) {
			const redacted = patternStream.push(chunk);
			if (redacted.byteLength === 0) return redacted;
			return textEncoder.encode(redactor.thread(streamDecoder.decode(redacted, { stream: true })));
		},
		flush() {
			const tail = patternStream.flush();
			const prefix =
				tail.byteLength > 0 ? redactor.thread(streamDecoder.decode(tail, { stream: true })) : "";
			const suffix = redactor.thread(streamDecoder.decode());
			const combined = `${prefix}${suffix}`;
			return combined.length > 0 ? textEncoder.encode(combined) : new Uint8Array(0);
		},
	};
}

export function writeDiskCommandMeta(
	threadDir: string | undefined,
	cmdId: string,
	data: Readonly<Record<string, unknown>>,
): void {
	if (!threadDir) return;
	try {
		const paths = ensureCommandDiskPaths(threadDir, cmdId);
		atomicPublishSync(
			join(paths.dir, "meta.json"),
			`${canonicalJson({ schemaVersion: 1, ...data })}\n`,
			paths.dir,
		);
	} catch {
		// invariant(commands): disk sidecar metadata is best-effort because thread_commands and thread_events in SQLite are authoritative.
	}
}

interface SpillSegment {
	readonly path: string;
	readonly startOffset: number;
	readonly length: number;
}

interface TailChunk {
	readonly startOffset: number;
	readonly bytes: Uint8Array;
}

interface CommandSpillOptions {
	readonly cmdId: string;
	readonly threadDir?: string;
	readonly writeOutFile: boolean;
	readonly tailCapBytes?: number;
	readonly segmentMaxBytes?: number;
	readonly maxDiskSpillBytes?: number;
	readonly statfsFn?: (target: string) => StatfsLike;
	readonly fallbackSpillRoot?: string;
}

export interface CommandSpillWriter {
	readonly totalBytes: () => number;
	readonly outPath: () => string | undefined;
	readonly exitPath: () => string | undefined;
	readonly diskTruncated: () => boolean;
	readonly append: (bytes: Uint8Array) => void;
	readonly readDelta: (cursorBytes: number) => {
		readonly deltaOutput: string;
		readonly nextCursorBytes: number;
	};
	readonly readSmallBytes: (maxBytes: number) => Uint8Array<ArrayBuffer> | undefined;
	readonly streamChunks: () => AsyncIterable<Uint8Array> | undefined;
	readonly close: () => void;
	readonly dispose: () => void;
}

export function writeAllSync(fd: number, bytes: Uint8Array): void {
	let offset = 0;
	while (offset < bytes.byteLength) {
		const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
		if (written <= 0) {
			throw new Error("Short write to command spill file");
		}
		offset += written;
	}
}

export function createCommandSpillWriter(options: CommandSpillOptions): CommandSpillWriter {
	const tailCapBytes = Math.max(4096, options.tailCapBytes ?? DEFAULT_SPILL_TAIL_BYTES);
	const segmentMaxBytes = Math.max(8192, options.segmentMaxBytes ?? DEFAULT_SPILL_SEGMENT_BYTES);
	const maxDiskSpillBytes = Math.max(
		segmentMaxBytes,
		options.maxDiskSpillBytes ?? DEFAULT_MAX_SPILL_TOTAL_BYTES,
	);
	const statfsFn = options.statfsFn ?? statfsSync;

	let diskPaths:
		| { readonly dir: string; readonly outPath: string; readonly exitPath: string }
		| undefined;
	let outWriteFd: number | undefined;
	let outWrittenBytes = 0;
	let diskStopped = false;
	let bytesSinceFloorCheck = 0;

	if (options.threadDir !== undefined) {
		diskPaths = ensureCommandDiskPaths(options.threadDir, options.cmdId);
		if (options.writeOutFile) {
			const floor = checkSpillDiskFloor(diskPaths.dir, 0, statfsFn);
			if (floor.ok) {
				try {
					outWriteFd = openPrivateFileSync(
						diskPaths.outPath,
						fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
						diskPaths.dir,
					);
				} catch {
					diskStopped = true;
				}
			} else {
				diskStopped = true;
			}
		}
	}

	let fallbackDir: string | undefined;
	const segments: SpillSegment[] = [];
	let activeSegFd: number | undefined;
	let activeSegPath: string | undefined;
	let activeSegStart = 0;
	let activeSegLen = 0;
	let segmentTotalBytes = 0;

	let total = 0;
	const tailChunks: TailChunk[] = [];
	let tailStart = 0;
	let tailBytes = 0;

	const closeSegmentWriter = (): void => {
		if (activeSegFd !== undefined && activeSegPath !== undefined) {
			const fd = activeSegFd;
			const path = activeSegPath;
			activeSegFd = undefined;
			activeSegPath = undefined;
			if (activeSegLen > 0) {
				segments.push({ path, startOffset: activeSegStart, length: activeSegLen });
			}
			activeSegLen = 0;
			try {
				closeSync(fd);
			} catch {
				// invariant(commands): closing an already-closed spill segment descriptor is safe to ignore.
			}
		}
	};

	const ensureFallbackDir = (): string | undefined => {
		if (fallbackDir !== undefined) return fallbackDir;
		const baseRoot = options.fallbackSpillRoot ?? tmpdir();
		try {
			const root = ensurePrivateDirectorySync(baseRoot, { recursive: true });
			const dir = ensurePrivateDirectorySync(
				join(root.canonicalPath, `hc-spill-${randomBytes(8).toString("hex")}`),
				{ stopAt: root.canonicalPath },
			).canonicalPath;
			fallbackDir = dir;
			return dir;
		} catch {
			diskStopped = true;
			return undefined;
		}
	};

	const checkDiskAllowance = (dir: string, incoming: number, alreadyWritten: number): boolean => {
		if (diskStopped) return false;
		if (alreadyWritten + incoming > maxDiskSpillBytes) {
			diskStopped = true;
			return false;
		}
		bytesSinceFloorCheck += incoming;
		if (bytesSinceFloorCheck >= FLOOR_CHECK_INTERVAL_BYTES || alreadyWritten === 0) {
			bytesSinceFloorCheck = 0;
			if (!checkSpillDiskFloor(dir, incoming, statfsFn).ok) {
				diskStopped = true;
				return false;
			}
		}
		return true;
	};

	const flushChunkToSegment = (chunk: TailChunk): void => {
		if (diskStopped || diskPaths !== undefined) return;
		const dir = ensureFallbackDir();
		if (dir === undefined) return;
		if (!checkDiskAllowance(dir, chunk.bytes.byteLength, segmentTotalBytes)) return;
		try {
			if (activeSegFd === undefined || activeSegLen + chunk.bytes.byteLength > segmentMaxBytes) {
				closeSegmentWriter();
				const nextName = `seg-${String(segments.length).padStart(6, "0")}.bin`;
				const segPath = join(dir, nextName);
				activeSegFd = openPrivateFileSync(
					segPath,
					fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
					dir,
				);
				activeSegPath = segPath;
				activeSegStart = chunk.startOffset;
				activeSegLen = 0;
			}
			writeAllSync(activeSegFd, chunk.bytes);
			activeSegLen += chunk.bytes.byteLength;
			segmentTotalBytes += chunk.bytes.byteLength;
		} catch {
			diskStopped = true;
			closeSegmentWriter();
		}
	};

	const append = (bytes: Uint8Array): void => {
		if (bytes.byteLength === 0) return;
		const startOffset = total;
		const copy = bytes.slice();
		total += copy.byteLength;

		if (outWriteFd !== undefined && diskPaths !== undefined) {
			if (checkDiskAllowance(diskPaths.dir, copy.byteLength, outWrittenBytes)) {
				try {
					writeAllSync(outWriteFd, copy);
					outWrittenBytes += copy.byteLength;
				} catch {
					diskStopped = true;
				}
			}
		}

		tailChunks.push({ startOffset, bytes: copy });
		tailBytes += copy.byteLength;
		while (tailChunks.length > 1 && tailBytes > tailCapBytes) {
			const evicted = tailChunks.shift();
			if (evicted === undefined) break;
			tailBytes -= evicted.bytes.byteLength;
			tailStart = evicted.startOffset + evicted.bytes.byteLength;
			flushChunkToSegment(evicted);
		}
		if (tailChunks.length === 1 && tailBytes > tailCapBytes) {
			const single = tailChunks[0];
			if (single !== undefined) {
				flushChunkToSegment(single);
				const excess = single.bytes.byteLength - tailCapBytes;
				tailChunks[0] = {
					startOffset: single.startOffset + excess,
					bytes: single.bytes.subarray(excess),
				};
				tailStart = single.startOffset + excess;
				tailBytes = tailCapBytes;
			}
		}
	};

	const readRangeFromFile = (
		filePath: string,
		parentDir: string,
		fileOffset: number,
		length: number,
		onChunk: (slice: Uint8Array) => void,
	): number => {
		let fd: number | undefined;
		let readTotal = 0;
		try {
			fd = openPrivateFileSync(filePath, fsConstants.O_RDONLY, parentDir);
			const buf = new Uint8Array(Math.min(READ_CHUNK_BYTES, Math.max(1, length)));
			while (readTotal < length) {
				const toRead = Math.min(buf.byteLength, length - readTotal);
				const n = readSync(fd, buf, 0, toRead, fileOffset + readTotal);
				if (n <= 0) break;
				onChunk(buf.subarray(0, n));
				readTotal += n;
			}
		} catch {
			return readTotal;
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// invariant(commands): ignore close error after bounded spill read.
				}
			}
		}
		return readTotal;
	};

	const visitRange = (start: number, end: number, onChunk: (slice: Uint8Array) => void): void => {
		let cursor = start;
		if (cursor < tailStart) {
			const diskLimit = options.writeOutFile ? outWrittenBytes : total;
			if (diskPaths !== undefined && diskLimit > cursor) {
				const fileStop = Math.min(end, tailStart, diskLimit);
				if (fileStop > cursor) {
					cursor += readRangeFromFile(
						diskPaths.outPath,
						diskPaths.dir,
						cursor,
						fileStop - cursor,
						onChunk,
					);
				}
			} else if (fallbackDir !== undefined) {
				const allSegs: readonly SpillSegment[] =
					activeSegPath !== undefined && activeSegLen > 0
						? [
								...segments,
								{ path: activeSegPath, startOffset: activeSegStart, length: activeSegLen },
							]
						: segments;
				for (const seg of allSegs) {
					const segEnd = seg.startOffset + seg.length;
					if (segEnd <= cursor) continue;
					if (seg.startOffset >= Math.min(end, tailStart)) break;
					const readStart = Math.max(cursor, seg.startOffset);
					const readStop = Math.min(end, tailStart, segEnd);
					if (readStop > readStart) {
						cursor += readRangeFromFile(
							seg.path,
							fallbackDir,
							readStart - seg.startOffset,
							readStop - readStart,
							onChunk,
						);
					}
				}
			}
		}
		const tailBegin = Math.max(cursor, tailStart);
		for (const chunk of tailChunks) {
			const chunkEnd = chunk.startOffset + chunk.bytes.byteLength;
			if (chunkEnd <= tailBegin) continue;
			if (chunk.startOffset >= end) break;
			const from = Math.max(0, tailBegin - chunk.startOffset);
			const to = Math.min(chunk.bytes.byteLength, end - chunk.startOffset);
			if (to > from) {
				onChunk(chunk.bytes.subarray(from, to));
			}
		}
	};

	const readDelta = (
		cursorBytes: number,
	): { readonly deltaOutput: string; readonly nextCursorBytes: number } => {
		const clamped = Math.max(0, Math.min(cursorBytes, total));
		if (clamped >= total) {
			return { deltaOutput: "", nextCursorBytes: total };
		}
		const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
		const parts: string[] = [];
		visitRange(clamped, total, (slice) => {
			parts.push(decoder.decode(slice, { stream: true }));
		});
		const tailText = decoder.decode();
		if (tailText.length > 0) parts.push(tailText);
		return { deltaOutput: parts.join(""), nextCursorBytes: total };
	};

	const readSmallBytes = (maxBytes: number): Uint8Array<ArrayBuffer> | undefined => {
		if (total > maxBytes || tailStart > 0) return undefined;
		const out = new Uint8Array(new ArrayBuffer(total));
		let offset = 0;
		for (const chunk of tailChunks) {
			out.set(chunk.bytes, offset);
			offset += chunk.bytes.byteLength;
		}
		return out;
	};

	const streamChunks = (): AsyncIterable<Uint8Array> | undefined => {
		if (total === 0) return undefined;
		const snapshotTotal = total;
		return {
			async *[Symbol.asyncIterator]() {
				const buffered: Uint8Array[] = [];
				let pos = 0;
				while (pos < snapshotTotal) {
					const windowEnd = Math.min(snapshotTotal, pos + READ_CHUNK_BYTES);
					visitRange(pos, windowEnd, (slice) => {
						buffered.push(slice.slice());
					});
					if (buffered.length === 0) break;
					for (const piece of buffered) yield piece;
					buffered.length = 0;
					pos = windowEnd;
				}
			},
		};
	};

	const close = (): void => {
		if (outWriteFd !== undefined) {
			const fd = outWriteFd;
			outWriteFd = undefined;
			try {
				closeSync(fd);
			} catch {
				// invariant(commands): ignore already-closed command output descriptor.
			}
		}
		closeSegmentWriter();
	};

	const dispose = (): void => {
		close();
		if (fallbackDir !== undefined) {
			const dir = fallbackDir;
			fallbackDir = undefined;
			try {
				const st = lstatSync(dir, { throwIfNoEntry: false });
				if (st?.isDirectory() && !st.isSymbolicLink()) {
					rmSync(dir, { recursive: true, force: true });
				}
			} catch {
				// invariant(commands): temporary spill cleanup is best-effort during shutdown.
			}
		}
	};

	return {
		totalBytes: () => total,
		outPath: () => {
			if (diskPaths === undefined) return undefined;
			if (outWrittenBytes > 0) return diskPaths.outPath;
			if (!options.writeOutFile && total > 0) {
				const st = lstatSync(diskPaths.outPath, { throwIfNoEntry: false });
				if (st?.isFile() && st.size >= total) return diskPaths.outPath;
			}
			return undefined;
		},
		exitPath: () => diskPaths?.exitPath,
		diskTruncated: () => diskStopped,
		append,
		readDelta,
		readSmallBytes,
		streamChunks,
		close,
		dispose,
	};
}
