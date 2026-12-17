import { awaitAbortSignal } from "@hudson/shared/timing";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Pull from "effect/Pull";
import * as Stream from "effect/Stream";
import { EVENT_IDLE_TIMEOUT_MS, SseParseError } from "./types.ts";

const DEFAULT_MAX_SSE_FRAME_BYTES = 16 * 1024 * 1024;

export interface SseFrame {
	readonly event: string;
	readonly data: string;
	readonly id?: string;
	readonly retry?: number;
}

interface SseParserOptions {
	readonly maxFrameBytes?: number;
}

interface SseStreamOptions extends SseParserOptions {
	readonly idleTimeoutMs?: number;
	readonly signal?: AbortSignal;
}

const BOM_0 = 0xef;
const BOM_1 = 0xbb;
const BOM_2 = 0xbf;

function utf8ByteLengthOfString(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code <= 0x7f) {
			bytes += 1;
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			bytes += 4;
			i += 1;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.byteLength + b.byteLength);
	out.set(a, 0);
	out.set(b, a.byteLength);
	return out;
}

export class SseFrameParser {
	private readonly maxFrameBytes: number;
	private readonly decoder: TextDecoder;
	private bomResolved = false;
	private bomBuffer: number[] = [];
	private pendingCr = false;
	private currentLine = "";
	private currentLineBytes = 0;
	private eventType = "";
	private dataLines: string[] = [];
	private hasData = false;
	private lastEventId: string | undefined;
	private frameHasId = false;
	private frameRetry: number | undefined;
	private frameBytes = 0;
	private finished = false;

	constructor(options?: SseParserOptions) {
		const limit = options?.maxFrameBytes ?? DEFAULT_MAX_SSE_FRAME_BYTES;
		if (!Number.isSafeInteger(limit) || limit <= 0) {
			throw new SseParseError({
				code: "malformed_frame",
				message: `Invalid maxFrameBytes bound: ${String(limit)}`,
			});
		}
		this.maxFrameBytes = limit;
		this.decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	}

	private checkFrameSize(addedBytes: number): void {
		if (this.frameBytes + this.currentLineBytes + addedBytes > this.maxFrameBytes) {
			throw new SseParseError({
				code: "frame_too_large",
				message: `SSE frame exceeded maximum size of ${String(this.maxFrameBytes)} bytes`,
			});
		}
	}

	private stripLeadingBom(chunk: Uint8Array): Uint8Array {
		if (this.bomResolved || chunk.byteLength === 0) return chunk;
		let offset = 0;
		while (!this.bomResolved && offset < chunk.byteLength) {
			const byte = chunk[offset] ?? 0;
			const expected =
				this.bomBuffer.length === 0 ? BOM_0 : this.bomBuffer.length === 1 ? BOM_1 : BOM_2;
			if (byte === expected) {
				this.bomBuffer.push(byte);
				offset += 1;
				if (this.bomBuffer.length === 3) {
					this.bomBuffer = [];
					this.bomResolved = true;
					return chunk.subarray(offset);
				}
			} else {
				this.bomResolved = true;
				if (this.bomBuffer.length === 0) {
					return chunk;
				}
				const prefix = new Uint8Array(this.bomBuffer);
				this.bomBuffer = [];
				return concatUint8(prefix, chunk.subarray(offset));
			}
		}
		return new Uint8Array(0);
	}

