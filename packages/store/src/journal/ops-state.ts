import type { SqlValue } from "@hudson/shared/sql";
import type { SqliteSyncTx } from "../sqlite.ts";
import {
	allocateSeqAtLeast,
	assertValidJsonString,
	type BatchMutableState,
	INTERACTION_ANSWER_RECEIPT_PREFIX,
	mintRecordId,
	refuse,
	SAME_EPOCH_PLACEMENT_TRANSITIONS,
	TERMINAL_COMMAND_STATES,
} from "./ops-common.ts";
import type {
	AppliedOpOutcome,
	CommandState,
	JournalOp,
	ThreadContextRow,
	ThreadRequestRow,
	ThreadUsageAttemptRow,
} from "./types.ts";

export function applyRecordUsageAttempt(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "RecordUsageAttempt" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "RecordUsageAttempt" }> {
	const existing = tx.get<ThreadUsageAttemptRow>(
		"SELECT * FROM thread_usage_attempts WHERE settlement_key = ?",
		op.settlementKey,
	);
	if (existing) {
		const identical =
			existing.conversation_id === op.conversationId &&
			existing.task_id === op.taskId &&
			existing.attempt === op.attempt &&
			existing.provider_id === op.providerId &&
			existing.model_id === op.modelId &&
			existing.outcome === op.outcome &&
			existing.input_tokens === op.inputTokens &&
			existing.output_tokens === op.outputTokens &&
			existing.cached_tokens === op.cachedTokens &&
			existing.reasoning_tokens === op.reasoningTokens;
		if (!identical) {
			refuse(
				"idempotency_conflict",
				`Usage settlement_key "${op.settlementKey}" already recorded with different values`,
				{ usageId: existing.id, settlementKey: op.settlementKey },
			);
		}
		state.touchedConversations.add(op.conversationId);
		return { _tag: "RecordUsageAttempt", usageId: existing.id, duplicate: true };
	}

	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	const task = tx.get<{ id: number }>("SELECT id FROM thread_tasks WHERE id = ?", op.taskId);
	if (!task) {
		refuse("missing_task", `Task ${op.taskId} does not exist`);
	}

	const usageId = mintRecordId(state);
	// invariant(03-hudson-durable-engine-effect-v4-architecture §3): preserve SQL NULL (unknown usage) strictly distinct from numeric 0 (observed zero usage).
	tx.run(
		`INSERT INTO thread_usage_attempts(
			id, conversation_id, task_id, attempt, settlement_key, provider_id, model_id, outcome,
			input_tokens, output_tokens, cached_tokens, reasoning_tokens, created_ms
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		usageId,
		op.conversationId,
		op.taskId,
		op.attempt,
		op.settlementKey,
		op.providerId,
		op.modelId,
		op.outcome,
		op.inputTokens,
		op.outputTokens,
		op.cachedTokens,
		op.reasoningTokens,
		op.createdMs ?? nowMs,
	);
	state.touchedConversations.add(op.conversationId);
	return { _tag: "RecordUsageAttempt", usageId, duplicate: false };
}

export function applyRecordCommand(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "RecordCommand" }>,
	state: BatchMutableState,
): Extract<AppliedOpOutcome, { _tag: "RecordCommand" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	const task = tx.get<{ id: number; conversation_id: number }>(
		"SELECT id, conversation_id FROM thread_tasks WHERE id = ?",
		op.taskId,
	);
	if (!task) {
		refuse("missing_task", `Task ${op.taskId} does not exist`);
	}
	if (task.conversation_id !== op.conversationId) {
		refuse(
			"invalid_lineage",
			`Command task ${op.taskId} belongs to conversation ${task.conversation_id}, not ${op.conversationId}`,
		);
	}
	const existing = tx.get<{
		cmd_id: string;
		conversation_id: number;
		task_id: number;
		host_id: string;
		state: CommandState;
		exit_code: number | null;
		ended_ms: number | null;
		out_bytes: number;
		out_sha256: string | null;
		deadline_ms: number | null;
	}>(
		`SELECT cmd_id, conversation_id, task_id, host_id, state, exit_code, ended_ms, out_bytes, out_sha256, deadline_ms
		FROM thread_commands WHERE cmd_id = ?`,
		op.cmdId,
	);
	if (existing) {
		if (
			existing.host_id !== op.hostId ||
			existing.conversation_id !== op.conversationId ||
			existing.task_id !== op.taskId
		) {
			refuse(
				"idempotency_conflict",
				`Command "${op.cmdId}" already belongs to host=${existing.host_id}/conv=${existing.conversation_id}/task=${existing.task_id}`,
				{ cmdId: op.cmdId, existingHostId: existing.host_id },
			);
		}
		if (TERMINAL_COMMAND_STATES.has(existing.state)) {
			if (op.state !== existing.state) {
				refuse(
					"stale_task_state",
					`Terminal command "${op.cmdId}" (${existing.state}) cannot transition to "${op.state}"`,
					{ cmdId: op.cmdId, actualState: existing.state },
				);
			}
			const exitConflict = op.exitCode !== undefined && op.exitCode !== existing.exit_code;
			const endedConflict = op.endedMs !== undefined && op.endedMs !== existing.ended_ms;
			const bytesConflict = op.outBytes !== undefined && op.outBytes !== existing.out_bytes;
			const shaConflict = op.outSha256 !== undefined && op.outSha256 !== existing.out_sha256;
			if (exitConflict || endedConflict || bytesConflict || shaConflict) {
				refuse(
					"stale_task_state",
					`Terminal command "${op.cmdId}" (${existing.state}) cannot mutate terminal fields`,
					{
						cmdId: op.cmdId,
						actualState: existing.state,
						exitCode: existing.exit_code,
						endedMs: existing.ended_ms,
						outBytes: existing.out_bytes,
						outSha256: existing.out_sha256,
					},
				);
			}
			state.touchedConversations.add(op.conversationId);
			return { _tag: "RecordCommand", cmdId: op.cmdId };
		}
		tx.run(
			`UPDATE thread_commands SET
				state = ?,
				exit_code = ?,
				ended_ms = ?,
				out_bytes = ?,
				out_sha256 = ?,
				deadline_ms = ?
			WHERE cmd_id = ?`,
			op.state,
			op.exitCode === undefined ? existing.exit_code : op.exitCode,
			op.endedMs === undefined ? existing.ended_ms : op.endedMs,
			op.outBytes === undefined ? existing.out_bytes : op.outBytes,
			op.outSha256 === undefined ? existing.out_sha256 : op.outSha256,
			op.deadlineMs === undefined ? existing.deadline_ms : op.deadlineMs,
			op.cmdId,
		);
	} else {
		tx.run(
			`INSERT INTO thread_commands(
				cmd_id, conversation_id, task_id, call_id, mode, background, host_id, boot_id,
				started_ms, deadline_ms, state, exit_code, ended_ms, out_bytes, out_sha256
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			op.cmdId,
			op.conversationId,
			op.taskId,
			op.callId,
			op.mode,
			op.background ? 1 : 0,
			op.hostId,
			op.bootId ?? null,
			op.startedMs,
			op.deadlineMs ?? null,
			op.state,
			op.exitCode ?? null,
			op.endedMs ?? null,
			op.outBytes ?? 0,
			op.outSha256 ?? null,
		);
	}
	state.touchedConversations.add(op.conversationId);
	return { _tag: "RecordCommand", cmdId: op.cmdId };
}

