import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

export const NANOS_PER_MS = 1_000_000n;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_TIMER_DELAY_NS = BigInt(MAX_TIMER_DELAY_MS) * NANOS_PER_MS;

interface MonotonicStamp {
	readonly nanos: bigint;
	readonly seq: number;
}

export class DeadlineExceededError extends Data.TaggedError("DeadlineExceededError")<{
	readonly deadlineMs: number;
	readonly elapsedMs: number;
}> {}

class AbortedError extends Data.TaggedError("AbortedError")<{
	readonly reason: unknown;
}> {}

export type RetryPolicy = {
	readonly capMs: number;
	readonly jitter: "none" | "full";
	readonly maxAttempts: number;
	readonly resetAfterMs?: number;
} & (
	| { readonly kind: "steps"; readonly steps: readonly [number, ...number[]] }
	| { readonly kind: "exponential"; readonly initialMs: number; readonly factor: number }
);

interface RetryObservation {
	readonly attempt: number;
	readonly retryAfterMs?: number;
	readonly healthyForMs?: number;
}

interface RetryErrorDecision {
	readonly retryAfterMs?: number;
	readonly healthyForMs?: number;
}

interface RetryEffectOptions<E> {
	readonly random?: () => number;
	readonly seed?: number;
	readonly signal?: AbortSignal;
	readonly observation?: () => unknown;
	readonly onError?: (error: E, attempt: number) => RetryErrorDecision | false;
}

interface DeadlineOptions {
	readonly signal?: AbortSignal;
}

export interface TimingService {
	readonly clock: Clock.Clock;
	readonly wallMs: () => number;
	readonly wallNanos: () => bigint;
	readonly monotonicNanos: () => bigint;
	readonly elapsedNanos: (startNs: bigint) => bigint;
	readonly elapsedMs: (startNs: bigint) => number;
	readonly nextSequence: () => number;
	readonly stamp: () => MonotonicStamp;
	readonly sleep: (ms: number) => Effect.Effect<void>;
	readonly sleepDuration: (duration: Duration.Input) => Effect.Effect<void>;
	readonly sleepWithSignal: (ms: number, signal: AbortSignal) => Effect.Effect<void, AbortedError>;
	readonly withDeadline: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
		deadlineMs: number,
		options?: DeadlineOptions,
	) => Effect.Effect<A, E | DeadlineExceededError | AbortedError, R>;
}

export class Timing extends Context.Service<Timing, TimingService>()("@hudson/shared/Timing") {}

export function monotonicDeltaNanos(startNs: bigint, endNs: bigint): bigint {
	return endNs - startNs;
}

function nanosToMs(deltaNs: bigint): number {
	return Number(deltaNs) / 1_000_000;
}

export function monotonicDeltaMs(startNs: bigint, endNs: bigint): number {
	// invariant(N1): subtract same-clock bigint nanoseconds before float conversion to stay exact past 104.25 days
	return Number(endNs - startNs) / 1_000_000;
}

export function createDeterministicRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
	};
}

function cryptoRandomSample(): number {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return (buf[0] ?? 0) / 0x1_0000_0000;
}

function validateNonNegativeMs(value: number, label: string): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`invalid ${label}`);
	}
	return value;
}

