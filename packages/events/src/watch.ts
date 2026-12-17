import { canonicalJson } from "@hudson/protocol/canonical";
import { createSha256, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { EventSourceId, NonNegativeInt, PositiveInt } from "@hudson/protocol/ids";
import { stored } from "@hudson/protocol/schema";
import * as Schema from "effect/Schema";
import { DomUtils, parseDocument, parseFeed } from "htmlparser2";

const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const utf8 = new TextEncoder();

const WATCH_RESULT_STATUSES = [
	"no_change",
	"progress",
	"done",
	"blocked",
	"needs_attention",
] as const;
const WatchResultStatusSchema = Schema.Literals(WATCH_RESULT_STATUSES);
type WatchResultStatus = Schema.Schema.Type<typeof WatchResultStatusSchema>;

const WATCH_PLACEMENTS = ["local", "hub_sentinel"] as const;
const WatchPlacementSchema = Schema.Literals(WATCH_PLACEMENTS);
type WatchPlacement = Schema.Schema.Type<typeof WatchPlacementSchema>;

const WatchOutcomeSchema = stored({
	status: WatchResultStatusSchema,
	note: Schema.String,
});
type WatchOutcome = Schema.Schema.Type<typeof WatchOutcomeSchema>;

interface WatchItem {
	readonly id: string;
	readonly title: string;
	readonly price?: number | undefined;
	readonly currency?: string | undefined;
	readonly available?: boolean | undefined;
}

interface SiteCheck {
	readonly url: string;
	readonly expectedStatus?: number;
	readonly contentMatch?: string;
	readonly slowMs?: number;
	readonly runAt?: "cloud" | "host";
}

interface SiteState {
	readonly failures: number;
	readonly down: boolean;
	readonly slow: boolean;
}

interface SiteObservation {
	readonly success: boolean;
	readonly status: number | undefined;
	readonly elapsed: number;
}

interface SitePorts {
	readonly clock: { now(): number };
	fetch(request: Request, signal: AbortSignal): Promise<Response>;
}

interface ProbePorts extends SitePorts {
	readResource(server: string, uri: string, signal: AbortSignal): Promise<unknown>;
}

type WatchDetails = Readonly<Record<string, string | number | boolean>>;

interface SiteWatchEvent {
	readonly provider: "http_check";
	readonly type: "site.down" | "site.recovered" | "site.slow";
	readonly externalId: string;
	readonly occurredAt: number;
	readonly title: string;
	readonly url: string;
	readonly responseMs: number;
	readonly failures: number;
	readonly status?: number | undefined;
	readonly details?: WatchDetails | undefined;
}

interface WatchDiffEvent {
	readonly provider: "watch";
	readonly scheduleId: string;
	readonly change: string;
	readonly externalId: string;
	readonly occurredAt: number;
	readonly title: string;
	readonly entity: string;
	readonly url?: string | undefined;
	readonly details: WatchDetails;
}

type WatchLocalOccurrence = SiteWatchEvent | WatchDiffEvent;

type WatchProbe =
	| {
			readonly kind: "http" | "web_structured" | "rss";
			readonly url: string;
			readonly query?: string;
			readonly selector?: string;
	  }
	| {
			readonly kind: "mcp_resource";
			readonly server: string;
			readonly uri: string;
	  }
	| ({
			readonly kind: "site";
			readonly id?: string;
	  } & SiteCheck);

interface ProbeBaseline {
	readonly spec: string;
	readonly etag?: string | undefined;
	readonly lastModified?: string | undefined;
	readonly digest?: string | undefined;
	readonly items?: readonly WatchItem[] | undefined;
	readonly site?: SiteState | undefined;
	readonly extractedText?: string | undefined;
}

interface ProbeRun {
	readonly scheduleId: string;
	readonly slot: number;
}

interface WatchProbeRunResult {
	readonly baseline: ProbeBaseline;
	readonly events: readonly WatchLocalOccurrence[];
	readonly status: WatchResultStatus;
	readonly note: string;
	readonly placement: WatchPlacement;
}

const WatchErrorCodeSchema = Schema.Literals([
	"invalid_probe",
	"invalid_selector",
	"http_error",
	"parse_error",
	"resource_error",
	"aborted",
]);

class WatchError extends Schema.TaggedError<WatchError>()("WatchError", {
	code: WatchErrorCodeSchema,
	message: Schema.String,
	httpStatus: Schema.optionalKey(PositiveInt),
}) {}

function asObject(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value));
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function amount(value: unknown): number | undefined {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function availability(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	switch (String(value).toLowerCase().split("/").pop()) {
		case "instock":
		case "limitedavailability":
		case "onlineonly":
		case "instoreonly":
			return true;
		case "outofstock":
		case "soldout":
		case "discontinued":
		case "preorder":
		case "backorder":
			return false;
		default:
			return undefined;
	}
}

function trimmedText(value: unknown): string | undefined {
	return stringField(value)?.trim() || undefined;
}

function makeWatchItem(
	id: string,
	title: string,
	price: unknown,
	currency: unknown,
	stock: unknown,
): WatchItem {
	const n = amount(price);
	const code = trimmedText(currency);
	const available = availability(stock);
	return {
		id,
		title,
		...(n === undefined ? {} : { price: n }),
		...(code ? { currency: code.toUpperCase() } : {}),
		...(available === undefined ? {} : { available }),
	};
}

const STRUCTURED_CHILD_KEYS = [
	"@graph",
	"itemListElement",
	"item",
	"mainEntity",
	"subEvent",
	"hasVariant",
] as const;

function collectNodes(root: unknown): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const value = stack.pop();
		if (Array.isArray(value)) {
			for (let i = value.length - 1; i >= 0; i--) {
				stack.push(value[i]);
			}
			continue;
		}
		const o = asObject(value);
		if (Object.keys(o).length === 0) continue;
		out.push(o);
		for (let i = STRUCTURED_CHILD_KEYS.length - 1; i >= 0; i--) {
			const key = STRUCTURED_CHILD_KEYS[i];
			if (key !== undefined && o[key] !== undefined) {
				stack.push(o[key]);
			}
		}
	}
	return out;
}

