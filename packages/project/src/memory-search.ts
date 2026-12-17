import { derivedKey } from "@hudson/protocol/crypto";
import type { DecisionRequest, DecisionResult } from "@hudson/shared/decisions";
import { scoreAnswer } from "@hudson/shared/decisions";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { readableMemoryAudience } from "./executive-memory.ts";
import {
	type CanonicalMemoryCategory,
	canAccessPrivateMemory,
	type MemoryEntryRecord,
	recordMemoryDelivery,
} from "./memory.ts";
import { RefusalSignal } from "./refusals.ts";
import { type ProjectStorageError, runSyncSavepointOutcome } from "./storage.ts";

export interface MemoryReadArgs {
	readonly scope: string;
	readonly mode: "get" | "list" | "search" | "explain";
	readonly seat: string;
	readonly requestId: string;
	readonly entryId?: string;
	readonly query?: string;
	readonly category?: CanonicalMemoryCategory;
	readonly offset?: number;
	readonly limit?: number;
	readonly includeRetired?: boolean;
	readonly nowMs: number;
}

interface MemorySearchHit {
	readonly entryId: string;
	readonly scope: string;
	readonly category: CanonicalMemoryCategory;
	readonly subject: string;
	readonly text: string;
	readonly privacy: "normal" | "owner_private";
	readonly revision: number;
	readonly score: number;
	readonly matchTier: "strict_and" | "relaxed_or" | "trigram_fallback";
}

interface MemorySearchResult {
	readonly hits: readonly MemorySearchHit[];
	readonly totalMatched: number;
	readonly reranked: boolean;
	readonly fallbackUsed: boolean;
}

type UtilityRerankDecide = (
	request: DecisionRequest,
) => Effect.Effect<DecisionResult, { readonly _tag: string; readonly message: string }>;

export function computeOverfetchLimit(offset: number, limit: number): number {
	return Math.min(200, 3 * (Math.max(0, offset) + Math.max(1, limit)) + 20);
}

function tokenizeQuery(query: string): readonly string[] {
	return query
		.trim()
		.split(/\s+/u)
		.map((t) => t.replace(/[^a-zA-Z0-9_-]/gu, ""))
		.filter((t) => t.length > 0);
}

function escapeFtsTerm(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}

export interface UtilityAbortError {
	readonly _tag: string;
	readonly message: string;
}

function isAbortLikeError(err: { readonly _tag: string }): boolean {
	const tag = err._tag.toLowerCase();
	return tag.includes("abort") || tag.includes("cancel") || tag.includes("interrupt");
}