export function awaitAbortSignal(signal: AbortSignal): Effect.Effect<never, AbortedError> {
	return Effect.callback<never, AbortedError>((resume) => {
		if (signal.aborted) {
			resume(Effect.fail(new AbortedError({ reason: signal.reason })));
			return;
		}
		const onAbort = () => {
			resume(Effect.fail(new AbortedError({ reason: signal.reason })));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

function msToNanosCeil(ms: number): bigint {
	const wholeMs = Math.floor(ms);
	const fracNs = Math.ceil((ms - wholeMs) * 1_000_000);
	return BigInt(wholeMs) * NANOS_PER_MS + BigInt(fracNs);
}

function sleepClock(clock: Clock.Clock, ms: number): Effect.Effect<void> {
	return Effect.gen(function* () {
		const validated = validateNonNegativeMs(ms, "timer delay");
		if (validated === 0) {
			yield* clock.sleep(Duration.zero);
			return;
		}
		const deadlineNs = clock.monotonicTimeNanosUnsafe() + msToNanosCeil(validated);
		while (true) {
			const remainingNs = deadlineNs - clock.monotonicTimeNanosUnsafe();
			if (remainingNs <= 0n) return;
			const segmentMs =
				remainingNs >= MAX_TIMER_DELAY_NS
					? MAX_TIMER_DELAY_MS
					: Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.ceil(Number(remainingNs) / 1_000_000)));
			yield* clock.sleep(Duration.millis(segmentMs));
		}
	});
}

export function makeTimingFromClock(clock: Clock.Clock): TimingService {
	let seq = 0;

	const sleep = (ms: number): Effect.Effect<void> => sleepClock(clock, ms);

	const sleepDuration = (duration: Duration.Input): Effect.Effect<void> =>
		Effect.suspend(() => {
			const parsed = Duration.fromInputUnsafe(duration);
			if (!Duration.isFinite(parsed)) {
				return Effect.never;
			}
			const nanos = Duration.toNanos(parsed);
			if (Option.isNone(nanos)) {
				return Effect.never;
			}
			const totalNs = nanos.value;
			if (totalNs <= 0n) {
				return clock.sleep(Duration.zero);
			}
			return Effect.gen(function* () {
				const deadlineNs = clock.monotonicTimeNanosUnsafe() + totalNs;
				while (true) {
					const remainingNs = deadlineNs - clock.monotonicTimeNanosUnsafe();
					if (remainingNs <= 0n) return;
					const segmentMs =
						remainingNs >= MAX_TIMER_DELAY_NS
							? MAX_TIMER_DELAY_MS
							: Math.min(
									MAX_TIMER_DELAY_MS,
									Math.max(1, Math.ceil(Number(remainingNs) / 1_000_000)),
								);
					yield* clock.sleep(Duration.millis(segmentMs));
				}
			});
		});

	const sleepWithSignal = (ms: number, signal: AbortSignal): Effect.Effect<void, AbortedError> =>
		Effect.suspend(() => {
			validateNonNegativeMs(ms, "timer delay");
			if (signal.aborted) {
				return Effect.fail(new AbortedError({ reason: signal.reason }));
			}
			return Effect.raceFirst(sleep(ms), awaitAbortSignal(signal));
		});

	const withDeadlineImpl = <A, E, R>(
		effect: Effect.Effect<A, E, R>,
		deadlineMs: number,
		options?: DeadlineOptions,
	): Effect.Effect<A, E | DeadlineExceededError | AbortedError, R> =>
		Effect.suspend(() => {
			const validated = validateNonNegativeMs(deadlineMs, "deadline");
			const signal = options?.signal;
			if (signal?.aborted) {
				return Effect.fail(new AbortedError({ reason: signal.reason }));
			}
			const startNs = clock.monotonicTimeNanosUnsafe();
			const timeoutEffect: Effect.Effect<never, DeadlineExceededError> = sleep(validated).pipe(
				Effect.flatMap(() =>
					Effect.fail(
						new DeadlineExceededError({
							deadlineMs: validated,
							elapsedMs: monotonicDeltaMs(startNs, clock.monotonicTimeNanosUnsafe()),
						}),
					),
				),
			);
			const racedWithTimeout: Effect.Effect<A, E | DeadlineExceededError, R> = Effect.raceFirst(
				effect,
				timeoutEffect,
			);
			if (!signal) {
				return racedWithTimeout;
			}
			return Effect.raceFirst(racedWithTimeout, awaitAbortSignal(signal));
		});

	const nextSequence = (): number => {
		seq += 1;
		return seq;
	};

	return {
		clock,
		wallMs: () => clock.currentTimeMillisUnsafe(),
		wallNanos: () => clock.currentTimeNanosUnsafe(),
		monotonicNanos: () => clock.monotonicTimeNanosUnsafe(),
		elapsedNanos: (startNs) => clock.monotonicTimeNanosUnsafe() - startNs,
		elapsedMs: (startNs) => monotonicDeltaMs(startNs, clock.monotonicTimeNanosUnsafe()),
		nextSequence,
		stamp: () => ({
			nanos: clock.monotonicTimeNanosUnsafe(),
			seq: nextSequence(),
		}),
		sleep,
		sleepDuration,
		sleepWithSignal,
		withDeadline: withDeadlineImpl,
	};
}

interface TestTimingOptions {
	readonly initialWallMs?: number;
	readonly initialMonotonicNs?: bigint;
	readonly seed?: number;
}

interface TestTimingHandle {
	readonly timing: TimingService;
	readonly clock: Clock.Clock;
	readonly layer: Layer.Layer<Timing>;
	readonly setWallMs: (ms: number) => void;
	readonly advanceWallMs: (deltaMs: number) => void;
	readonly advanceMonotonicNanos: (deltaNs: bigint) => Effect.Effect<void>;
	readonly advanceMonotonicMs: (deltaMs: number) => Effect.Effect<void>;
	readonly advanceBothMs: (deltaMs: number) => Effect.Effect<void>;
	readonly pendingSleeps: () => number;
	readonly random: () => number;
	readonly setSeed: (seed: number) => void;
}

interface PendingSleep {
	readonly id: number;
	readonly wakeAtNs: bigint;
	readonly deferred: Deferred.Deferred<void>;
}

export function makeTestTiming(options?: TestTimingOptions): TestTimingHandle {
	let wallMs = options?.initialWallMs ?? 0;
	let monotonicNs = options?.initialMonotonicNs ?? 0n;
	let prng = createDeterministicRandom(options?.seed ?? 1);
	let waiterSeq = 0;
	const waiters: PendingSleep[] = [];

	const insertWaiter = (entry: PendingSleep): void => {
		let index = waiters.length;
		while (index > 0) {
			const prev = waiters[index - 1];
			if (!prev || prev.wakeAtNs <= entry.wakeAtNs) break;
			index--;
		}
		waiters.splice(index, 0, entry);
	};

	const removeWaiter = (id: number): void => {
		const idx = waiters.findIndex((w) => w.id === id);
		if (idx >= 0) waiters.splice(idx, 1);
	};

	const clock: Clock.Clock = {
		currentTimeMillisUnsafe: () => wallMs,
		currentTimeMillis: Effect.sync(() => wallMs),
		currentTimeNanosUnsafe: () => BigInt(Math.trunc(wallMs)) * NANOS_PER_MS,
		currentTimeNanos: Effect.sync(() => BigInt(Math.trunc(wallMs)) * NANOS_PER_MS),
		monotonicTimeNanosUnsafe: () => monotonicNs,
		monotonicTimeNanos: Effect.sync(() => monotonicNs),
		sleep: (duration: Duration.Duration) =>
			Effect.suspend(() => {
				const nanosOpt = Duration.toNanos(duration);
				if (Option.isNone(nanosOpt)) {
					return Effect.never;
				}
				const delayNs = nanosOpt.value;
				if (delayNs <= 0n) {
					return Effect.void;
				}
				return Effect.gen(function* () {
					const deferred = yield* Deferred.make<void>();
					const id = ++waiterSeq;
					insertWaiter({ id, wakeAtNs: monotonicNs + delayNs, deferred });
					yield* Deferred.await(deferred).pipe(
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								removeWaiter(id);
							}),
						),
					);
				});
			}),
	};

	const timing = makeTimingFromClock(clock);

	const advanceMonotonicNanos = (deltaNs: bigint): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (deltaNs < 0n) {
				throw new RangeError("monotonic clock cannot move backwards");
			}
			const targetNs = monotonicNs + deltaNs;
			while (waiters.length > 0) {
				const earliest = waiters[0];
				if (!earliest || earliest.wakeAtNs > targetNs) break;
				const wakeTime = earliest.wakeAtNs;
				monotonicNs = wakeTime;
				const due: PendingSleep[] = [];
				while (waiters.length > 0 && (waiters[0]?.wakeAtNs ?? targetNs + 1n) <= wakeTime) {
					const popped = waiters.shift();
					if (popped) due.push(popped);
				}
				for (const item of due) {
					yield* Deferred.succeed(item.deferred, undefined);
				}
				yield* Effect.yieldNow;
			}
			monotonicNs = targetNs;
		});

	const advanceMonotonicMs = (deltaMs: number): Effect.Effect<void> =>
		Effect.suspend(() => {
			const validated = validateNonNegativeMs(deltaMs, "monotonic advance");
			return advanceMonotonicNanos(msToNanosCeil(validated));
		});

	const setWallMs = (ms: number): void => {
		if (!Number.isFinite(ms)) {
			throw new RangeError("invalid wall timestamp");
		}
		wallMs = ms;
	};

	const advanceWallMs = (deltaMs: number): void => {
		if (!Number.isFinite(deltaMs)) {
			throw new RangeError("invalid wall delta");
		}
		wallMs += deltaMs;
	};

	const advanceBothMs = (deltaMs: number): Effect.Effect<void> =>
		Effect.gen(function* () {
			const validated = validateNonNegativeMs(deltaMs, "clock advance");
			wallMs += validated;
			yield* advanceMonotonicNanos(msToNanosCeil(validated));
		});

	return {
		timing,
		clock,
		layer: Layer.merge(Layer.succeed(Clock.Clock, clock), Layer.succeed(Timing, timing)),
		setWallMs,
		advanceWallMs,
		advanceMonotonicNanos,
		advanceMonotonicMs,
		advanceBothMs,
		pendingSleeps: () => waiters.length,
		random: () => prng(),
		setSeed: (seed: number) => {
			prng = createDeterministicRandom(seed);
		},
	};
}