function extractProducts(value: unknown): WatchItem[] {
	const out: WatchItem[] = [];
	for (const o of collectNodes(value)) {
		const t = String(o["@type"] ?? "")
			.split(",")
			.map((v) => v.toLowerCase().split("/").pop());
		if (t.includes("product") || t.includes("event")) {
			const name = trimmedText(o.name);
			const key = trimmedText(o.sku) ?? trimmedText(o["@id"]) ?? trimmedText(o.url) ?? name;
			if (!key) continue;
			const offers = Array.isArray(o.offers) ? o.offers : [o.offers];
			for (const [n, raw] of offers.entries()) {
				const offer = asObject(raw);
				const unique =
					offers.length > 1
						? (trimmedText(offer.sku) ??
							trimmedText(offer["@id"]) ??
							trimmedText(offer.url) ??
							trimmedText(offer.name) ??
							String(n))
						: "";
				out.push(
					makeWatchItem(
						unique ? JSON.stringify([key, unique]) : key,
						name ?? key,
						offer.price ?? offer.lowPrice,
						offer.priceCurrency,
						offer.availability,
					),
				);
			}
		}
		for (const raw of Array.isArray(o.products)
			? o.products
			: o.product
				? [o.product]
				: Array.isArray(o.variants)
					? [o]
					: []) {
			const p = asObject(raw);
			const title = trimmedText(p.title) ?? trimmedText(p.name);
			const id = trimmedText(p.id) ?? trimmedText(p.handle) ?? title;
			if (!id) continue;
			for (const rawVariant of Array.isArray(p.variants) ? p.variants : [p]) {
				const v = asObject(rawVariant);
				const key = trimmedText(v.id) ?? trimmedText(v.sku) ?? id;
				out.push(
					makeWatchItem(
						key,
						title ?? key,
						v.price,
						v.currency ?? p.currency ?? o.currency,
						v.available ?? v.availableForSale ?? p.available,
					),
				);
			}
		}
	}
	return out;
}

