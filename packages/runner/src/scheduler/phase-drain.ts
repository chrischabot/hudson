import type { ConversationId } from "@hudson/protocol/ids";
import type {
	JournalOp,
	ThreadReadTx,
	ThreadSubmissionRow,
	ThreadTaskRow,
} from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { RunnerError, type RunOutcomeKind, type TurnDrainCheckpoint } from "../types.ts";
import { mapJournalError, outcomeToTerminalTaskStatus, parseJsonObject } from "./parsing.ts";
import { buildUserSubmissionEntryPayload, findKeepWatermarkRecordId } from "./payloads.ts";
import {
	TURN_DEFINITION_VERSION,
	TURN_TASK_KIND,
	type TurnExecutionResult,
	type TurnRunMemo,
	type TurnSchedulerContext,
	type TurnTaskInput,
} from "./types.ts";

export function stepDrainPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnDrainCheckpoint;
		readonly turnInput: TurnTaskInput;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult, RunnerError> {
	return Effect.gen(function* () {
		const { deps, emitLive } = ctx;
		const { conversationId, task, checkpoint, turnInput, memo } = input;

		const outcome = memo.outcome ?? "done";
		const answerEntryId = checkpoint.answerEntryId ?? memo.answerEntryId;

		yield* deps.hooks.runAfterRun({
			conversationId,
			taskId: task.id,
			outcome,
			...(answerEntryId !== undefined ? { answerEntryId } : {}),
		});

		const terminalStatus = outcomeToTerminalTaskStatus(outcome);
		const resultPayload = {
			outcome,
			...(memo.reason !== undefined ? { reason: memo.reason } : {}),
			turnsExecuted: memo.turnsExecuted,
			...(answerEntryId !== undefined ? { answerEntryId } : {}),
		};

		let resolvedNextTaskId: number | undefined;
		let committedDrain = false;
		let committedTurnTerminal = false;
		let externalTerminalOutcome:
			| {
					readonly status: "completed" | "failed" | "aborted";
					readonly outcome: RunOutcomeKind;
					readonly answerEntryId?: number;
			  }
			| undefined;
		const findNextAutoStartableQueuedFollowUp = (
			tx: ThreadReadTx,
		): ThreadSubmissionRow | undefined => {
			const keepWatermarkRecordId = findKeepWatermarkRecordId(tx, conversationId);
			const candidates = tx.all<ThreadSubmissionRow>(
				"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' AND kind != 'passive_write' ORDER BY id ASC",
				conversationId,
			);
			for (const sub of candidates) {
				if (keepWatermarkRecordId > 0 && sub.id <= keepWatermarkRecordId) {
					continue;
				}
				return sub;
			}
			return undefined;
		};

		for (;;) {
			const nowMs = yield* Clock.currentTimeMillis;
			const nextQueuedFollowUp =
				outcome !== "aborted" && outcome !== "interrupted"
					? yield* deps.journal
							.read((tx) =>
								tx.getTask(task.id)?.abort_requested === 1
									? undefined
									: findNextAutoStartableQueuedFollowUp(tx),
							)
							.pipe(Effect.mapError(mapJournalError))
					: undefined;

			const ops: JournalOp[] = [];
			if (!committedTurnTerminal) {
				ops.push({
					_tag: "TransitionTask",
					taskId: task.id,
					expectedStatus: ["running", "queued"],
					...(nextQueuedFollowUp !== undefined ? { expectedAbortRequested: false } : {}),
					status: terminalStatus,
					phase: "drain",
					wakeAtMs: null,
					wakeKey: null,
					memoJson: null,
					resultJson: JSON.stringify(resultPayload),
					updatedMs: nowMs,
				});
			}
			if (nextQueuedFollowUp) {
				ops.push({
					_tag: "SettleSubmissions",
					submissionIds: [nextQueuedFollowUp.id],
					expectedStatus: ["queued"],
					status: "placed",
					settledMs: nowMs,
				});
				if (nextQueuedFollowUp.kind !== "continue") {
					const { payloadJson, searchText } = buildUserSubmissionEntryPayload(nextQueuedFollowUp);
					ops.push({
						_tag: "AppendEntry",
						conversationId,
						kind: "user",
						createdMs: nowMs,
						payloadJson,
						searchText,
					});
				}
				const configured = deps.turnDefaults?.() ?? {};
				const nextModel = configured.model ?? turnInput.model;
				const nextThinking = configured.thinkingLevel ?? turnInput.thinkingLevel;
				const nextTurnInput: TurnTaskInput = {
					conversationId,
					initialSubmissionId: nextQueuedFollowUp.id,
					...(nextModel !== undefined ? { model: nextModel } : {}),
					...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
					...(turnInput.instructions !== undefined ? { instructions: turnInput.instructions } : {}),
					...(turnInput.maxTurns !== undefined ? { maxTurns: turnInput.maxTurns } : {}),
				};
				ops.push({
					_tag: "UpsertTask",
					conversationId,
					kind: TURN_TASK_KIND,
					definitionVersion: TURN_DEFINITION_VERSION,
					status: "queued",
					phase: "prepare",
					inputJson: JSON.stringify(nextTurnInput),
					checkpointJson: JSON.stringify({ phase: "prepare", attempt: 1 }),
					memoJson: JSON.stringify({ turnsExecuted: 0 }),
					createdMs: nowMs,
					updatedMs: nowMs,
				});
			}

			let entryId: number | undefined;
			let hasStrandedFollowUp = false;
			if (ops.length === 0) {
				hasStrandedFollowUp =
					outcome !== "aborted" &&
					outcome !== "interrupted" &&
					(yield* deps.journal
						.read((tx) => {
							const freshTask = tx.getTask(task.id);
							return (
								freshTask?.abort_requested !== 1 &&
								findNextAutoStartableQueuedFollowUp(tx) !== undefined
							);
						})
						.pipe(Effect.mapError(mapJournalError)));
			} else {
				const committed = yield* deps.journal
					.commitBatch(ops, (applied) => {
						let outEntryId: number | undefined;
						let nextTaskId: number | undefined;
						for (const out of applied.outcomes) {
							if (out._tag === "AppendEntry") outEntryId = out.entryId;
							if (out._tag === "UpsertTask") nextTaskId = out.taskId;
						}
						const freshTask = applied.read.getTask(task.id);
						const stranded =
							nextQueuedFollowUp === undefined &&
							freshTask?.abort_requested !== 1 &&
							outcome !== "aborted" &&
							outcome !== "interrupted" &&
							findNextAutoStartableQueuedFollowUp(applied.read) !== undefined;
						return { entryId: outEntryId, nextTaskId, hasStrandedFollowUp: stranded };
					})
					.pipe(Effect.mapError(mapJournalError));

				if (committed._tag === "PartialPrefix") {
					if (!committedTurnTerminal) {
						if (committed.acceptedCount === 0 && committed.reason.code === "stale_task_state") {
							const latestTask = yield* deps.journal
								.read((tx) => tx.getTask(task.id))
								.pipe(Effect.mapError(mapJournalError));
							if (
								latestTask &&
								latestTask.status !== "aborted" &&
								latestTask.status !== "failed" &&
								latestTask.status !== "completed" &&
								latestTask.abort_requested === 1
							) {
								continue;
							}
							const actualStatus =
								latestTask?.status === "aborted" ||
								latestTask?.status === "failed" ||
								latestTask?.status === "completed"
									? latestTask.status
									: "aborted";
							const actualResult = parseJsonObject(latestTask?.result_json);
							const actualOutcome =
								typeof actualResult.outcome === "string"
									? (actualResult.outcome as RunOutcomeKind)
									: actualStatus === "aborted"
										? "aborted"
										: outcome;
							const actualAnswerEntryId =
								typeof actualResult.answerEntryId === "number"
									? actualResult.answerEntryId
									: answerEntryId;
							externalTerminalOutcome = {
								status: actualStatus,
								outcome: actualOutcome,
								...(actualAnswerEntryId !== undefined
									? { answerEntryId: actualAnswerEntryId }
									: {}),
							};
							committedDrain = true;
							break;
						}
						if (
							committed.acceptedCount === 1 &&
							(committed.reason.code === "stale_submission_state" ||
								committed.reason.code === "missing_submission")
						) {
							committedTurnTerminal = true;
							continue;
						}
					} else if (
						committed.acceptedCount === 0 &&
						(committed.reason.code === "stale_submission_state" ||
							committed.reason.code === "missing_submission")
					) {
						continue;
					}
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Failed to commit drain phase: ${committed.reason.message}`,
						}),
					);
				}

				committedTurnTerminal = true;
				entryId = committed.value.entryId;
				resolvedNextTaskId = committed.value.nextTaskId;
				hasStrandedFollowUp = committed.value.hasStrandedFollowUp;
			}

			if (nextQueuedFollowUp && entryId !== undefined) {
				const linkCommitted = yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "SettleSubmissions",
								submissionIds: [nextQueuedFollowUp.id],
								expectedStatus: ["placed"],
								status: "placed",
								placedEntryId: entryId,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				if (
					linkCommitted._tag === "PartialPrefix" &&
					linkCommitted.reason.code !== "stale_submission_state" &&
					!committedTurnTerminal
				) {
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Failed to link drain entry: ${linkCommitted.reason.message}`,
						}),
					);
				}
			}

			if (hasStrandedFollowUp && resolvedNextTaskId === undefined) {
				for (;;) {
					const promoState = yield* deps.journal
						.read((tx) => ({
							drainTask: tx.getTask(task.id),
							activeTurn: tx.get<ThreadTaskRow>(
								"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') LIMIT 1",
								conversationId,
								TURN_TASK_KIND,
							),
							queuedFollowUp: findNextAutoStartableQueuedFollowUp(tx),
						}))
						.pipe(Effect.mapError(mapJournalError));
					if (
						promoState.drainTask?.abort_requested === 1 ||
						promoState.activeTurn ||
						!promoState.queuedFollowUp
					) {
						break;
					}
					const promoSub = promoState.queuedFollowUp;
					const promoNowMs = yield* Clock.currentTimeMillis;
					const configured = deps.turnDefaults?.() ?? {};
					const nextModel = configured.model ?? turnInput.model;
					const nextThinking = configured.thinkingLevel ?? turnInput.thinkingLevel;
					const nextTurnInput: TurnTaskInput = {
						conversationId,
						initialSubmissionId: promoSub.id,
						...(nextModel !== undefined ? { model: nextModel } : {}),
						...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
						...(turnInput.instructions !== undefined
							? { instructions: turnInput.instructions }
							: {}),
						...(turnInput.maxTurns !== undefined ? { maxTurns: turnInput.maxTurns } : {}),
					};
					const promoOps: JournalOp[] = [
						{
							_tag: "SettleSubmissions",
							submissionIds: [promoSub.id],
							expectedStatus: ["queued"],
							status: "placed",
							settledMs: promoNowMs,
						},
					];
					if (promoSub.kind !== "continue") {
						const { payloadJson, searchText } = buildUserSubmissionEntryPayload(promoSub);
						promoOps.push({
							_tag: "AppendEntry",
							conversationId,
							kind: "user",
							createdMs: promoNowMs,
							payloadJson,
							searchText,
						});
					}
					promoOps.push({
						_tag: "UpsertTask",
						conversationId,
						kind: TURN_TASK_KIND,
						definitionVersion: TURN_DEFINITION_VERSION,
						status: "queued",
						phase: "prepare",
						inputJson: JSON.stringify(nextTurnInput),
						checkpointJson: JSON.stringify({ phase: "prepare", attempt: 1 }),
						memoJson: JSON.stringify({ turnsExecuted: 0 }),
						createdMs: promoNowMs,
						updatedMs: promoNowMs,
					});
					const promoCommitted = yield* deps.journal
						.commitBatch(promoOps, (applied) => {
							let outEntryId: number | undefined;
							let nextTaskId: number | undefined;
							for (const out of applied.outcomes) {
								if (out._tag === "AppendEntry") outEntryId = out.entryId;
								if (out._tag === "UpsertTask") nextTaskId = out.taskId;
							}
							return { entryId: outEntryId, nextTaskId };
						})
						.pipe(Effect.mapError(mapJournalError));
					if (promoCommitted._tag === "PartialPrefix") {
						if (
							promoCommitted.acceptedCount === 0 &&
							(promoCommitted.reason.code === "stale_submission_state" ||
								promoCommitted.reason.code === "missing_submission")
						) {
							continue;
						}
						break;
					}
					resolvedNextTaskId = promoCommitted.value.nextTaskId;
					if (promoCommitted.value.entryId !== undefined) {
						const linkCommitted = yield* deps.journal
							.commitBatch(
								[
									{
										_tag: "SettleSubmissions",
										submissionIds: [promoSub.id],
										expectedStatus: ["placed"],
										status: "placed",
										placedEntryId: promoCommitted.value.entryId,
									},
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));
						if (
							linkCommitted._tag === "PartialPrefix" &&
							linkCommitted.reason.code !== "stale_submission_state" &&
							!committedTurnTerminal
						) {
							return yield* Effect.fail(
								new RunnerError({
									code: "storage_failed",
									message: `Failed to link drain entry: ${linkCommitted.reason.message}`,
								}),
							);
						}
					}
					break;
				}
			}

			committedDrain = true;
			break;
		}

		if (!committedDrain) {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: "Failed to commit drain phase after retries",
				}),
			);
		}

		if (externalTerminalOutcome !== undefined) {
			yield* emitLive({
				conversationId,
				taskId: task.id,
				streaming: false,
				retrying: false,
				compacting: false,
				activeToolCount: 0,
				partialText: "",
				partialThinking: "",
				lastOutcome: externalTerminalOutcome.outcome,
			});
			return {
				taskId: task.id,
				status: externalTerminalOutcome.status,
				turnsExecuted: memo.turnsExecuted,
				outcome: externalTerminalOutcome.outcome,
				...(externalTerminalOutcome.answerEntryId !== undefined
					? { answerEntryId: externalTerminalOutcome.answerEntryId }
					: {}),
			};
		}

		yield* emitLive({
			conversationId,
			taskId: task.id,
			streaming: false,
			retrying: false,
			compacting: false,
			activeToolCount: 0,
			partialText: "",
			partialThinking: "",
			lastOutcome: outcome,
		});

		return {
			taskId: task.id,
			status:
				terminalStatus === "aborted"
					? "aborted"
					: terminalStatus === "failed"
						? "failed"
						: "completed",
			turnsExecuted: memo.turnsExecuted,
			outcome,
			...(answerEntryId !== undefined ? { answerEntryId } : {}),
			...(resolvedNextTaskId !== undefined ? { nextTurnTaskId: resolvedNextTaskId } : {}),
		};
	});
}
