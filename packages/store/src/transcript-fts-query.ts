import { StoreError } from "./errors.ts";
import type { EntryKind } from "./journal.ts";
import type { SqliteReadSyncTx } from "./sqlite.ts";

const DEFAULT_SCAN_BUDGET_MS = 250;
const MAX_SEARCH_RESULTS = 50;
const MAX_REGEX_INPUT_BYTES = 1_048_576;
const POST_FILTER_BATCH_SIZE = 200;
const MAX_POST_FILTER_SCAN_ROWS = 5_000;

export type TranscriptSearchScope = "ancestry" | "conversation_only" | "all";

export interface TranscriptSearchParams {
	readonly query: string;
	readonly conversationId?: number;
	readonly scope?: TranscriptSearchScope;
	readonly before?: number;
	readonly limit?: number;
	readonly scanBudgetMs?: number;
}

export interface TranscriptSearchHit {
	readonly entryId: number;
	readonly conversationId: number;
	readonly kind: EntryKind;
	readonly snippet: string;
	readonly rank: number;
}

export interface TranscriptSearchResult {
	readonly hits: readonly TranscriptSearchHit[];
	readonly hasMore: boolean;
	readonly escapedQuery: string;
}

interface CompiledTranscriptQuery {
	readonly ftsMatch: string;
	readonly escapedQuery: string;
	readonly kinds: readonly EntryKind[];
	readonly excludedKinds: readonly EntryKind[];
	readonly toolNames: readonly string[];
	readonly excludedToolNames: readonly string[];
	readonly conversationIdFilter: number | undefined;
	readonly matchCase: boolean;
	readonly positiveLiterals: readonly string[];
	readonly negativeLiterals: readonly string[];
	readonly regexFilters: readonly { readonly pattern: RegExp; readonly negated: boolean }[];
	readonly hasFilters: boolean;
}

type RawToken =
	| { readonly type: "lparen" | "rparen" | "and" | "or" | "not" }
	| {
			readonly type: "phrase" | "prefix" | "term";
			readonly value: string;
			readonly negated: boolean;
	  }
	| {
			readonly type: "field";
			readonly key: string;
			readonly value: string;
			readonly negated: boolean;
	  }
	| {
			readonly type: "regex";
			readonly pattern: string;
			readonly flags: string;
			readonly negated: boolean;
	  };

interface PostFilterCandidateRow {
	readonly entryId: number;
	readonly conversationId: number;
	readonly kind: EntryKind;
	readonly snippet: string;
	readonly rank: number;
	readonly search_text: string;
	readonly payload_json: string;
}

const ENTRY_KIND_ALIASES: Readonly<Record<string, EntryKind>> = Object.freeze({
	system: "system",
	user: "user",
	owner: "user",
	human: "user",
	assistant: "assistant",
	model: "assistant",
	agent: "assistant",
	tool: "tool_result",
	tool_result: "tool_result",
	compaction: "compaction",
	reset: "reset",
	external: "external",
	notice: "notice",
});

const SUPPORTED_FIELDS = new Set([
	"kind",
	"type",
	"from",
	"role",
	"in",
	"tool",
	"conv",
	"conversation",
	"match-case",
	"case",
]);

const quoteFts = (raw: string): string => `"${raw.replaceAll('"', '""')}"`;

function readQuoted(
	cleaned: string,
	start: number,
): { readonly value: string; readonly next: number } {
	let i = start + 1;
	let value = "";
	while (i < cleaned.length) {
		const q = cleaned[i] ?? "";
		if (q === "\\" && i + 1 < cleaned.length) {
			value += cleaned[i + 1] ?? "";
			i += 2;
		} else if (q === '"') {
			if (cleaned[i + 1] === '"') {
				value += '"';
				i += 2;
			} else {
				i += 1;
				break;
			}
		} else {
			value += q;
			i += 1;
		}
	}
	return { value, next: i };
}