function structuredItems(body: string, media: string): WatchItem[] {
	if (media.includes("json") || /^\s*[[{]/u.test(body)) {
		try {
			return extractProducts(JSON.parse(body));
		} catch (error) {
			throw new WatchError({
				code: "parse_error",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const doc = parseDocument(body);
	const result: WatchItem[] = [];
	for (const script of DomUtils.getElementsByTagName("script", doc.children)) {
		const type = script.attribs.type?.toLowerCase().split(";")[0]?.trim();
		if (type !== "application/ld+json" && type !== "application/json") continue;
		try {
			result.push(...extractProducts(JSON.parse(DomUtils.textContent(script))));
		} catch (error) {
			if (type === "application/ld+json") {
				throw new WatchError({
					code: "parse_error",
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
	return result;
}

function feedItems(body: string): WatchItem[] {
	const feed = parseFeed(body, { xmlMode: true });
	if (!feed) {
		throw new WatchError({
			code: "parse_error",
			message: "Expected an RSS or Atom feed",
		});
	}
	return feed.items.flatMap((entry) => {
		const id = entry.id ?? entry.link ?? entry.title;
		return id ? [{ id, title: entry.title ?? id }] : [];
	});
}

const IGNORED_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);
const BLOCK_TEXT_TAGS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"br",
	"button",
	"caption",
	"dd",
	"details",
	"dialog",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hgroup",
	"hr",
	"label",
	"li",
	"main",
	"nav",
	"ol",
	"option",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"title",
	"tr",
	"ul",
]);

const DEFAULT_MAX_SELECTOR_RESULTS = 2_000;
const DEFAULT_MAX_SELECTOR_TOTAL_CHARS = 256 * 1024;
const DEFAULT_MAX_SELECTOR_ITEM_CHARS = 64 * 1024;

interface ExtractHtmlSelectorOptions {
	readonly maxResults?: number;
	readonly maxTotalChars?: number;
	readonly maxItemChars?: number;
}

interface HtmlNodeLike {
	readonly type: string;
	readonly name?: string;
	readonly data?: string;
	readonly attribs?: Record<string, string>;
	readonly children?: readonly HtmlNodeLike[];
	readonly parent?: HtmlNodeLike | null;
}

type HtmlElementLike = HtmlNodeLike & {
	readonly name: string;
	readonly attribs: Record<string, string>;
	readonly children: readonly HtmlNodeLike[];
};

function isElementNode(node: HtmlNodeLike): node is HtmlElementLike {
	return node.type === "tag" || node.type === "script" || node.type === "style";
}

function collectVisibleTextIterative(root: HtmlNodeLike): string {
	const parts: string[] = [];
	const stack: Array<{ readonly node: HtmlNodeLike; readonly exit: boolean }> = [
		{ node: root, exit: false },
	];

	while (stack.length > 0) {
		const frame = stack.pop();
		if (frame === undefined) break;
		const { node, exit } = frame;

		if (exit) {
			parts.push(" ");
			continue;
		}

		if (node.type === "text" && typeof node.data === "string") {
			parts.push(node.data);
			continue;
		}

		if (isElementNode(node)) {
			const tag = node.name.toLowerCase();
			if (IGNORED_TEXT_TAGS.has(tag)) continue;
			const isBlock = BLOCK_TEXT_TAGS.has(tag);
			if (isBlock) {
				parts.push(" ");
				stack.push({ node, exit: true });
			}
			for (let i = node.children.length - 1; i >= 0; i--) {
				const child = node.children[i];
				if (child !== undefined) {
					stack.push({ node: child, exit: false });
				}
			}
			continue;
		}

		if (Array.isArray(node.children)) {
			for (let i = node.children.length - 1; i >= 0; i--) {
				const child = node.children[i];
				if (child !== undefined) {
					stack.push({ node: child, exit: false });
				}
			}
		}
	}

	return parts.join("").replace(/\s+/gu, " ").trim();
}

export function extractHtmlText(html: string): string {
	const doc: HtmlNodeLike = parseDocument(html);
	return collectVisibleTextIterative(doc);
}

interface AttributeMatcher {
	readonly name: string;
	readonly op: "=" | "^=" | "$=" | "*=" | "~=" | null;
	readonly value: string | null;
}

interface CompoundSelector {
	readonly tag: string | null;
	readonly id: string | null;
	readonly classes: readonly string[];
	readonly attributes: readonly AttributeMatcher[];
}

interface SelectorPart {
	readonly combinator: " " | ">" | null;
	readonly compound: CompoundSelector;
}

function invalidSelectorError(message: string): WatchError {
	return new WatchError({ code: "invalid_selector", message });
}

function splitSelectorList(selector: string): string[] {
	const parts: string[] = [];
	let current = "";
	let bracketDepth = 0;
	let parenDepth = 0;
	let quote: string | null = null;

	for (let i = 0; i < selector.length; i++) {
		const ch = selector[i] ?? "";
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && i + 1 < selector.length) {
				i += 1;
				current += selector[i] ?? "";
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "[") {
			bracketDepth += 1;
			current += ch;
			continue;
		}
		if (ch === "]") {
			if (bracketDepth === 0) throw invalidSelectorError(`Unmatched "]" in selector "${selector}"`);
			bracketDepth -= 1;
			current += ch;
			continue;
		}
		if (ch === "(") {
			parenDepth += 1;
			current += ch;
			continue;
		}
		if (ch === ")") {
			if (parenDepth === 0) throw invalidSelectorError(`Unmatched ")" in selector "${selector}"`);
			parenDepth -= 1;
			current += ch;
			continue;
		}
		if (ch === "," && bracketDepth === 0 && parenDepth === 0) {
			const trimmed = current.trim();
			if (trimmed.length === 0) {
				throw invalidSelectorError(`Empty selector segment in "${selector}"`);
			}
			parts.push(trimmed);
			current = "";
			continue;
		}
		current += ch;
	}

	if (quote !== null || bracketDepth !== 0 || parenDepth !== 0) {
		throw invalidSelectorError(`Unclosed delimiter in selector "${selector}"`);
	}
	const tail = current.trim();
	if (tail.length === 0) {
		throw invalidSelectorError(`Empty HTML selector "${selector}"`);
	}
	parts.push(tail);
	return parts;
}

function parseCompoundSelector(token: string): CompoundSelector {
	let pos = 0;
	let tag: string | null = null;
	let id: string | null = null;
	const classes: string[] = [];
	const attributes: AttributeMatcher[] = [];

	const tagMatch = /^(\*|[a-zA-Z][a-zA-Z0-9-]*)/u.exec(token);
	if (tagMatch?.[1]) {
		tag = tagMatch[1].toLowerCase();
		pos = tagMatch[1].length;
	}

	while (pos < token.length) {
		const ch = token[pos];
		if (ch === "#") {
			const m = /^#([a-zA-Z0-9_-]+)/u.exec(token.slice(pos));
			if (!m?.[1]) throw invalidSelectorError(`Invalid ID selector in "${token}"`);
			id = m[1];
			pos += m[0].length;
		} else if (ch === ".") {
			const m = /^\.([a-zA-Z0-9_-]+)/u.exec(token.slice(pos));
			if (!m?.[1]) throw invalidSelectorError(`Invalid class selector in "${token}"`);
			classes.push(m[1]);
			pos += m[0].length;
		} else if (ch === "[") {
			const m =
				/^\[\s*([a-zA-Z0-9_:-]+)(?:\s*(=|\^=|\$=|\*=|~=)\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]]+)))?\s*\]/u.exec(
					token.slice(pos),
				);
			if (!m?.[1]) throw invalidSelectorError(`Invalid attribute selector in "${token}"`);
			const op = (m[2] as AttributeMatcher["op"] | undefined) ?? null;
			const rawValue = op === null ? null : (m[3] ?? m[4] ?? m[5] ?? "");
			const value = rawValue === null ? null : rawValue.replace(/\\(.)/gu, "$1");
			attributes.push({ name: m[1].toLowerCase(), op, value });
			pos += m[0].length;
		} else {
			throw invalidSelectorError(`Unsupported selector syntax near "${token.slice(pos)}"`);
		}
	}

	if (tag === null && id === null && classes.length === 0 && attributes.length === 0) {
		throw invalidSelectorError(`Empty selector segment in "${token}"`);
	}
	return { tag, id, classes, attributes };
}

function parseSelectorChain(raw: string): SelectorPart[] {
	const trimmed = raw.trim();
	if (!trimmed) throw invalidSelectorError("Empty HTML selector");
	const tokens: string[] = [];
	let current = "";
	let bracketDepth = 0;
	let quote: string | null = null;

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i] ?? "";
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && i + 1 < trimmed.length) {
				i += 1;
				current += trimmed[i] ?? "";
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "[") {
			bracketDepth += 1;
			current += ch;
			continue;
		}
		if (ch === "]") {
			if (bracketDepth === 0) throw invalidSelectorError(`Unmatched "]" in selector "${raw}"`);
			bracketDepth -= 1;
			current += ch;
			continue;
		}
		if (bracketDepth === 0 && ch === ">") {
			if (current.trim()) tokens.push(current.trim());
			tokens.push(">");
			current = "";
			continue;
		}
		if (bracketDepth === 0 && /\s/u.test(ch)) {
			if (current.trim()) tokens.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote !== null || bracketDepth !== 0) {
		throw invalidSelectorError(`Unclosed delimiter in selector "${raw}"`);
	}
	if (current.trim()) tokens.push(current.trim());

	const parts: SelectorPart[] = [];
	let pendingCombinator: " " | ">" | null = null;
	for (const token of tokens) {
		if (token === ">") {
			if (parts.length === 0 || pendingCombinator === ">") {
				throw invalidSelectorError(`Invalid combinator in selector "${raw}"`);
			}
			pendingCombinator = ">";
			continue;
		}
		parts.push({
			combinator: parts.length === 0 ? null : (pendingCombinator ?? " "),
			compound: parseCompoundSelector(token),
		});
		pendingCombinator = null;
	}
	if (pendingCombinator !== null || parts.length === 0) {
		throw invalidSelectorError(`Incomplete selector "${raw}"`);
	}
	return parts;
}

function parseSelectors(selector: string): SelectorPart[][] {
	return splitSelectorList(selector).map((segment) => parseSelectorChain(segment));
}

function matchesCompound(el: HtmlElementLike, compound: CompoundSelector): boolean {
	if (compound.tag !== null && compound.tag !== "*" && el.name.toLowerCase() !== compound.tag) {
		return false;
	}
	if (compound.id !== null && el.attribs.id !== compound.id) {
		return false;
	}
	if (compound.classes.length > 0) {
		const classList = (el.attribs.class ?? "").split(/\s+/u).filter(Boolean);
		for (const cls of compound.classes) {
			if (!classList.includes(cls)) return false;
		}
	}
	for (const attr of compound.attributes) {
		const foundKey = Object.keys(el.attribs).find((k) => k.toLowerCase() === attr.name);
		if (foundKey === undefined) return false;
		if (attr.op === null) continue;
		const actual = el.attribs[foundKey] ?? "";
		const expected = attr.value ?? "";
		if (attr.op === "=" && actual !== expected) return false;
		if (attr.op === "^=" && !actual.startsWith(expected)) return false;
		if (attr.op === "$=" && !actual.endsWith(expected)) return false;
		if (attr.op === "*=" && !actual.includes(expected)) return false;
		if (attr.op === "~=" && !actual.split(/\s+/u).includes(expected)) return false;
	}
	return true;
}

interface ChainDpState {
	readonly matched: Uint8Array;
	readonly ancestorMatched: Uint8Array;
}

function advanceChainStates(
	el: HtmlElementLike,
	chains: readonly (readonly SelectorPart[])[],
	parentStates: readonly ChainDpState[] | null,
): { readonly states: ChainDpState[]; readonly matchedAny: boolean } {
	const states: ChainDpState[] = new Array(chains.length);
	let matchedAny = false;

	for (let c = 0; c < chains.length; c++) {
		const chain = chains[c];
		if (chain === undefined) continue;
		const len = chain.length;
		const parent = parentStates?.[c];
		const matched = new Uint8Array(len);
		const ancestorMatched = new Uint8Array(len);

		for (let j = 0; j < len; j++) {
			const part = chain[j];
			if (part === undefined) continue;
			let isMatch = 0;
			if (matchesCompound(el, part.compound)) {
				if (j === 0) {
					isMatch = 1;
				} else if (part.combinator === ">") {
					isMatch = parent?.matched[j - 1] ?? 0;
				} else {
					isMatch = parent?.ancestorMatched[j - 1] ?? 0;
				}
			}
			matched[j] = isMatch;
			ancestorMatched[j] = isMatch | (parent?.ancestorMatched[j] ?? 0);
		}
		if (len > 0 && matched[len - 1] === 1) {
			matchedAny = true;
		}
		states[c] = { matched, ancestorMatched };
	}

	return { states, matchedAny };
}

interface MatchedTextSpan {
	readonly enterOffset: number;
	exitOffset: number;
	readonly metaContent: string | null;
}

type NormalizedSelectorMatch =
	| { readonly kind: "text"; readonly start: number; readonly end: number }
	| { readonly kind: "meta"; readonly text: string };

interface PackedTextRun {
	readonly start: number;
	readonly end: number;
	readonly packedStart: number;
}

interface HtmlSelectorExtraction {
	readonly matches: string[];
	readonly digest: string;
	readonly totalMatches: number;
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	if (text.length <= maxUnits) return text;
	let end = maxUnits;
	const lastCode = text.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end -= 1;
	}
	return text.slice(0, end);
}

