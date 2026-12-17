import * as Effect from "effect/Effect";
import type { HudsonAppController } from "./types.ts";

export const controllerRegistry = new Map<string, HudsonAppController>();
export const controllerPendingActions = new Map<string, Set<Promise<void>>>();
let nextControllerSeq = 0;

export function allocateControllerId(): string {
	return `hudson-app-ctrl-${++nextControllerSeq}`;
}

export function trackControllerPromise(controllerId: string, promise: Promise<unknown>): void {
	let pending = controllerPendingActions.get(controllerId);
	if (pending === undefined) {
		pending = new Set();
		controllerPendingActions.set(controllerId, pending);
	}
	const wrapped = promise.then(
		() => {
			pending?.delete(wrapped);
		},
		() => {
			pending?.delete(wrapped);
		},
	);
	pending.add(wrapped);
}

export function runControllerEffect(
	controllerId: string,
	eff: Effect.Effect<unknown, unknown>,
): void {
	const safe = eff.pipe(Effect.catch(() => Effect.void));
	trackControllerPromise(controllerId, Effect.runPromise(safe));
}
