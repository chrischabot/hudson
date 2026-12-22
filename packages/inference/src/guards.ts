import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { InferenceFailure, InferenceRetryDeferred, type InferenceStreamEvent } from "./types.ts";

const REPETITION_COPIES = 6;
const REPETITION_MIN_RUN = 1_536;
const REPETITION_MIN_PERIOD = 4;
const REPETITION_MIN_DISTINCT_NON_WS = 4;
const REPETITION_MAX_PERIOD = 2_048;
const REPETITION_STRIDE = 512;
const REPETITION_WINDOW = REPETITION_COPIES * REPETITION_MAX_PERIOD;
const REPETITION_CAPACITY = 16_384;
const REPETITION_SUFFIX_LEN = 8;

const REASONING_BURST_LIMIT = 256;
const REASONING_BURST_WINDOW_MS = 30_000;

const textEncoder = new TextEncoder();

function isAsciiWhitespace(byte: number): boolean {
	return (
		byte === 0x20 ||
		byte === 0x09 ||
		byte === 0x0a ||
		byte === 0x0d ||
		byte === 0x0b ||
		byte === 0x0c
	);
}

function isWordOrNonAscii(byte: number): boolean {
	return (
		byte >= 0x80 ||
		(byte >= 0x30 && byte <= 0x39) ||
		(byte >= 0x41 && byte <= 0x5a) ||
		(byte >= 0x61 && byte <= 0x7a)
	);
}

interface RepetitionDetection {
	readonly period: number;
	readonly runBytes: number;
}

class RepetitionDetector {
	private readonly buf = new Uint8Array(REPETITION_CAPACITY);
	private len = 0;
	private pendingWs = false;
	private sinceScan = 0;

	reset(): void {
		this.len = 0;
		this.pendingWs = false;
		this.sinceScan = 0;
	}

	private pushNormalizedByte(byte: number): RepetitionDetection | undefined {
		if (isAsciiWhitespace(byte)) {
			if (this.len === 0 && !this.pendingWs) return undefined;
			this.pendingWs = true;
			return undefined;
		}
		if (this.pendingWs) {
			this.pendingWs = false;
			const wsHit = this.appendRaw(0x20);
			if (wsHit) return wsHit;
		}
		return this.appendRaw(byte);
	}

	private appendRaw(byte: number): RepetitionDetection | undefined {
		if (this.len >= REPETITION_CAPACITY) {
			const keepFrom = this.len - REPETITION_WINDOW;
			this.buf.copyWithin(0, keepFrom, this.len);
			this.len = REPETITION_WINDOW;
		}
		this.buf[this.len++] = byte;
		this.sinceScan++;
		if (this.sinceScan >= REPETITION_STRIDE) {
			this.sinceScan = 0;
			return this.scan();
		}
		return undefined;
	}

	private scan(): RepetitionDetection | undefined {
		const n = this.len;
		if (n < REPETITION_MIN_RUN) return undefined;
		const maxPeriod = Math.min(REPETITION_MAX_PERIOD, Math.floor(n / REPETITION_COPIES));
		if (maxPeriod < REPETITION_MIN_PERIOD) return undefined;
		const suffixStart = n - REPETITION_SUFFIX_LEN;
		for (let period = REPETITION_MIN_PERIOD; period <= maxPeriod; period++) {
			const prevSuffixStart = suffixStart - period;
			if (prevSuffixStart < 0) break;
			let suffixMatch = true;
			for (let k = 0; k < REPETITION_SUFFIX_LEN; k++) {
				if (this.buf[suffixStart + k] !== this.buf[prevSuffixStart + k]) {
					suffixMatch = false;
					break;
				}
			}
			if (!suffixMatch) continue;
			const requiredRun = Math.max(REPETITION_MIN_RUN, period * REPETITION_COPIES);
			if (n < requiredRun) continue;
			let hasWord = false;
			const distinctNonWs = new Set<number>();
			for (let k = n - period; k < n; k++) {
				const b = this.buf[k] ?? 0;
				if (isWordOrNonAscii(b)) hasWord = true;
				if (!isAsciiWhitespace(b)) distinctNonWs.add(b);
			}
			if (!hasWord || distinctNonWs.size < REPETITION_MIN_DISTINCT_NON_WS) continue;
			let fullMatch = true;
			const runStart = n - requiredRun;
			for (let i = runStart + period; i < n; i++) {
				if (this.buf[i] !== this.buf[i - period]) {
					fullMatch = false;
					break;
				}
			}
			if (fullMatch) {
				return { period, runBytes: requiredRun };
			}
		}
		return undefined;
	}

	observeText(text: string): RepetitionDetection | undefined {
		if (text.length === 0) return undefined;
		const bytes = textEncoder.encode(text);
		for (let i = 0; i < bytes.byteLength; i++) {
			const hit = this.pushNormalizedByte(bytes[i] ?? 0);
			if (hit) return hit;
		}
		return undefined;
	}

	observeEvent(event: InferenceStreamEvent): RepetitionDetection | undefined {
		switch (event._tag) {
			case "TextDelta":
			case "ReasoningDelta":
				return this.observeText(event.delta);
			case "ToolCallDone":
			case "ResponseCompleted":
				this.reset();
				return undefined;
			default:
				return undefined;
		}
	}
}

