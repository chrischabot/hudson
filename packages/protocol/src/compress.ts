import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
	DEFAULT_COMPRESS_CHUNK_BYTES,
	DEFAULT_MAX_DECODED_BYTES,
	DEFAULT_MAX_ENCODED_BYTES,
	MAX_FRAME_PREFIX_BYTES,
} from "./limits.ts";

type CompressionAlgorithm = "deflate-raw" | "gzip" | "zstd";

export class DecodedLimitExceededError extends Data.TaggedError("DecodedLimitExceededError")<{
	readonly algorithm: CompressionAlgorithm | "none";
	readonly limit: number;
	readonly observedBytes: number;
	readonly message: string;
}> {}

export class EncodedLimitExceededError extends Data.TaggedError("EncodedLimitExceededError")<{
	readonly algorithm: CompressionAlgorithm | "none";
	readonly limit: number;
	readonly observedBytes: number;
	readonly message: string;
}> {}

export class CompressionUnsupportedError extends Data.TaggedError("CompressionUnsupportedError")<{
	readonly algorithm: string;
	readonly message: string;
}> {}

export class CompressionAbortedError extends Data.TaggedError("CompressionAbortedError")<{
	readonly algorithm: CompressionAlgorithm;
	readonly operation: "compress" | "decompress";
	readonly message: string;
	readonly cause?: unknown | undefined;
}> {}

export class CompressionError extends Data.TaggedError("CompressionError")<{
	readonly algorithm: CompressionAlgorithm;
	readonly operation: "compress" | "decompress";
	readonly message: string;
	readonly cause?: unknown | undefined;
}> {}

export type CompressError =
	| DecodedLimitExceededError
	| EncodedLimitExceededError
	| CompressionUnsupportedError
	| CompressionAbortedError
	| CompressionError;

export interface CompressOptions {
	readonly maxEncodedBytes?: number;
	readonly inputChunkBytes?: number;
	readonly signal?: AbortSignal;
}

interface DecompressOptions {
	readonly maxDecodedBytes?: number;
	readonly maxEncodedBytes?: number;
	readonly inputChunkBytes?: number;
	readonly signal?: AbortSignal;
}

interface NodeZlibTransform {
	readonly bytesWritten?: number;
	on(event: "data", listener: (chunk: Uint8Array) => void): this;
	on(event: "drain", listener: () => void): this;
	on(event: "end", listener: () => void): this;
	on(event: "error", listener: (error: unknown) => void): this;
	on(event: "close", listener: () => void): this;
	write(chunk: Uint8Array): boolean;
	end(chunk?: Uint8Array): void;
	pause(): this;
	resume(): this;
	destroy(error?: Error): void;
}

interface NodeZlibOptions {
	readonly chunkSize?: number;
	readonly maxOutputLength?: number;
}

interface NodeZlibModule {
	readonly createDeflateRaw?: (options?: NodeZlibOptions) => NodeZlibTransform;
	readonly createInflateRaw?: (options?: NodeZlibOptions) => NodeZlibTransform;
	readonly createGzip?: (options?: NodeZlibOptions) => NodeZlibTransform;
	readonly createGunzip?: (options?: NodeZlibOptions) => NodeZlibTransform;
	readonly createZstdCompress?: (options?: NodeZlibOptions) => NodeZlibTransform;
	readonly createZstdDecompress?: (options?: NodeZlibOptions) => NodeZlibTransform;
}

const EMPTY_BYTES = new Uint8Array(0);
const MIN_ZLIB_CHUNK_SIZE = 64;
const MIN_WEB_PACE_CHUNK_SIZE = 32;
const MAX_WEB_DECOMPRESS_PACE_CHUNK_SIZE = 64;

function getNodeZlib(): NodeZlibModule | undefined {
	const proc = (
		globalThis as {
			readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
		}
	).process;
	if (typeof proc?.getBuiltinModule !== "function") return undefined;
	try {
		const mod = proc.getBuiltinModule("node:zlib");
		return typeof mod === "object" && mod !== null ? (mod as NodeZlibModule) : undefined;
	} catch {
		return undefined;
	}
}

function isValidNonNegativeBound(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FRAME_PREFIX_BYTES;
}

function isValidPositiveChunkSize(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 1 && value <= MAX_FRAME_PREFIX_BYTES;
}