function sliceUtf16RangeSafe(text: string, start: number, end: number, maxUnits: number): string {
	if (maxUnits <= 0 || end <= start) return "";
	let clampedEnd = Math.min(end, start + maxUnits);
	if (clampedEnd < end && clampedEnd > start) {
		const lastCode = text.charCodeAt(clampedEnd - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			clampedEnd -= 1;
		}
	}
	return text.slice(start, clampedEnd);
}

function hashNormalizedMatches(
	fullText: string,
	matches: readonly NormalizedSelectorMatch[],
): string {
	const hasher = createSha256();
	hasher.update(utf8.encode("hudson/watch-selector/v1\0"));

	const runs: PackedTextRun[] = [];
	let packedCursor = 0;
	for (const match of matches) {
		if (match.kind !== "text") continue;
		const prev = runs[runs.length - 1];
		if (prev !== undefined && match.start <= prev.end) {
			if (match.end > prev.end) {
				packedCursor += match.end - prev.end;
				runs[runs.length - 1] = {
					start: prev.start,
					end: match.end,
					packedStart: prev.packedStart,
				};
			}
		} else {
			runs.push({
				start: match.start,
				end: match.end,
				packedStart: packedCursor,
			});
			packedCursor += match.end - match.start;
		}
	}

	// invariant(watch-selector): stream each disjoint covered run once plus match-relative coordinates so digest is O(html + matches), untruncated, and invariant to edits outside matched elements
	for (const run of runs) {
		hasher.update(utf8.encode(fullText.slice(run.start, run.end)));
	}
	hasher.update(utf8.encode("\0spans\0"));

	let runIdx = 0;
	for (const match of matches) {
		if (match.kind === "meta") {
			const metaBytes = utf8.encode(match.text);
			hasher.update(utf8.encode(`M:${metaBytes.byteLength}:`));
			hasher.update(metaBytes);
			hasher.update(utf8.encode(";"));
			continue;
		}
		while (runIdx + 1 < runs.length && (runs[runIdx + 1]?.start ?? Infinity) <= match.start) {
			runIdx += 1;
		}
		const run = runs[runIdx];
		if (run === undefined) continue;
		const pStart = run.packedStart + (match.start - run.start);
		const pEnd = run.packedStart + (match.end - run.start);
		hasher.update(utf8.encode(`T:${pStart}:${pEnd};`));
	}

	return hexEncode(hasher.digest());
}

