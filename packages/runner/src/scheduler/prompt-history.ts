import { formatCheckpointEnvelope } from "@hudson/agent/compaction";
import type { AgentKind } from "@hudson/agent/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { SourceSpan } from "@hudson/protocol/executive";
import type { ThreadEntryRow, ThreadReadTx } from "@hudson/store/journal";
import {
	isEntryVisibleInAncestrySync,
	resolveConversationAncestrySync,
} from "@hudson/store/transcript";
import * as Schema from "effect/Schema";
import { isRecord, parseJsonObject, resolveAgentKindFromMeta } from "./parsing.ts";
import { EpochPrefix, HardCheckpoint, PrefixTool } from "./types.ts";

export function readPromptHistory(
	tx: ThreadReadTx,
	conversationId: number,
	cutoff: number,
	currentTools: readonly (typeof PrefixTool.Type)[],
	forgetWatermark: number,
	activatedMs: number,
	requireCheckpointSources: boolean,
	agentKind: AgentKind | undefined,
) {
	const mountDigest = sha256Hex(canonicalJson(currentTools));
	const declarations = new Set(currentTools.map((tool) => canonicalJson(tool)));
	const meta = tx.getMeta();
	const ctxRow = tx.getContext(conversationId);
	const epoch = ctxRow?.prefix_epoch ?? 1;
	const ops = resolveAgentKindFromMeta(meta.kind, agentKind) === "ops";
	const audienceDigest = sha256Hex(
		canonicalJson([
			meta.thread_id,
			meta.access_json,
			meta.role,
			meta.project_id,
			meta.staff_id,
			...(ops ? ["terminal-receipt-v1"] : []),
		]),
	);
	const row = tx.get<{
		prefix_bytes: Uint8Array;
		tools_bytes: Uint8Array;
		host_id: string;
		placement_epoch: number;
		mount_digest: string;
		audience_digest: string;
		forget_watermark: number;
	}>(
		"SELECT * FROM thread_prefix_epochs WHERE conversation_id=? AND prefix_epoch=?",
		conversationId,
		epoch,
	);
	const rowTools = row
		? Schema.decodeUnknownSync(Schema.Array(PrefixTool))(
				JSON.parse(new TextDecoder().decode(row.tools_bytes)),
			)
		: [];
	const valid =
		row &&
		row.host_id === meta.host_id &&
		row.placement_epoch === meta.placement_epoch &&
		rowTools.some((tool) => tool.name === "exec") ===
			currentTools.some((tool) => tool.name === "exec") &&
		(row.mount_digest === mountDigest ||
			rowTools.every((tool) => declarations.has(canonicalJson(tool)))) &&
		row.audience_digest === audienceDigest &&
		row.forget_watermark === forgetWatermark;
	const rendered = valid
		? Schema.decodeUnknownSync(
				Schema.Struct({
					prefix: EpochPrefix,
					instructions: Schema.optionalKey(Schema.String),
					leading: Schema.Array(Schema.String),
					checkpointSources: Schema.optionalKey(Schema.Array(SourceSpan)),
					preserveOpenSubmissions: Schema.optionalKey(Schema.Boolean),
				}),
			)(JSON.parse(new TextDecoder().decode(row.prefix_bytes)))
		: undefined;
	const saved = valid
		? tx.get<{
				cut_entry_id: number;
				checkpoint_text: string;
				written_at_iso: string;
				memory_map_revision: number;
				prefix_epoch: number;
			}>(
				"SELECT * FROM thread_compaction_checkpoints WHERE conversation_id=? AND prefix_epoch=?",
				conversationId,
				epoch,
			)
		: undefined;
	const snapshot = (kind: string) =>
		tx.getDocumentAsOf(
			{ kind, scopeKind: "conversation", ownerId: conversationId, isFamily: false },
			Number.MAX_SAFE_INTEGER,
		);
	const legacyDocument = <T>(name: string, schema: Schema.Decoder<T>) => {
		if (row) return undefined;
		const doc = snapshot(name)?.baseRevision;
		if (!doc) return undefined;
		const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(doc.payload_json);
		return decoded._tag === "Some" ? decoded.value : undefined;
	};
	const legacyPrefix = legacyDocument("hudson.prompt_prefix", EpochPrefix);
	const migrateLegacy =
		legacyPrefix &&
		legacyPrefix.host_id === meta.host_id &&
		legacyPrefix.placement_epoch === meta.placement_epoch &&
		legacyPrefix.audience_digest === audienceDigest &&
		legacyPrefix.prefix_epoch === epoch &&
		sha256Hex(canonicalJson(legacyPrefix.tools)) === mountDigest &&
		!forgetWatermark;
	const legacyCheckpoint = migrateLegacy
		? legacyDocument("hudson.hard_checkpoint", HardCheckpoint)
		: undefined;
	const checkpoint = saved
		? {
				...saved,
				envelope: formatCheckpointEnvelope({
					pinnedBlock: "",
					restoredBlock: "",
					checkpointText: saved.checkpoint_text,
					writtenAtIso: saved.written_at_iso,
				}),
			}
		: legacyCheckpoint?.prefix_epoch === epoch
			? legacyCheckpoint
			: undefined;
	const discardCheckpoint =
		requireCheckpointSources && !!checkpoint && !rendered?.checkpointSources?.length;
	const prefix = discardCheckpoint
		? undefined
		: (rendered?.prefix ?? (migrateLegacy ? legacyPrefix : undefined));
	const ancestry = resolveConversationAncestrySync(tx, conversationId, cutoff);
	const visibleCheckpoint =
		!discardCheckpoint &&
		checkpoint &&
		isEntryVisibleInAncestrySync(tx, ancestry, checkpoint.cut_entry_id)
			? checkpoint
			: undefined;
	const after = visibleCheckpoint?.cut_entry_id ?? 0;
	let legacyDerived = false;
	const entries = [...ancestry].reverse().flatMap((segment) => {
		if (ops && (after || activatedMs)) {
			const previous = tx.get<{ kind: string }>(
				`SELECT kind FROM thread_entries WHERE conversation_id=? AND id<=? AND (id<=? OR (?<>0 AND created_ms<=?))
				AND ((kind='assistant' AND json_extract(payload_json,'$.opsReceiptsOnly')=1)
				OR (kind='user' AND json_extract(payload_json,'$.sender.kind')='service' AND json_extract(payload_json,'$.data.kind')='settlement'
				 AND json_extract(payload_json,'$.text') IS NOT json_object('disposition','settled','generation',json_extract(payload_json,'$.data.generation'),'missionId',json_extract(payload_json,'$.data.missionId'))))
				ORDER BY id DESC LIMIT 1`,
				segment.conversationId,
				segment.upperEntryId,
				after,
				activatedMs,
				activatedMs,
			);
			if (previous) legacyDerived = previous.kind === "user";
		}
		if (segment.upperEntryId <= after) return [];
		const rows = tx.all<ThreadEntryRow & { humanSource: number }>(
			"SELECT e.*,EXISTS(SELECT 1 FROM thread_submissions s WHERE s.placed_entry_id=e.id AND s.conversation_id=e.conversation_id AND json_extract(s.payload_json,'$.sender.humanVerified')=1) AS humanSource FROM thread_entries e WHERE e.conversation_id=? AND e.id>? AND e.id<=? AND (?=0 OR e.created_ms>?) ORDER BY e.id",
			segment.conversationId,
			after,
			segment.upperEntryId,
			activatedMs,
			activatedMs,
		);
		if (after && segment.conversationId === conversationId && rendered?.preserveOpenSubmissions) {
			const pending = tx.all<ThreadEntryRow & { humanSource: number }>(
				`SELECT e.*, COALESCE(json_extract(s.payload_json,'$.sender.humanVerified')=1,0) AS humanSource
				FROM thread_submissions s JOIN thread_entries e ON e.id=s.placed_entry_id AND e.conversation_id=s.conversation_id
				WHERE s.conversation_id=? AND s.status='placed' AND s.kind IN ('input','steer','follow_up','wake')
				AND e.kind='user' AND e.id<=? AND (?=0 OR e.created_ms>?) ORDER BY e.id`,
				conversationId,
				after,
				activatedMs,
				activatedMs,
			);
			rows.unshift(...pending);
		}
		if (!ops) return rows;
		return rows.flatMap((row) => {
			const payload = parseJsonObject(row.payload_json);
			if (
				row.kind === "user" &&
				isRecord(payload.sender) &&
				payload.sender.kind === "service" &&
				isRecord(payload.data) &&
				payload.data.kind === "settlement"
			) {
				const { missionId, generation } = payload.data;
				if (typeof missionId !== "string" || typeof generation !== "number") {
					legacyDerived = true;
					return [];
				}
				const text = canonicalJson({ missionId, generation, disposition: "settled" });
				if (payload.text !== text) legacyDerived = true;
				return [{ ...row, payload_json: canonicalJson({ text }), search_text: text }];
			}
			if (row.kind === "assistant" && payload.opsReceiptsOnly === true) legacyDerived = false;
			return legacyDerived && ["assistant", "tool_result", "compaction"].includes(row.kind)
				? []
				: [row];
		});
	});
	const foldedEntries = foldSilentTickTail(entries);
	return {
		meta,
		ctxRow,
		rendered: discardCheckpoint ? undefined : rendered,
		audienceDigest,
		nextEpoch: (row && !valid) || discardCheckpoint ? epoch + 1 : epoch,
		prefix,
		checkpoint: discardCheckpoint ? undefined : checkpoint,
		visibleCheckpoint,
		entries: foldedEntries,
		legacyDerived,
	};
}