export function computeRetryDelayMs(
	policy: RetryPolicy,
	observation: RetryObservation,
	random: () => number = cryptoRandomSample,
): number {
	const cap = validateNonNegativeMs(policy.capMs, "retry cap");
	if (!Number.isSafeInteger(observation.attempt) || observation.attempt < 1) {
		throw new RangeError("invalid retry attempt");
	}
	const reset =
		policy.resetAfterMs !== undefined &&
		observation.healthyForMs !== undefined &&
		validateNonNegativeMs(observation.healthyForMs, "healthy duration") >=
			validateNonNegativeMs(policy.resetAfterMs, "reset threshold");
	const index = reset ? 0 : observation.attempt - 1;
	let base: number;
	if (policy.kind === "steps") {
		const step = policy.steps[Math.min(index, policy.steps.length - 1)];
		if (step === undefined) {
			throw new RangeError("empty retry schedule");
		}
		base = validateNonNegativeMs(step, "retry step");
	} else {
		if (!Number.isFinite(policy.factor) || policy.factor < 1) {
			throw new RangeError("invalid retry factor");
		}
		const initial = validateNonNegativeMs(policy.initialMs, "retry initial delay");
		base = initial === 0 ? 0 : initial * policy.factor ** index;
	}
	const jitterSample = policy.jitter === "full" ? random() : 1;
	if (!Number.isFinite(jitterSample) || jitterSample < 0 || jitterSample > 1) {
		throw new RangeError("invalid jitter sample");
	}
	const retryAfter = validateNonNegativeMs(observation.retryAfterMs ?? 0, "retry-after delay");
	return Math.min(cap, Math.max(Math.floor(Math.min(cap, base) * jitterSample), retryAfter));
}

