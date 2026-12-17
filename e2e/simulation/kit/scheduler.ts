import type * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";

export class SimScheduler implements Scheduler.Scheduler {
	readonly executionMode: Scheduler.Scheduler["executionMode"];
	readonly #parent: Scheduler.Scheduler;
	pending = 0;
	executed = 0;

	constructor(parent: Scheduler.Scheduler = new Scheduler.MixedScheduler()) {
		this.#parent = parent;
		this.executionMode = parent.executionMode;
	}

	shouldYield(fiber: Fiber.Fiber<unknown, unknown>): boolean {
		return this.#parent.shouldYield(fiber);
	}

	makeDispatcher(): Scheduler.SchedulerDispatcher {
		const dispatcher = this.#parent.makeDispatcher();
		return {
			scheduleTask: (task, priority) => {
				this.pending += 1;
				dispatcher.scheduleTask(() => {
					try {
						task();
					} finally {
						this.pending -= 1;
						this.executed += 1;
					}
				}, priority);
			},
			flush: () => dispatcher.flush(),
		};
	}
}

const SUBTLE_METHODS = [
	"encrypt",
	"decrypt",
	"sign",
	"verify",
	"digest",
	"generateKey",
	"deriveKey",
	"deriveBits",
	"importKey",
	"exportKey",
	"wrapKey",
	"unwrapKey",
] as const;

let asyncPending = 0;
let subtleTracked = false;

export function trackAsync<T>(promise: Promise<T>): Promise<T> {
	asyncPending += 1;
	return promise.finally(() => {
		asyncPending -= 1;
	});
}

export function pendingAsyncWork(): number {
	return asyncPending;
}

export function trackWebCrypto(): void {
	if (subtleTracked) return;
	subtleTracked = true;
	const subtle = crypto.subtle as unknown as Record<
		string,
		(...args: unknown[]) => Promise<unknown>
	>;
	for (const method of SUBTLE_METHODS) {
		const original = subtle[method];
		if (typeof original !== "function") continue;
		subtle[method] = function tracked(this: unknown, ...args: unknown[]) {
			return trackAsync(original.apply(this, args));
		};
	}
}
