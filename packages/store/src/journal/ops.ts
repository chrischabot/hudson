import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "../sqlite.ts";
import { type BatchMutableState, isEntryVisibleInConversation, refuse } from "./ops-common.ts";
import {
	applyCreateDocument,
	applyRetireDocument,
	applyWriteDocRevision,
} from "./ops-documents.ts";
import {
	applyAppendEntry,
	applyAttachBlobRef,
	applyCreateConversation,
	applyUpsertBranch,
	applyUpsertWorkspace,
} from "./ops-entries.ts";
import { applyAnswerInteractionCas, applyParkToolWithInteraction } from "./ops-interactions.ts";
import {
	applyRecordCommand,
	applyRecordEvent,
	applyRecordRequest,
	applyRecordUsageAttempt,
	applyUpdateContext,
	applyUpdateMeta,
} from "./ops-state.ts";
import {
	applySettleSubmissions,
	applySubmitInput,
	applyTransitionTask,
	applyUpsertTask,
} from "./ops-tasks.ts";
import type { AppliedOpOutcome, JournalOp, ThreadTaskRow } from "./types.ts";

function applyMissionWake(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "MissionWake" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "MissionWake" }> {
	const target = tx.get<ThreadTaskRow>(
		"SELECT * FROM thread_tasks WHERE id=? AND kind='hudson.turn' AND conversation_id=?",
		op.taskId,
		op.conversationId,
	);
	if (!target) refuse("missing_task", "Mission wake addresses an unknown turn.");
	const prior = tx.get<{ digest: string }>(
		"SELECT digest FROM thread_requests WHERE request_id=?",
		op.requestId,
	);
	const submission = applySubmitInput(
		tx,
		{
			_tag: "SubmitInput",
			conversationId: op.conversationId,
			requestId: op.requestId,
			kind: "wake",
			status: "settled",
			payloadJson: canonicalJson({ digest: op.digest, taskId: op.taskId }),
		},
		state,
		nowMs,
	);
	const submissionId = submission.submissionId;
	if (prior) {
		if (prior.digest !== op.digest) refuse("idempotency_conflict", "Conflicting mission wake.");
		return { _tag: op._tag, duplicate: true, submissionId };
	}
	const parked = target.status === "sleeping" && target.wake_key === op.key;
	const terminal = !["queued", "running", "sleeping", "parked"].includes(target.status);
	applyRecordRequest(
		tx,
		{
			_tag: "RecordRequest",
			requestId: op.requestId,
			digest: op.digest,
			state: "committed",
			resultJson: canonicalJson({
				missionWake: op.key,
				taskId: op.taskId,
				consumed: terminal,
			}),
		},
		nowMs,
	);
	if (terminal) return { _tag: op._tag, duplicate: false, submissionId };
	applyAppendEntry(
		tx,
		{
			_tag: "AppendEntry",
			conversationId: op.conversationId,
			kind: "user",
			payloadJson: canonicalJson({
				text: op.text,
				sender: { kind: "service" },
				model: [{ role: "user", content: op.text }],
			}),
			searchText: op.text,
		},
		state,
		nowMs,
	);
	if (parked) {
		applyTransitionTask(
			tx,
			{
				_tag: "TransitionTask",
				taskId: op.taskId,
				status: "queued",
				phase: target.phase,
				wakeAtMs: null,
				wakeKey: null,
			},
			state,
			nowMs,
		);
	}
	return { _tag: op._tag, duplicate: false, submissionId };
}

function applyMissionWait(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "MissionWait" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "MissionWait" }> {
	const task = tx.get<ThreadTaskRow>(
		"SELECT * FROM thread_tasks WHERE id=? AND kind='hudson.turn'",
		op.taskId,
	);
	if (!task) refuse("missing_task", "Mission wait addresses an unknown turn.");
	if (
		tx.get(
			"SELECT 1 FROM thread_submissions WHERE conversation_id=? AND status='queued' AND kind='steer'",
			task.conversation_id,
		)
	)
		return { _tag: op._tag, parked: false };
	const acknowledged = tx.get(
		"SELECT 1 FROM thread_requests WHERE json_extract(result_json,'$.taskId')=? AND json_extract(result_json,'$.missionWake')=? AND json_extract(result_json,'$.consumedRound')=?",
		op.taskId,
		op.key,
		op.roundEntryId,
	);
	if (acknowledged) return { _tag: op._tag, parked: false };
	const pending = tx.get<{ request_id: string }>(
		"SELECT request_id FROM thread_requests WHERE json_extract(result_json,'$.missionWake')=? AND json_extract(result_json,'$.taskId')=? AND json_extract(result_json,'$.consumed')=0 ORDER BY created_ms LIMIT 1",
		op.key,
		op.taskId,
	);
	if (pending) {
		tx.run(
			"UPDATE thread_requests SET result_json=json_set(result_json,'$.consumed',1,'$.consumedRound',?) WHERE request_id=?",
			op.roundEntryId,
			pending.request_id,
		);
		return { _tag: op._tag, parked: false };
	}
	applyTransitionTask(
		tx,
		{
			_tag: "TransitionTask",
			taskId: op.taskId,
			status: "sleeping",
			phase: task.phase,
			wakeKey: op.key,
			wakeAtMs: op.deadlineMs > nowMs ? op.deadlineMs : nowMs + 5000,
		},
		state,
		nowMs,
	);
	return { _tag: op._tag, parked: true };
}