function escapeSqlLikePattern(raw: string): string {
	return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function searchScopeMemory(
	conn: SqliteConnection,
	args: {
		readonly scope: string;
		readonly query: string;
		readonly seat: string;
		readonly requestId: string;
		readonly offset?: number;
		readonly limit?: number;
		readonly includeRetired?: boolean;
		readonly nowMs: number;
		readonly utilityDecide?: UtilityRerankDecide;
		readonly recordReceipts?: boolean;
	},
): Effect.Effect<MemorySearchResult, ProjectStorageError | RefusalSignal | UtilityAbortError> {
	return Effect.gen(function* () {
		const includePrivate = canAccessPrivateMemory(args.seat);
		const offset = Math.max(0, args.offset ?? 0);
		const limit = Math.max(1, Math.min(100, args.limit ?? 20));
		const overfetch = computeOverfetchLimit(offset, limit);
		const tokens = tokenizeQuery(args.query);

		const lexicalOutcome = yield* conn.readQueryOnly((tx) => {
			const scopeMeta = tx.get<{ readonly revoked: number }>(
				"SELECT revoked FROM mem_scope_meta WHERE scope = ?",
				args.scope,
			);
			if (scopeMeta?.revoked === 1) {
				return { ok: false as const, refusal: new RefusalSignal("scope_unavailable") };
			}
			const statusClause =
				args.includeRetired === true ? "e.status IN ('active', 'retired')" : "e.status = 'active'";
			// invariant(AD-29/Privacy): apply SQL privacy predicates strictly before counts, snippets, ranking, or paging.
			const privacyClause = `(? = 1 OR (e.privacy = 'normal' AND COALESCE(e.legacy_category, '') <> 'personal')) AND ${readableMemoryAudience}`;

			const runFts = (
				table: "mem_entry_fts" | "mem_entry_fts_trigram",
				matchExpr: string,
				tier: "strict_and" | "relaxed_or" | "trigram_fallback",
			): MemorySearchHit[] => {
				const rows = tx.all<MemoryEntryRecord & { readonly rank_score: number }>(
					`SELECT e.*, (SELECT total((instr(lower(e.subject),value)>0)*2+(instr(lower(e.text),value)>0)) FROM json_each(?)) AS rank_score
						 FROM ${table} f
						 JOIN mem_entry e ON e.id = f.entry_id
						 WHERE ${table} MATCH ?
							AND e.scope = ?
							AND ${statusClause}
							AND ${privacyClause}
						 ORDER BY rank_score DESC, e.pinned DESC, e.updated_at DESC, e.id ASC
						 LIMIT ?`,
					JSON.stringify(tokens.map((t) => t.toLowerCase())),
					matchExpr,
					args.scope,
					includePrivate ? 1 : 0,
					args.seat,
					args.seat,
					overfetch,
				);
				return rows.map((r) => ({
					entryId: r.id,
					scope: r.scope,
					category: r.category,
					subject: r.subject,
					text: r.text,
					privacy: r.privacy,
					revision: r.revision,
					score: Number.isFinite(r.rank_score) ? r.rank_score : 0,
					matchTier: tier,
				}));
			};

			let candidates: MemorySearchHit[] = [];
			if (tokens.length > 0) {
				const strictExpr = tokens.map(escapeFtsTerm).join(" AND ");
				candidates = runFts("mem_entry_fts", strictExpr, "strict_and");
				if (candidates.length === 0 && tokens.length > 1) {
					const relaxedExpr = tokens.map(escapeFtsTerm).join(" OR ");
					candidates = runFts("mem_entry_fts", relaxedExpr, "relaxed_or");
				}
			}
			if (candidates.length === 0 && args.query.trim().length >= 3) {
				const trigramExpr = escapeFtsTerm(args.query.trim());
				candidates = runFts("mem_entry_fts_trigram", trigramExpr, "trigram_fallback");
			}
			if (candidates.length === 0 && args.query.trim().length > 0) {
				const likePattern = `%${escapeSqlLikePattern(args.query.trim().toLowerCase())}%`;
				const rows = tx.all<MemoryEntryRecord>(
					`SELECT e.* FROM mem_entry e
						 WHERE e.scope = ?
							AND ${statusClause}
							AND ${privacyClause}
							AND (LOWER(e.subject) LIKE ? ESCAPE '\\' OR LOWER(e.text) LIKE ? ESCAPE '\\')
						 ORDER BY e.pinned DESC, e.updated_at DESC, e.id ASC
						 LIMIT ?`,
					args.scope,
					includePrivate ? 1 : 0,
					args.seat,
					args.seat,
					likePattern,
					likePattern,
					overfetch,
				);
				candidates = rows.map((r) => ({
					entryId: r.id,
					scope: r.scope,
					category: r.category,
					subject: r.subject,
					text: r.text,
					privacy: r.privacy,
					revision: r.revision,
					score: 0.1,
					matchTier: "trigram_fallback" as const,
				}));
			}
			return { ok: true as const, value: candidates };
		});
		if (!lexicalOutcome.ok) {
			return yield* Effect.fail(lexicalOutcome.refusal);
		}
		const lexical = lexicalOutcome.value;

		let ordered = lexical;
		let reranked = false;
		let fallbackUsed = false;

		if (lexical.length > 5 && args.utilityDecide !== undefined) {
			const toRerank = lexical.slice(0, 40);
			const req: DecisionRequest = {
				type: "memory_search_rerank",
				purpose: "memory",
				input: JSON.stringify({
					query: args.query,
					candidates: toRerank.map((h, i) => ({
						index: i,
						subject: h.subject,
						text: h.text,
					})),
				}),
				questions: toRerank.map((h, i) => ({
					type: "score",
					name: `hit_${i}`,
					instructions: `Relevance of memory #${i} ("${h.subject}") to query "${args.query}"`,
					levels: [
						{ label: "irrelevant" },
						{ label: "tangential" },
						{ label: "relevant" },
						{ label: "direct" },
					],
				})),
			};

			const rerankOutcome = yield* args.utilityDecide(req).pipe(
				Effect.map((res) => ({ ok: true as const, res })),
				Effect.catch((err) =>
					isAbortLikeError(err) ? Effect.fail(err) : Effect.succeed({ ok: false as const }),
				),
			);
			if (rerankOutcome.ok) {
				const scored = toRerank.map((hit, idx) => {
					const ans = scoreAnswer(rerankOutcome.res, `hit_${idx}`);
					return {
						hit,
						idx,
						utilityScore: ans ? ans.score : hit.score,
					};
				});
				scored.sort((a, b) => {
					if (b.utilityScore !== a.utilityScore) return b.utilityScore - a.utilityScore;
					return a.idx - b.idx;
				});
				ordered = [
					...scored.map((s) => ({ ...s.hit, score: s.utilityScore })),
					...lexical.slice(40),
				];
				reranked = true;
			} else {
				fallbackUsed = true;
			}
		}

		const pageHits = ordered.slice(offset, offset + limit);

		if (args.recordReceipts !== false && pageHits.length > 0) {
			yield* runSyncSavepointOutcome(conn, "mem_read_receipts", (tx) => {
				for (const hit of pageHits) {
					recordMemoryDelivery(tx, args.scope, args.requestId, hit.entryId, args.seat, args.nowMs);
					if (hit.privacy === "owner_private") {
						const auditId = `ma_${derivedKey("hudson/memory/audit/v1", args.requestId, hit.entryId)}`;
						tx.run(
							`INSERT INTO mem_private_audit(id, scope, seat, action, entry_id, request_id, created_at)
							 VALUES(?, ?, ?, 'read', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
							auditId,
							args.scope,
							args.seat,
							hit.entryId,
							args.requestId,
							args.nowMs,
						);
					}
				}
			}).pipe(
				Effect.mapError((e) => e),
				Effect.asVoid,
			);
		}

		return {
			hits: pageHits,
			totalMatched: ordered.length,
			reranked,
			fallbackUsed,
		};
	});
}