function inspectZstdOutputLowerBound(input: Uint8Array): number | undefined {
	let pos = 0;
	let minOutput = 0;
	const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
	while (pos < input.byteLength) {
		if (pos + 4 > input.byteLength) return undefined;
		const magic = view.getUint32(pos, true);
		if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
			if (pos + 8 > input.byteLength) return undefined;
			pos += 8 + view.getUint32(pos + 4, true);
			if (pos > input.byteLength) return undefined;
			continue;
		}
		if (magic !== 0xfd2fb528) return undefined;
		pos += 4;
		if (pos >= input.byteLength) return undefined;
		const fhd = input[pos++] ?? 0;
		const fcsFlag = (fhd >>> 6) & 3;
		const singleSegment = ((fhd >>> 5) & 1) === 1;
		const contentChecksum = ((fhd >>> 2) & 1) === 1;
		const dictIdFlag = fhd & 3;
		if (!singleSegment) {
			if (pos >= input.byteLength) return undefined;
			pos += 1;
		}
		const dictIdBytes = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
		pos += dictIdBytes;
		const fcsBytes =
			fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
		if (pos + fcsBytes > input.byteLength) return undefined;
		let frameDeclaredSize: number | undefined;
		if (fcsBytes === 1) frameDeclaredSize = view.getUint8(pos);
		else if (fcsBytes === 2) frameDeclaredSize = view.getUint16(pos, true) + 256;
		else if (fcsBytes === 4) frameDeclaredSize = view.getUint32(pos, true);
		else if (fcsBytes === 8) frameDeclaredSize = Number(view.getBigUint64(pos, true));
		pos += fcsBytes;
		if (frameDeclaredSize !== undefined) {
			minOutput += frameDeclaredSize;
		}
		let lastBlock = false;
		while (!lastBlock) {
			if (pos + 3 > input.byteLength) return undefined;
			const bh = (input[pos] ?? 0) | ((input[pos + 1] ?? 0) << 8) | ((input[pos + 2] ?? 0) << 16);
			pos += 3;
			lastBlock = (bh & 1) === 1;
			const blockType = (bh >>> 1) & 3;
			const blockSize = bh >>> 3;
			if (blockType === 0) {
				if (frameDeclaredSize === undefined) minOutput += blockSize;
				pos += blockSize;
			} else if (blockType === 1) {
				if (frameDeclaredSize === undefined) minOutput += blockSize;
				pos += 1;
			} else if (blockType === 2) {
				if (frameDeclaredSize === undefined && pos < input.byteLength) {
					const blockEnd = Math.min(pos + blockSize, input.byteLength);
					const lb = input[pos] ?? 0;
					const lbt = lb & 3;
					const sf = (lb >>> 2) & 3;
					let regenSize = 0;
					let litPayloadBytes = 0;
					let litHeaderBytes = 0;
					if (lbt === 0 || lbt === 1) {
						if ((sf & 1) === 0) {
							regenSize = lb >>> 3;
							litHeaderBytes = 1;
						} else if (sf === 1 && pos + 1 < blockEnd) {
							regenSize = (lb >>> 4) | ((input[pos + 1] ?? 0) << 4);
							litHeaderBytes = 2;
						} else if (sf === 3 && pos + 2 < blockEnd) {
							regenSize = (lb >>> 4) | ((input[pos + 1] ?? 0) << 4) | ((input[pos + 2] ?? 0) << 12);
							litHeaderBytes = 3;
						}
						litPayloadBytes = lbt === 0 ? regenSize : 1;
					} else {
						if ((sf === 0 || sf === 1) && pos + 2 < blockEnd) {
							const v = (lb >>> 4) | ((input[pos + 1] ?? 0) << 4) | ((input[pos + 2] ?? 0) << 12);
							regenSize = v & 0x3ff;
							litPayloadBytes = (v >>> 10) & 0x3ff;
							litHeaderBytes = 3;
						} else if (sf === 2 && pos + 3 < blockEnd) {
							const v =
								(lb >>> 4) |
								((input[pos + 1] ?? 0) << 4) |
								((input[pos + 2] ?? 0) << 12) |
								((input[pos + 3] ?? 0) << 20);
							regenSize = v & 0x3fff;
							litPayloadBytes = (v >>> 14) & 0x3fff;
							litHeaderBytes = 4;
						} else if (sf === 3 && pos + 4 < blockEnd) {
							const v =
								(lb >>> 4) |
								((input[pos + 1] ?? 0) << 4) |
								((input[pos + 2] ?? 0) << 12) |
								(((input[pos + 3] ?? 0) << 20) + (input[pos + 4] ?? 0) * 0x1000_0000);
							regenSize = v & 0x3ffff;
							litPayloadBytes = Math.floor(v / 0x4_0000) & 0x3ffff;
							litHeaderBytes = 5;
						}
					}
					let seqLowerBound = 0;
					if (litHeaderBytes > 0) {
						const seqPos = pos + litHeaderBytes + litPayloadBytes;
						if (seqPos < blockEnd) {
							const b0 = input[seqPos] ?? 0;
							let numSeq = 0;
							if (b0 === 0) {
								numSeq = 0;
							} else if (b0 < 128) {
								numSeq = b0;
							} else if (b0 < 255 && seqPos + 1 < blockEnd) {
								numSeq = ((b0 - 128) << 8) + (input[seqPos + 1] ?? 0);
							} else if (b0 === 255 && seqPos + 2 < blockEnd) {
								numSeq = (input[seqPos + 1] ?? 0) + ((input[seqPos + 2] ?? 0) << 8) + 0x7f00;
							}
							// external(RFC 8878 §3.1.1.3.2.1): every zstd sequence produces at least 3 match bytes
							seqLowerBound = numSeq * 3;
						}
					}
					minOutput += regenSize + seqLowerBound;
				}
				pos += blockSize;
			} else {
				return undefined;
			}
			if (pos > input.byteLength) return undefined;
		}
		if (contentChecksum) pos += 4;
		if (pos > input.byteLength) return undefined;
	}
	return minOutput;
}

function checkPreflightDecodedBounds(
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	maxDecodedBytes: number,
): CompressionError | DecodedLimitExceededError | undefined {
	if (algorithm !== "zstd") return undefined;
	const lowerBound = inspectZstdOutputLowerBound(input);
	if (lowerBound === undefined) {
		return new CompressionError({
			algorithm,
			operation: "decompress",
			message: "Incomplete or malformed Zstandard frame",
		});
	}
	if (lowerBound > maxDecodedBytes) {
		return new DecodedLimitExceededError({
			algorithm,
			limit: maxDecodedBytes,
			observedBytes: lowerBound,
			message: `zstd frame declares output of at least ${String(lowerBound)} bytes, exceeding limit of ${String(maxDecodedBytes)} bytes`,
		});
	}
	return undefined;
}

