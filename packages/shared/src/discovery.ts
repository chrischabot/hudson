import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { characterEnd } from "./output.ts";

export function toolSummary(description: string) {
	return description.length <= 160
		? description
		: `${description.slice(0, characterEnd(description, 159))}…`;
}

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
const MAX_INDEXED_TEXT_CHARS = 2000;

export const FIELD_WEIGHTS = {
	name: 3,
	namespace: 2,
	namespaceSummary: 0.5,
	tags: 1.5,
	text: 1,
} as const;

export interface CapabilitySearchCard {
	readonly id: string;
	readonly name: string;
	readonly sortKey?: string;
	readonly namespace: string;
	readonly namespaceSummary?: string;
	readonly tags: readonly string[];
	readonly summary?: string;
	readonly description: string;
	readonly parameterText?: string;
	readonly examples?: readonly string[];
}

interface IndexedCardFields {
	readonly name: ReadonlySet<string>;
	readonly local: ReadonlySet<string>;
	readonly namespace: ReadonlySet<string>;
	readonly summary: ReadonlySet<string>;
	readonly tags: ReadonlySet<string>;
	readonly words: ReadonlyMap<string, number>;
	readonly length: number;
	readonly allTerms: readonly string[];
}

interface IndexedCapabilityCard<T extends CapabilitySearchCard = CapabilitySearchCard> {
	readonly card: T;
	readonly index: IndexedCardFields;
	readonly normalizedName: string;
	readonly normalizedLocal: string;
	readonly tieKey: Uint8Array;
	readonly idKey: Uint8Array;
}

export interface RankedCapabilityHit<T extends CapabilitySearchCard = CapabilitySearchCard> {
	readonly card: T;
	readonly exact: number;
	readonly covered: number;
	readonly score: number;
}

interface CapabilitySearchOptions<T extends CapabilitySearchCard = CapabilitySearchCard> {
	readonly limit?: number;
	readonly filter?: (card: T) => boolean;
}

interface CapabilitySearchResult<T extends CapabilitySearchCard = CapabilitySearchCard> {
	readonly mode: "select" | "ranked";
	readonly hits: readonly RankedCapabilityHit<T>[];
	readonly queryTerms: readonly string[];
	readonly missingSelections?: readonly string[];
	readonly nearest?: readonly string[];
}

export interface CapabilitySearchIndex<T extends CapabilitySearchCard = CapabilitySearchCard> {
	readonly count: number;
	readonly averageLength: number;
	readonly entries: readonly IndexedCapabilityCard<T>[];
	readonly search: (
		query: string,
		options?: CapabilitySearchOptions<T>,
	) => CapabilitySearchResult<T>;
}

const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"by",
	"for",
	"from",
	"in",
	"is",
	"it",
	"of",
	"on",
	"the",
	"to",
	"with",
]);

const QUERY_SYNONYMS = new Map<string, readonly string[]>([
	["pr", ["pull", "request"]],
	["repo", ["repository"]],
	["email", ["mail"]],
	["mail", ["email"]],
]);

const utf8Encoder = new TextEncoder();

export function compareUtf8Bytes(left: Uint8Array, right: Uint8Array): number {
	const limit = Math.min(left.byteLength, right.byteLength);
	for (let i = 0; i < limit; i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return left.byteLength - right.byteLength;
}

function tokenizeSearchText(text: string): string[] {
	const result: string[] = [];
	const parts = text
		.replace(/([a-z])([A-Z])/gu, "$1 $2")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u);
	for (const part of parts) {
		if (!part || STOP_WORDS.has(part)) continue;
		const normalized =
			part.length > 3 && part.endsWith("s") && !part.endsWith("ss") ? part.slice(0, -1) : part;
		result.push(normalized);
	}
	return result;
}

function expandQueryTerms(query: string): string[] {
	const unique = new Set<string>();
	for (const token of tokenizeSearchText(query)) {
		unique.add(token);
		const expanded = QUERY_SYNONYMS.get(token);
		if (expanded) {
			for (const synonym of expanded) unique.add(synonym);
		}
	}
	return [...unique];
}

