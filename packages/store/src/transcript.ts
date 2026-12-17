import { SQLiteError } from "bun:sqlite";
import {
	type PackedTranscriptPage,
	packTranscriptPage,
	type TranscriptPageEntry,
	type TranscriptPageRestored,
} from "@hudson/protocol/ssp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type StorageFailure, StoreError } from "./errors.ts";
import {
	type EntryKind,
	type ThreadConversationRow,
	type ThreadEntryRow,
	ThreadJournal,
} from "./journal.ts";
import { SEARCH_TEXT_MAX_UTF8_BYTES, truncateSearchTextUtf8 } from "./schema-v1.ts";
import type { SqliteConnection, SqliteReadSyncTx } from "./sqlite.ts";
import { previewMessage, previewText } from "./transcript-preview.ts";

const SSP_DEFAULT_PAGE_ENTRIES = 50;
const SSP_MAX_PAGE_ENTRIES = 200;
const SSP_MAX_PAGE_BYTES = 256 * 1024;
const RP_MAX_PAGE_ENTRIES = 200;
const RP_MAX_PAGE_BYTES = 1024 * 1024;
const MAX_SEARCH_RESULTS = 50;
export const SEARCH_SNIPPET_TOKENS = 24;

const THREAD_FTS_CREATE_SQL = `CREATE VIRTUAL TABLE thread_fts USING fts5(
  search_text,
  content='thread_entries',
  content_rowid='id',
  tokenize='unicode61'
)`;

export type TranscriptSurface = "ssp" | "rp";
export type TranscriptViewMode = "light" | "full";
export type TranscriptSearchScope = "ancestry" | "conversation_only" | "all";

export interface ConversationSegment {
	readonly conversationId: number;
	readonly upperEntryId: number;
}

export interface TranscriptCursor {
	readonly epoch: number;
	readonly live: boolean;
	readonly head: number;
	readonly conversationId: number;
}

export interface TranscriptModelMessageItem {
	readonly role: string;
	readonly content?: unknown;
	readonly toolCallId?: string;
	readonly [key: string]: unknown;
}

export interface MaterializedTranscriptEntry extends TranscriptPageEntry {
	readonly id: number;
	readonly conversationId: number;
	readonly commitSeq: number;
	readonly kind: EntryKind;
	readonly headEntryId: number | null;
	readonly turnId: number | null;
	readonly byTaskId: number | null;
	readonly createdMs: number;
	readonly view: TranscriptViewMode;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly model?: readonly TranscriptModelMessageItem[];
}

export interface ReadWindowRequest {
	readonly conversationId: number;
	readonly before?: number;
	readonly after?: number;
	readonly maxEntryId?: number;
	readonly limit: number;
	readonly maxBytes: number;
	readonly view?: TranscriptViewMode;
	readonly previewChars?: number;
}

export interface ReadWindowResult {
	readonly items: readonly MaterializedTranscriptEntry[];
	readonly hasMore: boolean;
	readonly nextBefore: number | undefined;
	readonly oversizedEntryId: number | undefined;
	readonly visibleHeadEntryId: number | null;
	readonly restored: TranscriptPageRestored | undefined;
}

export interface ReadPageRequest {
	readonly conversationId: number;
	readonly surface?: TranscriptSurface;
	readonly view?: TranscriptViewMode;
	readonly previewChars?: number;
	readonly before?: number;
	readonly after?: number;
	readonly maxEntryId?: number;
	readonly limit?: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;
	readonly cursor?: TranscriptCursor;
}

export type ReadPageResult =
	| {
			readonly kind: "page";
			readonly page: Extract<
				PackedTranscriptPage<MaterializedTranscriptEntry>,
				{ readonly kind: "page" }
			>;
			readonly hasMore: boolean;
			readonly nextBefore: number | undefined;
			readonly oversizedEntryId: number | undefined;
			readonly cursor: TranscriptCursor;
			readonly cursorReset: boolean;
			readonly restored: TranscriptPageRestored | undefined;
	  }
	| {
			readonly kind: "too_large";
			readonly limit: "entries" | "bytes";
			readonly oversizedEntryId: number | undefined;
			readonly cursor: TranscriptCursor;
			readonly cursorReset: boolean;
			readonly restored: TranscriptPageRestored | undefined;
	  };

