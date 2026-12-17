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
					const snapshot = yield* journal
						.read((tx) => {
							const activeTask = tx.get<{
								readonly kind: string;
								readonly owner_task_id: number | null;
							}>("SELECT kind, owner_task_id FROM thread_tasks WHERE id = ?", ctx.taskId);
							const rows = tx.all<{
								readonly id: number;
								readonly kind: string;
								readonly by_task_id: number | null;
								readonly payload_json: string;
								readonly search_text: string | null;
								readonly created_ms: number;
							}>(
								"SELECT id, kind, by_task_id, payload_json, search_text, created_ms FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC",
								ctx.conversationId,
							);
							return { activeTask, rows };
						})
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));

					const activeTaskIds = new Set<number>();
					if (snapshot.activeTask) {
						activeTaskIds.add(ctx.taskId);
						if (snapshot.activeTask.owner_task_id !== null) {
							activeTaskIds.add(snapshot.activeTask.owner_task_id);
						}
					}

					let activePromptEntryId: number | undefined;
					if (snapshot.activeTask) {
						let maxEarlierAssistantId = 0;
						let maxUserId = 0;
						for (const row of snapshot.rows) {
							if (row.by_task_id !== null && activeTaskIds.has(row.by_task_id)) continue;
							if (row.kind === "assistant" && row.id > maxEarlierAssistantId) {
								maxEarlierAssistantId = row.id;
							}
							if (row.kind === "user" && row.id > maxUserId) {
								maxUserId = row.id;
							}
						}
						if (maxUserId > maxEarlierAssistantId) {
							activePromptEntryId = maxUserId;
						}
					}

					const searchable = snapshot.rows
						.filter((row) => {
							if (sinceMs !== undefined && row.created_ms < sinceMs) return false;
							if (untilMs !== undefined && row.created_ms >= untilMs) return false;
							if (beforeEntryId !== undefined && row.id >= beforeEntryId) return false;
							if (row.by_task_id !== null && activeTaskIds.has(row.by_task_id)) return false;
							if (activePromptEntryId !== undefined && row.id === activePromptEntryId) {
								return false;
							}
							if (!query && row.kind === "system") return false;
							return !isHistoryMetaToolEntry(row.kind, row.payload_json);
						})
						.map((row) => ({
							id: row.id,
							writtenMs: row.created_ms,
							kind: row.kind,
							text: extractLosslessEntryText(row.payload_json, row.search_text),
						}));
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