function buildCappedText(card: CapabilitySearchCard): string {
	let remaining = MAX_INDEXED_TEXT_CHARS;
	const take = (value: string | undefined): string => {
		if (!value || remaining <= 0) return "";
		const sliced = value.slice(0, remaining);
		remaining = Math.max(0, remaining - sliced.length - 1);
		return sliced;
	};
	const parts = [
		take(card.summary),
		take(card.description.slice(0, MAX_INDEXED_TEXT_CHARS)),
		take(card.parameterText),
		take(card.examples?.join(" ")),
	].filter((part) => part.length > 0);
	return parts.join(" ");
}

function normalizeIdentifier(value: string): string {
	return value.trim().toLowerCase().replaceAll("-", "_");
}

function localToolName(name: string): string {
	const idx = name.lastIndexOf("__");
	return idx >= 0 ? name.slice(idx + 2) : name;
}

export function indexCapabilityCard<T extends CapabilitySearchCard>(
	card: T,
): IndexedCapabilityCard<T> {
	const localName = localToolName(card.name);
	const nameSet = new Set(tokenizeSearchText(card.name));
	const localSet = new Set(tokenizeSearchText(localName));
	const namespaceSet = new Set(tokenizeSearchText(card.namespace));
	const summarySet = new Set(tokenizeSearchText(card.namespaceSummary ?? ""));
	const tagsSet = new Set(tokenizeSearchText(card.tags.join(" ")));
	const textWords = tokenizeSearchText(buildCappedText(card));
	const words = new Map<string, number>();
	for (const word of textWords) {
		words.set(word, (words.get(word) ?? 0) + 1);
	}
	const allTermsSet = new Set<string>();
	for (const t of nameSet) allTermsSet.add(t);
	for (const t of namespaceSet) allTermsSet.add(t);
	for (const t of summarySet) allTermsSet.add(t);
	for (const t of tagsSet) allTermsSet.add(t);
	for (const t of words.keys()) allTermsSet.add(t);

	return {
		card,
		index: {
			name: nameSet,
			local: localSet,
			namespace: namespaceSet,
			summary: summarySet,
			tags: tagsSet,
			words,
			length: textWords.length,
			allTerms: [...allTermsSet],
		},
		normalizedName: normalizeIdentifier(card.name),
		normalizedLocal: normalizeIdentifier(localName),
		tieKey: utf8Encoder.encode(card.sortKey ?? card.name),
		idKey: utf8Encoder.encode(card.id),
	};
}

function compareEntries<T extends CapabilitySearchCard>(
	left: IndexedCapabilityCard<T>,
	right: IndexedCapabilityCard<T>,
): number {
	return compareUtf8Bytes(left.tieKey, right.tieKey) || compareUtf8Bytes(left.idKey, right.idKey);
}

function compareScored<T extends CapabilitySearchCard>(
	left: {
		readonly entry: IndexedCapabilityCard<T>;
		readonly exact: number;
		readonly covered: number;
		readonly score: number;
	},
	right: {
		readonly entry: IndexedCapabilityCard<T>;
		readonly exact: number;
		readonly covered: number;
		readonly score: number;
	},
): number {
	return (
		right.exact - left.exact ||
		right.covered - left.covered ||
		right.score - left.score ||
		compareEntries(left.entry, right.entry)
	);
}

export function nearestToolNames(
	name: string,
	names: readonly string[],
	limit = 3,
): readonly string[] {
	const distance = (target: string): number => {
		let row = Array.from({ length: target.length + 1 }, (_, i) => i);
		for (let i = 0; i < name.length; i++) {
			const next = [i + 1];
			for (let j = 0; j < target.length; j++) {
				next.push(
					Math.min(
						(row[j] ?? 0) + (name[i] === target[j] ? 0 : 1),
						(row[j + 1] ?? 0) + 1,
						(next[j] ?? 0) + 1,
					),
				);
			}
			row = next;
		}
		return row[row.length - 1] ?? 0;
	};
	return names
		.map((candidate) => ({
			name: candidate,
			delta: distance(candidate),
			bytes: utf8Encoder.encode(candidate),
		}))
		.sort((a, b) => a.delta - b.delta || compareUtf8Bytes(a.bytes, b.bytes))
		.slice(0, Math.max(0, limit))
		.map((item) => item.name);
}

