const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"been",
	"before",
	"by",
	"did",
	"do",
	"does",
	"for",
	"from",
	"had",
	"has",
	"have",
	"in",
	"into",
	"is",
	"it",
	"its",
	"of",
	"on",
	"or",
	"our",
	"that",
	"the",
	"their",
	"this",
	"to",
	"was",
	"we",
	"were",
	"what",
	"when",
	"where",
	"which",
	"who",
	"with",
]);

const CONCEPT_GROUPS: readonly (readonly string[])[] = [
	[
		"security",
		"compliance",
		"certification",
		"certify",
		"audit",
		"iso",
		"soc2",
		"gdpr",
		"hipaa",
		"signoff",
		"approval",
		"approve",
		"attestation",
	],
	[
		"launch",
		"rollout",
		"release",
		"deploy",
		"deployment",
		"production",
		"prod",
		"golive",
		"ship",
		"shipping",
		"cutover",
	],
	[
		"credential",
		"credentials",
		"password",
		"secret",
		"token",
		"apikey",
		"key",
		"rotate",
		"rotation",
		"expire",
		"expiry",
		"expiration",
		"ttl",
		"renewal",
		"renew",
	],
	[
		"database",
		"db",
		"postgres",
		"postgresql",
		"mysql",
		"sqlite",
		"sql",
		"warehouse",
		"datastore",
		"schema",
		"migration",
	],
	[
		"budget",
		"cost",
		"spend",
		"spending",
		"ceiling",
		"cap",
		"limit",
		"quota",
		"price",
		"pricing",
		"billing",
		"invoice",
		"expense",
		"monthly",
	],
	["cloud", "aws", "gcp", "azure", "cluster", "infra", "infrastructure"],
	[
		"oncall",
		"pager",
		"escalation",
		"escalate",
		"responder",
		"incident",
		"outage",
		"alert",
		"contact",
		"owner",
		"primary",
	],
	[
		"deadline",
		"schedule",
		"scheduled",
		"cutoff",
		"due",
		"milestone",
		"target",
		"window",
		"freeze",
		"cadence",
		"interval",
		"days",
	],
	[
		"timeout",
		"latency",
		"slow",
		"performance",
		"bottleneck",
		"throttle",
		"ratelimit",
		"backoff",
		"retry",
	],
	[
		"customer",
		"client",
		"tenant",
		"onboarding",
		"signup",
		"account",
		"enterprise",
		"vendor",
		"partner",
	],
	[
		"backup",
		"restore",
		"recovery",
		"disaster",
		"failover",
		"replica",
		"replication",
		"snapshot",
		"durability",
	],
	[
		"policy",
		"rule",
		"requirement",
		"mandatory",
		"constraint",
		"guardrail",
		"restriction",
		"prohibit",
		"forbid",
	],
	["endpoint", "url", "host", "hostname", "port", "domain", "route", "gateway", "proxy", "webhook"],
];

const STEM_CONCEPT_INDEX = new Map<string, readonly number[]>();

function stemToken(token: string): string {
	const s = token.toLowerCase();
	if (s.length <= 3) return s;
	if (s.endsWith("ications") && s.length > 9) return `${s.slice(0, -8)}ic`;
	if (s.endsWith("ication") && s.length > 8) return `${s.slice(0, -7)}ic`;
	if (s.endsWith("ations") && s.length > 7) return s.slice(0, -5);
	if (s.endsWith("ation") && s.length > 6) return s.slice(0, -4);
	if (s.endsWith("ities") && s.length > 6) return s.slice(0, -5);
	if (s.endsWith("ments") && s.length > 6) return s.slice(0, -5);
	if (s.endsWith("ment") && s.length > 5) return s.slice(0, -4);
	if (s.endsWith("ings") && s.length > 5) return s.slice(0, -4);
	if (s.endsWith("ing") && s.length > 5) return s.slice(0, -3);
	if (s.endsWith("ies") && s.length > 4) return `${s.slice(0, -3)}y`;
	if (s.endsWith("ied") && s.length > 4) return `${s.slice(0, -3)}y`;
	if (s.endsWith("ed") && s.length > 4) return s.slice(0, -2);
	if (s.endsWith("es") && s.length > 4) return s.slice(0, -2);
	if (s.endsWith("s") && !s.endsWith("ss") && s.length > 3) return s.slice(0, -1);
	if (s.endsWith("al") && s.length > 5) return s.slice(0, -2);
	if (s.endsWith("e") && s.length > 4) return s.slice(0, -1);
	return s;
}

for (const [groupIndex, words] of CONCEPT_GROUPS.entries()) {
	for (const word of words) {
		const stem = stemToken(word);
		const existing = STEM_CONCEPT_INDEX.get(stem);
		if (existing) {
			if (!existing.includes(groupIndex)) {
				STEM_CONCEPT_INDEX.set(stem, [...existing, groupIndex]);
			}
		} else {
			STEM_CONCEPT_INDEX.set(stem, [groupIndex]);
		}
	}
}

