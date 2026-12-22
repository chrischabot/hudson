import type { ConversationId } from "@hudson/protocol/ids";
import type { JournalOp, ThreadSubmissionRow, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
	RunnerError,
	type TurnDrainCheckpoint,
	type TurnFinishCheckpoint,
	type TurnPrepareCheckpoint,
	type TurnYieldCheckpoint,
} from "../types.ts";
import { placeQueuedSteersAtBoundary } from "./journal-ops.ts";
import { mapJournalError, parseJsonObject } from "./parsing.ts";
import {
	countTrailingStalledTruncations,
	MAX_STALLED_TRUNCATIONS,
	TRUNCATED_NOTE,
} from "./prompt-history.ts";
import {
	CompletionVerifierRegistry,
	CompletionVerifierRegistryLive,
	evaluateStructuralNudgeAtYield,
	makeStructuralNudgeProbeLayer,
	StructuralNudgeProbe,
} from "./structural-nudge.ts";
import type { TurnExecutionResult, TurnRunMemo, TurnSchedulerContext } from "./types.ts";

export function stepYieldPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly activeTaskId: number;
		readonly checkpoint: TurnYieldCheckpoint;
		readonly maxTurns: number;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { conversationId, task, activeTaskId, checkpoint, maxTurns } = input;
		let memo = input.memo;

		const resolvedAnswerEntryId =
			checkpoint.answerEntryId > 0
				? checkpoint.answerEntryId
				: yield* deps.journal
						.read((tx) => {
							const row = tx.get<{ readonly id: number }>(
								"SELECT id FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
								conversationId,
								activeTaskId,
							);
							return row?.id ?? 0;
						})
						.pipe(Effect.mapError(mapJournalError));

		const placedSteers =
			memo.turnsExecuted < maxTurns
				? yield* placeQueuedSteersAtBoundary(deps, conversationId, task.id)
				: 0;

		const nowMs = yield* Clock.currentTimeMillis;
		if (placedSteers > 0) {
			const nextPrepare: TurnPrepareCheckpoint = {
				phase: "prepare",
				attempt: 1,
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
							memoJson: JSON.stringify({
								...memo,
								...(resolvedAnswerEntryId > 0 ? { answerEntryId: resolvedAnswerEntryId } : {}),
							}),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
		} else {
			const truncatedInfo =
				memo.turnsExecuted < maxTurns && resolvedAnswerEntryId > 0
					? yield* deps.journal
							.read((tx) => {
								const row = tx.get<{ readonly payload_json: string }>(
									"SELECT payload_json FROM thread_entries WHERE id = ?",
									resolvedAnswerEntryId,
								);
								if (!row) return undefined;
								const payload = parseJsonObject(row.payload_json);
								const toolCalls = Array.isArray(payload.toolCalls) ? payload.toolCalls : [];
								if (payload.stopReason !== "length" || toolCalls.length > 0) return undefined;
								return {
									stalledCount: countTrailingStalledTruncations(tx, conversationId),
								};
							})
							.pipe(Effect.mapError(mapJournalError))
					: undefined;

			if (truncatedInfo !== undefined && truncatedInfo.stalledCount < MAX_STALLED_TRUNCATIONS) {
				const nextCount = truncatedInfo.stalledCount + 1;
				const nextPrepare: TurnPrepareCheckpoint = {
					phase: "prepare",
					attempt: 1,
				};
				yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "AppendEntry",
								conversationId,
								kind: "user",
								turnId: task.id,
								byTaskId: task.id,
								createdMs: nowMs,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "user",
									truncatedContinuation: true,
									truncatedCount: nextCount,
									text: TRUNCATED_NOTE,
								}),
								searchText: TRUNCATED_NOTE,
							},
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "running",
								phase: "prepare",
								checkpointJson: JSON.stringify(nextPrepare),
								memoJson: JSON.stringify({
									...memo,
									...(resolvedAnswerEntryId > 0 ? { answerEntryId: resolvedAnswerEntryId } : {}),
								}),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				return undefined;
			}

			const nudgeDecision =
				memo.turnsExecuted < maxTurns &&
				!(truncatedInfo !== undefined && truncatedInfo.stalledCount >= MAX_STALLED_TRUNCATIONS)
					? yield* Effect.gen(function* () {
							const hasProbe = Option.isSome(yield* Effect.serviceOption(StructuralNudgeProbe));
							const hasRegistry = Option.isSome(
								yield* Effect.serviceOption(CompletionVerifierRegistry),
							);
							const base = evaluateStructuralNudgeAtYield(ctx, {
								conversationId,
								taskId: task.id,
								nowMs,
							});
							const withProbe = hasProbe
								? base
								: base.pipe(
										Effect.provide(makeStructuralNudgeProbeLayer({ journal: deps.journal })),
									);
							return yield* hasRegistry
								? withProbe
								: withProbe.pipe(Effect.provide(CompletionVerifierRegistryLive));
						})
					: ({ action: "none" } as const);

			if (nudgeDecision.action === "nudge") {
				const nextPrepare: TurnPrepareCheckpoint = {
					phase: "prepare",
					attempt: 1,
				};
				yield* deps.journal
					.commitBatch(
						[
							...nudgeDecision.ops,
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "running",
								phase: "prepare",
								checkpointJson: JSON.stringify(nextPrepare),
								memoJson: JSON.stringify({
									...memo,
									...(resolvedAnswerEntryId > 0 ? { answerEntryId: resolvedAnswerEntryId } : {}),
								}),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				return undefined;
			}

			const reason =
				truncatedInfo !== undefined && truncatedInfo.stalledCount >= MAX_STALLED_TRUNCATIONS
					? "max_truncated_continuations"
					: nudgeDecision.action === "escalate_blocker"
						? "structural_blocker_escalated"
						: undefined;
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				...(resolvedAnswerEntryId > 0 ? { answerEntryId: resolvedAnswerEntryId } : {}),
				outcome: "done",
				...(reason !== undefined ? { reason } : {}),
			};
			memo = {
				...memo,
				...(resolvedAnswerEntryId > 0 ? { answerEntryId: resolvedAnswerEntryId } : {}),
				outcome: "done",
				...(reason !== undefined ? { reason } : {}),
			};
			yield* deps.journal
				.commitBatch(
					[
						...(nudgeDecision.action === "escalate_blocker" ? nudgeDecision.ops : []),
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
		}
		return undefined;
	});
}

