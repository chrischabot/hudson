import { findModelDescriptor } from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import { resolveConversationAncestrySync } from "@hudson/store/transcript";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	RunnerError,
	TurnFinishCheckpoint,
	TurnPrepareCheckpoint,
	TurnRequestCheckpoint,
} from "../types.ts";
import { mapJournalError } from "./parsing.ts";
import type {
	TurnExecutionResult,
	TurnRunMemo,
	TurnSchedulerContext,
	TurnTaskInput,
} from "./types.ts";

export function stepPreparePhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnPrepareCheckpoint;
		readonly turnInput: TurnTaskInput;
		readonly maxTurns: number;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { conversationId, task, checkpoint, turnInput, maxTurns } = input;
		let memo = input.memo;

		const nowMs = yield* Clock.currentTimeMillis;
		const model = turnInput.model ?? deps.defaultModel;
		const thinkingLevel =
			turnInput.thinkingLevel ??
			deps.defaultThinkingLevel ??
			(model ? findModelDescriptor(model)?.defaultThinkingLevel : undefined) ??
			"high";

		if (!model || model.length === 0) {
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: "no_model",
			};
			memo = { ...memo, outcome: "no_model" };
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
			return undefined;
		}

		if (memo.turnsExecuted >= maxTurns) {
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: "turn_limit",
				...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
			};
			memo = { ...memo, outcome: "turn_limit" };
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
			return undefined;
		}

		const cutoffEntryId = yield* deps.journal
			.read((tx) => {
				const ancestry = resolveConversationAncestrySync(
					tx,
					conversationId,
					Number.MAX_SAFE_INTEGER,
				);
				for (const segment of ancestry) {
					const head = tx.get<{ id: number }>(
						"SELECT id FROM thread_entries WHERE conversation_id = ? AND id <= ? ORDER BY id DESC LIMIT 1",
						segment.conversationId,
						segment.upperEntryId,
					);
					if (head) return head.id;
				}
				return 0;
			})
			.pipe(Effect.mapError(mapJournalError));
		if (cutoffEntryId === 0 && memo.turnsExecuted === 0) {
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: "nothing_to_answer",
			};
			memo = { ...memo, outcome: "nothing_to_answer" };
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
			return undefined;
		}

		const nextRequestCheckpoint: TurnRequestCheckpoint = {
			phase: "request",
			attempt: checkpoint.attempt,
			...(checkpoint.compacted === true ? { compacted: true } : {}),
			...(checkpoint.overflow === true ? { overflow: true } : {}),
			model,
			thinkingLevel,
			cutoffEntryId,
		};

		yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId: task.id,
						status: "running",
						phase: "request",
						wakeAtMs: null,
						wakeKey: null,
						checkpointJson: JSON.stringify(nextRequestCheckpoint),
						memoJson: JSON.stringify(memo),
						updatedMs: nowMs,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));
		return undefined;
	});
}
