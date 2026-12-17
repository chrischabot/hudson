import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqliteSyncTx } from "../sqlite.ts";
import {
	assertValidJsonObjectString,
	assertValidJsonString,
	assertValidTaskKindAndPhase,
	type BatchMutableState,
	interactionAnswerReceiptKey,
	refuse,
	TERMINAL_TASK_STATUSES,
	textEncoder,
} from "./ops-common.ts";
import type {
	AppliedOpOutcome,
	JournalOp,
	TaskStatus,
	ThreadInteractionRow,
	ThreadTaskRow,
} from "./types.ts";

export function applyParkToolWithInteraction(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "ParkToolWithInteraction" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "ParkToolWithInteraction" }> {
	const task = tx.get<ThreadTaskRow>("SELECT * FROM thread_tasks WHERE id = ?", op.taskId);
	if (!task) {
		refuse("missing_task", `Task ${op.taskId} does not exist`);
	}
	const interactionConv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.interaction.conversationId,
	);
	if (!interactionConv) {
		refuse(
			"missing_conversation",
			`Interaction conversation ${op.interaction.conversationId} does not exist`,
		);
	}
	if (task.conversation_id !== op.interaction.conversationId) {
		refuse(
			"invalid_lineage",
			`Task ${op.taskId} belongs to conversation ${task.conversation_id}, not ${op.interaction.conversationId}`,
		);
	}
	if (TERMINAL_TASK_STATUSES.has(task.status)) {
		refuse("stale_task_state", `Cannot park terminal task ${op.taskId} (${task.status})`, {
			taskId: op.taskId,
			actualStatus: task.status,
		});
	}
	if (task.abort_requested !== 0) {
		refuse("stale_task_state", `Cannot park task ${op.taskId} because abort has been requested`, {
			taskId: op.taskId,
			actualStatus: task.status,
			abortRequested: true,
		});
	}
	const allowedStatuses: readonly TaskStatus[] =
		op.expectedTaskStatus === undefined
			? ["queued", "running", "sleeping"]
			: Array.isArray(op.expectedTaskStatus)
				? op.expectedTaskStatus
				: [op.expectedTaskStatus];
	if (!allowedStatuses.includes(task.status)) {
		refuse("stale_task_state", `Cannot park task ${op.taskId} from status "${task.status}"`, {
			taskId: op.taskId,
			actualStatus: task.status,
		});
	}
	if (op.phase !== undefined) {
		assertValidTaskKindAndPhase(task.kind, op.phase);
	}
	assertValidJsonString(
		op.interaction.payloadJson,
		"ParkToolWithInteraction.interaction.payloadJson",
	);
	if (op.checkpointJson !== undefined) {
		assertValidJsonObjectString(op.checkpointJson, "ParkToolWithInteraction.checkpointJson");
	}
	const existingInteraction = tx.get<{ id: string }>(
		"SELECT id FROM thread_interactions WHERE id = ?",
		op.interaction.id,
	);
	if (existingInteraction) {
		refuse("idempotency_conflict", `Interaction ${op.interaction.id} already exists`, {
			interactionId: op.interaction.id,
		});
	}

	// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): park task (clearing stale wake_at_ms) and create its open interaction row atomically inside one SQLite transaction.
	tx.run(
		`UPDATE thread_tasks SET
			status = 'parked',
			wake_at_ms = NULL,
			wake_key = ?,
			phase = COALESCE(?, phase),
			checkpoint_json = COALESCE(?, checkpoint_json),
			updated_ms = ?
		WHERE id = ?`,
		op.interaction.id,
		op.phase ?? null,
		op.checkpointJson ?? null,
		op.updatedMs ?? nowMs,
		op.taskId,
	);
	tx.run(
		`INSERT INTO thread_interactions(
			id, conversation_id, kind, audience, status, revision, task_id, tool_call_id, wait,
			urgency, payload_json, payload_digest, question_digest, default_value,
			created_ms, expires_ms, remind_ms, membership_event
		) VALUES (?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		op.interaction.id,
		op.interaction.conversationId,
		op.interaction.kind,
		op.interaction.audience,
		op.taskId,
		op.interaction.toolCallId,
		op.interaction.wait === false ? 0 : 1,
		op.interaction.urgency,
		op.interaction.payloadJson,
		op.interaction.payloadDigest,
		op.interaction.questionDigest,
		op.interaction.defaultValue ?? null,
		op.interaction.createdMs ?? nowMs,
		op.interaction.expiresMs ?? null,
		op.interaction.remindMs ?? null,
		op.interaction.membershipEvent ?? null,
	);
	state.touchedConversations.add(op.interaction.conversationId);
	return {
		_tag: "ParkToolWithInteraction",
		taskId: op.taskId,
		interactionId: op.interaction.id,
	};
}

export function applyAnswerInteractionCas(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "AnswerInteractionCas" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "AnswerInteractionCas" }> {
	assertValidJsonString(op.resolutionJson, "AnswerInteractionCas.resolutionJson");
	const row = tx.get<ThreadInteractionRow>(
		"SELECT * FROM thread_interactions WHERE id = ?",
		op.interactionId,
	);
	if (!row) {
		refuse("unknown_interaction", `Interaction ${op.interactionId} does not exist`);
	}
	const receiptKey = interactionAnswerReceiptKey(row.id, op.answerId);
	// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): retried CAS with the same answer_id returns the exact durably persisted receipt only if resolution and responder match; conflicting payloads fail as conflict.
	if (row.status === "answered" && row.answer_id === op.answerId) {
		const identicalAnswer =
			row.resolution_json === op.resolutionJson &&
			row.resolved_by === op.resolvedBy &&
			row.resolved_via === op.resolvedVia;
		if (!identicalAnswer) {
			refuse(
				"idempotency_conflict",
				`Interaction ${row.id} answer_id "${op.answerId}" already recorded with a different resolution or responder`,
				{
					interactionId: row.id,
					answerId: op.answerId,
					resolutionJson: row.resolution_json,
					resolvedBy: row.resolved_by,
					resolvedVia: row.resolved_via,
				},
			);
		}
		const persistedReceipt = tx.get<{ result_json: string | null }>(
			"SELECT result_json FROM thread_requests WHERE request_id = ?",
			receiptKey,
		);
		let replayedUnparkedTaskId: number | null = null;
		if (persistedReceipt?.result_json) {
			const parsed = JSON.parse(persistedReceipt.result_json) as {
				unparkedTaskId?: unknown;
			};
			replayedUnparkedTaskId =
				typeof parsed.unparkedTaskId === "number" ? parsed.unparkedTaskId : null;
		}
		state.touchedConversations.add(row.conversation_id);
		return {
			_tag: "AnswerInteractionCas",
			interactionId: row.id,
			revision: row.revision,
			duplicate: true,
			unparkedTaskId: replayedUnparkedTaskId,
		};
	}
	if (row.status !== "open") {
		refuse(
			"interaction_already_resolved",
			`Interaction ${row.id} is already "${row.status}" at revision ${row.revision}`,
			{
				interactionId: row.id,
				status: row.status,
				revision: row.revision,
				resolutionJson: row.resolution_json,
				resolvedBy: row.resolved_by,
				resolvedVia: row.resolved_via,
				resolvedMs: row.resolved_ms,
				answerId: row.answer_id,
			},
		);
	}
	if (op.expectedRevision !== undefined && row.revision !== op.expectedRevision) {
		refuse(
			"stale_revision",
			`Interaction ${row.id} revision is ${row.revision}, expected ${op.expectedRevision}`,
			{ interactionId: row.id, actualRevision: row.revision },
		);
	}

	const deliveredMsValue = op.deliveredMs === undefined ? nowMs : op.deliveredMs;
	const updated = tx.run(
		`UPDATE thread_interactions SET
			status = 'answered',
			revision = revision + 1,
			resolution_json = ?,
			resolved_by = ?,
			resolved_via = ?,
			resolved_ms = ?,
			answer_id = ?,
			delivered_ms = ?
		WHERE id = ? AND status = 'open'`,
		op.resolutionJson,
		op.resolvedBy,
		op.resolvedVia,
		op.resolvedMs ?? nowMs,
		op.answerId,
		deliveredMsValue,
		op.interactionId,
	);
	if (updated.changes !== 1) {
		refuse("interaction_already_resolved", `Interaction ${op.interactionId} lost CAS race`);
	}

	let unparkedTaskId: number | null = null;
	if (op.unparkTask !== false) {
		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): bind unpark strictly to wake_key = interactionId and clear wake_key = NULL on unpark so stale answered interactions cannot satisfy later wake checks.
		const unparked = tx.run(
			`UPDATE thread_tasks SET status = 'queued', wake_at_ms = NULL, wake_key = NULL, updated_ms = ?
			WHERE id = ? AND status = 'parked' AND wake_key = ?`,
			op.resolvedMs ?? nowMs,
			row.task_id,
			row.id,
		);
		if (unparked.changes === 1) {
			unparkedTaskId = row.task_id;
		}
	}

	const receiptDigest = hexEncode(
		sha256(
			textEncoder.encode(
				canonicalJson({
					interactionId: row.id,
					answerId: op.answerId,
					resolutionJson: op.resolutionJson,
					resolvedBy: op.resolvedBy,
					resolvedVia: op.resolvedVia,
				}),
			),
		),
	);
	const receiptJson = JSON.stringify({
		revision: row.revision + 1,
		unparkedTaskId,
	});
	// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): persist the exact AnswerInteractionCas receipt durably in thread_requests inside the same transaction so close+reopen replays return the exact unparkedTaskId without overwriting any existing receipt.
	const existingReceipt = tx.get<{ request_id: string }>(
		"SELECT request_id FROM thread_requests WHERE request_id = ?",
		receiptKey,
	);
	if (!existingReceipt) {
		tx.run(
			`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
			VALUES (?, ?, 'committed', ?, ?)`,
			receiptKey,
			receiptDigest,
			receiptJson,
			op.resolvedMs ?? nowMs,
		);
	}

	state.touchedConversations.add(row.conversation_id);
	return {
		_tag: "AnswerInteractionCas",
		interactionId: row.id,
		revision: row.revision + 1,
		duplicate: false,
		unparkedTaskId,
	};
}