export function stepFinishPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnFinishCheckpoint;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const { conversationId, task, checkpoint } = input;
		let memo = input.memo;

		const nowMs = yield* Clock.currentTimeMillis;
		const placedSubmissions = yield* deps.journal
			.read((tx) =>
				tx.all<ThreadSubmissionRow>(
					"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'placed' ORDER BY id ASC",
					conversationId,
				),
			)
			.pipe(Effect.mapError(mapJournalError));

		const answerEntryId = checkpoint.answerEntryId ?? memo.answerEntryId;
		const outcome = checkpoint.outcome;
		const finishReason = checkpoint.reason ?? memo.reason;
		const drainCheckpoint: TurnDrainCheckpoint = {
			phase: "drain",
			...(answerEntryId !== undefined ? { answerEntryId } : {}),
			hookTaskIds: [],
		};
		memo = {
			...memo,
			outcome,
			...(finishReason !== undefined ? { reason: finishReason } : {}),
			...(answerEntryId !== undefined ? { answerEntryId } : {}),
		};
		const ops: JournalOp[] = [
			{
				_tag: "TransitionTask",
				taskId: task.id,
				expectedStatus: ["running", "queued"],
				expectedPhase: "finish",
				status: "running",
				phase: "drain",
				checkpointJson: JSON.stringify(drainCheckpoint),
				memoJson: JSON.stringify(memo),
				updatedMs: nowMs,
			},
		];

		if (placedSubmissions.length > 0) {
			ops.push({
				_tag: "SettleSubmissions",
				submissionIds: placedSubmissions.map((s) => s.id),
				status: outcome === "aborted" || outcome === "interrupted" ? "aborted" : "settled",
				settledAnswerEntryId: answerEntryId ?? null,
				settledMs: nowMs,
				outcomeJson: JSON.stringify({
					outcome,
					...(finishReason !== undefined ? { reason: finishReason } : {}),
					turnsExecuted: memo.turnsExecuted,
				}),
			});
		}

		const runEndPayload = {
			v: 1,
			kind: "run_end",
			taskId: task.id,
			outcome,
			...(finishReason !== undefined ? { reason: finishReason } : {}),
			answerEntryId: answerEntryId ?? null,
			turnsExecuted: memo.turnsExecuted,
		};
		ops.push({
			_tag: "AppendEntry",
			conversationId,
			kind: "notice",
			turnId: task.id,
			byTaskId: task.id,
			createdMs: nowMs,
			payloadJson: JSON.stringify(runEndPayload),
			searchText: finishReason ? `run_end:${outcome}:${finishReason}` : `run_end:${outcome}`,
		});

		const committed = yield* deps.journal
			.commitBatch(ops, () => undefined)
			.pipe(Effect.mapError(mapJournalError));
		if (committed._tag === "PartialPrefix") {
			if (committed.acceptedCount === 0 && committed.reason.code === "stale_task_state") {
				return undefined;
			}
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to commit finish phase: ${committed.reason.message}`,
				}),
			);
		}
		return undefined;
	});
}
