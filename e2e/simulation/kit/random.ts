const MASK64 = (1n << 64n) - 1n;
const GOLDEN = 0x9e3779b97f4a7c15n;

function splitmix64(state: bigint): { readonly next: bigint; readonly value: bigint } {
	const next = (state + GOLDEN) & MASK64;
	let z = next;
	z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
	z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
	return { next, value: (z ^ (z >> 31n)) & MASK64 };
}

function rotl(x: number, k: number): number {
	return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function fnv1a64(text: string): bigint {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & MASK64;
	}
	return hash;
}

export class SimRandom {
	readonly seed: bigint;
	readonly #s = new Uint32Array(4);

	constructor(seed: bigint) {
		this.seed = seed & MASK64;
		let state = this.seed;
		for (let i = 0; i < 2; i++) {
			const step = splitmix64(state);
			state = step.next;
			this.#s[i * 2] = Number(step.value & 0xffffffffn);
			this.#s[i * 2 + 1] = Number(step.value >> 32n);
		}
		if (this.#s.every((word) => word === 0)) this.#s[0] = 1;
	}

	nextU32(): number {
		const s = this.#s;
		const s0 = s[0] ?? 0;
		const s1 = s[1] ?? 0;
		const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
		const t = (s1 << 9) >>> 0;
		s[2] = (s[2] ?? 0) ^ s0;
		s[3] = (s[3] ?? 0) ^ s1;
		s[1] = s1 ^ (s[2] ?? 0);
		s[0] = s0 ^ (s[3] ?? 0);
		s[2] = (s[2] ?? 0) ^ t;
		s[3] = rotl(s[3] ?? 0, 11);
		return result;
	}

	float(): number {
		return (this.nextU32() * 0x200000 + (this.nextU32() >>> 11)) / 2 ** 53;
	}

	int(maxExclusive: number): number {
		if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
			throw new RangeError(`SimRandom.int needs a positive bound, got ${maxExclusive}`);
		}
		return Math.floor(this.float() * maxExclusive);
	}

	between(min: number, max: number): number {
		return min + this.int(max - min + 1);
	}

	chance(probability: number): boolean {
		return probability > 0 && this.float() < probability;
	}

	pick<T>(items: readonly T[]): T {
		const item = items[this.int(items.length)];
		if (item === undefined) throw new RangeError("SimRandom.pick needs a non-empty list");
		return item;
	}

	weighted<T>(entries: readonly (readonly [T, number])[]): T {
		const total = entries.reduce((sum, [, weight]) => sum + Math.max(0, weight), 0);
		if (total <= 0) throw new RangeError("SimRandom.weighted needs a positive total weight");
		let roll = this.float() * total;
		for (const [value, weight] of entries) {
			roll -= Math.max(0, weight);
			if (roll < 0) return value;
		}
		const last = entries.at(-1);
		if (!last) throw new RangeError("SimRandom.weighted needs entries");
		return last[0];
	}

	fork(label: string): SimRandom {
		return new SimRandom(splitmix64(this.seed ^ fnv1a64(label)).value);
	}
}

export function deriveSeed(base: bigint, index: number): bigint {
	let state = base & MASK64;
	let value = state;
	for (let i = 0; i <= index; i++) {
		const step = splitmix64(state);
		state = step.next;
		value = step.value;
	}
	return value;
}

export function formatSeed(seed: bigint): string {
	return `0x${(seed & MASK64).toString(16).padStart(16, "0")}`;
}

export function parseSeed(text: string): bigint {
	const trimmed = text.trim();
	if (!/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/u.test(trimmed)) {
		throw new RangeError(
			`HUDSON_SIM_SEED must be a decimal or 0x-prefixed 64-bit integer, got ${text}`,
		);
	}
	const value = BigInt(trimmed);
	if (value > MASK64) throw new RangeError(`HUDSON_SIM_SEED exceeds 64 bits: ${text}`);
	return value;
}