export interface TranscriptSearchParams {
	readonly query: string;
	readonly conversationId?: number;
	readonly scope?: TranscriptSearchScope;
	readonly before?: number;
	readonly limit?: number;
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

export interface TranscriptStoreService {
	readonly resolveAncestry: (
		conversationId: number,
		upperEntryId?: number,
	) => Effect.Effect<readonly ConversationSegment[], StoreError>;
	readonly getEntry: (
		entryId: number,
		view?: TranscriptViewMode,
	) => Effect.Effect<MaterializedTranscriptEntry | undefined, StoreError>;
	readonly readWindow: (request: ReadWindowRequest) => Effect.Effect<ReadWindowResult, StoreError>;
	readonly readPage: (request: ReadPageRequest) => Effect.Effect<ReadPageResult, StoreError>;
	readonly search: (
		params: TranscriptSearchParams,
	) => Effect.Effect<TranscriptSearchResult, StoreError>;
	readonly checkAndRepairThreadFts: () => Effect.Effect<
		{ readonly status: "ready" | "rebuilt"; readonly indexedCount: number },
		StorageFailure
	>;
}

export class TranscriptStore extends Context.Service<TranscriptStore, TranscriptStoreService>()(
	"@hudson/store/TranscriptStore",
) {}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function escapeFts5Query(rawQuery: string): string {
	const cleaned = rawQuery.replaceAll("\0", "").trim();
	if (cleaned.length === 0) return "";
	return `"${cleaned.replaceAll('"', '""')}"`;
}

function parseEntryPayload(row: ThreadEntryRow): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(row.payload_json);
		return isObjectRecord(parsed) ? parsed : { value: parsed };
	} catch {
		return { raw: row.payload_json };
	}
}

interface ExtractedModelInfo {
	readonly model?: readonly TranscriptModelMessageItem[];
	readonly hoistedField?: "model" | "messages";
}

function extractModelMessages(payload: Readonly<Record<string, unknown>>): ExtractedModelInfo {
	const field: "model" | "messages" | undefined = Array.isArray(payload.model)
		? "model"
		: Array.isArray(payload.messages)
			? "messages"
			: undefined;
	if (!field) return {};
	const raw = payload[field] as readonly unknown[];
	const messages: TranscriptModelMessageItem[] = [];
	for (const item of raw) {
		if (isObjectRecord(item) && typeof item.role === "string") {
			messages.push(item as TranscriptModelMessageItem);
		}
	}
	if (messages.length === 0) return {};
	// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): only mark a field as losslessly hoisted when every item in that exact array was hoisted, preserving both sibling fields (e.g. messages alongside model) and role-less items.
	const lossless = messages.length === raw.length;
	return lossless ? { model: messages, hoistedField: field } : { model: messages };
}

function materializeEntryRow(
	row: ThreadEntryRow,
	view: TranscriptViewMode,
	previewChars?: number,
): MaterializedTranscriptEntry {
	const fullPayload = parseEntryPayload(row);
	const { model: fullModel, hoistedField } = extractModelMessages(fullPayload);
	const model =
		view === "full"
			? fullModel
			: fullModel?.map((message) => previewMessage(message, previewChars));
	let payload: Record<string, unknown>;
	if (view === "full") {
		// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): strip only the single field that was losslessly hoisted so full-view pages never drop data or double-charge entry bytes.
		payload = Object.fromEntries(
			Object.entries(fullPayload).filter(([key]) => key !== hoistedField),
		);
	} else {
		payload = {};
		if (typeof fullPayload.v === "number") payload.v = fullPayload.v;
		if (fullPayload.display !== undefined) payload.display = fullPayload.display;
		if (row.search_text.length > 0) {
			const text =
				typeof fullPayload.text === "string" &&
				fullPayload.text.length > row.search_text.length &&
				truncateSearchTextUtf8(fullPayload.text) === row.search_text
					? fullPayload.text
					: row.search_text;
			const preview = previewText(text, previewChars);
			payload.preview = preview;
			if (preview.length < text.length) payload.previewTruncated = true;
		}
	}
	return {
		id: row.id,
		conversationId: row.conversation_id,
		commitSeq: row.commit_seq,
		kind: row.kind,
		headEntryId: row.head_entry_id,
		turnId: row.turn_id,
		byTaskId: row.by_task_id,
		createdMs: row.created_ms,
		view,
		payload,
		...(model !== undefined ? { model } : {}),
	};
}