function readRegex(
	cleaned: string,
	start: number,
): { readonly pattern: string; readonly flags: string; readonly next: number } | undefined {
	let j = start + 1;
	for (let escaped = false; j < cleaned.length; j += 1) {
		const r = cleaned[j] ?? "";
		if (escaped) escaped = false;
		else if (r === "\\") escaped = true;
		else if (r === "/") break;
	}
	if (j >= cleaned.length || j <= start + 1) return undefined;
	let fEnd = j + 1;
	while (fEnd < cleaned.length && /[gimsuy]/u.test(cleaned[fEnd] ?? "")) fEnd += 1;
	if (fEnd !== cleaned.length && !/[\s)]/u.test(cleaned[fEnd] ?? "")) return undefined;
	return { pattern: cleaned.slice(start + 1, j), flags: cleaned.slice(j + 1, fEnd), next: fEnd };
}

function tokenizeQuery(rawQuery: string): readonly RawToken[] {
	const cleaned = rawQuery.replaceAll("\0", "").trim();
	if (!cleaned) return [];
	const tokens: RawToken[] = [];
	for (let i = 0; i < cleaned.length; ) {
		while (i < cleaned.length && /\s/u.test(cleaned[i] ?? "")) i += 1;
		if (i >= cleaned.length) break;
		const ch = cleaned[i] ?? "";
		if (ch === "(" || ch === ")") {
			tokens.push({ type: ch === "(" ? "lparen" : "rparen" });
			i += 1;
			continue;
		}
		let negated = false;
		if (ch === "-" && i + 1 < cleaned.length && !/\s/u.test(cleaned[i + 1] ?? "")) {
			negated = true;
			i += 1;
		}
		const cur = cleaned[i] ?? "";
		if (cur === '"') {
			const q = readQuoted(cleaned, i);
			if (q.value) tokens.push({ type: "phrase", value: q.value, negated });
			i = q.next;
			continue;
		}
		if (cur === "/") {
			const rx = readRegex(cleaned, i);
			if (rx) {
				tokens.push({ type: "regex", pattern: rx.pattern, flags: rx.flags, negated });
				i = rx.next;
				continue;
			}
		}
		let end = i;
		while (end < cleaned.length && !/[\s()]/u.test(cleaned[end] ?? "")) end += 1;
		const word = cleaned.slice(i, end);
		i = end;
		if (!word) continue;
		if (!negated && (word === "AND" || word === "OR" || word === "NOT")) {
			tokens.push({ type: word.toLowerCase() as "and" | "or" | "not" });
			continue;
		}
		const colon = word.indexOf(":");
		const key = colon > 0 && colon < word.length - 1 ? word.slice(0, colon).toLowerCase() : "";
		if (key && SUPPORTED_FIELDS.has(key)) {
			let val = word.slice(colon + 1);
			if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1);
			if (val) {
				tokens.push({ type: "field", key, value: val, negated });
				continue;
			}
		}
		if (word.endsWith("*") && word.length > 1) {
			const stem = word.slice(0, -1).replaceAll("*", "");
			if (/[\p{L}\p{N}]/u.test(stem)) {
				tokens.push({ type: "prefix", value: stem, negated });
				continue;
			}
		}
		tokens.push({ type: "term", value: word, negated });
	}
	return tokens;
}

type FtsStreamItem =
	| { readonly kind: "expr"; readonly sql: string }
	| { readonly kind: "op"; readonly op: "and" | "or" | "not" }
	| { readonly kind: "lparen" | "rparen" };

function buildPositiveFtsAst(items: readonly FtsStreamItem[]): string {
	if (items.length === 0) return "";
	let pos = 0;
	const peek = () => items[pos];
	const parseOr = (): string | undefined => {
		let left = parseAnd();
		while (left && peek()?.kind === "op" && (peek() as { op: string }).op === "or") {
			pos += 1;
			const right = parseAnd();
			if (!right) return undefined;
			left = `${left} OR ${right}`;
		}
		return left;
	};
	const parseAnd = (): string | undefined => {
		let left = parseNot();
		while (left) {
			const next = peek();
			if (next?.kind === "op" && next.op === "and") {
				pos += 1;
				const right = parseNot();
				if (!right) return undefined;
				left = `${left} AND ${right}`;
			} else if (next?.kind === "expr" || next?.kind === "lparen") {
				const right = parseNot();
				if (!right) return undefined;
				left = `${left} AND ${right}`;
			} else break;
		}
		return left;
	};
	const parseNot = (): string | undefined => {
		let left = parsePrimary();
		while (left && peek()?.kind === "op" && (peek() as { op: string }).op === "not") {
			pos += 1;
			const right = parsePrimary();
			if (!right) return undefined;
			left = `${left} NOT ${right}`;
		}
		return left;
	};
	const parsePrimary = (): string | undefined => {
		const tok = peek();
		if (tok?.kind === "expr") {
			pos += 1;
			return tok.sql;
		}
		if (tok?.kind === "lparen") {
			pos += 1;
			const inner = parseOr();
			if (!inner || peek()?.kind !== "rparen") return undefined;
			pos += 1;
			return `(${inner})`;
		}
		return undefined;
	};
	const compiled = parseOr();
	if (compiled && pos === items.length) return compiled;
	return items
		.filter((it): it is { readonly kind: "expr"; readonly sql: string } => it.kind === "expr")
		.map((it) => it.sql)
		.join(" AND ");
}