export function applyUpdateContext(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "UpdateContext" }>,
	state: BatchMutableState,
): Extract<AppliedOpOutcome, { _tag: "UpdateContext" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	const existing = tx.get<ThreadContextRow>(
		"SELECT * FROM thread_context WHERE conversation_id = ?",
		op.conversationId,
	);
	const prevPrefix = existing?.prefix_epoch ?? 1;
	const nextPrefix = op.prefixEpoch ?? prevPrefix;
	if (nextPrefix < prevPrefix) {
		refuse(
			"prefix_epoch_regression",
			`Context prefix_epoch cannot regress from ${prevPrefix} to ${nextPrefix}`,
		);
	}
	const nextCompactions =
		op.compactions !== undefined
			? op.compactions
			: (existing?.compactions ?? 0) + (op.incrementCompactions ? 1 : 0);
	const hasCompactedHeadColumn = tx
		.all<{ readonly name: string }>("PRAGMA table_info(thread_context)")
		.some((col) => col.name === "last_compacted_head_tokens");

	if (hasCompactedHeadColumn) {
		const nextCompactedHead =
			op.lastCompactedHeadTokens === undefined
				? (existing?.last_compacted_head_tokens ?? 0)
				: (op.lastCompactedHeadTokens ?? 0);
		tx.run(
			`INSERT INTO thread_context(
				conversation_id, prefix_epoch, last_request_ms, last_input_tokens, last_cached_tokens,
				est_ratio, compactions, last_compaction_ms, last_compaction_method, last_compacted_head_tokens
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET
				prefix_epoch = excluded.prefix_epoch,
				last_request_ms = excluded.last_request_ms,
				last_input_tokens = excluded.last_input_tokens,
				last_cached_tokens = excluded.last_cached_tokens,
				est_ratio = excluded.est_ratio,
				compactions = excluded.compactions,
				last_compaction_ms = excluded.last_compaction_ms,
				last_compaction_method = excluded.last_compaction_method,
				last_compacted_head_tokens = excluded.last_compacted_head_tokens`,
			op.conversationId,
			nextPrefix,
			op.lastRequestMs === undefined ? (existing?.last_request_ms ?? null) : op.lastRequestMs,
			op.lastInputTokens === undefined ? (existing?.last_input_tokens ?? null) : op.lastInputTokens,
			op.lastCachedTokens === undefined
				? (existing?.last_cached_tokens ?? null)
				: op.lastCachedTokens,
			op.estRatio === undefined ? (existing?.est_ratio ?? null) : op.estRatio,
			nextCompactions,
			op.lastCompactionMs === undefined
				? (existing?.last_compaction_ms ?? null)
				: op.lastCompactionMs,
			op.lastCompactionMethod === undefined
				? (existing?.last_compaction_method ?? null)
				: op.lastCompactionMethod,
			nextCompactedHead,
		);
	} else {
		tx.run(
			`INSERT INTO thread_context(
				conversation_id, prefix_epoch, last_request_ms, last_input_tokens, last_cached_tokens,
				est_ratio, compactions, last_compaction_ms, last_compaction_method
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET
				prefix_epoch = excluded.prefix_epoch,
				last_request_ms = excluded.last_request_ms,
				last_input_tokens = excluded.last_input_tokens,
				last_cached_tokens = excluded.last_cached_tokens,
				est_ratio = excluded.est_ratio,
				compactions = excluded.compactions,
				last_compaction_ms = excluded.last_compaction_ms,
				last_compaction_method = excluded.last_compaction_method`,
			op.conversationId,
			nextPrefix,
			op.lastRequestMs === undefined ? (existing?.last_request_ms ?? null) : op.lastRequestMs,
			op.lastInputTokens === undefined ? (existing?.last_input_tokens ?? null) : op.lastInputTokens,
			op.lastCachedTokens === undefined
				? (existing?.last_cached_tokens ?? null)
				: op.lastCachedTokens,
			op.estRatio === undefined ? (existing?.est_ratio ?? null) : op.estRatio,
			nextCompactions,
			op.lastCompactionMs === undefined
				? (existing?.last_compaction_ms ?? null)
				: op.lastCompactionMs,
			op.lastCompactionMethod === undefined
				? (existing?.last_compaction_method ?? null)
				: op.lastCompactionMethod,
		);
	}
	state.touchedConversations.add(op.conversationId);
	return { _tag: "UpdateContext", conversationId: op.conversationId, prefixEpoch: nextPrefix };
}