export function resolveConversationAncestrySync(
	tx: SqliteReadSyncTx,
	conversationId: number,
	initialUpper: number = Number.MAX_SAFE_INTEGER,
): readonly ConversationSegment[] {
	if (!Number.isSafeInteger(conversationId) || conversationId < 1) {
		throw new StoreError({
			code: "invalid_conversation_id",
			message: `Invalid conversationId: ${String(conversationId)}`,
		});
	}
	const ancestry: ConversationSegment[] = [];
	const visited = new Set<number>();
	let current: number | null = conversationId;
	let upper = initialUpper;

	while (current !== null) {
		if (visited.has(current)) {
			throw new StoreError({
				code: "conversation_cycle",
				message: `Thread conversation ancestry contains a cycle at conversation ${current}`,
			});
		}
		visited.add(current);
		const row: ThreadConversationRow | undefined = tx.get<ThreadConversationRow>(
			"SELECT * FROM thread_conversations WHERE id = ?",
			current,
		);
		if (!row) {
			throw new StoreError({
				code: "missing_conversation",
				message: `Missing conversation ${current} in thread ancestry`,
			});
		}
		ancestry.push({ conversationId: row.id, upperEntryId: upper });
		// invariant(03-hudson-durable-engine-effect-v4-architecture §3): stop ancestry traversal when parent_entry_id is NULL so child conversations without an explicit branch point never expose unbounded parent history.
		if (row.parent_conversation_id === null || row.parent_entry_id === null) {
			break;
		}
		upper = Math.min(upper, row.parent_entry_id);
		current = row.parent_conversation_id;
	}

	return ancestry;
}

export function isEntryVisibleInAncestrySync(
	tx: SqliteReadSyncTx,
	ancestry: readonly ConversationSegment[],
	targetEntryId: number,
): boolean {
	if (!Number.isSafeInteger(targetEntryId) || targetEntryId < 1) return false;
	const target = tx.get<{ readonly id: number; readonly conversation_id: number }>(
		"SELECT id, conversation_id FROM thread_entries WHERE id = ?",
		targetEntryId,
	);
	if (!target) return false;
	return ancestry.some(
		(segment) =>
			segment.conversationId === target.conversation_id && target.id <= segment.upperEntryId,
	);
}

export function isEntryVisibleInConversationSync(
	tx: SqliteReadSyncTx,
	conversationId: number,
	targetEntryId: number,
	maxEntryId?: number,
): boolean {
	const ancestry = resolveConversationAncestrySync(
		tx,
		conversationId,
		maxEntryId ?? Number.MAX_SAFE_INTEGER,
	);
	return isEntryVisibleInAncestrySync(tx, ancestry, targetEntryId);
}

function readLatestRestoredHeadSync(tx: SqliteReadSyncTx): TranscriptPageRestored | undefined {
	const row = tx.get<{ readonly headEntryId: number | null }>(
		`SELECT json_extract(detail_json, '$.headEntryId') AS headEntryId
		 FROM thread_events
		 WHERE kind = 'restore'
		 ORDER BY id DESC
		 LIMIT 1`,
	);
	if (
		row &&
		typeof row.headEntryId === "number" &&
		Number.isSafeInteger(row.headEntryId) &&
		row.headEntryId >= 0
	) {
		return { headEntryId: row.headEntryId };
	}
	return undefined;
}

function resolveVisibleHeadSync(
	tx: SqliteReadSyncTx,
	ancestry: readonly ConversationSegment[],
): number | null {
	for (const segment of ancestry) {
		const row = tx.get<{ readonly head_entry_id: number | null; readonly id: number }>(
			`SELECT id, head_entry_id FROM thread_entries
			 WHERE conversation_id = ? AND id <= ?
			 ORDER BY id DESC
			 LIMIT 1`,
			segment.conversationId,
			segment.upperEntryId,
		);
		if (row) {
			return row.head_entry_id ?? row.id;
		}
	}
	return null;
}