function computeWebFeedSize(
	operation: "compress" | "decompress",
	chunkSize: number,
	maxOutputBytes: number,
): number {
	if (operation === "decompress") {
		const target = Math.max(MIN_WEB_PACE_CHUNK_SIZE, Math.floor(maxOutputBytes / 32));
		return Math.max(
			MIN_WEB_PACE_CHUNK_SIZE,
			Math.min(chunkSize, MAX_WEB_DECOMPRESS_PACE_CHUNK_SIZE, target),
		);
	}
	return Math.max(MIN_ZLIB_CHUNK_SIZE, Math.min(chunkSize, maxOutputBytes + 1));
}

function createNodeZlibTransform(
	operation: "compress" | "decompress",
	algorithm: CompressionAlgorithm,
	maxOutputBytes: number,
): NodeZlibTransform | undefined {
	const zlib = getNodeZlib();
	if (zlib === undefined) return undefined;
	// invariant(02-memory-speed-and-profiling-architecture.md §3.1): bound internal inflater output chunk allocation tightly to maxOutputBytes + 1 so over-limit payloads never allocate full decompressed output before cancellation
	const chunkSize = Math.max(
		MIN_ZLIB_CHUNK_SIZE,
		Math.min(DEFAULT_COMPRESS_CHUNK_BYTES, maxOutputBytes + 1),
	);
	const options: NodeZlibOptions =
		operation === "decompress"
			? { chunkSize, maxOutputLength: Math.max(1, maxOutputBytes) }
			: { chunkSize };
	try {
		if (operation === "compress") {
			if (algorithm === "deflate-raw" && typeof zlib.createDeflateRaw === "function") {
				return zlib.createDeflateRaw(options);
			}
			if (algorithm === "gzip" && typeof zlib.createGzip === "function") {
				return zlib.createGzip(options);
			}
			if (algorithm === "zstd" && typeof zlib.createZstdCompress === "function") {
				return zlib.createZstdCompress(options);
			}
			return undefined;
		}
		if (algorithm === "deflate-raw" && typeof zlib.createInflateRaw === "function") {
			return zlib.createInflateRaw(options);
		}
		if (algorithm === "gzip" && typeof zlib.createGunzip === "function") {
			return zlib.createGunzip(options);
		}
		if (algorithm === "zstd" && typeof zlib.createZstdDecompress === "function") {
			return zlib.createZstdDecompress(options);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function createWebTransformStream(
	operation: "compress" | "decompress",
	algorithm: CompressionAlgorithm,
): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> {
	try {
		if (operation === "compress") {
			return Reflect.construct(CompressionStream, [algorithm]) as TransformStream<
				Uint8Array<ArrayBuffer>,
				Uint8Array<ArrayBuffer>
			>;
		}
		return Reflect.construct(DecompressionStream, [algorithm]) as TransformStream<
			Uint8Array<ArrayBuffer>,
			Uint8Array<ArrayBuffer>
		>;
	} catch {
		throw new CompressionUnsupportedError({
			algorithm,
			message: `${operation} algorithm is not supported by this runtime: ${algorithm}`,
		});
	}
}

function isBufferTooLargeError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { readonly code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
	);
}

function makeLimitError(
	operation: "compress" | "decompress",
	algorithm: CompressionAlgorithm,
	limit: number,
	observedBytes: number,
): DecodedLimitExceededError | EncodedLimitExceededError {
	return operation === "decompress"
		? new DecodedLimitExceededError({
				algorithm,
				limit,
				observedBytes,
				message: `decompressed payload exceeded limit of ${String(limit)} bytes`,
			})
		: new EncodedLimitExceededError({
				algorithm,
				limit,
				observedBytes,
				message: `compressed payload exceeded limit of ${String(limit)} bytes`,
			});
}

function toOwnedBytes(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
	if (chunk.byteLength === 0) return EMPTY_BYTES;
	if (
		Object.getPrototypeOf(chunk) === Uint8Array.prototype &&
		chunk.byteOffset === 0 &&
		chunk.byteLength === chunk.buffer.byteLength &&
		chunk.buffer instanceof ArrayBuffer
	) {
		return chunk as Uint8Array<ArrayBuffer>;
	}
	const copy = new Uint8Array(chunk.byteLength);
	copy.set(chunk);
	return copy;
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> {
	if (totalBytes === 0) return EMPTY_BYTES;
	if (chunks.length === 1) {
		const single = chunks[0];
		if (single !== undefined) return toOwnedBytes(single);
	}
	const output = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}

function hasTrailingInputBytes(zlibStream: NodeZlibTransform, inputLength: number): boolean {
	return typeof zlibStream.bytesWritten === "number" && zlibStream.bytesWritten !== inputLength;
}

function runZlibBoundedTransform(
	zlibStream: NodeZlibTransform,
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	operation: "compress" | "decompress",
	maxOutputBytes: number,
	chunkSize: number,
	externalSignal: AbortSignal | undefined,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	return Effect.callback<Uint8Array<ArrayBuffer>, CompressError>((resume, fiberSignal) => {
		if (externalSignal?.aborted) {
			zlibStream.destroy();
			resume(
				Effect.fail(
					new CompressionAbortedError({
						algorithm,
						operation,
						message: `${operation} aborted before start`,
						cause: externalSignal.reason,
					}),
				),
			);
			return;
		}
		if (fiberSignal.aborted) {
			zlibStream.destroy();
			return;
		}

		let cancelled = false;
		let settled = false;
		let totalBytes = 0;
		let offset = 0;
		let ended = false;
		const chunks: Uint8Array<ArrayBuffer>[] = [];
		const feedSize = Math.max(MIN_ZLIB_CHUNK_SIZE, Math.min(chunkSize, maxOutputBytes + 1));

		const cleanup = () => {
			fiberSignal.removeEventListener("abort", onFiberAbort);
			externalSignal?.removeEventListener("abort", onExternalAbort);
		};

		const finish = (effect: Effect.Effect<Uint8Array<ArrayBuffer>, CompressError>) => {
			if (settled) return;
			settled = true;
			cleanup();
			resume(effect);
		};

		const onFiberAbort = () => {
			if (cancelled) return;
			cancelled = true;
			cleanup();
			zlibStream.destroy();
		};

		const onExternalAbort = () => {
			if (cancelled) return;
			cancelled = true;
			zlibStream.destroy();
			finish(
				Effect.fail(
					new CompressionAbortedError({
						algorithm,
						operation,
						message: `${operation} aborted by caller`,
						cause: externalSignal?.reason,
					}),
				),
			);
		};

		const pumpInput = () => {
			while (!cancelled && !settled && !ended) {
				if (offset >= input.byteLength) {
					ended = true;
					zlibStream.end();
					return;
				}
				const end = Math.min(offset + feedSize, input.byteLength);
				const slice = input.subarray(offset, end);
				offset = end;
				if (!zlibStream.write(slice)) {
					return;
				}
			}
		};

		zlibStream.on("data", (chunk) => {
			if (cancelled || settled) return;
			totalBytes += chunk.byteLength;
			if (totalBytes > maxOutputBytes) {
				cancelled = true;
				zlibStream.destroy();
				finish(Effect.fail(makeLimitError(operation, algorithm, maxOutputBytes, totalBytes)));
				return;
			}
			if (chunk.byteLength > 0) {
				chunks.push(toOwnedBytes(chunk));
			}
		});

		zlibStream.on("drain", () => {
			pumpInput();
		});

		zlibStream.on("end", () => {
			if (settled) return;
			if (externalSignal?.aborted) {
				finish(
					Effect.fail(
						new CompressionAbortedError({
							algorithm,
							operation,
							message: `${operation} aborted by caller`,
							cause: externalSignal.reason,
						}),
					),
				);
				return;
			}
			if (cancelled) return;
			// invariant(02-memory-speed-and-profiling-architecture.md §3.1): reject trailing bytes left unconsumed after compressed stream completion across deflate-raw, gzip, and zstd
			if (operation === "decompress" && hasTrailingInputBytes(zlibStream, input.byteLength)) {
				finish(
					Effect.fail(
						new CompressionError({
							algorithm,
							operation,
							message: `trailing unconsumed bytes after ${algorithm} stream (${String(zlibStream.bytesWritten)} of ${String(input.byteLength)} bytes consumed)`,
						}),
					),
				);
				return;
			}
			finish(Effect.succeed(concatChunks(chunks, totalBytes)));
		});

		zlibStream.on("error", (error) => {
			if (settled) return;
			if (externalSignal?.aborted) {
				finish(
					Effect.fail(
						new CompressionAbortedError({
							algorithm,
							operation,
							message: `${operation} aborted by caller`,
							cause: externalSignal.reason,
						}),
					),
				);
				return;
			}
			if (cancelled) return;
			if (isBufferTooLargeError(error)) {
				finish(
					Effect.fail(
						makeLimitError(
							operation,
							algorithm,
							maxOutputBytes,
							Math.max(totalBytes, maxOutputBytes + 1),
						),
					),
				);
				return;
			}
			finish(
				Effect.fail(
					new CompressionError({
						algorithm,
						operation,
						message: `failed to ${operation} ${algorithm} payload`,
						cause: error,
					}),
				),
			);
		});

		fiberSignal.addEventListener("abort", onFiberAbort, { once: true });
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
		pumpInput();
	});
}

function runWebBoundedTransform(
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	operation: "compress" | "decompress",
	maxOutputBytes: number,
	chunkSize: number,
	externalSignal: AbortSignal | undefined,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	return Effect.callback<Uint8Array<ArrayBuffer>, CompressError>((resume, fiberSignal) => {
		if (externalSignal?.aborted) {
			resume(
				Effect.fail(
					new CompressionAbortedError({
						algorithm,
						operation,
						message: `${operation} aborted before start`,
						cause: externalSignal.reason,
					}),
				),
			);
			return;
		}
		if (fiberSignal.aborted) return;

		if (operation === "decompress") {
			const preflightError = checkPreflightDecodedBounds(input, algorithm, maxOutputBytes);
			if (preflightError !== undefined) {
				resume(Effect.fail(preflightError));
				return;
			}
		}

		let transform: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>;
		try {
			transform = createWebTransformStream(operation, algorithm);
		} catch (error) {
			resume(
				Effect.fail(
					error instanceof CompressionUnsupportedError
						? error
						: new CompressionError({
								algorithm,
								operation,
								message: error instanceof Error ? error.message : String(error),
								cause: error,
							}),
				),
			);
			return;
		}

		let cancelled = false;
		let settled = false;
		const feedSize = computeWebFeedSize(operation, chunkSize, maxOutputBytes);
		const writer = transform.writable.getWriter();
		const reader = transform.readable.getReader();

		const finish = (effect: Effect.Effect<Uint8Array<ArrayBuffer>, CompressError>) => {
			if (settled) return;
			settled = true;
			resume(effect);
		};

		const cancelStreams = () => {
			cancelled = true;
			void reader.cancel().catch(() => {});
			void writer.abort().catch(() => {});
		};

		const onFiberAbort = () => {
			cancelStreams();
		};

		const onExternalAbort = () => {
			cancelStreams();
			finish(
				Effect.fail(
					new CompressionAbortedError({
						algorithm,
						operation,
						message: `${operation} aborted by caller`,
						cause: externalSignal?.reason,
					}),
				),
			);
		};

		fiberSignal.addEventListener("abort", onFiberAbort, { once: true });
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

		const feedPromise = (async () => {
			try {
				for (let offset = 0; offset < input.byteLength; offset += feedSize) {
					if (cancelled || settled) return;
					const end = Math.min(offset + feedSize, input.byteLength);
					await writer.write(input.slice(offset, end));
				}
				if (!cancelled && !settled) {
					await writer.close();
				}
			} catch {}
		})();

		void (async () => {
			const chunks: Uint8Array[] = [];
			let totalBytes = 0;
			try {
				for (;;) {
					if (cancelled) break;
					const step = await reader.read();
					if (externalSignal?.aborted) {
						finish(
							Effect.fail(
								new CompressionAbortedError({
									algorithm,
									operation,
									message: `${operation} aborted by caller`,
									cause: externalSignal.reason,
								}),
							),
						);
						return;
					}
					if (step.done) break;
					const chunk = step.value;
					totalBytes += chunk.byteLength;
					if (totalBytes > maxOutputBytes) {
						cancelStreams();
						finish(Effect.fail(makeLimitError(operation, algorithm, maxOutputBytes, totalBytes)));
						return;
					}
					if (chunk.byteLength > 0) chunks.push(chunk);
				}
				if (externalSignal?.aborted) {
					finish(
						Effect.fail(
							new CompressionAbortedError({
								algorithm,
								operation,
								message: `${operation} aborted by caller`,
								cause: externalSignal.reason,
							}),
						),
					);
					return;
				}
				if (cancelled) return;
				await feedPromise;
				finish(Effect.succeed(concatChunks(chunks, totalBytes)));
			} catch (error) {
				if (externalSignal?.aborted) {
					finish(
						Effect.fail(
							new CompressionAbortedError({
								algorithm,
								operation,
								message: `${operation} aborted by caller`,
								cause: externalSignal.reason,
							}),
						),
					);
					return;
				}
				if (cancelled) return;
				finish(
					Effect.fail(
						new CompressionError({
							algorithm,
							operation,
							message: `failed to ${operation} ${algorithm} payload`,
							cause: error,
						}),
					),
				);
			} finally {
				fiberSignal.removeEventListener("abort", onFiberAbort);
				externalSignal?.removeEventListener("abort", onExternalAbort);
				try {
					reader.releaseLock();
				} catch {}
				try {
					writer.releaseLock();
				} catch {}
			}
		})();
	});
}

function runBoundedTransform(
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	operation: "compress" | "decompress",
	maxOutputBytes: number,
	chunkSize: number,
	externalSignal: AbortSignal | undefined,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	return Effect.suspend(() => {
		if (!isValidNonNegativeBound(maxOutputBytes)) {
			return Effect.fail(
				new CompressionError({
					algorithm,
					operation,
					message: `invalid output byte limit: ${String(maxOutputBytes)}`,
				}),
			);
		}
		if (!isValidPositiveChunkSize(chunkSize)) {
			return Effect.fail(
				new CompressionError({
					algorithm,
					operation,
					message: `invalid input chunk size: ${String(chunkSize)}`,
				}),
			);
		}
		if (externalSignal?.aborted) {
			return Effect.fail(
				new CompressionAbortedError({
					algorithm,
					operation,
					message: `${operation} aborted before start`,
					cause: externalSignal.reason,
				}),
			);
		}
		if (operation === "decompress") {
			if (input.byteLength === 0) {
				return Effect.fail(
					new CompressionError({
						algorithm,
						operation,
						message: `empty input is not a valid ${algorithm} payload`,
					}),
				);
			}
			const preflightError = checkPreflightDecodedBounds(input, algorithm, maxOutputBytes);
			if (preflightError !== undefined) {
				return Effect.fail(preflightError);
			}
		}
		const zlibStream = createNodeZlibTransform(operation, algorithm, maxOutputBytes);
		if (zlibStream !== undefined) {
			return runZlibBoundedTransform(
				zlibStream,
				input,
				algorithm,
				operation,
				maxOutputBytes,
				chunkSize,
				externalSignal,
			);
		}
		return runWebBoundedTransform(
			input,
			algorithm,
			operation,
			maxOutputBytes,
			chunkSize,
			externalSignal,
		);
	});
}

function ensureZstdFrameContentSize(
	compressed: Uint8Array<ArrayBuffer>,
	rawLength: number,
	maxEncodedBytes: number,
): Uint8Array<ArrayBuffer> {
	if (
		compressed.byteLength < 6 ||
		!Number.isSafeInteger(rawLength) ||
		rawLength < 0 ||
		rawLength > MAX_FRAME_PREFIX_BYTES
	) {
		return compressed;
	}
	const magic =
		((compressed[0] ?? 0) |
			((compressed[1] ?? 0) << 8) |
			((compressed[2] ?? 0) << 16) |
			((compressed[3] ?? 0) << 24)) >>>
		0;
	if (magic !== 0xfd2fb528) return compressed;
	const fhd = compressed[4] ?? 0;
	const fcsFlag = (fhd >>> 6) & 3;
	const singleSegment = ((fhd >>> 5) & 1) === 1;
	const dictIdFlag = fhd & 3;
	if (fcsFlag !== 0 || singleSegment || dictIdFlag !== 0) return compressed;
	const contentChecksum = ((fhd >>> 2) & 1) === 1;
	let pos = 6;
	let lastBlock = false;
	while (!lastBlock) {
		if (pos + 3 > compressed.byteLength) return compressed;
		const bh =
			(compressed[pos] ?? 0) |
			((compressed[pos + 1] ?? 0) << 8) |
			((compressed[pos + 2] ?? 0) << 16);
		pos += 3;
		lastBlock = (bh & 1) === 1;
		const blockType = (bh >>> 1) & 3;
		const blockSize = bh >>> 3;
		if (blockType === 0 || blockType === 2) {
			pos += blockSize;
		} else if (blockType === 1) {
			pos += 1;
		} else {
			return compressed;
		}
		if (pos > compressed.byteLength) return compressed;
	}
	if (contentChecksum) pos += 4;
	if (pos !== compressed.byteLength) return compressed;

	const rest = compressed.subarray(6);
	if (rawLength < 256) {
		const outLen = 6 + rest.byteLength;
		if (outLen > maxEncodedBytes) return compressed;
		const out = new Uint8Array(outLen);
		out.set(compressed.subarray(0, 4), 0);
		out[4] = fhd | 0x20;
		out[5] = rawLength & 0xff;
		out.set(rest, 6);
		return out;
	}
	if (rawLength <= 65_791) {
		const outLen = 8 + rest.byteLength;
		if (outLen > maxEncodedBytes) return compressed;
		const encoded = rawLength - 256;
		const out = new Uint8Array(outLen);
		out.set(compressed.subarray(0, 6), 0);
		out[4] = fhd | 0x40;
		out[6] = encoded & 0xff;
		out[7] = (encoded >>> 8) & 0xff;
		out.set(rest, 8);
		return out;
	}
	const outLen = 10 + rest.byteLength;
	if (outLen > maxEncodedBytes) return compressed;
	const out = new Uint8Array(outLen);
	out.set(compressed.subarray(0, 6), 0);
	out[4] = fhd | 0x80;
	out[6] = rawLength & 0xff;
	out[7] = (rawLength >>> 8) & 0xff;
	out[8] = (rawLength >>> 16) & 0xff;
	out[9] = (rawLength >>> 24) & 0xff;
	out.set(rest, 10);
	return out;
}

export function compressBytes(
	input: Uint8Array,
	algorithm: CompressionAlgorithm = "deflate-raw",
	options?: CompressOptions,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	const maxEncodedBytes = options?.maxEncodedBytes ?? DEFAULT_MAX_ENCODED_BYTES;
	const chunkSize = options?.inputChunkBytes ?? DEFAULT_COMPRESS_CHUNK_BYTES;
	const base = runBoundedTransform(
		input,
		algorithm,
		"compress",
		maxEncodedBytes,
		chunkSize,
		options?.signal,
	);
	if (algorithm !== "zstd") return base;
	return Effect.map(base, (compressed) =>
		ensureZstdFrameContentSize(compressed, input.byteLength, maxEncodedBytes),
	);
}

export function decompressBytes(
	input: Uint8Array,
	algorithm: CompressionAlgorithm = "deflate-raw",
	options?: DecompressOptions,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	return Effect.suspend(() => {
		const maxDecodedBytes = options?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
		const maxEncodedBytes = options?.maxEncodedBytes;
		if (maxEncodedBytes !== undefined) {
			if (!isValidNonNegativeBound(maxEncodedBytes)) {
				return Effect.fail(
					new CompressionError({
						algorithm,
						operation: "decompress",
						message: `invalid encoded byte limit: ${String(maxEncodedBytes)}`,
					}),
				);
			}
			if (input.byteLength > maxEncodedBytes) {
				return Effect.fail(
					new EncodedLimitExceededError({
						algorithm,
						limit: maxEncodedBytes,
						observedBytes: input.byteLength,
						message: `compressed payload exceeded limit of ${String(maxEncodedBytes)} bytes`,
					}),
				);
			}
		}
		const chunkSize = options?.inputChunkBytes ?? DEFAULT_COMPRESS_CHUNK_BYTES;
		return runBoundedTransform(
			input,
			algorithm,
			"decompress",
			maxDecodedBytes,
			chunkSize,
			options?.signal,
		);
	});
}

function runZlibDecompressStream(
	zlibStream: NodeZlibTransform,
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	maxDecodedBytes: number,
	chunkSize: number,
	externalSignal: AbortSignal | undefined,
): Stream.Stream<Uint8Array<ArrayBuffer>, CompressError> {
	return Stream.callback<Uint8Array<ArrayBuffer>, CompressError>((queue) =>
		Effect.gen(function* () {
			let cancelled = false;
			let finished = false;
			let totalBytes = 0;
			let offset = 0;
			let ended = false;
			let pendingOffers = 0;
			let streamEnded = false;
			const feedSize = Math.max(MIN_ZLIB_CHUNK_SIZE, Math.min(chunkSize, maxDecodedBytes + 1));

			const failQueue = (error: CompressError) => {
				if (finished) return;
				finished = true;
				cancelled = true;
				externalSignal?.removeEventListener("abort", onAbort);
				zlibStream.destroy();
				Queue.failCauseUnsafe(queue, Cause.fail(error));
			};

			const tryEndQueue = () => {
				if (finished || !streamEnded || pendingOffers > 0) return;
				if (externalSignal?.aborted) {
					failQueue(
						new CompressionAbortedError({
							algorithm,
							operation: "decompress",
							message: "decompress aborted by caller",
							cause: externalSignal.reason,
						}),
					);
					return;
				}
				if (hasTrailingInputBytes(zlibStream, input.byteLength)) {
					failQueue(
						new CompressionError({
							algorithm,
							operation: "decompress",
							message: `trailing unconsumed bytes after ${algorithm} stream (${String(zlibStream.bytesWritten)} of ${String(input.byteLength)} bytes consumed)`,
						}),
					);
					return;
				}
				finished = true;
				externalSignal?.removeEventListener("abort", onAbort);
				Queue.endUnsafe(queue);
			};

			const onAbort = () => {
				failQueue(
					new CompressionAbortedError({
						algorithm,
						operation: "decompress",
						message: "decompress aborted by caller",
						cause: externalSignal?.reason,
					}),
				);
			};

			const pumpInput = () => {
				while (!cancelled && !finished && !ended) {
					if (offset >= input.byteLength) {
						ended = true;
						zlibStream.end();
						return;
					}
					const end = Math.min(offset + feedSize, input.byteLength);
					const slice = input.subarray(offset, end);
					offset = end;
					if (!zlibStream.write(slice)) {
						return;
					}
				}
			};

			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					cancelled = true;
					finished = true;
					externalSignal?.removeEventListener("abort", onAbort);
					zlibStream.destroy();
				}),
			);

			if (externalSignal?.aborted) {
				onAbort();
				return;
			}
			externalSignal?.addEventListener("abort", onAbort, { once: true });

			zlibStream.on("data", (chunk) => {
				if (cancelled || finished) return;
				totalBytes += chunk.byteLength;
				if (totalBytes > maxDecodedBytes) {
					failQueue(
						new DecodedLimitExceededError({
							algorithm,
							limit: maxDecodedBytes,
							observedBytes: totalBytes,
							message: `decompressed payload exceeded limit of ${String(maxDecodedBytes)} bytes`,
						}),
					);
					return;
				}
				if (chunk.byteLength === 0) return;
				const exact = toOwnedBytes(chunk);
				if (!Queue.offerUnsafe(queue, exact)) {
					pendingOffers++;
					zlibStream.pause();
					void Effect.runPromise(Queue.offer(queue, exact)).then(
						(accepted) => {
							pendingOffers--;
							if (!accepted || cancelled || finished) return;
							if (streamEnded) {
								tryEndQueue();
							} else {
								zlibStream.resume();
							}
						},
						() => {
							pendingOffers--;
						},
					);
				}
			});

			zlibStream.on("drain", () => {
				pumpInput();
			});

			zlibStream.on("end", () => {
				if (finished) return;
				if (externalSignal?.aborted) {
					onAbort();
					return;
				}
				if (cancelled) return;
				streamEnded = true;
				tryEndQueue();
			});

			zlibStream.on("error", (error) => {
				if (finished) return;
				if (externalSignal?.aborted) {
					onAbort();
					return;
				}
				if (cancelled) return;
				if (isBufferTooLargeError(error)) {
					failQueue(
						new DecodedLimitExceededError({
							algorithm,
							limit: maxDecodedBytes,
							observedBytes: Math.max(totalBytes, maxDecodedBytes + 1),
							message: `decompressed payload exceeded limit of ${String(maxDecodedBytes)} bytes`,
						}),
					);
					return;
				}
				failQueue(
					new CompressionError({
						algorithm,
						operation: "decompress",
						message: `failed to decompress ${algorithm} stream`,
						cause: error,
					}),
				);
			});

			pumpInput();
		}),
	);
}

