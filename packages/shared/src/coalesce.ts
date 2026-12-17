import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { Timing } from "./timing.ts";

export class CoalescerError extends Data.TaggedError("CoalescerError")<{
	readonly reason: "closed" | "close_during_flush" | "invalid_bounds";
	readonly message: string;
}> {}

function validateBounds(maxKeys: number, intervalMs: number): void {
	if (
		!Number.isSafeInteger(maxKeys) ||
		maxKeys < 1 ||
		!Number.isFinite(intervalMs) ||
		intervalMs < 0
	) {
		throw new RangeError("invalid coalescer bounds");
	}
}

interface CoalescerOptions<K, V, E = never, R = never> {
	readonly maxKeys: number;
	readonly intervalMs: number;
	readonly write: (batch: ReadonlyMap<K, V>) => Effect.Effect<void, E, R>;
	readonly equal?: (a: V, b: V) => boolean;
	readonly onError?: (error: E) => Effect.Effect<void>;
}

interface Coalescer<K, V, E = never> {
	readonly set: (key: K, value: V) => Effect.Effect<boolean, CoalescerError>;
	readonly flush: () => Effect.Effect<void, E>;
	readonly drain: () => Effect.Effect<void, E>;
	readonly close: () => Effect.Effect<void, E | CoalescerError>;
	readonly pendingSize: () => Effect.Effect<number>;
	readonly isClosed: () => Effect.Effect<boolean>;
}