	private processLine(line: string, out: SseFrame[]): void {
		if (line.length === 0) {
			if (this.hasData) {
				const frame: SseFrame = {
					event: this.eventType.length > 0 ? this.eventType : "message",
					data: this.dataLines.join("\n"),
					...(this.frameHasId && this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
					...(this.frameRetry !== undefined ? { retry: this.frameRetry } : {}),
				};
				out.push(frame);
			}
			this.eventType = "";
			this.dataLines = [];
			this.hasData = false;
			this.frameHasId = false;
			this.frameRetry = undefined;
			this.frameBytes = 0;
			return;
		}
		if (line.charCodeAt(0) === 0x3a) {
			return;
		}
		const colonIdx = line.indexOf(":");
		let field: string;
		let value: string;
		if (colonIdx === -1) {
			field = line;
			value = "";
		} else {
			field = line.slice(0, colonIdx);
			const rawValue = line.slice(colonIdx + 1);
			value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
		}
		const lineByteCount = utf8ByteLengthOfString(value) + 1;
		switch (field) {
			case "data": {
				this.checkFrameSize(lineByteCount);
				this.frameBytes += lineByteCount;
				this.dataLines.push(value);
				this.hasData = true;
				break;
			}
			case "event": {
				this.checkFrameSize(lineByteCount);
				this.frameBytes += lineByteCount;
				this.eventType = value;
				break;
			}
			case "id": {
				if (!value.includes("\0")) {
					this.checkFrameSize(lineByteCount);
					this.frameBytes += lineByteCount;
					this.lastEventId = value;
					this.frameHasId = true;
				}
				break;
			}
			case "retry": {
				if (/^\d+$/u.test(value)) {
					const parsed = Number(value);
					if (Number.isSafeInteger(parsed) && parsed >= 0) {
						this.frameRetry = parsed;
					}
				}
				break;
			}
			default:
				break;
		}
	}

	private feedText(text: string, out: SseFrame[]): void {
		let start = 0;
		for (let i = 0; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (this.pendingCr) {
				this.pendingCr = false;
				if (code === 0x0a) {
					start = i + 1;
					continue;
				}
			}
			if (code === 0x0a || code === 0x0d) {
				const segment = i > start ? text.slice(start, i) : "";
				const segmentBytes = segment.length > 0 ? utf8ByteLengthOfString(segment) : 0;
				this.checkFrameSize(segmentBytes);
				const fullLine = this.currentLine.length > 0 ? this.currentLine + segment : segment;
				this.currentLine = "";
				this.currentLineBytes = 0;
				this.processLine(fullLine, out);
				if (code === 0x0d) {
					this.pendingCr = true;
				}
				start = i + 1;
			}
		}
		if (start < text.length) {
			const tail = text.slice(start);
			const tailBytes = utf8ByteLengthOfString(tail);
			this.checkFrameSize(tailBytes);
			this.currentLine += tail;
			this.currentLineBytes += tailBytes;
		}
	}

	push(chunk: Uint8Array): SseFrame[] {
		if (this.finished) {
			throw new SseParseError({
				code: "malformed_frame",
				message: "Cannot push bytes to a finished SseFrameParser",
			});
		}
		const effective = this.stripLeadingBom(chunk);
		if (effective.byteLength === 0) return [];
		let decoded: string;
		try {
			decoded = this.decoder.decode(effective, { stream: true });
		} catch (error) {
			throw new SseParseError({
				code: "invalid_utf8",
				message:
					error instanceof Error
						? `Invalid UTF-8 sequence in SSE stream: ${error.message}`
						: "Invalid UTF-8 sequence in SSE stream",
			});
		}
		if (decoded.length === 0) return [];
		const out: SseFrame[] = [];
		this.feedText(decoded, out);
		return out;
	}

	finish(): SseFrame[] {
		if (this.finished) return [];
		this.finished = true;
		const out: SseFrame[] = [];
		let tail = "";
		try {
			if (!this.bomResolved && this.bomBuffer.length > 0) {
				const leftover = new Uint8Array(this.bomBuffer);
				this.bomBuffer = [];
				this.bomResolved = true;
				tail = this.decoder.decode(leftover, { stream: false });
			} else {
				tail = this.decoder.decode(new Uint8Array(0), { stream: false });
			}
		} catch (error) {
			throw new SseParseError({
				code: "invalid_utf8",
				message:
					error instanceof Error
						? `Truncated or invalid UTF-8 sequence at SSE stream end: ${error.message}`
						: "Truncated or invalid UTF-8 sequence at SSE stream end",
			});
		}
		if (tail.length > 0) {
			this.feedText(tail, out);
		}
		this.pendingCr = false;
		this.currentLine = "";
		this.currentLineBytes = 0;
		return out;
	}
}

function isAbortLike(error: unknown): boolean {
	if (error instanceof DOMException && error.name === "AbortError") return true;
	if (error instanceof Error && error.name === "AbortError") return true;
	return false;
}

function mapReadError(error: unknown, signal?: AbortSignal): SseParseError {
	if (error instanceof SseParseError) return error;
	if (signal?.aborted || isAbortLike(error)) {
		return new SseParseError({
			code: "aborted",
			message: "SSE byte stream aborted",
		});
	}
	return new SseParseError({
		code: "malformed_frame",
		message: error instanceof Error ? error.message : "SSE byte stream read failed",
	});
}

function sseFrameChannel<E>(
	options?: SseParserOptions,
): Channel.Channel<
	Arr.NonEmptyReadonlyArray<SseFrame>,
	Pull.ExcludeDone<E> | SseParseError,
	void,
	Arr.NonEmptyReadonlyArray<Uint8Array>,
	E,
	unknown
> {
	return Channel.fromTransform<
		Arr.NonEmptyReadonlyArray<SseFrame>,
		E | SseParseError,
		void,
		Arr.NonEmptyReadonlyArray<Uint8Array>,
		E,
		unknown,
		SseParseError,
		never,
		never
	>((upstream) =>
		Effect.try({
			try: () => {
				const parser = new SseFrameParser(options);
				let done = false;

				const pull: Pull.Pull<
					Arr.NonEmptyReadonlyArray<SseFrame>,
					E | SseParseError,
					void
				> = Effect.gen(function* () {
					if (done) {
						return yield* Cause.done();
					}
					while (true) {
						const step = yield* Pull.matchEffect(upstream, {
							onSuccess: (chunks) =>
								Effect.try({
									try: () => {
										const frames: SseFrame[] = [];
										for (const chunk of chunks) {
											const parsed = parser.push(chunk);
											for (const frame of parsed) frames.push(frame);
										}
										return { kind: "frames" as const, frames };
									},
									catch: (error) => mapReadError(error),
								}),
							onFailure: (cause) => Effect.failCause(cause),
							onDone: () =>
								Effect.try({
									try: () => {
										done = true;
										const frames = parser.finish();
										return { kind: "done" as const, frames };
									},
									catch: (error) => mapReadError(error),
								}),
						});
						if (Arr.isReadonlyArrayNonEmpty(step.frames)) {
							return step.frames;
						}
						if (step.kind === "done") {
							return yield* Cause.done();
						}
					}
				});

				return pull;
			},
			catch: (error) => mapReadError(error),
		}),
	);
}

function applyAbortToStream<A, E, R>(
	stream: Stream.Stream<A, E, R>,
	signal: AbortSignal | undefined,
): Stream.Stream<A, Pull.ExcludeDone<E> | SseParseError, R> {
	if (!signal) return stream as Stream.Stream<A, Pull.ExcludeDone<E> | SseParseError, R>;
	const abortChannel = Channel.fromTransform<
		Arr.NonEmptyReadonlyArray<A>,
		E | SseParseError,
		unknown,
		Arr.NonEmptyReadonlyArray<A>,
		E,
		unknown,
		never,
		never,
		never
	>((upstream) =>
		Effect.sync(() => {
			const pull: Pull.Pull<
				Arr.NonEmptyReadonlyArray<A>,
				E | SseParseError,
				unknown
			> = Effect.suspend(() => {
				if (signal.aborted) {
					return Effect.fail(
						new SseParseError({
							code: "aborted",
							message: "SSE stream aborted",
						}),
					);
				}
				return Effect.raceFirst(
					upstream,
					Effect.mapError(
						awaitAbortSignal(signal),
						() =>
							new SseParseError({
								code: "aborted",
								message: "SSE stream aborted",
							}),
					),
				);
			});
			return pull;
		}),
	);
	return Stream.pipeThroughChannel(stream, abortChannel);
}

function applyIdleTimeout<A, E, R>(
	stream: Stream.Stream<A, E, R>,
	idleTimeoutMs: number | undefined,
): Stream.Stream<A, E | SseParseError, R> {
	const timeoutMs = idleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return stream;
	}
	return Stream.timeoutOrElse(stream, {
		duration: Duration.millis(timeoutMs),
		orElse: () =>
			Stream.fail(
				new SseParseError({
					code: "idle_timeout",
					message: `SSE stream exceeded idle timeout of ${String(timeoutMs)} ms`,
				}),
			),
	});
}

export function parseSseBytes<E, R>(
	bytes: Stream.Stream<Uint8Array, E, R>,
	options?: SseStreamOptions,
): Stream.Stream<SseFrame, Pull.ExcludeDone<E> | SseParseError, R> {
	const abortedBytes = applyAbortToStream(bytes, options?.signal);
	const framed = Stream.pipeThroughChannel(
		abortedBytes,
		sseFrameChannel<Pull.ExcludeDone<E> | SseParseError>(
			options?.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : undefined,
		),
	);
	return applyIdleTimeout(framed, options?.idleTimeoutMs);
}

export function parseSseStream(
	readable: ReadableStream<Uint8Array> | (() => ReadableStream<Uint8Array>),
	options?: SseStreamOptions,
): Stream.Stream<SseFrame, SseParseError> {
	const evaluate = typeof readable === "function" ? readable : () => readable;
	const byteStream = Stream.fromReadableStream<Uint8Array, SseParseError>({
		evaluate,
		onError: (error) => mapReadError(error, options?.signal),
	});
	return parseSseBytes(byteStream, options);
}
