import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";

interface ScopedTestHarness {
	readonly scope: Scope.Scope;
	readonly fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
	readonly acquire: <A, E>(
		create: Effect.Effect<A, E>,
		release: (resource: A) => Effect.Effect<void>,
	) => Effect.Effect<A, E, Scope.Scope>;
	readonly drain: Effect.Effect<void>;
}

function makeScopedTestHarness(): Effect.Effect<ScopedTestHarness, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const fibers = yield* FiberSet.make();
		yield* Effect.addFinalizer(() => FiberSet.clear(fibers));
		return {
			scope,
			fork: (effect) => FiberSet.run(fibers, effect).pipe(Effect.asVoid),
			acquire: (create, release) => Effect.acquireRelease(create, release),
			drain: FiberSet.awaitEmpty(fibers),
		};
	});
}

export function withScopedTestHarness<A, E>(
	run: (harness: ScopedTestHarness) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
	return Effect.runPromise(
		Effect.scoped(Effect.flatMap(makeScopedTestHarness(), (harness) => run(harness))),
	);
}

const PINNED_HANDLES_KEY = Symbol.for("@hudson/e2e/CrashFixturePinnedHandles");

interface CrashFixtureHandle<T> {
	readonly value: T;
	readonly release: () => void;
}

export function createCrashFixture<T>(value: T, onReady?: () => void): CrashFixtureHandle<T> {
	const store = globalThis as Record<symbol, Set<unknown> | undefined>;
	let pinned = store[PINNED_HANDLES_KEY];
	if (pinned === undefined) {
		pinned = new Set<unknown>();
		store[PINNED_HANDLES_KEY] = pinned;
	}
	pinned.add(value);
	Bun.gc(true);
	onReady?.();
	return {
		value,
		release: () => {
			pinned.delete(value);
		},
	};
}