function makeRetrySchedule(
	policy: RetryPolicy,
	options?: { readonly random?: () => number; readonly seed?: number },
): Schedule.Schedule<number, RetryObservation> {
	if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
		throw new RangeError("invalid maximum attempts");
	}
	const random =
		options?.random ??
		(options?.seed !== undefined ? createDeterministicRandom(options.seed) : cryptoRandomSample);
	return Schedule.fromStep(
		Effect.succeed((_now: number, input: RetryObservation) => {
			if (input.attempt >= policy.maxAttempts) {
				return Cause.done(0);
			}
			const delayMs = computeRetryDelayMs(policy, input, random);
			return Effect.succeed<[number, Duration.Duration]>([delayMs, Duration.millis(delayMs)]);
		}),
	);
}

interface AttemptBound {
	readonly hasRemaining: (completed: number, maximum?: number) => boolean;
	readonly take: (observation?: unknown) => boolean;
	readonly reset: () => void;
}

export function attemptBound(limit = 5): AttemptBound {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5) {
		throw new RangeError("attempt bound must be one to five");
	}
	let last: unknown;
	let count = 0;
	const hasRemaining = (completed: number, maximum = limit): boolean =>
		completed < limit && completed < maximum;
	return {
		hasRemaining,
		take(observation?: unknown): boolean {
			if (!Object.is(last, observation)) {
				count = 0;
				last = observation;
			}
			if (!hasRemaining(count)) return false;
			count += 1;
			return true;
		},
		reset(): void {
			last = undefined;
			count = 0;
		},
	};
}

