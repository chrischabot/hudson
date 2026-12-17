export interface Block {
	readonly id: string;
	readonly text: string;
}

export const blocksIn = (text: string): readonly string[] =>
	text
		.replaceAll("\r\n", "\n")
		.split(/\n[\t ]*\n+/u)
		.map((part) => part.replace(/^\n+|\s+$/gu, ""))
		.filter((part) => part !== "");

export const joined = (blocks: readonly Pick<Block, "text">[]): string =>
	blocks.map(({ text }) => text).join("\n\n");

export const numbered = (prefix: string, texts: readonly string[]): readonly Block[] =>
	texts.map((text, index) => ({ id: `${prefix}-${index}`, text }));

function matches(a: readonly string[], b: readonly string[]) {
	const width = b.length + 1;
	const longest = new Uint32Array((a.length + 1) * width);
	const at = (i: number, j: number) => longest[i * width + j] ?? 0;
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			longest[i * width + j] =
				a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
	const pairs: (readonly [number, number])[] = [];
	for (let i = 0, j = 0; i < a.length && j < b.length; )
		if (a[i] === b[j]) pairs.push([i++, j++]);
		else if (at(i + 1, j) >= at(i, j + 1)) i++;
		else j++;
	return pairs;
}

interface Alignment {
	readonly at: ReadonlyMap<number, Block>;
	readonly after: ReadonlyMap<number, readonly Block[]>;
}

function align(base: readonly string[], blocks: readonly Block[]): Alignment {
	const at = new Map<number, Block>();
	const after = new Map<number, readonly Block[]>();
	const pairs = [
		...matches(
			base,
			blocks.map(({ text }) => text),
		),
		[base.length, blocks.length] as const,
	];
	let [from, own] = [0, 0];
	for (const [nextFrom, nextOwn] of pairs) {
		const both = Math.min(nextFrom - from, nextOwn - own);
		for (let step = 0; step < both; step++) {
			const block = blocks[own + step];
			if (block) at.set(from + step, block);
		}
		const extra = blocks.slice(own + both, nextOwn);
		if (extra.length > 0) after.set(from + both - 1, extra);
		const block = blocks[nextOwn];
		if (block) at.set(nextFrom, block);
		[from, own] = [nextFrom + 1, nextOwn + 1];
	}
	return { at, after };
}

// invariant(mission-control-16): when the saved plan moves on under a private draft, both edits survive. Parts only one side changed merge by themselves. A part both sides changed keeps the owner's words in place, with the other version beside them.
export function mergeBlocks(
	base: readonly string[],
	mine: readonly Block[],
	theirs: readonly Block[],
): { readonly blocks: readonly Block[]; readonly clashes: Readonly<Record<string, string>> } {
	const own = align(base, mine);
	const other = align(base, theirs);
	const inserted = (index: number) => [
		...(other.after.get(index) ?? []),
		...(own.after.get(index) ?? []),
	];
	const clashes: Record<string, string> = {};
	const blocks = [...inserted(-1)];
	for (const [index, was] of base.entries()) {
		const [ours, moved] = [own.at.get(index), other.at.get(index)];
		if (ours && ours.text !== was) {
			blocks.push(ours);
			if (moved?.text !== was && moved?.text !== ours.text) clashes[ours.id] = moved?.text ?? "";
		} else if (moved && (ours || moved.text !== was))
			blocks.push(ours && moved.text === was ? ours : moved);
		blocks.push(...inserted(index));
	}
	return { blocks, clashes };
}

export function savedBeside(
	saved: readonly string[],
	blocks: readonly Block[],
): ReadonlyMap<string, string> {
	return new Map([...align(saved, blocks).at].map(([index, { id }]) => [id, saved[index] ?? ""]));
}
