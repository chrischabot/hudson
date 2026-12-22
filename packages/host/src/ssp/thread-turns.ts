import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SspParams, SspResult } from "@hudson/protocol/ssp";
import {
	THREAD_TURNS_DEFAULT_LIMIT,
	THREAD_TURNS_DEFAULT_PREVIEW_BYTES,
	type ThreadTurnPreviewRow,
} from "@hudson/protocol/ssp/thread-turns";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";

interface RawEntryRow {
	readonly id: number;
	readonly kind: string;
	readonly created_ms: number;
	readonly payload_json: string;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function truncateUtf8(
	text: string,
	maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
	const encoded = utf8Encoder.encode(text);
	if (encoded.byteLength <= maxBytes) return { text, truncated: false };
	const sliced = utf8Decoder.decode(encoded.subarray(0, Math.max(0, maxBytes - 1))).trimEnd();
	return { text: `${sliced}…`, truncated: true };
}

function extractEntryText(kind: string, payload: Record<string, unknown>): string {
	if (typeof payload.text === "string" && payload.text.trim().length > 0) {
		return payload.text.trim();
	}
	if (kind === "wake" && typeof payload.title === "string") {
		return payload.title.trim();
	}
	if (kind === "compaction" && typeof payload.label === "string") {
		return payload.label.trim();
	}
	if (kind === "reset" && typeof payload.reason === "string") {
		return payload.reason.trim();
	}
	if (kind === "tool_result") {
		const result = payload.result as Record<string, unknown> | undefined;
		if (typeof result?.summary === "string") return result.summary.trim();
		if (typeof result?.text === "string") return result.text.trim();
		if (typeof payload.toolName === "string") return payload.toolName;
	}
	const content = payload.content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (
				item &&
				typeof item === "object" &&
				typeof (item as { text?: unknown }).text === "string"
			) {
				parts.push(((item as { text: string }).text ?? "").trim());
			}
		}
		return parts.filter(Boolean).join("\n");
	}
	return "";
}

function hasEntryArtifacts(payload: Record<string, unknown>): boolean {
	const result = payload.result as Record<string, unknown> | undefined;
	const structured = result?.structured as Record<string, unknown> | undefined;
	if (structured?.presentation === "html_render" || structured?.presentation === "ui_render") {
		return true;
	}
	return Array.isArray(payload.attachments) && payload.attachments.length > 0;
}

function mapPreviewKind(kind: string): ThreadTurnPreviewRow["kind"] | null {
	switch (kind) {
		case "user":
		case "assistant":
		case "tool_result":
		case "notice":
		case "compaction":
		case "wake":
		case "reset":
			return kind;
		default:
			return null;
	}
}

function foldThreadTurnPreviews(
	rowsDesc: readonly RawEntryRow[],
	limitRows: number,
	maxPreviewBytes: number,
): { readonly turns: readonly ThreadTurnPreviewRow[]; readonly truncated: boolean } {
	const ordered = [...rowsDesc].reverse();
	const out: ThreadTurnPreviewRow[] = [];
	let pendingTools = 0;
	let anyTruncated = false;

	for (const row of ordered) {
		if (row.kind === "tool_call" || row.kind === "tool_result") {
			pendingTools += 1;
			continue;
		}
		const mappedKind = mapPreviewKind(row.kind);
		if (mappedKind === null) continue;
		let parsed: Record<string, unknown> = {};
		try {
			const raw = JSON.parse(row.payload_json) as unknown;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				parsed = raw as Record<string, unknown>;
			}
		} catch {}
		const rawText = extractEntryText(row.kind, parsed);
		const clipped = truncateUtf8(rawText, maxPreviewBytes);
		if (clipped.truncated) anyTruncated = true;
		const role =
			typeof parsed.role === "string"
				? parsed.role
				: mappedKind === "user" || mappedKind === "assistant"
					? mappedKind
					: undefined;
		const toolCount =
			mappedKind === "assistant"
				? pendingTools + (Array.isArray(parsed.toolCalls) ? parsed.toolCalls.length : 0)
				: 0;
		if (mappedKind === "assistant") pendingTools = 0;
		out.push({
			entryId: row.id,
			kind: mappedKind,
			...(role !== undefined ? { role } : {}),
			createdMs: row.created_ms,
			previewText: clipped.text,
			truncated: clipped.truncated,
			...(toolCount > 0 ? { toolCount } : {}),
			...(hasEntryArtifacts(parsed) ? { hasArtifacts: true } : {}),
		});
	}

	if (pendingTools > 0 && out.length > 0) {
		const last = out[out.length - 1];
		if (last && last.kind === "assistant") {
			out[out.length - 1] = {
				...last,
				toolCount: (last.toolCount ?? 0) + pendingTools,
			};
		}
	}

	const sliced = out.slice(-limitRows);
	return { turns: sliced, truncated: anyTruncated || out.length > sliced.length };
}

