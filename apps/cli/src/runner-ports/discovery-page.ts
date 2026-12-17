import type { DiscoverableToolCard } from "@hudson/agent/discovery";
import { estimateTokens } from "@hudson/agent/result";
import { sha256Hex } from "@hudson/protocol/canonical";
import { characterEnd } from "@hudson/shared/output";

type Page = {
	readonly cards: readonly DiscoverableToolCard[];
	readonly text: string;
	readonly body: Record<string, unknown>;
};

export function discoveryPage(input: {
	readonly cards: readonly DiscoverableToolCard[];
	readonly total: number;
	readonly query: string;
	readonly offset: number;
	readonly part: unknown;
	readonly tokens: number;
	readonly catalogueRevision: string;
	readonly detail: Record<string, unknown>;
}): Page | { error: string } {
	const { cards, query, offset, part, tokens, detail } = input;
	const next = (size: number) =>
		offset + size < input.total && size > 0 ? { next_offset: offset + size } : {};
	const tools = cards.map((card) =>
		Object.fromEntries(
			Object.entries({
				name: card.name,
				namespace: card.namespace,
				summary: card.description ?? card.summary,
				signature: card.parameterText,
				parameters: card.definition.parameters,
				revision: card.revision,
			}).filter(([, value]) => value !== undefined),
		),
	);
	const page = (count: number, body: Record<string, unknown>): Page | undefined => {
		const selected = cards.slice(0, count);
		const receipt = {
			...body,
			pinned: selected.map((card) => card.name),
			catalogueRevision: input.catalogueRevision,
		};
		if (estimateTokens(JSON.stringify(receipt)) > tokens) return undefined;
		return { cards: selected, text: JSON.stringify(body), body };
	};
	if (part === undefined) {
		for (let count = tools.length; count >= 0; count--) {
			const result = page(count, { tools: tools.slice(0, count), ...next(count), ...detail });
			if (result) return result;
			if (count <= 1) break;
		}
	}
	const first = tools[0];
	const stale = {
		error:
			"This tool search continuation is invalid or the declaration changed. Repeat the search without part.",
	};
	const tooLarge = {
		error: "This search exceeds the response budget. Search for fewer tools in a separate call.",
	};
	if (!first) return part !== undefined ? stale : tooLarge;
	const json = JSON.stringify(first);
	const digest = sha256Hex(JSON.stringify([query, offset, json]));
	let start = 0;
	if (part !== undefined) {
		if (typeof part !== "string" || !part.startsWith(`${digest}:`)) return stale;
		start = Number(part.slice(digest.length + 1));
		if (
			!Number.isSafeInteger(start) ||
			start < 1 ||
			start >= json.length ||
			characterEnd(json, start) !== start
		)
			return stale;
	}
	const fragment = (end: number) =>
		page(1, {
			tools: [],
			name: first.name,
			declaration_part: json.slice(start, end),
			...(end < json.length
				? {
						next_part: `${digest}:${end}`,
						continue:
							"Repeat this search with part set to next_part. Join the declaration_part strings and parse the JSON.",
					}
				: { ...next(1), ...detail }),
		});
	const last = fragment(json.length);
	if (last) return last;
	let low = start + 1;
	let high = json.length - 1;
	let best: Page | undefined;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const end = characterEnd(json, middle);
		const candidate = fragment(end);
		if (candidate) {
			if (end > start) best = candidate;
			low = middle + 1;
		} else high = middle - 1;
	}
	return best ?? tooLarge;
}