export function compileTranscriptFtsQuery(rawQuery: string): CompiledTranscriptQuery {
	const cleaned = rawQuery.replaceAll("\0", "").trim();
	const rawTokens = tokenizeQuery(cleaned);
	const kinds: EntryKind[] = [];
	const excludedKinds: EntryKind[] = [];
	const toolNames: string[] = [];
	const excludedToolNames: string[] = [];
	let conversationIdFilter: number | undefined;
	let matchCase = false;
	const positiveLiterals: string[] = [];
	const negativeLiterals: string[] = [];
	const regexFilters: { readonly pattern: RegExp; readonly negated: boolean }[] = [];
	const ftsItems: FtsStreamItem[] = [];
	let pendingNot = false;

	const hasPos = () => ftsItems.at(-1)?.kind === "expr" || ftsItems.at(-1)?.kind === "rparen";
	const flushNot = () => {
		if (!pendingNot) return;
		pendingNot = false;
		positiveLiterals.push("NOT");
		ftsItems.push({ kind: "expr", sql: quoteFts("NOT") });
	};
	const pushTerm = (value: string, sqlExpr: string, isNegated: boolean) => {
		if (isNegated) {
			negativeLiterals.push(value);
			if (hasPos()) ftsItems.push({ kind: "op", op: "not" }, { kind: "expr", sql: sqlExpr });
		} else {
			positiveLiterals.push(value);
			ftsItems.push({ kind: "expr", sql: sqlExpr });
		}
	};

	for (let idx = 0; idx < rawTokens.length; idx++) {
		const tok = rawTokens[idx];
		if (!tok) continue;
		if (tok.type === "field") {
			flushNot();
			const valLower = tok.value.toLowerCase();
			if (
				["kind", "type", "from", "role", "in"].includes(tok.key) &&
				ENTRY_KIND_ALIASES[valLower]
			) {
				(tok.negated ? excludedKinds : kinds).push(ENTRY_KIND_ALIASES[valLower]);
			} else if (tok.key === "tool") {
				(tok.negated ? excludedToolNames : toolNames).push(tok.value);
			} else if (
				(tok.key === "conv" || tok.key === "conversation") &&
				Number.isSafeInteger(Number(tok.value)) &&
				Number(tok.value) >= 1
			) {
				conversationIdFilter = Number(tok.value);
			} else if (tok.key === "match-case" || tok.key === "case") {
				matchCase =
					valLower === "true" || valLower === "1" || valLower === "yes" || valLower === "exact";
			} else {
				const lit = `${tok.key}:${tok.value}`;
				pushTerm(lit, quoteFts(lit), tok.negated);
			}
		} else if (tok.type === "regex") {
			flushNot();
			try {
				regexFilters.push({
					pattern: new RegExp(tok.pattern, tok.flags.replace(/[gy]/gu, "")),
					negated: tok.negated,
				});
			} catch {
				const lit = `/${tok.pattern}/${tok.flags}`;
				pushTerm(lit, quoteFts(lit), tok.negated);
			}
		} else if (tok.type === "not") {
			if (pendingNot) flushNot();
			pendingNot = true;
		} else if (tok.type === "and" || tok.type === "or") {
			flushNot();
			const nextTok = rawTokens[idx + 1];
			if (
				hasPos() &&
				nextTok &&
				nextTok.type !== "and" &&
				nextTok.type !== "or" &&
				nextTok.type !== "rparen"
			) {
				ftsItems.push({ kind: "op", op: tok.type });
			} else pushTerm(tok.type.toUpperCase(), quoteFts(tok.type.toUpperCase()), false);
		} else if (tok.type === "lparen" || tok.type === "rparen") {
			flushNot();
			ftsItems.push({ kind: tok.type });
		} else if (tok.type === "phrase" || tok.type === "prefix" || tok.type === "term") {
			const isNegated = tok.negated || pendingNot;
			pendingNot = false;
			pushTerm(
				tok.value,
				tok.type === "prefix" ? `${quoteFts(tok.value)}*` : quoteFts(tok.value),
				isNegated,
			);
		}
	}
	flushNot();

	const ftsMatch = ftsItems.some((it) => it.kind === "expr") ? buildPositiveFtsAst(ftsItems) : "";
	const hasFilters = Boolean(
		ftsMatch ||
			kinds.length ||
			excludedKinds.length ||
			toolNames.length ||
			excludedToolNames.length ||
			conversationIdFilter !== undefined ||
			regexFilters.length ||
			negativeLiterals.length,
	);
	const escapedQuery =
		ftsMatch.length > 0
			? ftsMatch
			: cleaned.length > 0 && !hasFilters
				? quoteFts(cleaned)
				: ftsMatch;
	return {
		ftsMatch,
		escapedQuery,
		kinds: [...new Set(kinds)],
		excludedKinds: [...new Set(excludedKinds)],
		toolNames: [...new Set(toolNames)],
		excludedToolNames: [...new Set(excludedToolNames)],
		conversationIdFilter,
		matchCase,
		positiveLiterals,
		negativeLiterals,
		regexFilters,
		hasFilters,
	};
}

