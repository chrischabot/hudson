import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import type * as Scope from "effect/Scope";

interface FocusCoordinator {
	readonly focusNow: (resolveTarget: () => HTMLElement | null) => Effect.Effect<void>;
	readonly scheduleFocus: (resolveTarget: () => HTMLElement | null) => Effect.Effect<void>;
	readonly cancel: Effect.Effect<void>;
}

const nextFrame = Effect.callback<void>((resume) => {
	if (typeof globalThis.requestAnimationFrame !== "function") {
		resume(Effect.void);
		return;
	}
	const rafId = globalThis.requestAnimationFrame(() => resume(Effect.void));
	return Effect.sync(() => {
		if (typeof globalThis.cancelAnimationFrame === "function") {
			globalThis.cancelAnimationFrame(rafId);
		}
	});
});

export const makeFocusCoordinator = (): Effect.Effect<FocusCoordinator, never, Scope.Scope> =>
	Effect.gen(function* () {
		const handle = yield* FiberHandle.make();
		const focusNow = (resolveTarget: () => HTMLElement | null): Effect.Effect<void> =>
			Effect.sync(() => {
				const target = resolveTarget();
				if (target?.isConnected) target.focus();
			});
		return {
			focusNow,
			scheduleFocus: (resolveTarget) =>
				FiberHandle.run(handle, nextFrame.pipe(Effect.andThen(focusNow(resolveTarget)))).pipe(
					Effect.asVoid,
				),
			cancel: FiberHandle.clear(handle),
		};
	});