function readWindowInTxSync(tx: SqliteReadSyncTx, request: ReadWindowRequest): ReadWindowResult {
	const { conversationId, before, after, maxEntryId, limit, maxBytes } = request;
	const view = request.view ?? "full";

	if (
		!Number.isSafeInteger(conversationId) ||
		conversationId < 1 ||
		(before !== undefined && (!Number.isSafeInteger(before) || before < 1)) ||
		(after !== undefined && (before !== undefined || !Number.isSafeInteger(after) || after < 0)) ||
		(maxEntryId !== undefined && (!Number.isSafeInteger(maxEntryId) || maxEntryId < 0)) ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > RP_MAX_PAGE_ENTRIES ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 1 ||
		maxBytes > RP_MAX_PAGE_BYTES
	) {
		throw new StoreError({
			code: "invalid_transcript_page",
			message: "Invalid transcript window parameters",
		});
	}

	const initialUpper = Math.min(
		maxEntryId ?? Number.MAX_SAFE_INTEGER,
		before === undefined ? Number.MAX_SAFE_INTEGER : before - 1,
	);
	const ancestry = resolveConversationAncestrySync(tx, conversationId, initialUpper);
	const visibleHeadEntryId = resolveVisibleHeadSync(tx, ancestry);
	const restored = readLatestRestoredHeadSync(tx);

	const orderedSegments = after === undefined ? ancestry : [...ancestry].reverse();
	const items: MaterializedTranscriptEntry[] = [];
	let usedBytes = 0;
	let hasMore = false;
	let oversizedEntryId: number | undefined;

	for (const segment of orderedSegments) {
		if (segment.upperEntryId <= (after ?? 0)) {
			continue;
		}
		const remaining = limit - items.length + 1;
		// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): measure payload byte lengths before materializing ordered qualifying entry rows so oversized pages never allocate unbounded JSON strings.
		const candidates = tx.all<{ readonly id: number; readonly bytes: number }>(
			`SELECT id, length(CAST(payload_json AS BLOB)) AS bytes
			 FROM thread_entries
			 WHERE conversation_id = ? AND id <= ? AND id > ?
			 ORDER BY id ${after === undefined ? "DESC" : "ASC"}
			 LIMIT ?`,
			segment.conversationId,
			segment.upperEntryId,
			after ?? 0,
			remaining,
		);

		if (view === "full") {
			const qualifyingIds: number[] = [];
			for (const row of candidates) {
				if (items.length + qualifyingIds.length >= limit || usedBytes + row.bytes > maxBytes) {
					hasMore = true;
					if (items.length === 0 && qualifyingIds.length === 0) {
						oversizedEntryId = row.id;
					}
					break;
				}
				qualifyingIds.push(row.id);
				usedBytes += row.bytes;
			}

			if (qualifyingIds.length > 0) {
				const materializedRows = tx.all<ThreadEntryRow>(
					`SELECT e.*
					 FROM json_each(?) AS ids
					 JOIN thread_entries AS e ON e.id = ids.value
					 ORDER BY ids.key`,
					JSON.stringify(qualifyingIds),
				);
				if (materializedRows.length !== qualifyingIds.length) {
					throw new StoreError({
						code: "missing_entry",
						message: "Qualifying transcript entry disappeared during materialization",
					});
				}
				for (const entryRow of materializedRows) {
					items.push(materializeEntryRow(entryRow, "full"));
				}
			}
		} else {
			// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): stream light-view rows one by one so at most one raw payload_json is materialized in RAM at any instant while budgeting against serialized light bytes.
			for (const candidate of candidates) {
				const entryRow = tx.get<ThreadEntryRow>(
					"SELECT * FROM thread_entries WHERE id = ?",
					candidate.id,
				);
				if (!entryRow) {
					throw new StoreError({
						code: "missing_entry",
						message: "Qualifying transcript entry disappeared during light materialization",
					});
				}
				const lightEntry = materializeEntryRow(entryRow, "light", request.previewChars);
				const lightBytes = Buffer.byteLength(JSON.stringify(lightEntry), "utf8");
				if (items.length >= limit || usedBytes + lightBytes > maxBytes) {
					hasMore = true;
					if (items.length === 0) {
						oversizedEntryId = entryRow.id;
					}
					break;
				}
				items.push(lightEntry);
				usedBytes += lightBytes;
			}
		}

		if (hasMore) break;
	}

	// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): capture nextBefore prior to reversing backward-walked items so pagination cursors always advance strictly toward older entries.
	const nextBefore = items.at(-1)?.id ?? oversizedEntryId;
	const chronologicalItems = after === undefined ? items.reverse() : items;

	return {
		items: chronologicalItems,
		hasMore,
		nextBefore,
		oversizedEntryId,
		visibleHeadEntryId,
		restored,
	};
}