export function extractHtmlBySelectorWithDigest(
	html: string,
	selector: string,
	options: ExtractHtmlSelectorOptions = {},
): HtmlSelectorExtraction {
	const chains = parseSelectors(selector);
	const doc: HtmlNodeLike = parseDocument(html);
	const maxResults = Math.max(1, Math.floor(options.maxResults ?? DEFAULT_MAX_SELECTOR_RESULTS));
	const maxTotalChars = Math.max(
		1,
		Math.floor(options.maxTotalChars ?? DEFAULT_MAX_SELECTOR_TOTAL_CHARS),
	);
	const maxItemChars = Math.max(
		1,
		Math.floor(options.maxItemChars ?? DEFAULT_MAX_SELECTOR_ITEM_CHARS),
	);

	const chunks: string[] = [];
	let bufLen = 0;
	let lastWasSpace = true;

	const appendBoundarySpace = (): void => {
		if (!lastWasSpace && bufLen > 0) {
			chunks.push(" ");
			bufLen += 1;
			lastWasSpace = true;
		}
	};

	const appendText = (raw: string): void => {
		const collapsed = raw.replace(/\s+/gu, " ");
		if (collapsed.length === 0) return;
		const start = lastWasSpace && collapsed.charCodeAt(0) === 32 ? 1 : 0;
		if (start >= collapsed.length) return;
		const piece = start === 0 ? collapsed : collapsed.slice(start);
		chunks.push(piece);
		bufLen += piece.length;
		lastWasSpace = piece.charCodeAt(piece.length - 1) === 32;
	};

	const matchedSpans: MatchedTextSpan[] = [];

	// invariant(watch-selector): single iterative DFS runs DP matching in O(nodes * segments) and collects all spans without nested subtree re-walks
	const stack: Array<
		| {
				readonly kind: "enter";
				readonly node: HtmlNodeLike;
				readonly parentStates: readonly ChainDpState[] | null;
				readonly ignored: boolean;
		  }
		| {
				readonly kind: "exit";
				readonly isBlock: boolean;
				readonly span: MatchedTextSpan | null;
		  }
	> = [{ kind: "enter", node: doc, parentStates: null, ignored: false }];

	while (stack.length > 0) {
		const frame = stack.pop();
		if (frame === undefined) break;

		if (frame.kind === "exit") {
			if (frame.isBlock) {
				appendBoundarySpace();
			}
			if (frame.span !== null) {
				frame.span.exitOffset = bufLen;
			}
			continue;
		}

		const { node, parentStates, ignored } = frame;

		if (node.type === "text") {
			if (!ignored && typeof node.data === "string") {
				appendText(node.data);
			}
			continue;
		}

		let nextParentStates = parentStates;
		let nextIgnored = ignored;

		if (isElementNode(node)) {
			const tag = node.name.toLowerCase();
			const isIgnoredTag = ignored || IGNORED_TEXT_TAGS.has(tag);
			nextIgnored = isIgnoredTag;
			const isBlock = !isIgnoredTag && BLOCK_TEXT_TAGS.has(tag);

			if (isBlock) {
				appendBoundarySpace();
			}

			const { states, matchedAny } = advanceChainStates(node, chains, parentStates);
			nextParentStates = states;

			let span: MatchedTextSpan | null = null;
			if (matchedAny) {
				const metaContent =
					tag === "meta" && typeof node.attribs.content === "string"
						? node.attribs.content.replace(/\s+/gu, " ").trim()
						: null;
				span = {
					enterOffset: bufLen,
					exitOffset: bufLen,
					metaContent: metaContent && metaContent.length > 0 ? metaContent : null,
				};
				matchedSpans.push(span);
			}

			if (isBlock || span !== null) {
				stack.push({ kind: "exit", isBlock, span });
			}

			for (let i = node.children.length - 1; i >= 0; i--) {
				const child = node.children[i];
				if (child !== undefined) {
					stack.push({
						kind: "enter",
						node: child,
						parentStates: nextParentStates,
						ignored: nextIgnored,
					});
				}
			}
			continue;
		}

		if (Array.isArray(node.children)) {
			for (let i = node.children.length - 1; i >= 0; i--) {
				const child = node.children[i];
				if (child !== undefined) {
					stack.push({
						kind: "enter",
						node: child,
						parentStates: nextParentStates,
						ignored: nextIgnored,
					});
				}
			}
		}
	}

	const fullText = chunks.join("");
	const normalizedMatches: NormalizedSelectorMatch[] = [];

	for (const span of matchedSpans) {
		let s = span.enterOffset;
		let e = span.exitOffset;
		while (s < e && fullText.charCodeAt(s) === 32) s += 1;
		while (e > s && fullText.charCodeAt(e - 1) === 32) e -= 1;
		if (e > s) {
			normalizedMatches.push({ kind: "text", start: s, end: e });
		} else if (span.metaContent !== null) {
			normalizedMatches.push({ kind: "meta", text: span.metaContent });
		}
	}

	const digest = hashNormalizedMatches(fullText, normalizedMatches);
	const matches: string[] = [];
	let emittedChars = 0;

	for (const match of normalizedMatches) {
		if (matches.length >= maxResults || emittedChars >= maxTotalChars) break;
		const remaining = maxTotalChars - emittedChars;
		const itemCap = Math.min(maxItemChars, remaining);
		if (itemCap <= 0) break;

		const text =
			match.kind === "text"
				? sliceUtf16RangeSafe(fullText, match.start, match.end, itemCap)
				: sliceUtf16Safe(match.text, itemCap);

		if (text.length === 0) break;
		matches.push(text);
		emittedChars += text.length;
	}

	return {
		matches,
		digest,
		totalMatches: normalizedMatches.length,
	};
}

