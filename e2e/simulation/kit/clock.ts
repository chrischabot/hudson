import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

interface SimTimer {
	readonly at: number;
	readonly seq: number;
	readonly domain: ClockDomain | undefined;
	readonly fire: () => void;
	cancelled: boolean;
}

function before(a: SimTimer, b: SimTimer): boolean {
	return a.at < b.at || (a.at === b.at && a.seq < b.seq);
}

export class SimClock {
	readonly startMs: number;
	#now: number;
	#seq = 0;
	readonly #heap: SimTimer[] = [];

	constructor(startMs: number) {
		this.startMs = startMs;
		this.#now = startMs;
	}

	now(): number {
		return this.#now;
	}

	elapsed(): number {
		return this.#now - this.startMs;
	}

	advanceTo(atMs: number): void {
		if (atMs > this.#now) this.#now = atMs;
	}

	schedule(atMs: number, fire: () => void, domain?: ClockDomain): SimTimer {
		const timer: SimTimer = {
			at: Math.max(atMs, this.#now),
			seq: this.#seq++,
			domain,
			fire,
			cancelled: false,
		};
		const heap = this.#heap;
		heap.push(timer);
		let index = heap.length - 1;
		while (index > 0) {
			const parent = (index - 1) >> 1;
			const up = heap[parent];
			if (!up || !before(timer, up)) break;
			heap[index] = up;
			index = parent;
		}
		heap[index] = timer;
		return timer;
	}

	nextDueAt(): number | undefined {
		this.#dropDead();
		return this.#heap[0]?.at;
	}

	popDue(limitMs: number): SimTimer | undefined {
		this.#dropDead();
		const top = this.#heap[0];
		if (!top || top.at > limitMs) return undefined;
		this.#pop();
		return top;
	}

	pendingTimers(): number {
		this.#dropDead();
		return this.#heap.filter((timer) => !timer.cancelled && timer.domain?.alive !== false).length;
	}

	domain(options: ClockDomainOptions = {}): ClockDomain {
		return new ClockDomain(this, options);
	}

	#dropDead(): void {
		for (;;) {
			const top = this.#heap[0];
			if (!top || (!top.cancelled && top.domain?.alive !== false)) return;
			this.#pop();
		}
	}

	#pop(): void {
		const heap = this.#heap;
		const last = heap.pop();
		if (!last || heap.length === 0) return;
		let index = 0;
		for (;;) {
			const left = index * 2 + 1;
			const right = left + 1;
			let smallest = last;
			let target = -1;
			const l = heap[left];
			if (l && before(l, smallest)) {
				smallest = l;
				target = left;
			}
			const r = heap[right];
			if (r && before(r, smallest)) {
				smallest = r;
				target = right;
			}
			if (target === -1) break;
			heap[index] = smallest;
			index = target;
		}
		heap[index] = last;
	}
}

interface ClockDomainOptions {
	readonly offsetMs?: number;
	readonly rate?: number;
	readonly label?: string;
}

export class ClockDomain implements Clock.Clock {
	readonly label: string;
	alive = true;
	readonly #base: SimClock;
	readonly #originTrueMs: number;
	#offsetMs: number;
	readonly #rate: number;

	constructor(base: SimClock, options: ClockDomainOptions) {
		this.#base = base;
		this.#originTrueMs = base.now();
		this.#offsetMs = options.offsetMs ?? 0;
		this.#rate = options.rate ?? 1;
		this.label = options.label ?? "true";
		if (!(this.#rate > 0)) throw new RangeError("Clock domain rate must be positive");
	}

	get rate(): number {
		return this.#rate;
	}

	stepWall(deltaMs: number): void {
		this.#offsetMs += deltaMs;
	}

	trueTimeOfWall(wallMs: number): number {
		return this.#originTrueMs + (wallMs - this.#offsetMs - this.#originTrueMs) / this.#rate;
	}

	kill(): void {
		this.alive = false;
	}

	#localElapsedMs(): number {
		return (this.#base.now() - this.#originTrueMs) * this.#rate;
	}

	currentTimeMillisUnsafe = (): number =>
		Math.floor(this.#originTrueMs + this.#offsetMs + this.#localElapsedMs());

	currentTimeNanosUnsafe = (): bigint => BigInt(this.currentTimeMillisUnsafe()) * 1_000_000n;

	monotonicTimeNanosUnsafe = (): bigint =>
		BigInt(Math.floor((this.#originTrueMs - this.#base.startMs) * 1_000_000)) +
		BigInt(Math.floor(this.#localElapsedMs() * 1_000_000));

	readonly currentTimeMillis: Effect.Effect<number> = Effect.sync(() =>
		this.currentTimeMillisUnsafe(),
	);

	readonly currentTimeNanos: Effect.Effect<bigint> = Effect.sync(() =>
		this.currentTimeNanosUnsafe(),
	);

	readonly monotonicTimeNanos: Effect.Effect<bigint> = Effect.sync(() =>
		this.monotonicTimeNanosUnsafe(),
	);

	sleep = (duration: Duration.Duration): Effect.Effect<void> =>
		Effect.callback<void>((resume) => {
			const ms = Duration.toMillis(duration);
			if (!this.alive) return;
			if (!(ms > 0)) {
				resume(Effect.void);
				return;
			}
			if (!Number.isFinite(ms)) return;
			const timer = this.#base.schedule(
				Math.ceil(this.#base.now() + ms / this.#rate),
				() => resume(Effect.void),
				this,
			);
			return Effect.sync(() => {
				timer.cancelled = true;
			});
		});
}
