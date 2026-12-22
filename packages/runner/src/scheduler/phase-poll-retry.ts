import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	RunnerError,
	TurnFinishCheckpoint,
	TurnPollCheckpoint,
	TurnPrepareCheckpoint,
	TurnRequestCheckpoint,
	TurnRetryCheckpoint,
} from "../types.ts";
import { commitModelResponse } from "./journal-ops.ts";
import { mapJournalError } from "./parsing.ts";
import type { TurnExecutionResult, TurnRunMemo, TurnSchedulerContext } from "./types.ts";

export function stepRetryPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnRetryCheckpoint;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { task, checkpoint } = input;
		let wakeNowMs = yield* Clock.currentTimeMillis;

		if (checkpoint.inferenceHold !== undefined && deps.provider.waitForHold) {
			const hold = yield* deps.provider.waitForHold({ reason: checkpoint.inferenceHold });
			wakeNowMs = yield* Clock.currentTimeMillis;
			if (hold.held) {
				const keepSleeping: TurnRetryCheckpoint = {
					...checkpoint,
					untilMs: wakeNowMs + 5_000,
				};
				yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "sleeping",
								phase: "retry",
								wakeAtMs: keepSleeping.untilMs,
								wakeKey: null,
								checkpointJson: JSON.stringify(keepSleeping),
								updatedMs: wakeNowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				return undefined;
			}
		}

		const nextPrepare: TurnPrepareCheckpoint = {
			phase: "prepare",
			attempt:
				checkpoint.attempt +
				(checkpoint.admissionHold || checkpoint.inferenceHold !== undefined ? 0 : 1),
			...(checkpoint.compacted === true ? { compacted: true } : {}),
			...(checkpoint.overflow === true ? { overflow: true } : {}),
		};
		yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId: task.id,
						status: "running",
						phase: "prepare",
						wakeAtMs: null,
						wakeKey: null,
						checkpointJson: JSON.stringify(nextPrepare),
						updatedMs: wakeNowMs,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));
		return undefined;
	});
}

export function stepPollPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnPollCheckpoint;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { conversationId, task, checkpoint } = input;
		let memo = input.memo;

		if (!deps.pollResponse || deps.promptSources) {
			const fallbackReq: TurnRequestCheckpoint = {
				phase: "request",
				attempt: checkpoint.attempt + 1,
				...(checkpoint.compacted === true ? { compacted: true } : {}),
				model: checkpoint.model,
				thinkingLevel: checkpoint.thinkingLevel ?? "high",
				cutoffEntryId: checkpoint.cutoffEntryId,
			};
			const resumeNowMs = yield* Clock.currentTimeMillis;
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
							checkpointJson: JSON.stringify(fallbackReq),
							updatedMs: resumeNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return undefined;
		}

		const pollExit = yield* deps.pollResponse(checkpoint.handle).pipe(
			Effect.map((res) => ({ ok: true as const, res })),
			Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
		);
		const pollNowMs = yield* Clock.currentTimeMillis;

		if (!pollExit.ok) {
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: "model_error",
				...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
			};
			memo = { ...memo, outcome: "model_error" };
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
							updatedMs: pollNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return undefined;
		}

		if (pollExit.res.status === "pending") {
			const nextPollAtMs = pollNowMs + Math.max(50, pollExit.res.pollAfterMs ?? 250);
			const nextPollCheckpoint: TurnPollCheckpoint = {
				...checkpoint,
				pollAtMs: nextPollAtMs,
			};
			yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: task.id,
							status: "sleeping",
							phase: "poll",
							wakeAtMs: nextPollAtMs,
							wakeKey: null,
							checkpointJson: JSON.stringify(nextPollCheckpoint),
							updatedMs: pollNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return undefined;
		}

		yield* deps.hooks.runAfterResponse({
			conversationId,
			taskId: task.id,
			response: pollExit.res.response,
		});
		yield* deps.hooks.runCrashCut("afterResponse");
		yield* commitModelResponse(deps, {
			opsReceiptsOnly: false,
			task,
			conversationId,
			attempt: checkpoint.attempt,
			response: pollExit.res.response,
			memo,
		});
		return undefined;
	});
}