export function makeCoalescer<K, V, E = never, R = never>(
	options: CoalescerOptions<K, V, E, R>,
): Effect.Effect<Coalescer<K, V, E>, never, Scope.Scope | R> {
	return Effect.gen(function* () {
		validateBounds(options.maxKeys, options.intervalMs);
		const scope = yield* Scope.Scope;
		const capturedContext = yield* Effect.context<R>();
		const timingOpt = yield* Effect.serviceOption(Timing);
		const clock = yield* Clock.Clock;
		const equal = options.equal ?? Object.is;
		const limit = options.maxKeys;
		const intervalMs = options.intervalMs;

		const baseSleep: Effect.Effect<void> = Option.isSome(timingOpt)
			? timingOpt.value.sleep(intervalMs)
			: clock.sleep(Duration.millis(intervalMs));
		const sleepInterval: Effect.Effect<void> =
			intervalMs === 0 ? Effect.yieldNow.pipe(Effect.andThen(baseSleep)) : baseSleep;

		const pending = new Map<K, V>();
		const last = new Map<K, V>();

		let timerFiber: Fiber.Fiber<void, never> | undefined;
		let inFlight: Deferred.Deferred<void> | undefined;
		let flushing = false;
		let closing = false;
		let closed = false;
		let finalizing = false;

		const cancelTimer = (): Effect.Effect<void> =>
			Effect.suspend(() => {
				const current = timerFiber;
				timerFiber = undefined;
				if (!current) return Effect.void;
				return Fiber.interrupt(current);
			});

		const runOnePass = (): Effect.Effect<void, E> =>
			Effect.suspend(() => {
				if (pending.size === 0) return Effect.void;
				const batch = new Map(pending);
				return Effect.acquireUseRelease(
					Effect.gen(function* () {
						const done = yield* Deferred.make<void>();
						inFlight = done;
						flushing = true;
						return done;
					}),
					() =>
						Effect.suspend(() => options.write(batch)).pipe(
							Effect.provideContext(capturedContext),
							Effect.tap(() =>
								Effect.sync(() => {
									for (const [key, value] of batch) {
										if (pending.has(key) && equal(pending.get(key) as V, value)) {
											pending.delete(key);
										}
										last.delete(key);
										last.set(key, value);
										if (last.size > limit) {
											const oldest = last.keys().next();
											if (!oldest.done) last.delete(oldest.value);
										}
									}
								}),
							),
						),
					(done) =>
						Effect.sync(() => {
							flushing = false;
							inFlight = undefined;
						}).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid),
				).pipe(
					Effect.onExit((exit) => {
						if (Exit.isFailure(exit)) {
							return finalizing ? Effect.void : scheduleTimer();
						}
						return !finalizing && !closed && !closing && pending.size > 0
							? scheduleTimer()
							: Effect.void;
					}),
				);
			});

		const flush: () => Effect.Effect<void, E> = () =>
			Effect.gen(function* () {
				yield* cancelTimer();
				while (inFlight !== undefined) {
					yield* Deferred.await(inFlight);
				}
				if (pending.size === 0) return;
				yield* runOnePass();
			});

		const drain: () => Effect.Effect<void, E> = () =>
			Effect.gen(function* () {
				yield* cancelTimer();
				while (inFlight !== undefined) {
					yield* Deferred.await(inFlight);
				}
				while (pending.size > 0) {
					yield* runOnePass();
				}
			});

		const scheduleTimer = (): Effect.Effect<void> =>
			Effect.suspend(() => {
				if (finalizing || closed || closing || pending.size === 0 || timerFiber !== undefined) {
					return Effect.void;
				}
				const task: Effect.Effect<void, never> = sleepInterval.pipe(
					Effect.flatMap(() =>
						Effect.gen(function* () {
							timerFiber = undefined;
							if (finalizing) return;
							const exit = yield* Effect.exit(flush());
							if (Exit.isFailure(exit)) {
								const errOpt = Cause.findErrorOption(exit.cause);
								if (Option.isSome(errOpt) && options.onError) {
									yield* options.onError(errOpt.value);
								}
							}
						}),
					),
				);
				return Effect.forkIn(task, scope, { startImmediately: true }).pipe(
					Effect.tap((fiber) =>
						Effect.sync(() => {
							timerFiber = fiber;
						}),
					),
					Effect.asVoid,
				);
			});

		const set = (key: K, value: V): Effect.Effect<boolean, CoalescerError> =>
			Effect.gen(function* () {
				if (closed || closing || finalizing) {
					return yield* Effect.fail(
						new CoalescerError({ reason: "closed", message: "coalescer is closed" }),
					);
				}
				if (!flushing && last.has(key) && equal(last.get(key) as V, value)) {
					pending.delete(key);
					if (pending.size === 0) {
						yield* cancelTimer();
					}
					return true;
				}
				if (!pending.has(key) && pending.size >= limit) {
					return false;
				}
				pending.set(key, value);
				yield* scheduleTimer();
				return true;
			});

		const close = (): Effect.Effect<void, E | CoalescerError> =>
			Effect.gen(function* () {
				if (flushing) {
					return yield* Effect.fail(
						new CoalescerError({
							reason: "close_during_flush",
							message: "cannot close coalescer during an active flush",
						}),
					);
				}
				if (closed) return;
				if (closing) {
					while (inFlight !== undefined) {
						yield* Deferred.await(inFlight);
					}
					if (closed) return;
				}
				closing = true;
				yield* cancelTimer();
				const exit = yield* Effect.exit(drain()).pipe(
					Effect.onInterrupt(() =>
						Effect.suspend(() => {
							if (!finalizing) {
								closing = false;
								return scheduleTimer();
							}
							return cancelTimer();
						}),
					),
				);
				if (Exit.isFailure(exit)) {
					if (!finalizing) {
						closing = false;
						yield* scheduleTimer();
					} else {
						yield* cancelTimer();
					}
					return yield* Effect.failCause(exit.cause);
				}
				closed = true;
				closing = false;
				yield* cancelTimer();
			});

		// invariant(R21): scope finalizer drains any remaining pending keys even after an interrupted close, marks closed on all exit paths, cancels timers, and surfaces unhandled final-flush failures
		yield* Scope.addFinalizer(
			scope,
			Effect.gen(function* () {
				finalizing = true;
				yield* cancelTimer();
				while (inFlight !== undefined) {
					yield* Deferred.await(inFlight);
				}
				if (pending.size > 0) {
					closing = true;
					const exit = yield* Effect.exit(drain());
					closing = false;
					if (Exit.isFailure(exit)) {
						const errOpt = Cause.findErrorOption(exit.cause);
						if (Option.isSome(errOpt)) {
							if (options.onError) {
								yield* options.onError(errOpt.value);
							} else {
								return yield* Effect.die(errOpt.value);
							}
						} else {
							return yield* Effect.die(Cause.squash(exit.cause));
						}
					}
				}
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						closed = true;
						closing = false;
					}).pipe(Effect.andThen(cancelTimer())),
				),
			),
		);

		return {
			set,
			flush,
			drain,
			close,
			pendingSize: () => Effect.sync(() => pending.size),
			isClosed: () => Effect.sync(() => closed),
		};
	});
}