function buildExcerptSnippet(text: string, focusIdx: number, maxTokens: number): string {
	const cleaned = text.trim();
	if (!cleaned) return "";
	const startOffset = focusIdx > 0 ? Math.max(0, focusIdx - 80) : 0;
	const words = cleaned
		.slice(startOffset, startOffset + 400)
		.split(/\s+/u)
		.filter(Boolean);
	if (words.length <= maxTokens) return startOffset > 0 ? `… ${words.join(" ")}` : words.join(" ");
	const trimmed = words.slice(0, maxTokens).join(" ");
	return startOffset > 0 ? `… ${trimmed} …` : `${trimmed} …`;
}

function matchesPostFilters(
	row: { readonly search_text: string; readonly payload_json: string },
	compiled: CompiledTranscriptQuery,
): { readonly ok: boolean; readonly focusIdx: number } {
	const text =
		Buffer.byteLength(row.search_text, "utf8") > MAX_REGEX_INPUT_BYTES
			? row.search_text.slice(0, MAX_REGEX_INPUT_BYTES)
			: row.search_text;
	let focusIdx = -1;
	if (compiled.matchCase) {
		for (const lit of compiled.positiveLiterals) {
			const idx = text.indexOf(lit);
			if (idx < 0) return { ok: false, focusIdx: -1 };
			if (focusIdx < 0) focusIdx = idx;
		}
	}
	if (compiled.negativeLiterals.length > 0) {
		const haystack = compiled.matchCase ? text : text.toLowerCase();
		for (const neg of compiled.negativeLiterals) {
			if (haystack.includes(compiled.matchCase ? neg : neg.toLowerCase()))
				return { ok: false, focusIdx: -1 };
		}
	}
	for (const rf of compiled.regexFilters) {
		const match = rf.pattern.exec(text);
		if (rf.negated ? match !== null : match === null) return { ok: false, focusIdx: -1 };
		if (!rf.negated && match && focusIdx < 0) focusIdx = match.index;
	}
	if (compiled.toolNames.length > 0 || compiled.excludedToolNames.length > 0) {
		const entryTools = new Set<string>();
		try {
			const parsed: unknown = JSON.parse(row.payload_json);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as Record<string, unknown>;
				if (typeof rec.toolName === "string") entryTools.add(rec.toolName.toLowerCase());
				if (typeof rec.name === "string") entryTools.add(rec.name.toLowerCase());
				if (Array.isArray(rec.toolCalls)) {
					for (const tc of rec.toolCalls) {
						if (
							tc &&
							typeof tc === "object" &&
							typeof (tc as Record<string, unknown>).name === "string"
						) {
							entryTools.add(String((tc as Record<string, unknown>).name).toLowerCase());
						}
					}
				}
			}
		} catch {}
		if (compiled.toolNames.some((t) => !entryTools.has(t.toLowerCase())))
			return { ok: false, focusIdx: -1 };
		if (compiled.excludedToolNames.some((t) => entryTools.has(t.toLowerCase())))
			return { ok: false, focusIdx: -1 };
	}
	return { ok: true, focusIdx };
}