export function applyUpdateMeta(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "UpdateMeta" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "UpdateMeta" }> {
	if (op.activeConversationId !== undefined) {
		const conv = tx.get<{ id: number }>(
			"SELECT id FROM thread_conversations WHERE id = ?",
			op.activeConversationId,
		);
		if (!conv) {
			refuse(
				"missing_conversation",
				`Active conversation ${op.activeConversationId} does not exist`,
			);
		}
	}
	if (op.accessJson !== undefined) {
		assertValidJsonString(op.accessJson, "UpdateMeta.accessJson");
	}
	if (op.forkJson !== undefined && op.forkJson !== null) {
		assertValidJsonString(op.forkJson, "UpdateMeta.forkJson");
	}

	const sets: string[] = [];
	const values: SqlValue[] = [];
	const push = (column: string, value: SqlValue) => {
		sets.push(`${column} = ?`);
		values.push(value);
	};

	if (op.lifecycle !== undefined) push("lifecycle", op.lifecycle);
	if (op.title !== undefined) push("title", op.title);
	if (op.titleSource !== undefined) push("title_source", op.titleSource);
	if (op.activeConversationId !== undefined)
		push("active_conversation_id", op.activeConversationId);
	if (op.projectId !== undefined) push("project_id", op.projectId);
	if (op.staffId !== undefined) push("staff_id", op.staffId);
	if (op.role !== undefined) push("role", op.role);
	if (op.inferenceProfileId !== undefined) push("inference_profile_id", op.inferenceProfileId);
	if (op.compactionProfile !== undefined) push("compaction_profile", op.compactionProfile);
	if (op.workKind !== undefined) push("work_kind", op.workKind);
	if (op.accessJson !== undefined) push("access_json", op.accessJson);
	if (op.pinned !== undefined) push("pinned", op.pinned ? 1 : 0);
	if (op.pinOrderKey !== undefined) push("pin_order_key", op.pinOrderKey);
	const prevPlacementEpoch = state.placementEpoch;
	const nextPlacementEpoch = op.placementEpoch ?? prevPlacementEpoch;
	if (nextPlacementEpoch < prevPlacementEpoch) {
		refuse("invalid_op", "placementEpoch cannot decrease");
	}
	const prevPlacementState = state.placementState;
	const nextPlacementState = op.placementState ?? prevPlacementState;
	if (nextPlacementState !== prevPlacementState && nextPlacementEpoch === prevPlacementEpoch) {
		const allowedNext = SAME_EPOCH_PLACEMENT_TRANSITIONS[prevPlacementState];
		const cancelled =
			prevPlacementState === "migrating" &&
			nextPlacementState === "active" &&
			op.migrationId === null &&
			op.peerHostId === null &&
			op.cancelReservation &&
			tx.get(
				"SELECT 1 FROM thread_meta WHERE migration_id=? AND peer_host_id=?",
				op.cancelReservation.migrationId,
				op.cancelReservation.peerHostId,
			);
		if (!allowedNext.has(nextPlacementState) && !cancelled) {
			refuse(
				"invalid_op",
				`Placement transition "${prevPlacementState}" -> "${nextPlacementState}" requires a strictly higher placementEpoch`,
				{
					fromState: prevPlacementState,
					toState: nextPlacementState,
					placementEpoch: prevPlacementEpoch,
				},
			);
		}
	}
	if (op.placementEpoch !== undefined) {
		push("placement_epoch", nextPlacementEpoch);
		state.placementEpoch = nextPlacementEpoch;
	}
	if (op.placementState !== undefined) {
		push("placement_state", nextPlacementState);
		state.placementState = nextPlacementState;
	}
	if (op.migrationId !== undefined) push("migration_id", op.migrationId);
	if (op.peerHostId !== undefined) push("peer_host_id", op.peerHostId);
	if (op.archivedMs !== undefined) push("archived_ms", op.archivedMs);
	if (op.lastVisitedMs !== undefined) push("last_visited_ms", op.lastVisitedMs);
	if (op.forkJson !== undefined) push("fork_json", op.forkJson);
	push("updated_ms", op.updatedMs ?? nowMs);

	tx.run(`UPDATE thread_meta SET ${sets.join(", ")} WHERE singleton = 1`, ...values);
	state.threadWide = true;
	return {
		_tag: "UpdateMeta",
		placementEpoch: state.placementEpoch,
		placementState: state.placementState,
	};
}