function collectPendingToolCalls(
	entries: readonly MaterializedTranscriptEntry[],
	direction: "before" | "after",
): { readonly pending: Set<string>; readonly closedGroupCount: number } {
	const pending = new Set<string>();
	let closedGroupCount = 0;
	const backwards = direction === "before";
	const start = backwards ? entries.length - 1 : 0;
	const end = backwards ? -1 : entries.length;
	const step = backwards ? -1 : 1;

	for (let idx = start; idx !== end; idx += step) {
		const entry = entries[idx];
		const model = entry?.model;
		if (model) {
			const mStart = backwards ? model.length - 1 : 0;
			const mEnd = backwards ? -1 : model.length;
			for (let m = mStart; m !== mEnd; m += step) {
				const msg = model[m];
				if (!msg) continue;
				if (
					(msg.role === "toolResult" || msg.role === "tool_result") &&
					typeof msg.toolCallId === "string" &&
					msg.toolCallId.length > 0
				) {
					if (backwards) pending.add(msg.toolCallId);
					else pending.delete(msg.toolCallId);
				}
				if (msg.role === "assistant" && Array.isArray(msg.content)) {
					for (const part of msg.content) {
						if (
							isObjectRecord(part) &&
							part.type === "toolCall" &&
							typeof part.id === "string" &&
							part.id.length > 0
						) {
							if (backwards) pending.delete(part.id);
							else pending.add(part.id);
						}
					}
				}
			}
		}
		if (pending.size === 0) {
			closedGroupCount += 1;
		}
	}
	return { pending, closedGroupCount };
}

function checkFts5ModuleSync(tx: SqliteReadSyncTx): void {
	const hasFts5 = tx.get<{ readonly name: string }>(
		"SELECT name FROM pragma_module_list WHERE name = 'fts5'",
	);
	if (!hasFts5) {
		throw new StoreError({
			code: "fts5_unavailable",
			message: "SQLite build does not have the FTS5 module enabled",
		});
	}
}

function checkFts5AvailableSync(tx: SqliteReadSyncTx): void {
	checkFts5ModuleSync(tx);
	const hasTable = tx.get<{ readonly name: string }>(
		"SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name = 'thread_fts'",
	);
	if (!hasTable) {
		throw new StoreError({
			code: "fts_missing",
			message: "Thread FTS5 index table thread_fts is missing",
		});
	}
}

function isExpectedThreadFtsDdl(sql: string | null | undefined): boolean {
	if (!sql) return false;
	const normalized = sql.replace(/\s+/gu, " ").trim().toLowerCase();
	return (
		normalized.startsWith("create virtual table thread_fts using fts5(") &&
		normalized.includes("search_text") &&
		normalized.includes("content='thread_entries'") &&
		normalized.includes("content_rowid='id'") &&
		normalized.includes("unicode61")
	);
}

