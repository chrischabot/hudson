import type {
	BpCapabilityCard,
	BpCatalogSearchParams,
	BpCatalogSearchResult,
	BpSearchRow,
} from "@hudson/protocol/bp";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	buildCapabilityIndex,
	type CapabilitySearchCard,
	type CapabilitySearchIndex,
} from "@hudson/shared/discovery";

type Query = typeof BpCatalogSearchParams.Type;
type Result = typeof BpCatalogSearchResult.Type;
type SearchCard = CapabilitySearchCard & { readonly original?: BpCapabilityCard };
type Row = typeof BpSearchRow.Type;

const cardForSearch = (card: BpCapabilityCard): SearchCard => ({
	id: card.id,
	name: card.name,
	namespace: card.namespace ?? card.source.id,
	description: card.description ?? card.summary,
	summary: card.summary,
	tags: card.tags,
	sortKey: card.sortKey,
	parameterText: card.params?.text ?? "",
	...(card.examples ? { examples: card.examples } : {}),
	original: card,
});

const row = (item: SearchCard, score: number): Row => {
	const card = item.original;
	const namespace = card ? card.namespace : item.namespace;
	return {
		cardId: item.id,
		kind: card?.kind ?? "tool",
		name: item.name,
		...(namespace !== undefined ? { namespace } : {}),
		summary: item.summary ?? "",
		...(card?.params?.signature !== undefined ? { signature: card.params.signature } : {}),
		availability: card?.availability ?? "available",
		score,
	};
};

export function makeCatalogueSearch() {
	const bindings = new WeakMap<object, string>();
	const indexes = new Map<string, CapabilitySearchIndex<SearchCard>>();
	const page = (
		all: readonly BpCapabilityCard[],
		params: Query,
		catalogueRev: string,
		visible: (card: BpCapabilityCard) => boolean,
		view: object,
	): Result => {
		const limit = Math.min(20, params.limit ?? 10);
		const offset = params.offset ?? 0;
		const native = params.mcpOnly ? params.native : undefined;
		const key =
			typeof native === "string" ? native : native ? sha256Hex(JSON.stringify(native)) : "broker";
		let index = indexes.get(key);
		if (typeof native === "string" && (bindings.get(view) !== key || !index)) {
			return { catalogueRev, rows: [], connect: [], pending: [], reloadNative: true };
		}
		if (native) bindings.set(view, key);
		if (!index) {
			const cards = native ? all.filter((card) => card.source.kind === "mcp") : all;
			index = buildCapabilityIndex<SearchCard>([
				...cards.map(cardForSearch),
				...(typeof native === "string" ? [] : (native ?? [])),
			]);
			if (indexes.size >= 4) {
				const oldest = indexes.keys().next().value;
				if (oldest !== undefined) indexes.delete(oldest);
			}
			indexes.set(key, index);
		}
		const pending = all
			.filter((card) => card.availability === "connecting" && visible(card))
			.map((card) => card.namespace ?? card.source.id);
		const filter = (card: SearchCard) => !card.original || visible(card.original);
		const result = params.query.trim() ? index.search(params.query, { filter }) : undefined;
		const ranked =
			result?.hits ??
			index.entries
				.filter(({ card }) => filter(card))
				.map(({ card }) => ({
					card,
					score:
						card.original?.exposure === "core"
							? 10
							: card.original?.exposure === "resident"
								? 8
								: 5,
				}))
				.sort(
					(a, b) =>
						b.score - a.score ||
						(a.card.sortKey ?? a.card.name).localeCompare(b.card.sortKey ?? b.card.name),
				);
		const rows: Row[] = [];
		const connect: Row[] = [];
		const cards: BpCapabilityCard[] = [];
		let total = 0;
		for (const { card, score } of ranked) {
			const state = card.original?.availability;
			if (state === "auth_required" || state === "not_connected" || state === "not_installed") {
				if (connect.length < limit) connect.push(row(card, score));
			} else {
				if (total >= offset && rows.length < limit) {
					rows.push(row(card, score));
					if (native && card.original) cards.push(card.original);
				}
				total++;
			}
		}
		return {
			catalogueRev,
			rows,
			pending: [...new Set(pending)],
			connect,
			...(native ? { nativeKey: key, cards } : {}),
			...(native || params.offset !== undefined ? { total } : {}),
			...(native && result?.missingSelections?.length ? { missing: result.missingSelections } : {}),
			...(native && result?.nearest?.length ? { nearest: result.nearest } : {}),
		};
	};
	const cached = new WeakMap<
		readonly BpCapabilityCard[],
		{ ids: Map<string, BpCapabilityCard[]>; names: Map<string, BpCapabilityCard[]> }
	>();
	const lookup = (
		all: readonly BpCapabilityCard[],
		visible: (card: BpCapabilityCard) => boolean,
	) => {
		let current = cached.get(all);
		if (!current) {
			const ids = new Map<string, BpCapabilityCard[]>();
			const names = new Map<string, BpCapabilityCard[]>();
			const add = (index: Map<string, BpCapabilityCard[]>, key: string, card: BpCapabilityCard) => {
				const matches = index.get(key);
				if (matches) matches.push(card);
				else index.set(key, [card]);
			};
			for (const card of all) {
				if (card.exposure === "hidden") continue;
				add(ids, card.id, card);
				add(names, card.name, card);
			}
			current = { ids, names };
			cached.set(all, current);
		}
		const { ids, names } = current;
		return {
			id: (key: string) => ids.get(key)?.find(visible),
			name: (key: string) => names.get(key)?.find(visible),
		};
	};
	return { page, lookup, clear: () => indexes.clear() };
}