export function guardRepetition<E, R>(
	stream: Stream.Stream<InferenceStreamEvent, E, R>,
): Stream.Stream<InferenceStreamEvent, E | InferenceFailure, R>;
export function guardRepetition(): <E, R>(
	stream: Stream.Stream<InferenceStreamEvent, E, R>,
) => Stream.Stream<InferenceStreamEvent, E | InferenceFailure, R>;
export function guardRepetition<E, R>(
	stream?: Stream.Stream<InferenceStreamEvent, E, R>,
):
	| Stream.Stream<InferenceStreamEvent, E | InferenceFailure, R>
	| (<E2, R2>(
			s: Stream.Stream<InferenceStreamEvent, E2, R2>,
	  ) => Stream.Stream<InferenceStreamEvent, E2 | InferenceFailure, R2>) {
	const apply = <E2, R2>(
		target: Stream.Stream<InferenceStreamEvent, E2, R2>,
	): Stream.Stream<InferenceStreamEvent, E2 | InferenceFailure, R2> =>
		Stream.unwrap(
			Effect.sync(() => {
				const detector = new RepetitionDetector();
				return target.pipe(
					Stream.mapEffect((event) =>
						Effect.suspend(() => {
							const hit = detector.observeEvent(event);
							if (hit) {
								return Effect.fail(
									new InferenceFailure({
										code: "repetition_detected",
										message: `Detected repetitive inference loop (period=${String(hit.period)}B, run=${String(hit.runBytes)}B)`,
										fatal: true,
										retryOwner: "none",
									}),
								);
							}
							return Effect.succeed(event);
						}),
					),
				);
			}),
		);
	return stream !== undefined && Stream.isStream(stream) ? apply(stream) : apply;
}

interface ReasoningBurstGuardOptions {
	readonly clock?: Clock.Clock;
	readonly limit?: number;
	readonly windowMs?: number;
}

export function guardReasoningBurst<E, R>(
	stream: Stream.Stream<InferenceStreamEvent, E, R>,
	options?: ReasoningBurstGuardOptions,
): Stream.Stream<InferenceStreamEvent, E | InferenceRetryDeferred, R>;
export function guardReasoningBurst(
	options?: ReasoningBurstGuardOptions,
): <E, R>(
	stream: Stream.Stream<InferenceStreamEvent, E, R>,
) => Stream.Stream<InferenceStreamEvent, E | InferenceRetryDeferred, R>;
export function guardReasoningBurst<E, R>(
	streamOrOptions?: Stream.Stream<InferenceStreamEvent, E, R> | ReasoningBurstGuardOptions,
	maybeOptions?: ReasoningBurstGuardOptions,
):
	| Stream.Stream<InferenceStreamEvent, E | InferenceRetryDeferred, R>
	| (<E2, R2>(
			s: Stream.Stream<InferenceStreamEvent, E2, R2>,
	  ) => Stream.Stream<InferenceStreamEvent, E2 | InferenceRetryDeferred, R2>) {
	const apply = <E2, R2>(
		target: Stream.Stream<InferenceStreamEvent, E2, R2>,
		options?: ReasoningBurstGuardOptions,
	): Stream.Stream<InferenceStreamEvent, E2 | InferenceRetryDeferred, R2> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const clock = options?.clock ?? (yield* Clock.Clock);
				const limit = Math.max(1, options?.limit ?? REASONING_BURST_LIMIT);
				const windowMs = Math.max(1, options?.windowMs ?? REASONING_BURST_WINDOW_MS);
				const timestamps: number[] = [];
				const visibleReasoningIndices = new Set<number>();
				let partialEmitted = false;

				const recordEmpty = Effect.gen(function* () {
					const nowMs = yield* clock.currentTimeMillis;
					const cutoff = nowMs - windowMs;
					while (timestamps.length > 0 && (timestamps[0] ?? 0) < cutoff) {
						timestamps.shift();
					}
					timestamps.push(nowMs);
					if (timestamps.length >= limit) {
						return yield* Effect.fail(
							new InferenceRetryDeferred({
								reason: "empty_reasoning_burst",
								retryAfterMs: 0,
								message: `Detected empty reasoning burst (${String(timestamps.length)} items within ${String(windowMs)}ms)`,
								partialDiscarded: partialEmitted,
								retryOwner: "runner",
							}),
						);
					}
				});

				const resetBurst = () => {
					timestamps.length = 0;
				};

				return target.pipe(
					Stream.mapEffect((event) =>
						Effect.gen(function* () {
							switch (event._tag) {
								case "TextDelta":
									if (event.delta.trim().length > 0) {
										partialEmitted = true;
										resetBurst();
									}
									break;
								case "ToolCallStart":
								case "ToolCallArgumentsDelta":
								case "ToolCallDone":
									partialEmitted = true;
									resetBurst();
									break;
								case "ReasoningDelta":
									if (event.delta.trim().length > 0) {
										partialEmitted = true;
										visibleReasoningIndices.add(event.outputIndex);
										resetBurst();
									} else {
										yield* recordEmpty;
									}
									break;
								case "ReasoningEncrypted":
									if (!visibleReasoningIndices.delete(event.outputIndex)) {
										yield* recordEmpty;
									}
									break;
								case "ResponseCompleted":
									resetBurst();
									visibleReasoningIndices.clear();
									break;
								default:
									break;
							}
							return event;
						}),
					),
				);
			}),
		);
	if (streamOrOptions !== undefined && Stream.isStream(streamOrOptions)) {
		return apply(streamOrOptions, maybeOptions);
	}
	const opts = streamOrOptions as ReasoningBurstGuardOptions | undefined;
	return <E2, R2>(s: Stream.Stream<InferenceStreamEvent, E2, R2>) => apply(s, opts);
}