export function buildCapabilityIndex<T extends CapabilitySearchCard>(
	cards: readonly T[],
): CapabilitySearchIndex<T> {
	const entries: IndexedCapabilityCard<T>[] = new Array(cards.length);
	const postings = new Map<string, number[]>();
	const byExactName = new Map<string, number[]>();
	const byNamespace = new Map<string, number[]>();
	const byId = new Map<string, number>();

	let totalLength = 0;
	for (let idx = 0; idx < cards.length; idx++) {
		const card = cards[idx];
		if (!card) continue;
		const indexed = indexCapabilityCard(card);
		entries[idx] = indexed;
		totalLength += indexed.index.length;
		byId.set(card.id, idx);

		const exactNameKey = card.name.trim();
		const nameBucket = byExactName.get(exactNameKey);
		if (nameBucket) nameBucket.push(idx);
		else byExactName.set(exactNameKey, [idx]);

		const exactNsKey = card.namespace.trim();
		if (exactNsKey) {
			const nsBucket = byNamespace.get(exactNsKey);
			if (nsBucket) nsBucket.push(idx);
			else byNamespace.set(exactNsKey, [idx]);
		}

		for (const term of indexed.index.allTerms) {
			const list = postings.get(term);
			if (list) list.push(idx);
			else postings.set(term, [idx]);
		}
	}

	const count = entries.length;
	const averageLength = count > 0 ? totalLength / count || 1 : 1;

	const search = (
		rawQuery: string,
		options?: CapabilitySearchOptions<T>,
	): CapabilitySearchResult<T> => {
		const query = rawQuery.startsWith("select:") ? rawQuery : rawQuery.slice(0, 500);
		const limit = options?.limit;
		const filter = options?.filter;

		if (!query.trim()) {
			const listed = entries.filter(({ card }) => !filter || filter(card)).sort(compareEntries);
			return {
				mode: "ranked",
				hits: listed.slice(0, limit).map(({ card }) => ({ card, exact: 0, covered: 0, score: 0 })),
				queryTerms: [],
			};
		}
		if (query.startsWith("select:")) {
			const selections = query
				.slice(7)
				.split(",")
				.map((item) => item.trim())
				.filter((item) => item.length > 0);
			const seenIndices = new Set<number>();
			const orderedEntries: IndexedCapabilityCard<T>[] = [];
			const missingSelections: string[] = [];
			const namespaces = new Map<string, readonly number[]>();

			const appendSorted = (indices: readonly number[]): boolean => {
				const bucket: { readonly idx: number; readonly entry: IndexedCapabilityCard<T> }[] = [];
				let foundAny = false;
				for (const idx of indices) {
					const entry = entries[idx];
					if (!entry || (filter && !filter(entry.card))) continue;
					foundAny = true;
					if (!seenIndices.has(idx)) {
						bucket.push({ idx, entry });
					}
				}
				bucket.sort((a, b) => compareEntries(a.entry, b.entry));
				for (const item of bucket) {
					seenIndices.add(item.idx);
					orderedEntries.push(item.entry);
				}
				return foundAny;
			};

			for (const rawSelection of selections) {
				let foundAny = false;
				const directId = byId.get(rawSelection);
				if (directId !== undefined) {
					const entry = entries[directId];
					if (entry && (!filter || filter(entry.card))) {
						foundAny = true;
						if (!seenIndices.has(directId)) {
							seenIndices.add(directId);
							orderedEntries.push(entry);
						}
					}
				}
				const nameHits = byExactName.get(rawSelection);
				if (nameHits && appendSorted(nameHits)) {
					foundAny = true;
				}
				const nsHits = byNamespace.get(rawSelection);
				if (nsHits) namespaces.set(rawSelection, nsHits);
				else if (!foundAny) missingSelections.push(rawSelection);
			}
			for (const [name, indices] of namespaces) {
				if (
					!appendSorted(indices) &&
					!orderedEntries.some(({ card }) => card.name === name || card.id === name)
				)
					missingSelections.push(name);
			}

			const ordered = orderedEntries.map(
				(entry): RankedCapabilityHit<T> => ({
					card: entry.card,
					exact: 1,
					covered: selections.length,
					score: 1,
				}),
			);
			const hits = limit !== undefined ? ordered.slice(0, Math.max(0, limit)) : ordered;
			const singleMissing =
				missingSelections.length === 1 && hits.length === 0 ? missingSelections[0] : undefined;
			const nearest =
				singleMissing !== undefined
					? nearestToolNames(
							singleMissing,
							entries
								.filter((entry) => !filter || filter(entry.card))
								.map((entry) => entry.card.name),
						)
					: undefined;
			return {
				mode: "select",
				hits,
				queryTerms: selections,
				...(missingSelections.length > 0 ? { missingSelections } : {}),
				...(nearest !== undefined ? { nearest } : {}),
			};
		}

		const exactName = normalizeIdentifier(query);
		const requiredMatches = query.match(/\+[\p{L}\p{N}_-]+/gu);
		const required: string[] = [];
		if (requiredMatches) {
			for (const raw of requiredMatches) {
				for (const tok of tokenizeSearchText(raw)) required.push(tok);
			}
		}
		const terms = expandQueryTerms(query);
		if (terms.length === 0) {
			return { mode: "ranked", hits: [], queryTerms: [] };
		}

		let effectiveCount = count;
		let effectiveAverage = averageLength;
		const frequency = new Map<string, number>();
		let rarestDf = Number.POSITIVE_INFINITY;

		if (!filter) {
			for (const term of terms) {
				const list = postings.get(term);
				if (list && list.length > 0) {
					frequency.set(term, list.length);
					if (list.length < rarestDf) rarestDf = list.length;
				}
			}
		} else {
			let visibleCount = 0;
			let visibleLength = 0;
			for (const entry of entries) {
				if (!filter(entry.card)) continue;
				visibleCount++;
				visibleLength += entry.index.length;
			}
			effectiveCount = visibleCount;
			effectiveAverage = visibleCount > 0 ? visibleLength / visibleCount || 1 : 1;
			for (const term of terms) {
				const list = postings.get(term);
				if (!list) continue;
				let df = 0;
				for (const idx of list) {
					const entry = entries[idx];
					if (entry && filter(entry.card)) df++;
				}
				if (df > 0) {
					frequency.set(term, df);
					if (df < rarestDf) rarestDf = df;
				}
			}
		}

		if (frequency.size === 0 || effectiveCount === 0) {
			const trimmed = query.trim();
			const nearest = /^[A-Za-z][A-Za-z0-9_]*$/u.test(trimmed)
				? nearestToolNames(
						trimmed,
						entries
							.filter((entry) => !filter || filter(entry.card))
							.map((entry) => entry.card.name),
					)
				: undefined;
			return {
				mode: "ranked",
				hits: [],
				queryTerms: terms,
				...(nearest !== undefined ? { nearest } : {}),
			};
		}

		const candidateIndices = new Set<number>();
		for (const [term, df] of frequency) {
			if (df !== rarestDf) continue;
			const list = postings.get(term);
			if (!list) continue;
			for (const idx of list) {
				const entry = entries[idx];
				if (entry && (!filter || filter(entry.card))) {
					candidateIndices.add(idx);
				}
			}
		}

		const termEntries: { readonly term: string; readonly df: number; readonly idf: number }[] = [];
		for (const [term, df] of frequency) {
			termEntries.push({
				term,
				df,
				idf: Math.log(1 + (effectiveCount - df + 0.5) / (df + 0.5)),
			});
		}
		const minCovered = termEntries.length >= 4 ? Math.ceil(termEntries.length / 2) : 1;

		const scored: {
			readonly entry: IndexedCapabilityCard<T>;
			readonly exact: number;
			readonly covered: number;
			readonly score: number;
		}[] = [];

		for (const idx of candidateIndices) {
			const entry = entries[idx];
			if (!entry) continue;
			const fields = entry.index;
			if (required.length > 0) {
				let allRequiredPresent = true;
				for (const req of required) {
					if (!fields.name.has(req) && !fields.namespace.has(req)) {
						allRequiredPresent = false;
						break;
					}
				}
				if (!allRequiredPresent) continue;
			}

			let score = 0;
			let covered = 0;
			let matchedRarest = false;
			let localBonus = 0;
			let localMatched = 0;

			for (const { term, df, idf } of termEntries) {
				const tf = fields.words.get(term) ?? 0;
				const textWeight =
					tf > 0
						? (tf * (BM25_K1 + 1)) /
							(tf + BM25_K1 * (1 - BM25_B + (BM25_B * fields.length) / effectiveAverage))
						: 0;
				const fieldWeight =
					(fields.name.has(term) ? FIELD_WEIGHTS.name : 0) +
					(fields.namespace.has(term)
						? FIELD_WEIGHTS.namespace
						: fields.summary.has(term)
							? FIELD_WEIGHTS.namespaceSummary
							: 0) +
					(fields.tags.has(term) ? FIELD_WEIGHTS.tags : 0) +
					textWeight;
				if (fieldWeight === 0) continue;
				covered++;
				score += fieldWeight * idf;
				if (df === rarestDf) matchedRarest = true;
				if (fields.local.has(term)) {
					localMatched++;
					localBonus += idf;
				}
			}

			if (!matchedRarest || covered < minCovered) continue;
			if (localMatched === termEntries.length) score += localBonus;

			const exact =
				entry.normalizedName === exactName || entry.normalizedLocal === exactName ? 1 : 0;
			scored.push({ entry, exact, covered, score });
		}

		scored.sort(compareScored);
		const trimmedHits = limit !== undefined ? scored.slice(0, Math.max(0, limit)) : scored;
		const hits = trimmedHits.map(
			(item): RankedCapabilityHit<T> => ({
				card: item.entry.card,
				exact: item.exact,
				covered: item.covered,
				score: item.score,
			}),
		);

		return {
			mode: "ranked",
			hits,
			queryTerms: terms,
		};
	};

	return {
		count,
		averageLength,
		entries,
		search,
	};
}