function runWebDecompressStream(
	transform: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>,
	input: Uint8Array,
	algorithm: CompressionAlgorithm,
	maxDecodedBytes: number,
	chunkSize: number,
	externalSignal: AbortSignal | undefined,
): Stream.Stream<Uint8Array<ArrayBuffer>, CompressError> {
	return Stream.callback<Uint8Array<ArrayBuffer>, CompressError>((queue) =>
		Effect.gen(function* () {
			let cancelled = false;
			let finished = false;
			const feedSize = computeWebFeedSize("decompress", chunkSize, maxDecodedBytes);
			const writer = transform.writable.getWriter();
			const reader = transform.readable.getReader();

			const failQueue = (error: CompressError) => {
				if (finished) return;
				finished = true;
				cancelled = true;
				externalSignal?.removeEventListener("abort", onAbort);
				void reader.cancel().catch(() => {});
				void writer.abort().catch(() => {});
				Queue.failCauseUnsafe(queue, Cause.fail(error));
			};

			const onAbort = () => {
				failQueue(
					new CompressionAbortedError({
						algorithm,
						operation: "decompress",
						message: "decompress aborted by caller",
						cause: externalSignal?.reason,
					}),
				);
			};

			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					cancelled = true;
					finished = true;
					externalSignal?.removeEventListener("abort", onAbort);
					void reader.cancel().catch(() => {});
					void writer.abort().catch(() => {});
				}),
			);

			if (externalSignal?.aborted) {
				onAbort();
				return;
			}
			externalSignal?.addEventListener("abort", onAbort, { once: true });

			const feedPromise = (async () => {
				try {
					for (let offset = 0; offset < input.byteLength; offset += feedSize) {
						if (cancelled || finished) return;
						const end = Math.min(offset + feedSize, input.byteLength);
						await writer.write(input.slice(offset, end));
					}
					if (!cancelled && !finished) {
						await writer.close();
					}
				} catch {}
			})();

			void (async () => {
				let totalBytes = 0;
				try {
					for (;;) {
						if (externalSignal?.aborted) {
							onAbort();
							return;
						}
						if (cancelled || finished) return;
						const step = await reader.read();
						if (externalSignal?.aborted) {
							onAbort();
							return;
						}
						if (step.done) {
							await feedPromise;
							if (!finished && !cancelled) {
								finished = true;
								externalSignal?.removeEventListener("abort", onAbort);
								Queue.endUnsafe(queue);
							}
							return;
						}
						const chunk = step.value;
						totalBytes += chunk.byteLength;
						if (totalBytes > maxDecodedBytes) {
							failQueue(
								new DecodedLimitExceededError({
									algorithm,
									limit: maxDecodedBytes,
									observedBytes: totalBytes,
									message: `decompressed payload exceeded limit of ${String(maxDecodedBytes)} bytes`,
								}),
							);
							return;
						}
						if (chunk.byteLength > 0) {
							const exact = toOwnedBytes(chunk);
							if (!Queue.offerUnsafe(queue, exact)) {
								const accepted = await Effect.runPromise(Queue.offer(queue, exact)).catch(
									() => false,
								);
								if (!accepted || cancelled || finished) return;
							}
						}
					}
				} catch (error) {
					if (externalSignal?.aborted) {
						onAbort();
						return;
					}
					if (cancelled || finished) return;
					failQueue(
						new CompressionError({
							algorithm,
							operation: "decompress",
							message: `failed to decompress ${algorithm} stream`,
							cause: error,
						}),
					);
				} finally {
					externalSignal?.removeEventListener("abort", onAbort);
					try {
						reader.releaseLock();
					} catch {}
					try {
						writer.releaseLock();
					} catch {}
				}
			})();
		}),
	);
}

