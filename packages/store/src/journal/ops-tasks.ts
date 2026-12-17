import type { SqliteSyncTx } from "../sqlite.ts";
import {
	assertValidExplicitRecordId,
	assertValidJsonObjectString,
	assertValidJsonString,
	assertValidTaskKindAndPhase,
	assertValidTaskStateInvariants,
	type BatchMutableState,
	mintRecordId,
	refuse,
	TERMINAL_TASK_STATUSES,
} from "./ops-common.ts";
import type {
	AppliedOpOutcome,
	JournalOp,
	TaskStatus,
	ThreadSubmissionRow,
	ThreadTaskRow,
} from "./types.ts";

export function applyUpsertTask(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "UpsertTask" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "UpsertTask" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	assertValidTaskKindAndPhase(op.kind, op.phase);
	assertValidJsonObjectString(op.inputJson, "UpsertTask.inputJson");
	assertValidJsonObjectString(op.checkpointJson, "UpsertTask.checkpointJson");
	if (op.memoJson !== undefined && op.memoJson !== null) {
		assertValidJsonString(op.memoJson, "UpsertTask.memoJson");
	}
	if (op.resultJson !== undefined && op.resultJson !== null) {
		assertValidJsonString(op.resultJson, "UpsertTask.resultJson");
	}
	if (op.traceJson !== undefined && op.traceJson !== null) {
		assertValidJsonString(op.traceJson, "UpsertTask.traceJson");
	}

	if (op.ownerTaskId !== undefined && op.ownerTaskId !== null) {
		const ownerTask = tx.get<{ id: number }>(
			"SELECT id FROM thread_tasks WHERE id = ?",
			op.ownerTaskId,
		);
		if (!ownerTask) {
			refuse("missing_task", `Owner task ${op.ownerTaskId} does not exist`);
		}
	}

	const definitionVersion = op.definitionVersion ?? 1;
	const restartCount = op.restartCount ?? 0;
	if (!Number.isSafeInteger(definitionVersion) || definitionVersion < 1) {
		refuse("invalid_task_payload", "definitionVersion must be an integer >= 1");
	}
	if (!Number.isSafeInteger(restartCount) || restartCount < 0) {
		refuse("invalid_task_payload", "restartCount must be an integer >= 0");
	}
	if (op.id !== undefined) {
		assertValidExplicitRecordId(op.id, "UpsertTask.id");
	}

	const existing =
		op.id !== undefined
			? tx.get<{
					id: number;
					conversation_id: number;
					kind: string;
					status: TaskStatus;
					owner_task_id: number | null;
				}>(
					"SELECT id, conversation_id, kind, status, owner_task_id FROM thread_tasks WHERE id = ?",
					op.id,
				)
			: undefined;

	assertValidTaskStateInvariants(
		tx,
		existing?.id,
		op.status,
		op.wakeAtMs ?? null,
		op.wakeKey ?? null,
	);

	if (existing) {
		const requestedOwner = op.ownerTaskId ?? null;
		if (existing.owner_task_id !== requestedOwner) {
			refuse(
				"immutable_owner_task",
				`Task ${existing.id} owner_task_id is immutable (existing=${String(existing.owner_task_id)}, requested=${String(requestedOwner)})`,
			);
		}
		if (existing.conversation_id !== op.conversationId) {
			refuse(
				"immutable_owner_task",
				`Task ${existing.id} conversation_id is immutable (existing=${existing.conversation_id}, requested=${op.conversationId})`,
			);
		}
		if (existing.kind !== op.kind) {
			refuse(
				"immutable_owner_task",
				`Task ${existing.id} kind is immutable (existing=${existing.kind}, requested=${op.kind})`,
			);
		}
		if (TERMINAL_TASK_STATUSES.has(existing.status) && op.status !== existing.status) {
			refuse(
				"stale_task_state",
				`Terminal task ${existing.id} (${existing.status}) cannot transition to "${op.status}"`,
			);
		}
		tx.run(
			`UPDATE thread_tasks SET
				definition_version = ?,
				status = ?,
				phase = ?,
				background = ?,
				abort_requested = ?,
				wake_at_ms = ?,
				wake_key = ?,
				restart_count = ?,
				trace_json = ?,
				input_json = ?,
				checkpoint_json = ?,
				memo_json = ?,
				result_json = ?,
				updated_ms = ?
			WHERE id = ?`,
			definitionVersion,
			op.status,
			op.phase,
			op.background ? 1 : 0,
			op.abortRequested ? 1 : 0,
			op.wakeAtMs ?? null,
			op.wakeKey ?? null,
			restartCount,
			op.traceJson ?? null,
			op.inputJson,
			op.checkpointJson,
			op.memoJson ?? null,
			op.resultJson ?? null,
			op.updatedMs ?? nowMs,
			existing.id,
		);
		state.touchedConversations.add(op.conversationId);
		return { _tag: "UpsertTask", taskId: existing.id, inserted: false };
	}

	if (op.id !== undefined && op.id !== state.nextRecordId) {
		refuse(
			"invalid_op",
			`UpsertTask insert explicit id ${op.id} must equal current next_record_id (${state.nextRecordId})`,
		);
	}
	const taskId = mintRecordId(state);
	tx.run(
		`INSERT INTO thread_tasks(
			id, conversation_id, owner_task_id, kind, definition_version, status, phase, background,
			abort_requested, wake_at_ms, wake_key, restart_count, trace_json, input_json,
			checkpoint_json, memo_json, result_json, created_ms, updated_ms
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		taskId,
		op.conversationId,
		op.ownerTaskId ?? null,
		op.kind,
		definitionVersion,
		op.status,
		op.phase,
		op.background ? 1 : 0,
		op.abortRequested ? 1 : 0,
		op.wakeAtMs ?? null,
		op.wakeKey ?? null,
		restartCount,
		op.traceJson ?? null,
		op.inputJson,
		op.checkpointJson,
		op.memoJson ?? null,
		op.resultJson ?? null,
		op.createdMs ?? nowMs,
		op.updatedMs ?? nowMs,
	);
	state.touchedConversations.add(op.conversationId);
	return { _tag: "UpsertTask", taskId, inserted: true };
}

export function applyTransitionTask(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "TransitionTask" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "TransitionTask" }> {
	const existing = tx.get<ThreadTaskRow>("SELECT * FROM thread_tasks WHERE id = ?", op.taskId);
	if (!existing) {
		refuse("missing_task", `Task ${op.taskId} does not exist`);
	}
	if (op.expectedStatus !== undefined) {
		const allowed = Array.isArray(op.expectedStatus) ? op.expectedStatus : [op.expectedStatus];
		if (!allowed.includes(existing.status)) {
			refuse(
				"stale_task_state",
				`Task ${op.taskId} status is "${existing.status}", expected ${allowed.join("|")}`,
				{ taskId: op.taskId, actualStatus: existing.status },
			);
		}
	}
	if (op.expectedPhase !== undefined && existing.phase !== op.expectedPhase) {
		refuse(
			"stale_task_state",
			`Task ${op.taskId} phase is "${existing.phase}", expected "${op.expectedPhase}"`,
			{ taskId: op.taskId, actualPhase: existing.phase },
		);
	}
	if (
		op.expectedAbortRequested !== undefined &&
		(existing.abort_requested === 1) !== op.expectedAbortRequested
	) {
		refuse(
			"stale_task_state",
			`Task ${op.taskId} abortRequested is ${existing.abort_requested === 1}, expected ${op.expectedAbortRequested}`,
			{ taskId: op.taskId, actualAbortRequested: existing.abort_requested === 1 },
		);
	}
	if (TERMINAL_TASK_STATUSES.has(existing.status) && op.status !== existing.status) {
		refuse(
			"stale_task_state",
			`Terminal task ${op.taskId} (${existing.status}) cannot transition to "${op.status}"`,
			{ taskId: op.taskId, actualStatus: existing.status },
		);
	}

	const nextPhase = op.phase ?? existing.phase;
	assertValidTaskKindAndPhase(existing.kind, nextPhase);

	if (op.checkpointJson !== undefined) {
		assertValidJsonObjectString(op.checkpointJson, "TransitionTask.checkpointJson");
	}
	if (op.memoJson !== undefined && op.memoJson !== null) {
		assertValidJsonString(op.memoJson, "TransitionTask.memoJson");
	}
	if (op.resultJson !== undefined && op.resultJson !== null) {
		assertValidJsonString(op.resultJson, "TransitionTask.resultJson");
	}

	const nextAbort =
		op.abortRequested === undefined ? existing.abort_requested : op.abortRequested ? 1 : 0;
	const nextWakeAt = op.wakeAtMs === undefined ? existing.wake_at_ms : op.wakeAtMs;
	const nextWakeKey = op.wakeKey === undefined ? existing.wake_key : op.wakeKey;
	if (
		op.restartCount !== undefined &&
		(!Number.isSafeInteger(op.restartCount) || op.restartCount < 0)
	) {
		refuse("invalid_task_payload", "restartCount must be a non-negative safe integer");
	}
	const nextRestarts = op.restartCount ?? existing.restart_count;
	const nextCheckpoint = op.checkpointJson ?? existing.checkpoint_json;
	const nextMemo = op.memoJson === undefined ? existing.memo_json : op.memoJson;
	const nextResult = op.resultJson === undefined ? existing.result_json : op.resultJson;

	assertValidTaskStateInvariants(tx, existing.id, op.status, nextWakeAt, nextWakeKey);

	tx.run(
		`UPDATE thread_tasks SET
			status = ?,
			phase = ?,
			abort_requested = ?,
			wake_at_ms = ?,
			wake_key = ?,
			restart_count = ?,
			checkpoint_json = ?,
			memo_json = ?,
			result_json = ?,
			updated_ms = ?
		WHERE id = ?`,
		op.status,
		nextPhase,
		nextAbort,
		nextWakeAt,
		nextWakeKey,
		nextRestarts,
		nextCheckpoint,
		nextMemo,
		nextResult,
		op.updatedMs ?? nowMs,
		op.taskId,
	);
	if (op.cancelOpenInteractions === true) {
		tx.run(
			`UPDATE thread_interactions
			 SET status = 'cancelled', revision = revision + 1, resolved_ms = ?
			 WHERE status = 'open' AND task_id = ?`,
			op.updatedMs ?? nowMs,
			op.taskId,
		);
	}
	state.touchedConversations.add(existing.conversation_id);
	return { _tag: "TransitionTask", taskId: op.taskId, status: op.status, phase: nextPhase };
}

export function applySubmitInput(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "SubmitInput" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "SubmitInput" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	assertValidJsonString(op.payloadJson, "SubmitInput.payloadJson");

	const existing = tx.get<ThreadSubmissionRow>(
		"SELECT * FROM thread_submissions WHERE conversation_id = ? AND request_id = ?",
		op.conversationId,
		op.requestId,
	);
	if (existing) {
		if (existing.kind !== op.kind || existing.payload_json !== op.payloadJson) {
			refuse(
				"idempotency_conflict",
				`Submission request_id "${op.requestId}" already exists with a different payload or kind`,
				{ submissionId: existing.id, requestId: op.requestId },
			);
		}
		state.touchedConversations.add(op.conversationId);
		return { _tag: "SubmitInput", submissionId: existing.id, duplicate: true };
	}

	if (op.placedEntryId !== undefined && op.placedEntryId !== null) {
		const entry = tx.get<{ id: number }>(
			"SELECT id FROM thread_entries WHERE id = ?",
			op.placedEntryId,
		);
		if (!entry) {
			refuse("missing_entry", `Placed entry ${op.placedEntryId} does not exist`);
		}
	}
	if (op.notifyTaskId !== undefined && op.notifyTaskId !== null) {
		const task = tx.get<{ id: number }>(
			"SELECT id FROM thread_tasks WHERE id = ?",
			op.notifyTaskId,
		);
		if (!task) {
			refuse("missing_task", `Notify task ${op.notifyTaskId} does not exist`);
		}
	}

	const submissionId = mintRecordId(state);
	tx.run(
		`INSERT INTO thread_submissions(
			id, conversation_id, request_id, kind, status, placed_entry_id, notify_task_id, notify_key, trace_json, created_ms, payload_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		submissionId,
		op.conversationId,
		op.requestId,
		op.kind,
		op.status ?? "queued",
		op.placedEntryId ?? null,
		op.notifyTaskId ?? null,
		op.notifyKey ?? null,
		op.traceJson ?? null,
		op.createdMs ?? nowMs,
		op.payloadJson,
	);
	state.touchedConversations.add(op.conversationId);
	return { _tag: "SubmitInput", submissionId, duplicate: false };
}

export function applySettleSubmissions(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "SettleSubmissions" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "SettleSubmissions" }> {
	if (op.placedEntryId !== undefined && op.placedEntryId !== null) {
		const entry = tx.get<{ id: number }>(
			"SELECT id FROM thread_entries WHERE id = ?",
			op.placedEntryId,
		);
		if (!entry) {
			refuse("missing_entry", `Placed entry ${op.placedEntryId} does not exist`);
		}
	}
	if (op.settledAnswerEntryId !== undefined && op.settledAnswerEntryId !== null) {
		const entry = tx.get<{ id: number }>(
			"SELECT id FROM thread_entries WHERE id = ?",
			op.settledAnswerEntryId,
		);
		if (!entry) {
			refuse("missing_entry", `Answer entry ${op.settledAnswerEntryId} does not exist`);
		}
	}
	if (op.outcomeJson !== undefined && op.outcomeJson !== null) {
		assertValidJsonString(op.outcomeJson, "SettleSubmissions.outcomeJson");
	}

	const allowedStatuses =
		op.expectedStatus === undefined
			? undefined
			: Array.isArray(op.expectedStatus)
				? op.expectedStatus
				: [op.expectedStatus];

	const loadedRows: ThreadSubmissionRow[] = [];
	for (const subId of op.submissionIds) {
		const row = tx.get<ThreadSubmissionRow>("SELECT * FROM thread_submissions WHERE id = ?", subId);
		if (!row) {
			refuse("missing_submission", `Submission ${subId} does not exist`);
		}
		if (allowedStatuses !== undefined && !allowedStatuses.includes(row.status)) {
			refuse(
				"stale_submission_state",
				`Submission ${subId} status is "${row.status}", expected ${allowedStatuses.join("|")}`,
				{ submissionId: subId, actualStatus: row.status },
			);
		}
		loadedRows.push(row);
	}

	const settledIds: number[] = [];
	for (const row of loadedRows) {
		const subId = row.id;
		const terminal =
			row.status === "settled" || row.status === "rejected" || row.status === "aborted";
		if (terminal) {
			const sameStatus = row.status === op.status;
			const samePlacedEntry =
				op.placedEntryId === undefined || row.placed_entry_id === op.placedEntryId;
			const sameAnswer =
				op.settledAnswerEntryId === undefined ||
				row.settled_answer_entry_id === op.settledAnswerEntryId;
			const sameOutcomeJson = op.outcomeJson === undefined || row.outcome_json === op.outcomeJson;
			if (!sameStatus || !samePlacedEntry || !sameAnswer || !sameOutcomeJson) {
				refuse(
					"stale_submission_state",
					`Submission ${subId} is already in terminal state "${row.status}" with conflicting outcome`,
					{ submissionId: subId, actualStatus: row.status },
				);
			}
			if (op.notifiedMs !== undefined && op.notifiedMs !== null) {
				if (row.notified_ms === null) {
					tx.run(
						"UPDATE thread_submissions SET notified_ms = ? WHERE id = ? AND notified_ms IS NULL",
						op.notifiedMs,
						subId,
					);
				} else if (row.notified_ms !== op.notifiedMs) {
					refuse(
						"stale_submission_state",
						`Submission ${subId} already recorded notified_ms=${row.notified_ms}`,
						{ submissionId: subId, actualNotifiedMs: row.notified_ms },
					);
				}
			}
			settledIds.push(subId);
			state.touchedConversations.add(row.conversation_id);
			continue;
		}
		if (
			row.placed_entry_id !== null &&
			op.placedEntryId !== undefined &&
			op.placedEntryId !== null &&
			row.placed_entry_id !== op.placedEntryId
		) {
			refuse(
				"stale_submission_state",
				`Submission ${subId} already recorded placed_entry_id=${row.placed_entry_id}`,
				{ submissionId: subId, actualPlacedEntryId: row.placed_entry_id },
			);
		}
		if (
			row.notified_ms !== null &&
			op.notifiedMs !== undefined &&
			op.notifiedMs !== null &&
			row.notified_ms !== op.notifiedMs
		) {
			refuse(
				"stale_submission_state",
				`Submission ${subId} already recorded notified_ms=${row.notified_ms}`,
				{ submissionId: subId, actualNotifiedMs: row.notified_ms },
			);
		}
		const isSettlingTerminal = op.status !== "placed";
		tx.run(
			`UPDATE thread_submissions SET
				status = ?,
				placed_entry_id = COALESCE(placed_entry_id, ?),
				settled_answer_entry_id = COALESCE(?, settled_answer_entry_id),
				notified_ms = COALESCE(notified_ms, ?),
				settled_ms = CASE WHEN ? THEN COALESCE(settled_ms, ?) ELSE settled_ms END,
				outcome_json = COALESCE(?, outcome_json)
			WHERE id = ?`,
			op.status,
			op.placedEntryId ?? null,
			op.settledAnswerEntryId ?? null,
			op.notifiedMs ?? null,
			isSettlingTerminal ? 1 : 0,
			op.settledMs ?? nowMs,
			op.outcomeJson ?? null,
			subId,
		);
		settledIds.push(subId);
		state.touchedConversations.add(row.conversation_id);
	}
	return { _tag: "SettleSubmissions", settledIds };
}
