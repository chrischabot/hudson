import type * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export const makeTurns = () => {
	const locks = new Map<string, Semaphore.Semaphore>();
	return (key: string) => {
		const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
		locks.set(key, lock);
		return <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
			lock.withPermits(1)(work);
	};
};