function tokenizeWithPositions(text: string): {
	readonly tokens: readonly {
		readonly stem: string;
		readonly raw: string;
		readonly index: number;
	}[];
} {
	const tokens: { readonly stem: string; readonly raw: string; readonly index: number }[] = [];
	const re = /[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/gu;
	for (const match of text.matchAll(re)) {
		const raw = match[0];
		const index = match.index ?? 0;
		const lower = raw.toLowerCase();
		const joined = lower.replace(/[-_]/gu, "");
		if (!STOP_WORDS.has(lower)) {
			tokens.push({ stem: stemToken(lower), raw: lower, index });
			if (joined !== lower && !STOP_WORDS.has(joined)) {
				tokens.push({ stem: stemToken(joined), raw: joined, index });
			}
		}
		if (raw.includes("-") || raw.includes("_")) {
			const subParts = raw.split(/[-_]+/u);
			let cursor = index;
			for (const part of subParts) {
				const pl = part.toLowerCase();
				if (pl.length > 0 && !STOP_WORDS.has(pl)) {
					tokens.push({ stem: stemToken(pl), raw: pl, index: cursor });
				}
				cursor += part.length + 1;
			}
		}
	}
	return { tokens };
}

interface SearchableHistoryRow {
	readonly writtenMs?: number;
	readonly id: number;
	readonly kind: string;
	readonly text: string;
}

interface RankedHistoryHit {
	readonly writtenMs?: number;
	readonly entry: number;
	readonly kind: string;
	readonly score: number;
	readonly snippet: string;
}

export function extractLosslessEntryText(payloadJson: string, searchText: string | null): string {
	try {
		const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
		if (typeof parsed.text === "string" && parsed.text.length > 0) return parsed.text;
		if (typeof parsed.content === "string" && parsed.content.length > 0) return parsed.content;
		if (Array.isArray(parsed.content)) {
			const parts = extractPartsText(parsed.content);
			if (parts.length > 0) return parts;
		}
		if (Array.isArray(parsed.model)) {
			const modelTexts: string[] = [];
			for (const msg of parsed.model) {
				if (!msg || typeof msg !== "object") continue;
				const rec = msg as Record<string, unknown>;
				if (typeof rec.content === "string" && rec.content.length > 0) {
					modelTexts.push(rec.content);
				} else if (Array.isArray(rec.content)) {
					const parts = extractPartsText(rec.content);
					if (parts.length > 0) modelTexts.push(parts);
				}
			}
			if (modelTexts.length > 0) return modelTexts.join("\n");
		}
		if (parsed.result && typeof parsed.result === "object") {
			const res = parsed.result as Record<string, unknown>;
			if (typeof res.output === "string" && res.output.length > 0) return res.output;
			if (Array.isArray(res.content)) {
				const parts = extractPartsText(res.content);
				if (parts.length > 0) return parts;
			}
		}
		if (typeof parsed.output === "string" && parsed.output.length > 0) return parsed.output;
	} catch {
		if (searchText && searchText.length > 0) return searchText;
		return payloadJson;
	}
	if (searchText && searchText.length > 0) return searchText;
	return payloadJson;
}

function extractPartsText(parts: readonly unknown[]): string {
	const out: string[] = [];
	for (const part of parts) {
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		if (typeof rec.text === "string" && rec.text.length > 0) {
			out.push(rec.text);
		} else if (typeof rec.output === "string" && rec.output.length > 0) {
			out.push(rec.output);
		}
	}
	return out.join("\n");
}

export function isHistoryMetaToolEntry(kind: string, payloadJson: string): boolean {
	if (kind !== "tool_call" && kind !== "tool_result" && kind !== "assistant" && kind !== "system")
		return false;
	try {
		const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
		if (kind === "system") {
			return parsed.harnessStatus === true;
		}
		if (kind === "tool_result" || kind === "tool_call") {
			const name = typeof parsed.toolName === "string" ? parsed.toolName : parsed.name;
			return name === "history_search" || name === "history_read" || name === "context_checkpoint";
		}
		if (kind === "assistant" && Array.isArray(parsed.toolCalls)) {
			const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
			if (text.length > 0) return false;
			return parsed.toolCalls.every((tc) => {
				if (!tc || typeof tc !== "object") return false;
				const n = (tc as Record<string, unknown>).name;
				return n === "history_search" || n === "history_read" || n === "context_checkpoint";
			});
		}
	} catch {
		return false;
	}
	return false;
}

export function rankHistoryEntries(
	rows: readonly SearchableHistoryRow[],
	query: string,
	limit: number,
	maxSnippetChars = 500,
): readonly RankedHistoryHit[] {
	const trimmed = query.trim();
	if (trimmed.length === 0 || rows.length === 0) return [];
	const lowerQuery = trimmed.toLowerCase();
	const qTokens = tokenizeWithPositions(trimmed).tokens;
	const uniqueQueryStems = [...new Set(qTokens.map((t) => t.stem))];
	const queryConceptGroups = new Set<number>();
	for (const stem of uniqueQueryStems) {
		for (const g of STEM_CONCEPT_INDEX.get(stem) ?? []) {
			queryConceptGroups.add(g);
		}
	}

	const docs = rows.map((row) => {
		const { tokens } = tokenizeWithPositions(row.text);
		const stemCounts = new Map<string, number>();
		const stemFirstPos = new Map<string, number>();
		const conceptFirstPos = new Map<number, number>();
		const docConcepts = new Set<number>();
		const docConceptStems = new Map<number, Set<string>>();
		for (const t of tokens) {
			stemCounts.set(t.stem, (stemCounts.get(t.stem) ?? 0) + 1);
			if (!stemFirstPos.has(t.stem)) stemFirstPos.set(t.stem, t.index);
			for (const g of STEM_CONCEPT_INDEX.get(t.stem) ?? []) {
				docConcepts.add(g);
				const set = docConceptStems.get(g);
				if (set) {
					set.add(t.stem);
				} else {
					docConceptStems.set(g, new Set([t.stem]));
				}
				if (!conceptFirstPos.has(g)) conceptFirstPos.set(g, t.index);
			}
		}
		return {
			row,
			tokenCount: tokens.length,
			stemCounts,
			stemFirstPos,
			docConcepts,
			docConceptStems,
			conceptFirstPos,
		};
	});

	const docCount = docs.length;
	const avgLen = Math.max(1, docs.reduce((sum, d) => sum + d.tokenCount, 0) / docCount);
	const df = new Map<string, number>();
	for (const stem of uniqueQueryStems) {
		let count = 0;
		for (const d of docs) {
			if (d.stemCounts.has(stem)) count++;
		}
		df.set(stem, count);
	}
	const conceptDf = new Map<number, number>();
	for (const g of queryConceptGroups) {
		let count = 0;
		for (const d of docs) {
			if (d.docConcepts.has(g)) count++;
		}
		conceptDf.set(g, count);
	}

	const k1 = 1.2;
	const b = 0.75;
	const scored: RankedHistoryHit[] = [];

	for (const doc of docs) {
		const lowerText = doc.row.text.toLowerCase();
		const exactIdx = lowerText.indexOf(lowerQuery);
		let score = exactIdx >= 0 ? 12 : 0;
		let directMatches = 0;
		let bestPos = exactIdx >= 0 ? exactIdx : -1;

		for (const stem of uniqueQueryStems) {
			const tf = doc.stemCounts.get(stem) ?? 0;
			if (tf === 0) continue;
			directMatches++;
			const n = df.get(stem) ?? 0;
			const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
			const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.tokenCount / avgLen))));
			score += 3 + bm25 * 2.5;
			if (bestPos < 0) bestPos = doc.stemFirstPos.get(stem) ?? -1;
		}

		let conceptMatches = 0;
		let denseSingleConceptMatch = false;
		for (const g of queryConceptGroups) {
			if (!doc.docConcepts.has(g)) continue;
			conceptMatches++;
			const docStemsInGroup = doc.docConceptStems.get(g)?.size ?? 0;
			const queryStemsInGroup = uniqueQueryStems.filter((s) =>
				(STEM_CONCEPT_INDEX.get(s) ?? []).includes(g),
			).length;
			if (queryStemsInGroup >= 2 && docStemsInGroup >= 2) {
				denseSingleConceptMatch = true;
			}
			const n = conceptDf.get(g) ?? 0;
			const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
			score += 1.4 + idf * 1.5;
			if (bestPos < 0) bestPos = doc.conceptFirstPos.get(g) ?? -1;
		}

		const hasDirect = exactIdx >= 0 || directMatches > 0;
		const minConceptMatches = queryConceptGroups.size >= 2 ? 2 : 1;
		const hasStrongSemantic =
			!hasDirect &&
			queryConceptGroups.size > 0 &&
			conceptMatches >= minConceptMatches &&
			(uniqueQueryStems.length === 1 || conceptMatches >= 2 || denseSingleConceptMatch);
		if (!hasDirect && !hasStrongSemantic) continue;

		if (uniqueQueryStems.length >= 2 && directMatches > 0) {
			score += (directMatches / uniqueQueryStems.length) * 4;
		}
		if (queryConceptGroups.size >= 2 && conceptMatches >= 2) {
			score += (conceptMatches / queryConceptGroups.size) * 3;
		}

		const anchor = Math.max(0, bestPos);
		const start = Math.max(0, anchor - 80);
		const snippet = doc.row.text.slice(start, start + maxSnippetChars);
		scored.push({
			entry: doc.row.id,
			...(doc.row.writtenMs !== undefined ? { writtenMs: doc.row.writtenMs } : {}),
			kind: doc.row.kind,
			score: Number(score.toFixed(4)),
			snippet,
		});
	}

	scored.sort((a, b) => b.score - a.score || b.entry - a.entry);
	return scored.slice(0, limit);
}
