import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { missionWaitKey } from "../mission-wake.ts";
import {
	RunnerError,
	type TurnAfterToolsCheckpoint,
	type TurnFinishCheckpoint,
	type TurnPrepareCheckpoint,
} from "../types.ts";
import { placeQueuedSteersAtBoundary } from "./journal-ops.ts";
import { mapJournalError, parseJsonObject } from "./parsing.ts";
import type { TurnExecutionResult, TurnRunMemo, TurnSchedulerContext } from "./types.ts";

export function stepAfterToolsPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnAfterToolsCheckpoint;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { conversationId, task, checkpoint } = input;
		let memo = input.memo;

		yield* deps.hooks.runCrashCut("afterTools");

		const vote = yield* deps.hooks.runAfterTools({
			conversationId,
			taskId: task.id,
			assistantEntryId: checkpoint.assistantEntryId,
			completedCallIds: checkpoint.completedCallIds,
		});

		const arrived = yield* placeQueuedSteersAtBoundary(deps, conversationId, task.id);

		const nowMs = yield* Clock.currentTimeMillis;
		const roundEntryId = checkpoint.assistantEntryId;
		const control = yield* deps.journal
			.read((tx) => {
				const rows = tx.all<{ name: string; value: string }>(
					`SELECT json_extract(e.payload_json,'$.toolName') AS name,json_extract(e.payload_json,'$.result.structured') AS value FROM thread_entries e JOIN thread_tasks t ON t.id=e.by_task_id WHERE t.owner_task_id=? AND e.id>? AND e.kind='tool_result' AND json_extract(e.payload_json,'$.isError')=0 AND json_extract(e.payload_json,'$.result.structured') IS NOT NULL ORDER BY e.id`,
					task.id,
					roundEntryId,
				);
				return rows.map((r) => ({ name: r.name, value: parseJsonObject(r.value) }));
			})
			.pipe(Effect.mapError(mapJournalError));
		const wait = control.find(
			(c) => c.name === "await" && c.value.disposition === "waiting",
		)?.value;
		// invariant(AD-34): a message that arrived while the turn was still working is read before it goes to sleep.
		if (
			wait &&
			arrived === 0 &&
			typeof wait.barrierId === "string" &&
			typeof wait.missionId === "string" &&
			typeof wait.generation === "number" &&
			typeof wait.deadlineMs === "number"
		) {
			const checked = yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "MissionWait",
							roundEntryId,
							taskId: task.id,
							key: missionWaitKey(wait.missionId, wait.generation, wait.barrierId),
							deadlineMs: wait.deadlineMs,
						},
					],
					(b) => b.outcomes[0],
				)
				.pipe(Effect.mapError(mapJournalError));
			if (checked._tag !== "Committed" || checked.value?._tag !== "MissionWait")
				return yield* new RunnerError({
					code: "storage_failed",
					message: "Failed to arm mission barrier",
				});
			if (checked.value.parked)
				return { taskId: task.id, status: "sleeping", turnsExecuted: memo.turnsExecuted };
		}
		if (
			vote.terminate ||
			control.some((c) => c.name === "spawn_agent" && c.value.releaseOps === true)
		) {
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				answerEntryId: checkpoint.assistantEntryId,
				outcome: "done",
			};
			memo = {
				...memo,
				answerEntryId: checkpoint.assistantEntryId,
				outcome: "done",
				...(vote.handoffText !== undefined ? { handoffText: vote.handoffText } : {}),
			};
			yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: task.id,
							status: "running",
							phase: "finish",
							checkpointJson: JSON.stringify(finishCheckpoint),
							memoJson: JSON.stringify(memo),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
		} else {
			const nextPrepare: TurnPrepareCheckpoint = {
				phase: "prepare",
				attempt: 1,
			};
			memo = {
				...memo,
				...(vote.handoffText !== undefined ? { handoffText: vote.handoffText } : {}),
			};
			yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: task.id,
							status: "running",
							phase: "prepare",
							checkpointJson: JSON.stringify(nextPrepare),
							memoJson: JSON.stringify(memo),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
		}
		return undefined;
	});
}