function contentHashHex(input: Uint8Array | string): string {
	const bytes = typeof input === "string" ? utf8.encode(input) : input;
	return hexEncode(sha256(bytes));
}

async function responseContains(
	response: Response,
	needle: string | undefined,
	signal: AbortSignal,
): Promise<boolean> {
	if (!needle) {
		await response.body?.cancel();
		return true;
	}
	const reader = response.body?.getReader();
	if (!reader) return false;
	const decode = new TextDecoder();
	let tail = "";
	try {
		for (;;) {
			signal.throwIfAborted();
			const item = await reader.read();
			const block = tail + decode.decode(item.value, { stream: !item.done });
			if (block.includes(needle)) {
				await reader.cancel();
				return true;
			}
			if (item.done) return false;
			tail = needle.length > 1 ? block.slice(1 - needle.length) : "";
		}
	} finally {
		reader.releaseLock();
	}
}

async function observeSiteCheck(
	config: SiteCheck,
	ports: SitePorts,
	signal: AbortSignal,
): Promise<SiteObservation> {
	const start = ports.clock.now();
	let success = false;
	let status: number | undefined;
	try {
		const res = await ports.fetch(new Request(config.url, { signal }), signal);
		status = res.status;
		success =
			(config.expectedStatus === undefined ? res.ok : res.status === config.expectedStatus) &&
			(await responseContains(res, config.contentMatch, signal));
		if (!success) await res.body?.cancel();
	} catch {
		signal.throwIfAborted();
	}
	const elapsed = Math.max(0, ports.clock.now() - start);
	return { success, status, elapsed };
}

function classifySiteCheck(
	id: string,
	slot: number,
	config: SiteCheck,
	state: SiteState,
	observation: SiteObservation,
): { readonly state: SiteState; readonly events: SiteWatchEvent[] } {
	const { success, status, elapsed } = observation;
	const failures = success ? 0 : state.failures + 1;
	const down = !success && (state.down || failures >= 3);
	const slow = success && config.slowMs !== undefined && elapsed >= config.slowMs;
	const transitions: ("site.down" | "site.recovered" | "site.slow")[] = [];
	if (down && !state.down) transitions.push("site.down");
	if (success && state.down) transitions.push("site.recovered");
	if (slow && !state.slow) transitions.push("site.slow");
	const events: SiteWatchEvent[] = transitions.map((type) => ({
		provider: "http_check",
		type,
		externalId: JSON.stringify([id, slot, type]),
		occurredAt: slot,
		title: `${config.url} ${type.split(".")[1] ?? type}`,
		url: config.url,
		responseMs: elapsed,
		failures,
		...(status === undefined ? {} : { status }),
	}));
	return { state: { failures, down, slow }, events };
}

function resolveWatchPlacement(spec: WatchProbe): WatchPlacement {
	if (spec.kind === "site" && spec.runAt === "cloud") {
		return "hub_sentinel";
	}
	return "local";
}

function deriveSiteOutcome(
	observation: SiteObservation,
	nextState: SiteState,
	events: readonly SiteWatchEvent[],
): WatchOutcome {
	const isBlockedStatus =
		observation.status === 401 || observation.status === 403 || observation.status === 429;
	if (!observation.success && isBlockedStatus) {
		return {
			status: "blocked",
			note: `Site probe blocked with HTTP ${observation.status}`,
		};
	}
	if (events.some((e) => e.type === "site.down") || nextState.down) {
		return {
			status: "needs_attention",
			note: `Site is down (${nextState.failures} consecutive failures)`,
		};
	}
	if (events.some((e) => e.type === "site.recovered")) {
		return nextState.slow
			? {
					status: "needs_attention",
					note: `Site recovered but response was slow (${observation.elapsed} ms)`,
				}
			: {
					status: "done",
					note: `Site recovered (${observation.elapsed} ms)`,
				};
	}
	if (events.some((e) => e.type === "site.slow") || nextState.slow) {
		return {
			status: "needs_attention",
			note: `Site response was slow (${observation.elapsed} ms)`,
		};
	}
	if (!observation.success) {
		return {
			status: "progress",
			note: `Transient site probe failure (${nextState.failures}/3)`,
		};
	}
	return { status: "no_change", note: "Site check healthy" };
}

