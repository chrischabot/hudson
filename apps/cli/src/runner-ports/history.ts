import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { RunnerPortMount } from "./context.ts";
import {
	extractLosslessEntryText,
	isHistoryMetaToolEntry,
	rankHistoryEntries,
} from "./history-search.ts";

const MAX_CHECKPOINT_SUMMARY_BYTES = 32_768;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const MAX_SNIPPET_CHARS = 500;
const FTS_PREFILTER_MAX_CANDIDATES = 250;

const HISTORY_CONCEPT_GROUPS: readonly (readonly string[])[] = [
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

function stemHistoryToken(token: string): string {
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

const HISTORY_STEM_GROUPS = new Map<string, readonly number[]>();
for (const [idx, group] of HISTORY_CONCEPT_GROUPS.entries()) {
	for (const word of group) {
		const stem = stemHistoryToken(word);
		const prev = HISTORY_STEM_GROUPS.get(stem);
		if (prev) {
			if (!prev.includes(idx)) HISTORY_STEM_GROUPS.set(stem, [...prev, idx]);
		} else {
			HISTORY_STEM_GROUPS.set(stem, [idx]);
		}
	}
}

function buildFtsPrefilterMatch(query: string): string | undefined {
	const rawMatches = query.match(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/gu);
	if (!rawMatches || rawMatches.length === 0) return undefined;
	const terms = new Set<string>();
	for (const raw of rawMatches) {
		const lower = raw.toLowerCase();
		const joined = lower.replace(/[-_]/gu, "");
		for (const candidate of [lower, joined, ...lower.split(/[-_]+/u)]) {
			if (candidate.length === 0) continue;
			terms.add(candidate);
			const stem = stemHistoryToken(candidate);
			if (stem.length >= 2) terms.add(stem);
			for (const groupIdx of HISTORY_STEM_GROUPS.get(stem) ?? []) {
				for (const word of HISTORY_CONCEPT_GROUPS[groupIdx] ?? []) {
					terms.add(word);
				}
			}
		}
	}
	if (terms.size === 0) return undefined;
	return [...terms]
		.slice(0, 96)
		.map((t) => `"${t.replaceAll('"', '""')}"*`)
		.join(" OR ");
}

export const mountHistoryPorts: RunnerPortMount = (context) => {
	const { journal, ToolExecutionError } = context;
	const fail = (
		toolName: string,
		code: "invalid_arguments" | "failed" | "unavailable",
		message: string,
	) => new ToolExecutionError({ code, toolName, message });

	return {
		history: (toolName, args, ctx) =>
			Effect.gen(function* () {
				if (toolName === "context_checkpoint") {
					const summary = typeof args.summary === "string" ? args.summary.trim() : "";
					if (summary.length === 0) {
						return yield* fail(
							toolName,
							"invalid_arguments",
							"summary must be a non-empty string.",
						);
					}
					if (Buffer.byteLength(summary, "utf8") > MAX_CHECKPOINT_SUMMARY_BYTES) {
						return yield* fail(
							toolName,
							"invalid_arguments",
							`summary exceeds ${MAX_CHECKPOINT_SUMMARY_BYTES} bytes.`,
						);
					}
					const state = yield* journal
						.read((tx) => {
							const ctxRow = tx.getContext(ctx.conversationId);
							const epoch = ctxRow?.prefix_epoch ?? 1;
							const prefixRow = tx.get<{
								readonly environment_bytes: Uint8Array;
								readonly tools_bytes: Uint8Array;
								readonly prefix_bytes: Uint8Array;
								readonly mount_digest: string;
								readonly audience_digest: string;
								readonly forget_watermark: number;
								readonly memory_map_revision: number;
							}>(
								"SELECT environment_bytes, tools_bytes, prefix_bytes, mount_digest, audience_digest, forget_watermark, memory_map_revision FROM thread_prefix_epochs WHERE conversation_id = ? AND prefix_epoch = ?",
								ctx.conversationId,
								epoch,
							);
							const taskRow = tx.getTask(ctx.taskId);
							const turnTaskId = taskRow?.owner_task_id ?? ctx.taskId;
							const latestAssistant = tx.get<{ readonly id: number }>(
								"SELECT id FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
								ctx.conversationId,
								turnTaskId,
							);
							const cutBefore = latestAssistant?.id ?? Number.MAX_SAFE_INTEGER;
							const cutRow = tx.get<{ readonly id: number }>(
								"SELECT id FROM thread_entries WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT 1",
								ctx.conversationId,
								cutBefore,
							);
							const cutEntryId = cutRow?.id ?? 0;
							const completed = tx.all<{ name: string; calls: number }>(
								`SELECT json_extract(t.result_json, '$.toolName') AS name, COUNT(*) AS calls
								FROM thread_tasks t JOIN thread_entries e ON e.id=json_extract(t.result_json, '$.resultEntryId')
								WHERE t.owner_task_id=? AND t.conversation_id=? AND t.status='completed'
								AND e.conversation_id=t.conversation_id AND e.by_task_id=t.id AND e.kind='tool_result' AND e.id<=?
								AND json_extract(e.payload_json, '$.isError')=0 AND json_extract(e.payload_json, '$.interrupted')=0
								GROUP BY name ORDER BY MIN(e.id)`,
								turnTaskId,
								ctx.conversationId,
								cutEntryId,
							);
							return { epoch, prefixRow, cutEntryId, completed };
						})
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));

					if (!state.prefixRow || state.cutEntryId <= 0) {
						return {
							content: [{ type: "text", text: "Nothing prior to checkpoint yet." }],
							structured: { checkpointed: false, cutEntryId: 0, prefixEpoch: state.epoch },
						};
					}

					const nextEpoch = state.epoch + 1;
					const nowMs = yield* Clock.currentTimeMillis;
					const writtenAtIso = new Date(nowMs).toISOString();
					const decodedPrefix = JSON.parse(
						new TextDecoder().decode(state.prefixRow.prefix_bytes),
					) as {
						readonly prefix?: Record<string, unknown>;
						readonly instructions?: string;
						readonly leading?: readonly string[];
						readonly checkpointSources?: readonly unknown[];
					};
					const updatedPrefixBytes = new TextEncoder().encode(
						JSON.stringify({
							...decodedPrefix,
							preserveOpenSubmissions: true,
							...(decodedPrefix.prefix
								? { prefix: { ...decodedPrefix.prefix, prefix_epoch: nextEpoch } }
								: {}),
						}),
					);

					const committed = yield* journal
						.commitBatch(
							[
								{
									_tag: "SavePromptEpoch",
									conversationId: ctx.conversationId,
									previousEpoch: state.epoch,
									prefixEpoch: nextEpoch,
									environmentBytes: Uint8Array.from(state.prefixRow.environment_bytes),
									toolsBytes: Uint8Array.from(state.prefixRow.tools_bytes),
									prefixBytes: Uint8Array.from(updatedPrefixBytes),
									mountDigest: state.prefixRow.mount_digest,
									audienceDigest: state.prefixRow.audience_digest,
									forgetWatermark: state.prefixRow.forget_watermark,
									memoryRevision: state.prefixRow.memory_map_revision,
									writtenAtIso,
									checkpoint: {
										cutEntryId: state.cutEntryId,
										text: summary,
										newCut: true,
									},
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));

					if (committed._tag === "PartialPrefix") {
						return yield* fail(toolName, "failed", committed.reason.message);
					}

					const earlier = state.completed
						.filter(({ name }) => /^[a-z0-9_.-]{1,128}$/iu.test(name))
						.map(({ name, calls }) => `${name} (${calls})`);
					return {
						content: [
							{
								type: "text",
								text: [
									`Context checkpoint saved at entry #${state.cutEntryId} (epoch ${nextEpoch}).`,
									...(earlier.length
										? [`Completed earlier in this turn: ${earlier.join(", ")}.`]
										: []),
									"The active request remains in context. Continue from this receipt without repeating completed steps.",
								].join(" "),
							},
						],
						structured: {
							checkpointed: true,
							cutEntryId: state.cutEntryId,
							prefixEpoch: nextEpoch,
							writtenAtIso,
						},
					};
				}

				if (toolName === "history_search") {
					const query = typeof args.query === "string" ? args.query.trim() : "";
					const { sinceMs, untilMs, beforeEntryId } = args;
					const valid = (value: unknown, min: number): value is number =>
						typeof value === "number" && Number.isSafeInteger(value) && value >= min;
					if (
						typeof args.query !== "string" ||
						(!query &&
							sinceMs === undefined &&
							untilMs === undefined &&
							beforeEntryId === undefined) ||
						(sinceMs !== undefined && !valid(sinceMs, 0)) ||
						(untilMs !== undefined && !valid(untilMs, 0)) ||
						(beforeEntryId !== undefined && !valid(beforeEntryId, 1)) ||
						(sinceMs !== undefined && untilMs !== undefined && sinceMs >= untilMs)
					)
						return yield* fail(
							toolName,
							"invalid_arguments",
							"Supply a query, a valid [sinceMs, untilMs) range or a positive beforeEntryId.",
						);
					const limit =
						typeof args.limit === "number" && Number.isFinite(args.limit)
							? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(args.limit)))
							: DEFAULT_SEARCH_LIMIT;
					const ftsExpr = query ? buildFtsPrefilterMatch(query) : undefined;
					const snapshot = yield* journal
						.read((tx) => {
							const activeTask = tx.get<{
								readonly kind: string;
								readonly owner_task_id: number | null;
							}>("SELECT kind, owner_task_id FROM thread_tasks WHERE id = ?", ctx.taskId);
							const activeTaskIds: number[] = [];
							if (activeTask) {
								activeTaskIds.push(ctx.taskId);
								if (activeTask.owner_task_id !== null) {
									activeTaskIds.push(activeTask.owner_task_id);
								}
							}
							const taskExcludeSql =
								activeTaskIds.length > 0
									? ` AND (e.by_task_id IS NULL OR e.by_task_id NOT IN (${activeTaskIds.map(() => "?").join(",")}))`
									: "";
							let activePromptEntryId: number | undefined;
							if (activeTask) {
								const maxAssistant =
									tx.get<{ readonly id: number | null }>(
										`SELECT MAX(e.id) AS id FROM thread_entries e WHERE e.conversation_id = ? AND e.kind = 'assistant'${taskExcludeSql}`,
										ctx.conversationId,
										...activeTaskIds,
									)?.id ?? 0;
								const maxUser =
									tx.get<{ readonly id: number | null }>(
										`SELECT MAX(e.id) AS id FROM thread_entries e WHERE e.conversation_id = ? AND e.kind = 'user'${taskExcludeSql}`,
										ctx.conversationId,
										...activeTaskIds,
									)?.id ?? 0;
								if (maxUser > maxAssistant) activePromptEntryId = maxUser;
							}
							const conds: string[] = ["e.conversation_id = ?"];
							const binds: (string | number)[] = [ctx.conversationId];
							if (sinceMs !== undefined) {
								conds.push("e.created_ms >= ?");
								binds.push(sinceMs);
							}
							if (untilMs !== undefined) {
								conds.push("e.created_ms < ?");
								binds.push(untilMs);
							}
							if (beforeEntryId !== undefined) {
								conds.push("e.id < ?");
								binds.push(beforeEntryId);
							}
							if (activeTaskIds.length > 0) {
								conds.push(
									`(e.by_task_id IS NULL OR e.by_task_id NOT IN (${activeTaskIds.map(() => "?").join(",")}))`,
								);
								binds.push(...activeTaskIds);
							}
							if (activePromptEntryId !== undefined) {
								conds.push("e.id != ?");
								binds.push(activePromptEntryId);
							}
							if (!query) {
								conds.push("e.kind != 'system'");
								const collected: {
									readonly id: number;
									readonly writtenMs: number;
									readonly kind: string;
									readonly text: string;
								}[] = [];
								let cursorUpper = beforeEntryId;
								const batchSize = Math.min(200, Math.max(limit * 2 + 8, 32));
								for (;;) {
									const pageConds = [...conds];
									const pageBinds = [...binds];
									if (cursorUpper !== undefined) {
										pageConds.push("e.id < ?");
										pageBinds.push(cursorUpper);
									}
									const batch = tx.all<{
										readonly id: number;
										readonly kind: string;
										readonly payload_json: string;
										readonly search_text: string | null;
										readonly created_ms: number;
									}>(
										`SELECT e.id, e.kind, e.payload_json, e.search_text, e.created_ms FROM thread_entries e WHERE ${pageConds.join(" AND ")} ORDER BY e.id DESC LIMIT ?`,
										...pageBinds,
										batchSize,
									);
									for (const row of batch) {
										if (isHistoryMetaToolEntry(row.kind, row.payload_json)) continue;
										collected.push({
											id: row.id,
											writtenMs: row.created_ms,
											kind: row.kind,
											text: extractLosslessEntryText(row.payload_json, row.search_text),
										});
										if (collected.length > limit) break;
									}
									if (collected.length > limit || batch.length < batchSize) break;
									cursorUpper = batch.at(-1)?.id;
									if (cursorUpper === undefined) break;
								}
								return { mode: "range" as const, rows: collected };
							}
							if (ftsExpr === undefined) {
								return { mode: "fts" as const, rows: [] };
							}
							const hasFts =
								tx.get<{ readonly ok: number }>(
									"SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name='thread_fts'",
								) !== undefined;
							const candidateLimit = Math.max(FTS_PREFILTER_MAX_CANDIDATES, limit * 4);
							const rawCandidates = hasFts
								? tx.all<{
										readonly id: number;
										readonly kind: string;
										readonly payload_json: string;
										readonly search_text: string | null;
										readonly created_ms: number;
									}>(
										`SELECT e.id, e.kind, e.payload_json, e.search_text, e.created_ms
										 FROM thread_fts
										 JOIN thread_entries e ON e.id = thread_fts.rowid
										 WHERE thread_fts MATCH ? AND ${conds.join(" AND ")}
										 ORDER BY bm25(thread_fts) ASC, e.id DESC
										 LIMIT ?`,
										ftsExpr,
										...binds,
										candidateLimit,
									)
								: tx.all<{
										readonly id: number;
										readonly kind: string;
										readonly payload_json: string;
										readonly search_text: string | null;
										readonly created_ms: number;
									}>(
										`SELECT e.id, e.kind, e.payload_json, e.search_text, e.created_ms
										 FROM thread_entries e
										 WHERE ${conds.join(" AND ")}
										 ORDER BY e.id DESC
										 LIMIT ?`,
										...binds,
										candidateLimit,
									);
							const searchable = rawCandidates
								.filter((row) => !isHistoryMetaToolEntry(row.kind, row.payload_json))
								.map((row) => ({
									id: row.id,
									writtenMs: row.created_ms,
									kind: row.kind,
									text: extractLosslessEntryText(row.payload_json, row.search_text),
								}));
							return { mode: "fts" as const, rows: searchable };
						})
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));

					const searchable = snapshot.rows;
					const hits = query
						? rankHistoryEntries(searchable, query, limit, MAX_SNIPPET_CHARS)
						: searchable.slice(0, limit).map((row) => ({
								entry: row.id,
								kind: row.kind,
								writtenMs: row.writtenMs,
								snippet: row.text.slice(0, MAX_SNIPPET_CHARS),
							}));
					const nextBeforeEntryId =
						!query && searchable.length > limit ? hits.at(-1)?.entry : undefined;
					const formatted =
						hits.length > 0
							? hits
									.map(
										(h) =>
											`#${h.entry} [${h.kind}] ${new Date(h.writtenMs ?? Number.NaN).toJSON()}: ${h.snippet}`,
									)
									.join("\n")
							: "No matching history entries.";
					return {
						content: [
							{
								type: "text",
								text:
									nextBeforeEntryId === undefined
										? formatted
										: `${formatted}\nMore entries beforeEntryId=${nextBeforeEntryId}`,
							},
						],
						structured: {
							query,
							count: hits.length,
							matches: hits,
							...(!query
								? {
										hasMore: nextBeforeEntryId !== undefined,
										...(nextBeforeEntryId === undefined ? {} : { nextBeforeEntryId }),
									}
								: {}),
						},
					};
				}

				if (toolName === "history_read") {
					const entry =
						typeof args.entry === "number" && Number.isSafeInteger(args.entry) && args.entry > 0
							? args.entry
							: undefined;
					if (entry === undefined) {
						return yield* fail(toolName, "invalid_arguments", "entry must be a positive integer.");
					}
					const before =
						typeof args.before === "number" && Number.isFinite(args.before)
							? Math.max(0, Math.min(100, Math.floor(args.before)))
							: 0;
					const after =
						typeof args.after === "number" && Number.isFinite(args.after)
							? Math.max(0, Math.min(100, Math.floor(args.after)))
							: 0;
					const rows = yield* journal
						.read((tx) =>
							tx.all<{
								readonly id: number;
								readonly kind: string;
								readonly payload_json: string;
								readonly search_text: string | null;
								readonly created_ms: number;
							}>(
								"SELECT id, kind, payload_json, search_text, created_ms FROM thread_entries WHERE conversation_id = ? AND id BETWEEN ? AND ? ORDER BY id ASC",
								ctx.conversationId,
								Math.max(1, entry - before),
								entry + after,
							),
						)
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));
					const entries = rows.map((row) => ({
						entry: row.id,
						writtenMs: row.created_ms,
						kind: row.kind,
						text: extractLosslessEntryText(row.payload_json, row.search_text),
					}));
					const formatted =
						entries.length > 0
							? entries
									.map(
										(item) =>
											`#${item.entry} [${item.kind}] ${new Date(item.writtenMs).toJSON()}\n${item.text}`,
									)
									.join("\n\n")
							: `No history entry #${entry} found.`;
					return {
						content: [{ type: "text", text: formatted }],
						structured: { entry, entries },
					};
				}

				return yield* fail(toolName, "unavailable", `Unknown history tool: ${toolName}`);
			}),
	};
};