export function rankCapabilityCards<T extends CapabilitySearchCard>(
	cards: readonly T[],
	query: string,
	options?: CapabilitySearchOptions<T>,
): readonly RankedCapabilityHit<T>[] {
	return buildCapabilityIndex(cards).search(query, options).hits;
}

const NonEmptyTextSchema = Schema.String.check(Schema.makeFilter((value) => value.length >= 1));
const PositiveIntSchema = Schema.Number.check(
	Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 1),
);
const NonNegativeIntSchema = Schema.Number.check(
	Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0),
);

function storedStruct<const F extends Schema.Struct.Fields>(fields: F) {
	return Schema.StructWithRest(Schema.Struct(fields), [
		Schema.Record(Schema.String, Schema.Unknown),
	]);
}

const SspVersionRangeSchema = storedStruct({
	major: PositiveIntSchema,
	minor: NonNegativeIntSchema,
	minMinor: NonNegativeIntSchema,
}).check(Schema.makeFilter((range) => range.minMinor <= range.minor));

const VersionDescriptorSchema = storedStruct({
	hubSubprotocol: NonEmptyTextSchema,
	ssp: SspVersionRangeSchema,
	rp: NonEmptyTextSchema,
	bp: NonEmptyTextSchema,
});

type VersionDescriptor = Schema.Schema.Type<typeof VersionDescriptorSchema>;