function applySavePromptEpoch(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "SavePromptEpoch" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "SavePromptEpoch" }> {
	const current =
		tx.get<{ prefix_epoch: number }>(
			"SELECT prefix_epoch FROM thread_context WHERE conversation_id=?",
			op.conversationId,
		)?.prefix_epoch ?? 1;
	if (current !== op.previousEpoch || op.prefixEpoch < current || op.prefixEpoch > current + 1)
		refuse("invalid_op", "Prompt epoch changed before admission.");
	if (
		op.checkpoint &&
		!isEntryVisibleInConversation(tx, op.conversationId, op.checkpoint.cutEntryId)
	)
		refuse("invalid_op", "Compaction cut is outside the active conversation.");
	tx.run(
		"INSERT INTO thread_prefix_epochs(conversation_id,prefix_epoch,host_id,placement_epoch,mount_digest,audience_digest,memory_map_revision,forget_watermark,environment_bytes,tools_bytes,prefix_bytes,written_at_iso) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
		op.conversationId,
		op.prefixEpoch,
		state.hostId,
		state.placementEpoch,
		op.mountDigest,
		op.audienceDigest,
		op.memoryRevision,
		op.forgetWatermark,
		op.environmentBytes,
		op.toolsBytes,
		op.prefixBytes,
		op.writtenAtIso,
	);
	if (op.checkpoint)
		tx.run(
			"INSERT INTO thread_compaction_checkpoints(conversation_id,prefix_epoch,cut_entry_id,checkpoint_text,written_at_iso,memory_map_revision) VALUES(?,?,?,?,?,?)",
			op.conversationId,
			op.prefixEpoch,
			op.checkpoint.cutEntryId,
			op.checkpoint.text,
			op.writtenAtIso,
			op.memoryRevision,
		);
	tx.run(
		"INSERT INTO thread_context(conversation_id,prefix_epoch) VALUES(?,?) ON CONFLICT(conversation_id) DO UPDATE SET prefix_epoch=excluded.prefix_epoch",
		op.conversationId,
		op.prefixEpoch,
	);
	if (op.checkpoint?.newCut) {
		if (op.prefixEpoch !== current + 1) refuse("invalid_op", "Hard cut must start a new epoch.");
		applyAppendEntry(
			tx,
			{
				_tag: "AppendEntry",
				conversationId: op.conversationId,
				kind: "compaction",
				payloadJson: canonicalJson({
					prefixEpoch: op.prefixEpoch,
					cutEntryId: op.checkpoint.cutEntryId,
				}),
			},
			state,
			nowMs,
		);
		applyUpdateContext(
			tx,
			{
				_tag: "UpdateContext",
				conversationId: op.conversationId,
				incrementCompactions: true,
				lastCompactionMs: nowMs,
				lastCompactionMethod: "hard",
			},
			state,
		);
	}
	state.touchedConversations.add(op.conversationId);
	return { _tag: op._tag, prefixEpoch: op.prefixEpoch };
}

export function applySingleOp(
	tx: SqliteSyncTx,
	op: JournalOp,
	state: BatchMutableState,
	nowMs: number,
): AppliedOpOutcome {
	switch (op._tag) {
		case "MissionWake":
			return applyMissionWake(tx, op, state, nowMs);
		case "MissionWait":
			return applyMissionWait(tx, op, state, nowMs);
		case "SavePromptEpoch":
			return applySavePromptEpoch(tx, op, state, nowMs);
		case "AppendEntry":
			return applyAppendEntry(tx, op, state, nowMs);
		case "CreateConversation":
			return applyCreateConversation(tx, op, state, nowMs);
		case "UpsertTask":
			return applyUpsertTask(tx, op, state, nowMs);
		case "TransitionTask":
			return applyTransitionTask(tx, op, state, nowMs);
		case "SubmitInput":
			return applySubmitInput(tx, op, state, nowMs);
		case "SettleSubmissions":
			return applySettleSubmissions(tx, op, state, nowMs);
		case "CreateDocument":
			return applyCreateDocument(tx, op, state);
		case "WriteDocRevision":
			return applyWriteDocRevision(tx, op, state);
		case "RetireDocument":
			return applyRetireDocument(tx, op, state);
		case "ParkToolWithInteraction":
			return applyParkToolWithInteraction(tx, op, state, nowMs);
		case "AnswerInteractionCas":
			return applyAnswerInteractionCas(tx, op, state, nowMs);
		case "RecordUsageAttempt":
			return applyRecordUsageAttempt(tx, op, state, nowMs);
		case "RecordCommand":
			return applyRecordCommand(tx, op, state);
		case "UpdateContext":
			return applyUpdateContext(tx, op, state);
		case "UpdateMeta":
			return applyUpdateMeta(tx, op, state, nowMs);
		case "RecordEvent":
			return applyRecordEvent(tx, op, state, nowMs);
		case "RecordRequest":
			return applyRecordRequest(tx, op, nowMs);
		case "UpsertWorkspace":
			return applyUpsertWorkspace(tx, op, state, nowMs);
		case "UpsertBranch":
			return applyUpsertBranch(tx, op, state, nowMs);
		case "AttachBlobRef":
			return applyAttachBlobRef(tx, op, state, nowMs);
	}
}
