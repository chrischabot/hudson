import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";
import { type ClockDomain, SimClock } from "./clock.ts";
import type { SimRandom } from "./random.ts";
import { pendingAsyncWork, SimScheduler, trackWebCrypto } from "./scheduler.ts";
import { SimTrace } from "./trace.ts";

class SimulationStall extends Error {
	override readonly name = "SimulationStall";
}

interface SimWorldOptions {
	readonly random: SimRandom;
	readonly startMs?: number;
	readonly quietTurns?: number;
	readonly maxSettleTurns?: number;
	readonly maxEventsPerAdvance?: number;
}

export class SimWorld {
	readonly random: SimRandom;
	readonly clock: SimClock;
	readonly scheduler: SimScheduler;
	readonly trace: SimTrace;
	readonly trueTime: ClockDomain;
	readonly #quietTurns: number;
	readonly #maxSettleTurns: number;
	readonly #maxEventsPerAdvance: number;
	readonly #external: (() => number)[] = [];
	events = 0;

	constructor(options: SimWorldOptions) {
		trackWebCrypto();
		this.random = options.random;
		this.clock = new SimClock(options.startMs ?? Date.UTC(2026, 0, 5, 9, 0, 0));
		this.scheduler = new SimScheduler();
		this.trueTime = this.clock.domain({ label: "true" });
		this.trace = new SimTrace(() => this.clock.elapsed());
		this.#quietTurns = options.quietTurns ?? 3;
		this.#maxSettleTurns = options.maxSettleTurns ?? 200_000;
		this.#maxEventsPerAdvance = options.maxEventsPerAdvance ?? 250_000;
	}

	context(domain: ClockDomain = this.trueTime): Context.Context<never> {
		return Context.make(Clock.Clock, domain).pipe(
			Context.add(Scheduler.Scheduler, this.scheduler),
		) as Context.Context<never>;
	}

	addPendingSource(source: () => number): void {
		this.#external.push(source);
	}

	now(): number {
		return this.clock.now();
	}

	async run<A, E>(effect: Effect.Effect<A, E>, domain?: ClockDomain): Promise<A> {
		const promise = Effect.runPromiseWith(this.context(domain))(effect);
		await this.#awaitWithSettling(promise);
		return promise;
	}

	async exit<A, E>(effect: Effect.Effect<A, E>, domain?: ClockDomain) {
		return this.run(Effect.exit(effect), domain);
	}

	fork<A, E>(effect: Effect.Effect<A, E>, domain?: ClockDomain): Fiber.Fiber<A, E> {
		return Effect.runForkWith(this.context(domain))(effect);
	}

	#busy(): number {
		let total = this.scheduler.pending + pendingAsyncWork();
		for (const source of this.#external) total += source();
		return total;
	}

	async settle(): Promise<void> {
		let quiet = 0;
		let turns = 0;
		while (quiet < this.#quietTurns) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			turns += 1;
			if (this.#busy() === 0) quiet += 1;
			else quiet = 0;
			if (turns > this.#maxSettleTurns) {
				throw new SimulationStall(
					`Simulation did not quiesce after ${turns} event-loop turns at t+${this.clock.elapsed()}ms`,
				);
			}
		}
	}

	async #awaitWithSettling(promise: Promise<unknown>): Promise<void> {
		let done = false;
		promise.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		await this.settle();
		let fired = 0;
		while (!done) {
			const timer = this.clock.popDue(Number.POSITIVE_INFINITY);
			if (!timer) {
				throw new SimulationStall(
					`Awaited effect is blocked with no pending timers at t+${this.clock.elapsed()}ms`,
				);
			}
			this.clock.advanceTo(timer.at);
			if (!timer.cancelled && timer.domain?.alive !== false) timer.fire();
			this.events += 1;
			await this.settle();
			if (++fired > this.#maxEventsPerAdvance) {
				throw new SimulationStall(`Awaited effect did not finish within ${fired} timer events`);
			}
		}
	}

	async advance(ms: number): Promise<void> {
		await this.advanceTo(this.clock.now() + ms);
	}

	async advanceTo(endMs: number): Promise<void> {
		await this.settle();
		let fired = 0;
		for (;;) {
			const timer = this.clock.popDue(endMs);
			if (!timer) break;
			this.clock.advanceTo(timer.at);
			if (!timer.cancelled && timer.domain?.alive !== false) timer.fire();
			this.events += 1;
			await this.settle();
			if (++fired > this.#maxEventsPerAdvance) {
				throw new SimulationStall(
					`More than ${this.#maxEventsPerAdvance} timer events while advancing to t+${endMs - this.clock.startMs}ms`,
				);
			}
		}
		this.clock.advanceTo(endMs);
		await this.settle();
	}
}