export function makeTranscriptStore(connection: SqliteConnection): TranscriptStoreService {
	const resolveAncestry: TranscriptStoreService["resolveAncestry"] = (
		conversationId,
		upperEntryId,
	) =>
		connection.readQueryOnly((tx) =>
			resolveConversationAncestrySync(tx, conversationId, upperEntryId),
		);

	const getEntry: TranscriptStoreService["getEntry"] = (entryId, view = "full") =>
		connection.readQueryOnly((tx) => {
			if (!Number.isSafeInteger(entryId) || entryId < 1) {
				throw new StoreError({
					code: "invalid_entry_id",
					message: `Invalid entryId: ${String(entryId)}`,
				});
			}
			const row = tx.get<ThreadEntryRow>("SELECT * FROM thread_entries WHERE id = ?", entryId);
			return row ? materializeEntryRow(row, view) : undefined;
		});

	const readWindow: TranscriptStoreService["readWindow"] = (request) =>
		connection.readQueryOnly((tx) => readWindowInTxSync(tx, request));

	const readPage: TranscriptStoreService["readPage"] = (request) =>
		connection.readQueryOnly((tx) => {
			const surface: TranscriptSurface = request.surface ?? "ssp";
			const view: TranscriptViewMode = request.view ?? "full";
			const surfaceMaxEntries = surface === "rp" ? RP_MAX_PAGE_ENTRIES : SSP_MAX_PAGE_ENTRIES;
			const surfaceMaxBytes = surface === "rp" ? RP_MAX_PAGE_BYTES : SSP_MAX_PAGE_BYTES;
			const maxEntries = request.maxEntries ?? surfaceMaxEntries;
			const maxBytes = request.maxBytes ?? surfaceMaxBytes;
			const limit = request.limit ?? SSP_DEFAULT_PAGE_ENTRIES;

			if (
				!Number.isSafeInteger(maxEntries) ||
				maxEntries < 1 ||
				maxEntries > surfaceMaxEntries ||
				!Number.isSafeInteger(maxBytes) ||
				maxBytes < 1 ||
				maxBytes > surfaceMaxBytes ||
				!Number.isSafeInteger(limit) ||
				limit < 1 ||
				limit > maxEntries
			) {
				throw new StoreError({
					code: "invalid_transcript_page",
					message: `Invalid ${surface} transcript page bounds (limit=${limit}, maxEntries=${maxEntries}, maxBytes=${maxBytes})`,
				});
			}

			const meta = tx.get<{
				readonly placement_epoch: number;
				readonly active_conversation_id: number;
				readonly placement_state: string;
			}>(
				"SELECT placement_epoch, active_conversation_id, placement_state FROM thread_meta WHERE singleton = 1",
			);
			if (!meta) {
				throw new StoreError({
					code: "missing_thread_meta",
					message: "thread_meta singleton row is missing",
				});
			}

			// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): derive cursor.head from the conversation's full visible head independent of pagination bounds (before/after).
			const fullAncestry = resolveConversationAncestrySync(tx, request.conversationId);
			const conversationHead = resolveVisibleHeadSync(tx, fullAncestry) ?? 0;

			let direction: "before" | "after" = request.after !== undefined ? "after" : "before";
			let effectiveBefore = request.before;
			let effectiveAfter = request.after;
			let cursorReset = false;

			const restored = readLatestRestoredHeadSync(tx);
			if (request.cursor) {
				const epochChanged = request.cursor.epoch !== meta.placement_epoch;
				const foreignConversation = request.cursor.conversationId !== request.conversationId;
				const cursorHeadInvalidated =
					restored !== undefined &&
					request.cursor.head > 0 &&
					!isEntryVisibleInAncestrySync(tx, fullAncestry, request.cursor.head);
				if (epochChanged || foreignConversation || cursorHeadInvalidated) {
					cursorReset = true;
					direction = "before";
					effectiveBefore = undefined;
					effectiveAfter = undefined;
				}
			}

			const cursor: TranscriptCursor = {
				epoch: meta.placement_epoch,
				live: meta.placement_state === "active",
				head: conversationHead,
				conversationId: request.conversationId,
			};
			const collected: MaterializedTranscriptEntry[] = [];
			const tooLarge = (limitKind: "entries" | "bytes", entryId: number | undefined) => ({
				kind: "too_large" as const,
				limit: limitKind,
				oversizedEntryId:
					entryId ?? (direction === "before" ? collected.at(-1)?.id : collected[0]?.id),
				cursor,
				cursorReset,
				restored,
			});
			let hasMore = false;
			let nextBefore: number | undefined;
			let oversizedEntryId: number | undefined;
			let batchBefore = effectiveBefore;
			let batchAfter = effectiveAfter;
			const effectiveMaxEntryId = cursorReset ? undefined : request.maxEntryId;

			// invariant(01-effect-v4-core-layers-protocol-store §TranscriptLive): fetch across batches until pending tool call/result groups close or the surface maxEntries/maxBytes ceiling is reached.
			for (let batch = 0; batch < 16; batch++) {
				const remainingSlots = maxEntries - collected.length;
				if (remainingSlots <= 0) {
					hasMore = true;
					break;
				}
				const batchLimit = Math.min(remainingSlots, Math.max(limit, 32));
				const window = readWindowInTxSync(tx, {
					conversationId: request.conversationId,
					limit: batchLimit,
					maxBytes,
					view,
					...(request.previewChars !== undefined ? { previewChars: request.previewChars } : {}),
					...(batchBefore !== undefined ? { before: batchBefore } : {}),
					...(batchAfter !== undefined ? { after: batchAfter } : {}),
					...(effectiveMaxEntryId !== undefined ? { maxEntryId: effectiveMaxEntryId } : {}),
				});

				hasMore = window.hasMore;
				if (window.oversizedEntryId !== undefined) {
					oversizedEntryId = window.oversizedEntryId;
				}
				if (window.items.length === 0) {
					if (batch === 0) nextBefore = window.nextBefore;
					break;
				}

				if (direction === "before") {
					collected.unshift(...window.items);
					nextBefore = window.nextBefore;
					batchBefore = window.items[0]?.id;
				} else {
					collected.push(...window.items);
					nextBefore = collected[0]?.id;
					batchAfter = window.items.at(-1)?.id;
				}

				const { pending, closedGroupCount } = collectPendingToolCalls(collected, direction);
				if (!hasMore || collected.length >= maxEntries) {
					if (pending.size > 0 && closedGroupCount === 0 && hasMore) {
						return tooLarge("entries", oversizedEntryId);
					}
					break;
				}
				if (pending.size === 0 && collected.length >= limit) {
					break;
				}
			}

			if (collected.length === 0 && oversizedEntryId !== undefined) {
				return tooLarge("bytes", oversizedEntryId);
			}

			const packed = packTranscriptPage(collected, {
				direction,
				limit,
				maxEntries,
				maxBytes,
				hasMore,
				...(restored !== undefined ? { restored } : {}),
			});

			if (packed.kind === "too_large") {
				return tooLarge(packed.limit, oversizedEntryId);
			}
			if (packed.value.entries.length === 0 && collected.length > 0) {
				return tooLarge("entries", oversizedEntryId);
			}

			return {
				kind: "page" as const,
				page: packed,
				hasMore: packed.value.more,
				nextBefore: packed.value.before ?? nextBefore,
				oversizedEntryId,
				cursor,
				cursorReset,
				restored,
			};
		});

	const search: TranscriptStoreService["search"] = (params) =>
		connection.readQueryOnly((tx) => {
			const limit = params.limit ?? MAX_SEARCH_RESULTS;
			const scope: TranscriptSearchScope = params.scope ?? "ancestry";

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

			const escapedQuery = escapeFts5Query(params.query);
			if (escapedQuery.length === 0 || params.before === 1) {
				return { hits: [], hasMore: false, escapedQuery };
			}

			checkFts5AvailableSync(tx);
			const upper = params.before === undefined ? Number.MAX_SAFE_INTEGER : params.before - 1;

			let targetConvId: number | undefined;
			if (scope !== "all") {
				targetConvId =
					params.conversationId ??
					tx.get<{ readonly active_conversation_id: number }>(
						"SELECT active_conversation_id FROM thread_meta WHERE singleton = 1",
					)?.active_conversation_id;
				if (targetConvId === undefined) {
					throw new StoreError({
						code: "missing_thread_meta",
						message: "thread_meta singleton row is missing",
					});
				}
				if (scope === "ancestry") {
					resolveConversationAncestrySync(tx, targetConvId, upper);
				} else if (!tx.get("SELECT id FROM thread_conversations WHERE id = ?", targetConvId)) {
					throw new StoreError({
						code: "missing_conversation",
						message: `Missing conversation ${targetConvId}`,
					});
				}
			}
			const branchCte = `WITH RECURSIVE branch(conversation_id, through, visited) AS (
					SELECT c.id, ?, ',' || c.id || ','
					FROM thread_conversations AS c
					WHERE c.id = ?
					UNION ALL
					SELECT
						parent.id,
						CASE
							WHEN child.parent_entry_id < branch.through
							THEN child.parent_entry_id
							ELSE branch.through
						END,
						branch.visited || parent.id || ','
					FROM branch
					JOIN thread_conversations AS child ON child.id = branch.conversation_id
					JOIN thread_conversations AS parent ON parent.id = child.parent_conversation_id
					WHERE child.parent_entry_id IS NOT NULL
					  AND instr(branch.visited, ',' || parent.id || ',') = 0
				)`;
			const rows = tx.all<TranscriptSearchHit>(
				`${scope === "ancestry" ? branchCte : ""}
				SELECT
					e.id AS entryId,
					e.conversation_id AS conversationId,
					e.kind AS kind,
					snippet(thread_fts, 0, '', '', ' … ', ${SEARCH_SNIPPET_TOKENS}) AS snippet,
					bm25(thread_fts) AS rank
				FROM thread_fts
				JOIN thread_entries AS e ON e.id = thread_fts.rowid
				${scope === "ancestry" ? "JOIN branch ON e.conversation_id = branch.conversation_id AND e.id <= branch.through" : ""}
				WHERE thread_fts MATCH ? AND thread_fts.rowid <= ?
				${scope === "conversation_only" ? "AND e.conversation_id = ?" : ""}
				ORDER BY thread_fts.rowid DESC
				LIMIT ?`,
				...(scope === "ancestry" ? [upper, targetConvId as number] : []),
				escapedQuery,
				upper,
				...(scope === "conversation_only" ? [targetConvId as number] : []),
				limit + 1,
			);

			return {
				hits: rows.slice(0, limit),
				hasMore: rows.length > limit,
				escapedQuery,
			};
		});

	const checkAndRepairThreadFts: TranscriptStoreService["checkAndRepairThreadFts"] = () =>
		connection.writeImmediate((tx) => {
			checkFts5ModuleSync(tx);
			const ftsObj = tx.get<{ readonly type: string; readonly sql: string | null }>(
				"SELECT type, sql FROM main.sqlite_schema WHERE name = 'thread_fts'",
			);
			if (ftsObj && ftsObj.type !== "table") {
				throw new StoreError({
					code: "fts_table_conflict",
					message: `thread_fts is occupied by non-table schema object (${ftsObj.type})`,
				});
			}
			const entryCount =
				tx.get<{ readonly n: number }>("SELECT count(*) AS n FROM thread_entries")?.n ?? 0;
			let needsRecreate =
				!isExpectedThreadFtsDdl(ftsObj?.sql) ||
				!tx.get(
					"SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name = 'thread_fts_docsize'",
				);
			let needsRebuild = needsRecreate;
			if (!needsRecreate) {
				try {
					const docCount = tx.get<{ readonly n: number }>(
						"SELECT count(*) AS n FROM thread_fts_docsize",
					)?.n;
					if (docCount !== entryCount) {
						needsRebuild = true;
					} else {
						tx.run("INSERT INTO thread_fts(thread_fts, rank) VALUES ('integrity-check', 1)");
					}
				} catch (error) {
					if (
						!(error instanceof SQLiteError) ||
						!["SQLITE_CORRUPT_VTAB", "SQLITE_CORRUPT", "SQLITE_ERROR"].includes(error.code ?? "")
					) {
						throw error;
					}
					needsRecreate = true;
					needsRebuild = true;
				}
			}
			if (!needsRebuild) return { status: "ready" as const, indexedCount: entryCount };
			if (needsRecreate) {
				tx.exec("DROP TABLE IF EXISTS thread_fts");
				tx.exec(THREAD_FTS_CREATE_SQL);
			}
			// invariant(03-hudson-durable-engine-effect-v4-architecture §CR4 B1): rebuild applies the same 8,192-byte tool output truncation as append, batch and copy.
			const oversized = tx.all<{ readonly id: number; readonly search_text: string }>(
				`SELECT id, search_text FROM thread_entries
				 WHERE kind = 'tool_result' AND length(CAST(search_text AS BLOB)) > ?`,
				SEARCH_TEXT_MAX_UTF8_BYTES,
			);
			for (const row of oversized) {
				tx.run(
					"UPDATE thread_entries SET search_text = ? WHERE id = ?",
					truncateSearchTextUtf8(row.search_text, SEARCH_TEXT_MAX_UTF8_BYTES),
					row.id,
				);
			}
			tx.run("INSERT INTO thread_fts(thread_fts) VALUES ('rebuild')");
			tx.run("INSERT INTO thread_fts(thread_fts, rank) VALUES ('integrity-check', 1)");
			return { status: "rebuilt" as const, indexedCount: entryCount };
		});

	return {
		resolveAncestry,
		getEntry,
		readWindow,
		readPage,
		search,
		checkAndRepairThreadFts,
	};
}

export const TranscriptStoreLive: Layer.Layer<TranscriptStore, never, ThreadJournal> = Layer.effect(
	TranscriptStore,
	Effect.gen(function* () {
		const journal = yield* ThreadJournal;
		return makeTranscriptStore(journal.connection);
	}),
);