interface CrashWindow {
	readonly retryAfterMs: (nowNs: bigint) => number;
	readonly record: (nowNs: bigint) => boolean;
	readonly reset: () => void;
}

export function crashWindow(maximum: number, intervalMs: number): CrashWindow {
	if (!Number.isSafeInteger(maximum) || maximum < 1) {
		throw new RangeError("invalid crash count");
	}
	const validatedIntervalMs = validateNonNegativeMs(intervalMs, "crash window interval");
	const intervalNs = msToNanosCeil(validatedIntervalMs);
	const times = new BigInt64Array(maximum);
	let next = 0;
	let count = 0;
	return {
		retryAfterMs(nowNs: bigint): number {
			if (count < maximum) return 0;
			const oldest = times[next] ?? nowNs;
			const elapsedNs = nowNs - oldest;
			const remainingNs = intervalNs - elapsedNs;
			return remainingNs <= 0n ? 0 : nanosToMs(remainingNs);
		},
		record(nowNs: bigint): boolean {
			times[next] = nowNs;
			next = (next + 1) % maximum;
			count = Math.min(maximum, count + 1);
			const oldest = times[next] ?? nowNs;
			return count === maximum && nowNs - oldest <= intervalNs;
		},
		reset(): void {
			next = 0;
			count = 0;
		},
	};
}

export function retryEffect<A, E, R>(
	operation: (attempt: number) => Effect.Effect<A, E, R>,
	policy: RetryPolicy,
	options?: RetryEffectOptions<E>,
): Effect.Effect<A, E | AbortedError, R | Timing> {
	return Effect.gen(function* () {
		if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
			throw new RangeError("invalid maximum attempts");
		}
		const timing = yield* Timing;
		const schedule = makeRetrySchedule(policy, {
			...(options?.random !== undefined ? { random: options.random } : {}),
			...(options?.seed !== undefined ? { seed: options.seed } : {}),
		});
		const step = yield* Schedule.toStep(schedule);
		const bound = attemptBound();
		const signal = options?.signal;
		let lastError: E | undefined;
		let hasError = false;

		for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
			if (signal?.aborted) {
				return yield* Effect.fail(new AbortedError({ reason: signal.reason }));
			}
			if (!bound.take(options?.observation?.())) {
				if (hasError) {
					return yield* Effect.fail(lastError as E);
				}
				throw new RangeError("retry attempt bound exhausted without error");
			}
			const runAttempt: Effect.Effect<A, E | AbortedError, R> = signal
				? Effect.raceFirst(operation(attempt), awaitAbortSignal(signal))
				: operation(attempt);
			const outcome = yield* Effect.result(runAttempt);
			if (outcome._tag === "Success") {
				return outcome.success;
			}
			const failure = outcome.failure;
			if (failure instanceof AbortedError) {
				return yield* Effect.fail(failure);
			}
			if (signal?.aborted) {
				return yield* Effect.fail(new AbortedError({ reason: signal.reason }));
			}
			lastError = failure;
			hasError = true;
			const decision = options?.onError?.(failure, attempt);
			if (
				decision === false ||
				attempt === policy.maxAttempts ||
				(!options?.observation && !bound.hasRemaining(attempt))
			) {
				return yield* Effect.fail(failure);
			}
			const observation: RetryObservation = {
				attempt,
				...(decision?.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
				...(decision?.healthyForMs !== undefined ? { healthyForMs: decision.healthyForMs } : {}),
			};
			const stepOutcome = yield* Effect.result(step(timing.wallMs(), observation));
			if (stepOutcome._tag === "Failure") {
				return yield* Effect.fail(failure);
			}
			const [delayMs] = stepOutcome.success;
			if (signal) {
				yield* timing.sleepWithSignal(delayMs, signal);
			} else {
				yield* timing.sleep(delayMs);
			}
		}

		return yield* Effect.fail(lastError as E);
	});
}

export function withDeadline<A, E, R>(
	effect: Effect.Effect<A, E, R>,
	deadlineMs: number,
	options?: DeadlineOptions,
): Effect.Effect<A, E | DeadlineExceededError | AbortedError, R | Timing> {
	return Effect.gen(function* () {
		const timing = yield* Timing;
		return yield* timing.withDeadline(effect, deadlineMs, options);
	});
}