export function decompressStream(
	input: Uint8Array,
	algorithm: CompressionAlgorithm = "deflate-raw",
	options?: DecompressOptions,
): Stream.Stream<Uint8Array<ArrayBuffer>, CompressError> {
	return Stream.suspend(() => {
		const maxDecodedBytes = options?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
		const maxEncodedBytes = options?.maxEncodedBytes;
		const chunkSize = options?.inputChunkBytes ?? DEFAULT_COMPRESS_CHUNK_BYTES;
		const externalSignal = options?.signal;

		if (!isValidNonNegativeBound(maxDecodedBytes)) {
			return Stream.fail(
				new CompressionError({
					algorithm,
					operation: "decompress",
					message: `invalid decoded byte limit: ${String(maxDecodedBytes)}`,
				}),
			);
		}
		if (!isValidPositiveChunkSize(chunkSize)) {
			return Stream.fail(
				new CompressionError({
					algorithm,
					operation: "decompress",
					message: `invalid input chunk size: ${String(chunkSize)}`,
				}),
			);
		}
		if (maxEncodedBytes !== undefined) {
			if (!isValidNonNegativeBound(maxEncodedBytes)) {
				return Stream.fail(
					new CompressionError({
						algorithm,
						operation: "decompress",
						message: `invalid encoded byte limit: ${String(maxEncodedBytes)}`,
					}),
				);
			}
			if (input.byteLength > maxEncodedBytes) {
				return Stream.fail(
					new EncodedLimitExceededError({
						algorithm,
						limit: maxEncodedBytes,
						observedBytes: input.byteLength,
						message: `compressed payload exceeded limit of ${String(maxEncodedBytes)} bytes`,
					}),
				);
			}
		}
		if (externalSignal?.aborted) {
			return Stream.fail(
				new CompressionAbortedError({
					algorithm,
					operation: "decompress",
					message: "decompress aborted before start",
					cause: externalSignal.reason,
				}),
			);
		}
		if (input.byteLength === 0) {
			return Stream.fail(
				new CompressionError({
					algorithm,
					operation: "decompress",
					message: `empty input is not a valid ${algorithm} payload`,
				}),
			);
		}
		const preflightError = checkPreflightDecodedBounds(input, algorithm, maxDecodedBytes);
		if (preflightError !== undefined) {
			return Stream.fail(preflightError);
		}

		const zlibStream = createNodeZlibTransform("decompress", algorithm, maxDecodedBytes);
		if (zlibStream !== undefined) {
			return runZlibDecompressStream(
				zlibStream,
				input,
				algorithm,
				maxDecodedBytes,
				chunkSize,
				externalSignal,
			);
		}

		let webTransform: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>;
		try {
			webTransform = createWebTransformStream("decompress", algorithm);
		} catch (error) {
			return Stream.fail(
				error instanceof CompressionUnsupportedError
					? error
					: new CompressionError({
							algorithm,
							operation: "decompress",
							message: error instanceof Error ? error.message : String(error),
							cause: error,
						}),
			);
		}
		return runWebDecompressStream(
			webTransform,
			input,
			algorithm,
			maxDecodedBytes,
			chunkSize,
			externalSignal,
		);
	});
}

function isCompressionSupported(algorithm: CompressionAlgorithm): boolean {
	const zlibComp = createNodeZlibTransform("compress", algorithm, MIN_ZLIB_CHUNK_SIZE);
	const zlibDec = createNodeZlibTransform("decompress", algorithm, MIN_ZLIB_CHUNK_SIZE);
	if (zlibComp !== undefined && zlibDec !== undefined) {
		zlibComp.destroy();
		zlibDec.destroy();
		return true;
	}
	zlibComp?.destroy();
	zlibDec?.destroy();
	try {
		Reflect.construct(CompressionStream, [algorithm]);
		Reflect.construct(DecompressionStream, [algorithm]);
		return true;
	} catch {
		return false;
	}
}

export function supportedCompressionAlgorithms(): readonly CompressionAlgorithm[] {
	const result: CompressionAlgorithm[] = [];
	const candidates: readonly CompressionAlgorithm[] = ["deflate-raw", "gzip", "zstd"];
	for (const candidate of candidates) {
		if (isCompressionSupported(candidate)) result.push(candidate);
	}
	return result;
}