export const MAX_STALLED_TRUNCATIONS = 3;
export const TRUNCATED_NOTE =
	"Your previous response reached the output token limit before finishing. Continue concisely from where you stopped.";

function isSilentTickEntry(row: ThreadEntryRow): boolean {
	const payload = parseJsonObject(row.payload_json);
	return payload.silentTick === true || payload.kind === "silent_tick";
}

function foldSilentTickTail<T extends ThreadEntryRow>(entries: readonly T[]): T[] {
	let firstTailTick = entries.length;
	while (firstTailTick > 0) {
		const row = entries[firstTailTick - 1];
		if (!row || !isSilentTickEntry(row)) break;
		firstTailTick--;
	}
	const tailTickCount = entries.length - firstTailTick;
	if (tailTickCount <= 1) return [...entries];
	const kept = entries.slice(0, firstTailTick);
	const latest = entries[entries.length - 1];
	if (latest) kept.push(latest);
	return kept;
}

export function countTrailingStalledTruncations(tx: ThreadReadTx, conversationId: number): number {
	const recent = tx.all<ThreadEntryRow>(
		"SELECT * FROM thread_entries WHERE conversation_id = ? AND kind IN ('user', 'assistant', 'notice') ORDER BY id DESC LIMIT 32",
		conversationId,
	);
	let count = 0;
	for (const row of recent) {
		const payload = parseJsonObject(row.payload_json);
		if (row.kind === "user") {
			if (payload.truncatedContinuation === true || payload.text === TRUNCATED_NOTE) {
				count++;
				continue;
			}
			break;
		}
		if (row.kind === "assistant" && payload.stopReason !== "length") {
			break;
		}
	}
	return count;
}

export type PromptHistoryState = ReturnType<typeof readPromptHistory>;