function deriveDiffOutcome(seeded: boolean, events: readonly WatchDiffEvent[]): WatchOutcome {
	if (seeded) {
		return { status: "progress", note: "Initial watch baseline captured" };
	}
	if (events.length === 0) {
		return { status: "no_change", note: "No watch changes detected" };
	}
	if (events.some((e) => e.change === "stock.returned")) {
		return {
			status: "done",
			note: `Watched item returned to stock (${events.length} changes)`,
		};
	}
	return {
		status: "progress",
		note: `Detected ${events.length} watch change${events.length === 1 ? "" : "s"}`,
	};
}

async function runSiteWatchProbe(
	spec: Extract<WatchProbe, { kind: "site" }>,
	prior: ProbeBaseline | null,
	run: ProbeRun,
	ports: SitePorts,
	signal: AbortSignal,
): Promise<WatchProbeRunResult> {
	signal.throwIfAborted();
	const identity = canonicalJson(spec);
	const priorState: SiteState = (prior?.spec === identity ? prior.site : undefined) ?? {
		down: false,
		slow: false,
		failures: 0,
	};
	const observation = await observeSiteCheck(spec, ports, signal);
	const result = classifySiteCheck(
		spec.id ?? run.scheduleId,
		run.slot,
		spec,
		priorState,
		observation,
	);
	const outcome = deriveSiteOutcome(observation, result.state, result.events);
	return {
		baseline: { spec: identity, site: result.state },
		events: result.events,
		status: outcome.status,
		note: outcome.note,
		placement: resolveWatchPlacement(spec),
	};
}

function resourceError(error: unknown): WatchError {
	if (error instanceof WatchError) return error;
	return new WatchError({
		code: "resource_error",
		message: error instanceof Error ? error.message : String(error),
	});
}

async function resourceStep<A>(signal: AbortSignal, work: () => Promise<A>): Promise<A> {
	try {
		return await work();
	} catch (error) {
		if (signal.aborted) {
			throw new WatchError({ code: "aborted", message: String(signal.reason ?? error) });
		}
		throw resourceError(error);
	}
}

