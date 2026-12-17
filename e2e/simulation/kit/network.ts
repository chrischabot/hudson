import type { SimRandom } from "./random.ts";
import type { SimWorld } from "./world.ts";

interface LinkFaults {
	readonly drop: number;
	readonly duplicate: number;
	readonly minDelayMs: number;
	readonly maxDelayMs: number;
	readonly partitioned: boolean;
}

export const HEALTHY_LINK: LinkFaults = {
	drop: 0,
	duplicate: 0,
	minDelayMs: 1,
	maxDelayMs: 25,
	partitioned: false,
};

type DeliveryOutcome = "delivered" | "dropped" | "partitioned";

interface SentMessage {
	readonly id: number;
	readonly copies: number;
	readonly outcome: DeliveryOutcome;
}

export class RpcTimeout extends Error {
	override readonly name = "RpcTimeout";
}

const linkKey = (from: string, to: string) => `${from}→${to}`;

export class SimNetwork {
	readonly #world: SimWorld;
	readonly #random: SimRandom;
	readonly #faults = new Map<string, LinkFaults>();
	#defaults: LinkFaults = HEALTHY_LINK;
	#nextId = 1;
	stats = { sent: 0, delivered: 0, dropped: 0, duplicated: 0, partitioned: 0 };

	constructor(world: SimWorld, random: SimRandom) {
		this.#world = world;
		this.#random = random;
	}

	faults(from: string, to: string): LinkFaults {
		return this.#faults.get(linkKey(from, to)) ?? this.#defaults;
	}

	setDefaults(faults: Partial<LinkFaults>): void {
		this.#defaults = { ...this.#defaults, ...faults };
	}

	setLink(from: string, to: string, faults: Partial<LinkFaults>): void {
		this.#faults.set(linkKey(from, to), { ...this.faults(from, to), ...faults });
	}

	setBoth(a: string, b: string, faults: Partial<LinkFaults>): void {
		this.setLink(a, b, faults);
		this.setLink(b, a, faults);
	}

	partition(a: string, b: string): void {
		this.setBoth(a, b, { partitioned: true });
	}

	heal(): void {
		this.#faults.clear();
		this.#defaults = HEALTHY_LINK;
	}

	healthy(from: string, to: string): boolean {
		const f = this.faults(from, to);
		return !f.partitioned && f.drop === 0;
	}

	send(from: string, to: string, deliver: () => void): SentMessage {
		const id = this.#nextId++;
		this.stats.sent += 1;
		const faults = this.faults(from, to);
		if (faults.partitioned) {
			this.stats.partitioned += 1;
			return { id, copies: 0, outcome: "partitioned" };
		}
		if (this.#random.chance(faults.drop)) {
			this.stats.dropped += 1;
			return { id, copies: 0, outcome: "dropped" };
		}
		const copies = this.#random.chance(faults.duplicate) ? 2 : 1;
		if (copies > 1) this.stats.duplicated += 1;
		for (let copy = 0; copy < copies; copy++) {
			const delay = this.#random.between(
				faults.minDelayMs,
				Math.max(faults.minDelayMs, faults.maxDelayMs),
			);
			this.#world.clock.schedule(this.#world.now() + delay, () => {
				this.stats.delivered += 1;
				deliver();
			});
		}
		return { id, copies, outcome: "delivered" };
	}

	rpc<A>(
		from: string,
		to: string,
		handler: () => Promise<A>,
		options: { readonly timeoutMs: number },
	): Promise<A> {
		return new Promise<A>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				timeout.cancelled = true;
				fn();
			};
			const timeout = this.#world.clock.schedule(this.#world.now() + options.timeoutMs, () =>
				finish(() =>
					reject(new RpcTimeout(`${from}\u2192${to} timed out after ${options.timeoutMs}ms`)),
				),
			);
			this.send(from, to, () => {
				handler().then(
					(value) => {
						this.send(to, from, () => finish(() => resolve(value)));
					},
					(error: unknown) => {
						this.send(to, from, () => finish(() => reject(error)));
					},
				);
			});
		});
	}
}
