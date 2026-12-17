import { canonicalJson } from "@hudson/protocol/canonical";

export class SimTrace {
	readonly #lines: string[] = [];
	readonly #hasher = new Bun.CryptoHasher("sha256");
	readonly #now: () => number;

	constructor(now: () => number) {
		this.#now = now;
	}

	record(event: string, data: Readonly<Record<string, unknown>> = {}): void {
		const line = canonicalJson({ at: this.#now(), event, ...data });
		this.#lines.push(line);
		this.#hasher.update(line);
		this.#hasher.update("\n");
	}

	get length(): number {
		return this.#lines.length;
	}

	lines(): readonly string[] {
		return this.#lines;
	}

	tail(count: number): readonly string[] {
		return this.#lines.slice(-count);
	}

	digest(): string {
		return this.#hasher.copy().digest("hex");
	}
}

export function firstDivergence(a: readonly string[], b: readonly string[]): string | undefined {
	const length = Math.max(a.length, b.length);
	for (let i = 0; i < length; i++) {
		if (a[i] !== b[i]) {
			return `trace line ${i}:\n  first:  ${a[i] ?? "<end>"}\n  second: ${b[i] ?? "<end>"}`;
		}
	}
	return undefined;
}