const ControlPlaneDiscoveryErrorCodeSchema = Schema.Literals([
	"invalid_address",
	"http_error",
	"invalid_descriptor",
	"network_error",
]);

class ControlPlaneDiscoveryError extends Schema.TaggedError<ControlPlaneDiscoveryError>()(
	"ControlPlaneDiscoveryError",
	{
		code: ControlPlaneDiscoveryErrorCodeSchema,
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
	},
) {}

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function normalizeControlPlaneOrigin(
	text: string,
): Effect.Effect<string, ControlPlaneDiscoveryError> {
	const parsed = URL.parse(text.trim());
	if (
		!parsed ||
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash ||
		parsed.pathname !== "/" ||
		!(
			parsed.protocol === "https:" ||
			(parsed.protocol === "http:" && LOCAL_HTTP_HOSTS.has(parsed.hostname))
		)
	) {
		return Effect.fail(
			new ControlPlaneDiscoveryError({
				code: "invalid_address",
				message:
					"Enter the HTTPS address of your control plane. Local development can use HTTP on localhost.",
			}),
		);
	}
	return Effect.succeed(parsed.origin);
}

type ControlPlaneFetch = (
	input: URL,
	init: RequestInit,
) => Promise<{
	readonly ok: boolean;
	readonly status: number;
	readonly json: () => Promise<unknown>;
}>;