function readThreadTurnsSync(
	dbPath: string,
	conversationId: number,
	limitRows: number,
	maxPreviewBytes: number,
): {
	readonly turns: readonly ThreadTurnPreviewRow[];
	readonly truncated: boolean;
	readonly totalEntries: number;
	readonly hasMore: boolean;
} {
	if (!existsSync(dbPath)) {
		return { turns: [], truncated: false, totalEntries: 0, hasMore: false };
	}
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, create: false });
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 200;");
		const countRow = db
			.query<{ readonly n: number }, [number]>(
				"SELECT COUNT(*) AS n FROM thread_entries WHERE conversation_id = ?",
			)
			.get(conversationId);
		const totalEntries = countRow?.n ?? 0;
		const fetchLimit = Math.min(400, Math.max(limitRows * 4, 40));
		const rows = db
			.query<RawEntryRow, [number, number]>(
				"SELECT id, kind, created_ms, payload_json FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
			)
			.all(conversationId, fetchLimit);
		const folded = foldThreadTurnPreviews(rows, limitRows, maxPreviewBytes);
		return {
			turns: folded.turns,
			truncated: folded.truncated,
			totalEntries,
			hasMore: totalEntries > rows.length || folded.turns.length < totalEntries,
		};
	} catch {
		return { turns: [], truncated: false, totalEntries: 0, hasMore: false };
	} finally {
		db?.close();
	}
}

export const makeThreadTurnsHandlers = (deps: SspDeps): SspHandlers => {
	const threadTurns: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			const input = params as SspParams<"thread.turns">;
			const limitRows = input.limitRows ?? THREAD_TURNS_DEFAULT_LIMIT;
			const maxPreviewBytes = input.maxPreviewBytes ?? THREAD_TURNS_DEFAULT_PREVIEW_BYTES;
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{
						readonly thread_id: string;
						readonly directory_path: string;
						readonly active_conversation_id: number;
						readonly placement_state: string;
						readonly lifecycle: string;
					}>(
						"SELECT thread_id, directory_path, active_conversation_id, placement_state, lifecycle FROM threads WHERE thread_id = ?",
						input.threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row || row.lifecycle === "deleted" || row.placement_state !== "here") {
				return yield* Effect.fail(
					new HostCallError({
						code: "unknown_thread",
						message: `Thread ${input.threadId} not found`,
					}),
				);
			}
			const conversationId = input.conversationId ?? Math.max(1, row.active_conversation_id);
			const dbPath = join(row.directory_path, "thread.sqlite");
			const snapshot = readThreadTurnsSync(dbPath, conversationId, limitRows, maxPreviewBytes);
			const result: SspResult<"thread.turns"> = {
				threadId: input.threadId,
				conversationId,
				turns: snapshot.turns,
				truncated: snapshot.truncated,
				totalEntries: snapshot.totalEntries,
				hasMore: snapshot.hasMore,
			};
			return result;
		}),
	);

	return {
		"thread.turns": threadTurns,
	};
};