export function executeTranscriptSearchSync(
	tx: SqliteReadSyncTx,
	params: TranscriptSearchParams,
	deps: {
		readonly snippetTokens: number;
		readonly resolveAncestry: (
			tx: SqliteReadSyncTx,
			conversationId: number,
			upper: number,
		) => unknown;
		readonly checkFts5Available: (tx: SqliteReadSyncTx) => void;
	},
): TranscriptSearchResult {
	const limit = params.limit ?? MAX_SEARCH_RESULTS;
	const scope: TranscriptSearchScope = params.scope ?? "ancestry";
	const scanBudgetMs = params.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS;
	if (
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_SEARCH_RESULTS ||
		(params.conversationId !== undefined &&
			(!Number.isSafeInteger(params.conversationId) || params.conversationId < 1)) ||
		(params.before !== undefined && (!Number.isSafeInteger(params.before) || params.before < 1))
	) {
		throw new StoreError({
			code: "invalid_search_params",
			message: "Invalid transcript search parameters",
		});
	}
	const compiled = compileTranscriptFtsQuery(params.query);
	if (!compiled.hasFilters || params.before === 1)
		return { hits: [], hasMore: false, escapedQuery: compiled.escapedQuery };
	deps.checkFts5Available(tx);
	const upper = params.before === undefined ? Number.MAX_SAFE_INTEGER : params.before - 1;
	let targetConvId: number | undefined;
	if (scope !== "all") {
		targetConvId =
			params.conversationId ??
			tx.get<{ readonly active_conversation_id: number }>(
				"SELECT active_conversation_id FROM thread_meta WHERE singleton = 1",
			)?.active_conversation_id;
		if (targetConvId === undefined)
			throw new StoreError({
				code: "missing_thread_meta",
				message: "thread_meta singleton row is missing",
			});
		if (scope === "ancestry") deps.resolveAncestry(tx, targetConvId, upper);
		else if (!tx.get("SELECT id FROM thread_conversations WHERE id = ?", targetConvId)) {
			throw new StoreError({
				code: "missing_conversation",
				message: `Missing conversation ${targetConvId}`,
			});
		}
	}
	if (
		compiled.conversationIdFilter !== undefined &&
		scope === "conversation_only" &&
		compiled.conversationIdFilter !== targetConvId
	) {
		return { hits: [], hasMore: false, escapedQuery: compiled.escapedQuery };
	}
	const branchCte = `WITH RECURSIVE branch(conversation_id, through, visited) AS (
		SELECT c.id, ?, ',' || c.id || ',' FROM thread_conversations AS c WHERE c.id = ?
		UNION ALL
		SELECT parent.id, CASE WHEN child.parent_entry_id < branch.through THEN child.parent_entry_id ELSE branch.through END, branch.visited || parent.id || ','
		FROM branch JOIN thread_conversations AS child ON child.id = branch.conversation_id JOIN thread_conversations AS parent ON parent.id = child.parent_conversation_id
		WHERE child.parent_entry_id IS NOT NULL AND instr(branch.visited, ',' || parent.id || ',') = 0
	)`;
	const whereClauses: string[] = [];
	const filterBinds: (string | number)[] = [];
	if (scope === "conversation_only") {
		whereClauses.push("e.conversation_id = ?");
		filterBinds.push(targetConvId as number);
	}
	if (compiled.conversationIdFilter !== undefined) {
		whereClauses.push("e.conversation_id = ?");
		filterBinds.push(compiled.conversationIdFilter);
	}
	if (compiled.kinds.length > 0) {
		whereClauses.push(`e.kind IN (${compiled.kinds.map(() => "?").join(",")})`);
		filterBinds.push(...compiled.kinds);
	}
	if (compiled.excludedKinds.length > 0) {
		whereClauses.push(`e.kind NOT IN (${compiled.excludedKinds.map(() => "?").join(",")})`);
		filterBinds.push(...compiled.excludedKinds);
	}
	const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(" AND ")}` : "";
	const needsJsPostFilter =
		compiled.matchCase ||
		compiled.regexFilters.length > 0 ||
		compiled.toolNames.length > 0 ||
		compiled.excludedToolNames.length > 0 ||
		(compiled.ftsMatch.length === 0 && compiled.negativeLiterals.length > 0);
	const ctePrefix = scope === "ancestry" ? branchCte : "";
	const branchJoin =
		scope === "ancestry"
			? "JOIN branch ON e.conversation_id = branch.conversation_id AND e.id <= branch.through"
			: "";
	const cteBinds: (string | number)[] = scope === "ancestry" ? [upper, targetConvId as number] : [];

	if (compiled.ftsMatch.length > 0 && !needsJsPostFilter) {
		const rows = tx.all<TranscriptSearchHit>(
			`${ctePrefix} SELECT e.id AS entryId, e.conversation_id AS conversationId, e.kind AS kind, snippet(thread_fts, 0, '', '', ' … ', ${deps.snippetTokens}) AS snippet, bm25(thread_fts) AS rank
			FROM thread_fts JOIN thread_entries AS e ON e.id = thread_fts.rowid ${branchJoin}
			WHERE thread_fts MATCH ? AND thread_fts.rowid <= ? ${extraWhere} ORDER BY bm25(thread_fts) ASC, thread_fts.rowid DESC LIMIT ?`,
			...cteBinds,
			compiled.ftsMatch,
			upper,
			...filterBinds,
			limit + 1,
		);
		return {
			hits: rows.slice(0, limit),
			hasMore: rows.length > limit,
			escapedQuery: compiled.escapedQuery,
		};
	}

	const startedAt = performance.now();
	const accepted: TranscriptSearchHit[] = [];
	const useFts = compiled.ftsMatch.length > 0;
	let cursorUpper = upper;
	for (
		let scanned = 0, offset = 0;
		scanned < MAX_POST_FILTER_SCAN_ROWS && performance.now() - startedAt < scanBudgetMs;
	) {
		const batch = useFts
			? tx.all<PostFilterCandidateRow>(
					`${ctePrefix} SELECT e.id AS entryId, e.conversation_id AS conversationId, e.kind AS kind, snippet(thread_fts, 0, '', '', ' … ', ${deps.snippetTokens}) AS snippet, bm25(thread_fts) AS rank, e.search_text, e.payload_json
					FROM thread_fts JOIN thread_entries AS e ON e.id = thread_fts.rowid ${branchJoin}
					WHERE thread_fts MATCH ? AND thread_fts.rowid <= ? ${extraWhere} ORDER BY bm25(thread_fts) ASC, thread_fts.rowid DESC LIMIT ? OFFSET ?`,
					...cteBinds,
					compiled.ftsMatch,
					upper,
					...filterBinds,
					POST_FILTER_BATCH_SIZE,
					offset,
				)
			: tx.all<PostFilterCandidateRow>(
					`${ctePrefix} SELECT e.id AS entryId, e.conversation_id AS conversationId, e.kind AS kind, '' AS snippet, 0 AS rank, e.search_text, e.payload_json
					FROM thread_entries AS e ${branchJoin} WHERE e.id <= ? ${extraWhere} ORDER BY e.id DESC LIMIT ?`,
					...cteBinds,
					cursorUpper,
					...filterBinds,
					POST_FILTER_BATCH_SIZE,
				);
		scanned += batch.length;
		offset += batch.length;
		for (const row of batch) {
			if (performance.now() - startedAt >= scanBudgetMs) break;
			const checked = matchesPostFilters(row, compiled);
			if (!checked.ok) continue;
			accepted.push({
				entryId: row.entryId,
				conversationId: row.conversationId,
				kind: row.kind,
				rank: row.rank,
				snippet:
					row.snippet || buildExcerptSnippet(row.search_text, checked.focusIdx, deps.snippetTokens),
			});
			if (accepted.length > limit) break;
		}
		if (accepted.length > limit || batch.length < POST_FILTER_BATCH_SIZE) break;
		if (!useFts) {
			const lastId = batch.at(-1)?.entryId;
			if (lastId === undefined || lastId <= 1) break;
			cursorUpper = lastId - 1;
		}
	}
	return {
		hits: accepted.slice(0, limit),
		hasMore: accepted.length > limit,
		escapedQuery: compiled.escapedQuery,
	};
}