export class ControlPlaneFetchPort extends Context.Service<
	ControlPlaneFetchPort,
	{ readonly fetch: ControlPlaneFetch }
>()("@hudson/shared/ControlPlaneFetchPort") {}

interface ControlPlaneDiscoveryService {
	readonly normalizeOrigin: (text: string) => Effect.Effect<string, ControlPlaneDiscoveryError>;
	readonly check: (
		origin: string | { readonly address: string; readonly mode: "cors" },
	) => Effect.Effect<VersionDescriptor, ControlPlaneDiscoveryError>;
}

export class ControlPlaneDiscovery extends Context.Service<
	ControlPlaneDiscovery,
	ControlPlaneDiscoveryService
>()("@hudson/shared/ControlPlaneDiscovery") {}

const decodeVersionDescriptor = Schema.decodeUnknownEffect(VersionDescriptorSchema);

const invalidDescriptor = () =>
	new ControlPlaneDiscoveryError({
		code: "invalid_descriptor",
		message: "This address did not return a Hudson version descriptor.",
	});

function checkControlPlane(
	fetchFn: ControlPlaneFetch,
	origin: string | { readonly address: string; readonly mode: "cors" },
): Effect.Effect<VersionDescriptor, ControlPlaneDiscoveryError> {
	return Effect.gen(function* () {
		const address = typeof origin === "string" ? origin : origin.address;
		const mode: RequestMode = typeof origin === "string" ? "same-origin" : origin.mode;
		const normalized = yield* normalizeControlPlaneOrigin(address);
		const response = yield* Effect.tryPromise({
			try: (signal) =>
				fetchFn(new URL("/v1/version", normalized), {
					signal,
					mode,
					credentials: "omit",
					redirect: "error",
					cache: "no-store",
					referrerPolicy: "no-referrer",
					headers: { accept: "application/json" },
				}),
			catch: (cause) =>
				new ControlPlaneDiscoveryError({
					code: "network_error",
					message: cause instanceof Error ? cause.message : String(cause),
				}),
		});
		if (!response.ok) {
			return yield* new ControlPlaneDiscoveryError({
				code: "http_error",
				message: `The control plane could not be checked (HTTP ${response.status}).`,
				status: response.status,
			});
		}
		const data = yield* Effect.tryPromise({ try: () => response.json(), catch: invalidDescriptor });
		return yield* decodeVersionDescriptor(data).pipe(Effect.mapError(invalidDescriptor));
	});
}

export const ControlPlaneDiscoveryLive: Layer.Layer<
	ControlPlaneDiscovery,
	never,
	ControlPlaneFetchPort
> = Layer.effect(
	ControlPlaneDiscovery,
	Effect.gen(function* () {
		const port = yield* ControlPlaneFetchPort;
		return {
			normalizeOrigin: normalizeControlPlaneOrigin,
			check: (origin) => checkControlPlane(port.fetch, origin),
		};
	}),
);