export function applyRecordEvent(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "RecordEvent" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "RecordEvent" }> {
	assertValidJsonString(op.detailJson, "RecordEvent.detailJson");
	const commitSeq = allocateSeqAtLeast(state, state.currentSeq);
	const inserted = tx.get<{ readonly id: number }>(
		`INSERT INTO thread_events(
			at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json
		) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		op.atMs ?? nowMs,
		op.kind,
		op.hostId ?? state.hostId,
		state.placementEpoch,
		state.writerEpoch,
		commitSeq,
		op.detailJson,
	);
	const eventId = inserted?.id ?? 0;
	state.threadWide = true;
	return { _tag: "RecordEvent", eventId };
}

export function applyRecordRequest(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "RecordRequest" }>,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "RecordRequest" }> {
	if (op.requestId.startsWith(INTERACTION_ANSWER_RECEIPT_PREFIX)) {
		refuse(
			"invalid_op",
			`Request "${op.requestId}" uses reserved internal interaction-answer prefix`,
		);
	}
	if (op.resultJson !== undefined && op.resultJson !== null) {
		assertValidJsonString(op.resultJson, "RecordRequest.resultJson");
	}
	const existing = tx.get<ThreadRequestRow>(
		"SELECT * FROM thread_requests WHERE request_id = ?",
		op.requestId,
	);
	if (existing) {
		if (existing.digest !== op.digest) {
			refuse(
				"idempotency_conflict",
				`Request "${op.requestId}" already recorded with a different digest`,
				{ requestId: op.requestId },
			);
		}
		if (existing.state === "pending" && op.state !== "pending") {
			tx.run(
				"UPDATE thread_requests SET state = ?, result_json = ? WHERE request_id = ?",
				op.state,
				op.resultJson ?? null,
				op.requestId,
			);
			return {
				_tag: "RecordRequest",
				requestId: op.requestId,
				state: op.state,
				duplicate: false,
			};
		}
		return {
			_tag: "RecordRequest",
			requestId: existing.request_id,
			state: existing.state,
			duplicate: true,
		};
	}

	tx.run(
		`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
		VALUES (?, ?, ?, ?, ?)`,
		op.requestId,
		op.digest,
		op.state,
		op.resultJson ?? null,
		op.createdMs ?? nowMs,
	);
	return { _tag: "RecordRequest", requestId: op.requestId, state: op.state, duplicate: false };
}