export async function runWatchProbe(
	spec: WatchProbe,
	prior: ProbeBaseline | null,
	run: ProbeRun,
	ports: ProbePorts,
	signal: AbortSignal,
): Promise<WatchProbeRunResult> {
	signal.throwIfAborted();
	const identity = canonicalJson(spec);
	const previous = prior?.spec === identity ? prior : null;
	if (spec.kind === "site") {
		return runSiteWatchProbe(spec, prior, run, ports, signal);
	}
	const placement = resolveWatchPlacement(spec);
	let etag: string | undefined;
	let lastModified: string | undefined;
	let digest: string | undefined;
	let items: WatchItem[] | undefined;
	let extractedText: string | undefined;
	const events: WatchDiffEvent[] = [];
	const scope = spec.kind === "mcp_resource" ? spec.uri : spec.url;

	function emit(
		change: string,
		entity: string,
		title: string,
		details: Record<string, string | number | boolean> = {},
	): void {
		events.push({
			provider: "watch",
			change,
			scheduleId: run.scheduleId,
			externalId: JSON.stringify([run.scheduleId, run.slot, change, entity]),
			occurredAt: run.slot,
			entity,
			title,
			details,
			...(spec.kind === "mcp_resource" ? {} : { url: spec.url }),
		});
	}

	if (spec.kind === "mcp_resource") {
		const read = await resourceStep(signal, () =>
			ports.readResource(spec.server, spec.uri, signal),
		);
		try {
			digest = contentHashHex(canonicalJson(read));
		} catch (error) {
			throw new WatchError({
				code: "parse_error",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	} else {
		const headers = new Headers();
		if (previous?.etag) headers.set("if-none-match", previous.etag);
		if (previous?.lastModified) headers.set("if-modified-since", previous.lastModified);
		const response = await resourceStep(signal, () =>
			ports.fetch(new Request(spec.url, { headers, signal }), signal),
		);
		const respEtag = response.headers.get("etag");
		const respModified = response.headers.get("last-modified");
		if (response.status === 304 && previous) {
			await response.body?.cancel();
			return {
				baseline: {
					...previous,
					...(respEtag ? { etag: respEtag } : {}),
					...(respModified ? { lastModified: respModified } : {}),
				},
				events,
				status: "no_change",
				note: "Not modified (HTTP 304)",
				placement,
			};
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new WatchError({
				code: "http_error",
				message: `Watch request returned HTTP ${response.status}`,
				httpStatus: response.status,
			});
		}

		if (respEtag) etag = respEtag;
		if (respModified) lastModified = respModified;

		if (spec.kind === "http") {
			if (spec.selector) {
				const html = await resourceStep(signal, () => response.text());
				const extracted = extractHtmlBySelectorWithDigest(html, spec.selector);
				extractedText = extracted.matches.join("\n");
				digest = extracted.digest;
			} else {
				const bytes = await resourceStep(signal, () => response.arrayBuffer());
				digest = contentHashHex(new Uint8Array(bytes));
			}
		} else {
			const body = await resourceStep(signal, () => response.text());
			const raw =
				spec.kind === "rss"
					? feedItems(body)
					: structuredItems(body, response.headers.get("content-type") ?? "");
			const needle = spec.query?.toLowerCase();
			const itemMap = new Map(
				raw
					.filter((entry) => !needle || entry.title.toLowerCase().includes(needle))
					.map((entry) => [entry.id, entry]),
			);
			items = [...itemMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			if (previous?.items) {
				const old = new Map(previous.items.map((entry) => [entry.id, entry]));
				for (const currentItem of items) {
					const was = old.get(currentItem.id);
					if (!was) {
						emit("items.added", currentItem.id, currentItem.title, { id: currentItem.id });
						continue;
					}
					if (
						was.currency === currentItem.currency &&
						was.price !== undefined &&
						currentItem.price !== undefined &&
						currentItem.price < was.price
					) {
						emit("price.dropped", currentItem.id, currentItem.title, {
							previousPrice: was.price,
							price: currentItem.price,
							...(currentItem.currency ? { currency: currentItem.currency } : {}),
						});
					}
					if (was.available === false && currentItem.available === true) {
						emit("stock.returned", currentItem.id, currentItem.title, { available: true });
					}
				}
			}
		}
	}

	if (previous?.digest && digest && previous.digest !== digest) {
		const change =
			spec.kind === "mcp_resource"
				? "resource.changed"
				: spec.kind === "http" && spec.selector
					? "selector.changed"
					: "content.changed";
		emit(change, scope, scope);
	}

	const baseline: ProbeBaseline = {
		spec: identity,
		...(etag !== undefined ? { etag } : {}),
		...(lastModified !== undefined ? { lastModified } : {}),
		...(digest !== undefined ? { digest } : {}),
		...(items !== undefined ? { items } : {}),
		...(extractedText !== undefined ? { extractedText } : {}),
	};
	const outcome = deriveDiffOutcome(previous === null, events);
	return {
		baseline,
		events,
		status: outcome.status,
		note: outcome.note,
		placement,
	};
}

const SOURCE_RENEWAL_STATES = [
	"healthy",
	"due_for_renewal",
	"renewing",
	"expired",
	"failed",
] as const;
const SourceRenewalStateSchema = Schema.Literals(SOURCE_RENEWAL_STATES);
type SourceRenewalState = Schema.Schema.Type<typeof SourceRenewalStateSchema>;

export const SourceRenewalRecordSchema = stored({
	sourceId: EventSourceId,
	provider: NonEmptyText,
	subscriptionId: NonEmptyText,
	placement: WatchPlacementSchema,
	expiresAtMs: NonNegativeInt,
	renewLeadMs: PositiveInt,
	lastRenewedAtMs: Schema.NullOr(NonNegativeInt),
	lastAttemptAtMs: Schema.NullOr(NonNegativeInt),
	consecutiveFailures: NonNegativeInt,
	state: SourceRenewalStateSchema,
	lastError: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type SourceRenewalRecord = Schema.Schema.Type<typeof SourceRenewalRecordSchema>;

interface SourceRenewalEvaluation {
	readonly sourceId: EventSourceId;
	readonly state: SourceRenewalState;
	readonly renewAtMs: number;
	readonly remainingMs: number;
	readonly overdueMs: number;
	readonly outcome: WatchOutcome;
}

export function evaluateSourceRenewal(
	record: SourceRenewalRecord,
	nowMs: number,
): SourceRenewalEvaluation {
	const renewAtMs = Math.max(0, record.expiresAtMs - record.renewLeadMs);
	const remainingMs = Math.max(0, record.expiresAtMs - nowMs);
	const overdueMs = Math.max(0, nowMs - renewAtMs);

	if (nowMs >= record.expiresAtMs) {
		return {
			sourceId: record.sourceId,
			state: "expired",
			renewAtMs,
			remainingMs: 0,
			overdueMs,
			outcome: {
				status: "blocked",
				note: `Source ${record.provider} subscription expired`,
			},
		};
	}

	if (record.state === "failed" && record.consecutiveFailures >= 3) {
		return {
			sourceId: record.sourceId,
			state: "failed",
			renewAtMs,
			remainingMs,
			overdueMs,
			outcome: {
				status: "needs_attention",
				note: `Source ${record.provider} renewal failed ${record.consecutiveFailures} times`,
			},
		};
	}

	if (nowMs >= renewAtMs) {
		return {
			sourceId: record.sourceId,
			state: "due_for_renewal",
			renewAtMs,
			remainingMs,
			overdueMs,
			outcome: {
				status: "progress",
				note: `Source ${record.provider} subscription is due for renewal`,
			},
		};
	}

	return {
		sourceId: record.sourceId,
		state: "healthy",
		renewAtMs,
		remainingMs,
		overdueMs: 0,
		outcome: {
			status: "no_change",
			note: `Source ${record.provider} subscription is healthy`,
		},
	};
}

export function recordRenewalSuccess(
	record: SourceRenewalRecord,
	newExpiresAtMs: number,
	renewedAtMs: number,
): { readonly record: SourceRenewalRecord; readonly outcome: WatchOutcome } {
	return {
		record: {
			...record,
			expiresAtMs: newExpiresAtMs,
			lastRenewedAtMs: renewedAtMs,
			lastAttemptAtMs: renewedAtMs,
			consecutiveFailures: 0,
			state: "healthy",
			lastError: null,
		},
		outcome: {
			status: "done",
			note: `Renewed ${record.provider} subscription until ${newExpiresAtMs}`,
		},
	};
}

export function recordRenewalFailure(
	record: SourceRenewalRecord,
	errorMessage: string,
	attemptedAtMs: number,
	options: { readonly unauthorized?: boolean; readonly maxFailures?: number } = {},
): { readonly record: SourceRenewalRecord; readonly outcome: WatchOutcome } {
	const failures = record.consecutiveFailures + 1;
	const maxFailures = options.maxFailures ?? 3;
	const expired = attemptedAtMs >= record.expiresAtMs;
	const state: SourceRenewalState = expired
		? "expired"
		: failures >= maxFailures
			? "failed"
			: "due_for_renewal";
	const status: WatchResultStatus =
		options.unauthorized === true || expired
			? "blocked"
			: failures >= maxFailures
				? "needs_attention"
				: "progress";
	return {
		record: {
			...record,
			lastAttemptAtMs: attemptedAtMs,
			consecutiveFailures: failures,
			state,
			lastError: errorMessage,
		},
		outcome: {
			status,
			note: errorMessage,
		},
	};
}
