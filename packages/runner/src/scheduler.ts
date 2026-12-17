import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { recoverCommittedLivePartialWithDeps } from "./scheduler/live-partial.ts";
import {
	mapJournalError,
	parseJsonObject,
	parseTurnCheckpoint,
	parseTurnInput,
	parseTurnMemo,
} from "./scheduler/parsing.ts";
import {
	buildUserSubmissionEntryPayload,
	findKeepWatermarkRecordId,
} from "./scheduler/payloads.ts";
import { stepAfterToolsPhase } from "./scheduler/phase-after-tools.ts";
import { stepDrainPhase } from "./scheduler/phase-drain.ts";
import { stepPollPhase, stepRetryPhase } from "./scheduler/phase-poll-retry.ts";
import { stepPreparePhase } from "./scheduler/phase-prepare.ts";
import { stepRequestPhase } from "./scheduler/phase-request.ts";
import { stepToolsPhase } from "./scheduler/phase-tools.ts";
import { stepFinishPhase, stepYieldPhase } from "./scheduler/phase-yield-finish.ts";
import {
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_TURNS,
	LIVE_DOCUMENT_KIND,
	type PromptAuthorityPorts,
	TOOL_TASK_KIND,
	TURN_DEFINITION_VERSION,
	TURN_TASK_KIND,
	type TurnExecutionResult,
	type TurnLiveDeltaUpdate,
	type TurnSchedulerContext,
	type TurnSchedulerDependencies,
	type TurnSchedulerService,
	type TurnTaskInput,
} from "./scheduler/types.ts";
import {
	LIVE_PARTIAL_FLUSH_CHARS,
	LIVE_PARTIAL_FLUSH_MS,
	RunnerError,
	type RunOutcomeKind,
	type TurnFinishCheckpoint,
} from "./types.ts";

export type { PromptAuthorityPorts, TurnLiveDeltaUpdate, TurnTaskInput };
export {
	buildUserSubmissionEntryPayload,
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_TURNS,
	findKeepWatermarkRecordId,
	LIVE_DOCUMENT_KIND,
	TOOL_TASK_KIND,
	TURN_DEFINITION_VERSION,
	TURN_TASK_KIND,
};

export function createTurnScheduler(deps: TurnSchedulerDependencies): TurnSchedulerService {
	const { journal } = deps;
	const defaultMaxTurns = deps.maxTurns ?? DEFAULT_MAX_TURNS;
	const defaultMaxRetries = deps.maxRetries ?? DEFAULT_MAX_RETRIES;
	const flushChars = deps.livePartialFlushChars ?? LIVE_PARTIAL_FLUSH_CHARS;
	const flushMs = deps.livePartialFlushMs ?? LIVE_PARTIAL_FLUSH_MS;

	const emitLive = (update: TurnLiveDeltaUpdate): Effect.Effect<void> =>
		deps.onLiveUpdate ? deps.onLiveUpdate(update) : Effect.void;

	const ctx: TurnSchedulerContext = {
		deps,
		defaultMaxTurns,
		defaultMaxRetries,
		flushChars,
		flushMs,
		emitLive,
	};

	const recoverCommittedLivePartial: TurnSchedulerService["recoverCommittedLivePartial"] = (
		conversationId,
		taskId,
	) => recoverCommittedLivePartialWithDeps(deps, conversationId, taskId);

	const stepTurnTask: TurnSchedulerService["stepTurnTask"] = (taskId) =>
		Effect.gen(function* () {
			const initialTask = yield* journal
				.read((tx) => tx.getTask(taskId))
				.pipe(Effect.mapError(mapJournalError));

			if (!initialTask) {
				return yield* Effect.fail(
					new RunnerError({ code: "wrong_target", message: `Turn task ${taskId} not found` }),
				);
			}
			if (initialTask.kind !== TURN_TASK_KIND) {
				return yield* Effect.fail(
					new RunnerError({
						code: "invalid_phase",
						message: `Task ${taskId} has kind "${initialTask.kind}", expected "${TURN_TASK_KIND}"`,
					}),
				);
			}

			let task: ThreadTaskRow = initialTask;
			const activeTaskId = task.id;
			const conversationId = task.conversation_id as ConversationId;
			const turnInput = parseTurnInput(task.input_json, conversationId);
			const maxTurns = turnInput.maxTurns ?? defaultMaxTurns;
			let memo = parseTurnMemo(task.memo_json);
			let checkpoint = parseTurnCheckpoint(task.checkpoint_json, task.phase);

			if (task.status === "completed" || task.status === "failed" || task.status === "aborted") {
				const parsedResult = parseJsonObject(task.result_json);
				const outcome =
					typeof parsedResult.outcome === "string"
						? (parsedResult.outcome as RunOutcomeKind)
						: memo.outcome;
				const answerEntryId =
					typeof parsedResult.answerEntryId === "number"
						? parsedResult.answerEntryId
						: memo.answerEntryId;
				return {
					taskId: activeTaskId,
					status: task.status,
					turnsExecuted: memo.turnsExecuted,
					...(outcome !== undefined ? { outcome } : {}),
					...(answerEntryId !== undefined ? { answerEntryId } : {}),
				};
			}

			for (;;) {
				const latestTask = yield* journal
					.read((tx) => tx.getTask(activeTaskId))
					.pipe(Effect.mapError(mapJournalError));
				if (!latestTask) {
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Turn task ${activeTaskId} disappeared`,
						}),
					);
				}
				task = latestTask;
				memo = parseTurnMemo(task.memo_json);
				checkpoint = parseTurnCheckpoint(task.checkpoint_json, task.phase);

				if (task.status === "completed" || task.status === "failed" || task.status === "aborted") {
					const parsedResult = parseJsonObject(task.result_json);
					const outcome =
						typeof parsedResult.outcome === "string"
							? (parsedResult.outcome as RunOutcomeKind)
							: memo.outcome;
					const answerEntryId =
						typeof parsedResult.answerEntryId === "number"
							? parsedResult.answerEntryId
							: memo.answerEntryId;
					return {
						taskId: activeTaskId,
						status: task.status,
						turnsExecuted: memo.turnsExecuted,
						...(outcome !== undefined ? { outcome } : {}),
						...(answerEntryId !== undefined ? { answerEntryId } : {}),
					};
				}

				if (
					task.abort_requested === 1 &&
					checkpoint.phase !== "finish" &&
					checkpoint.phase !== "drain"
				) {
					yield* recoverCommittedLivePartial(conversationId, task.id);
					const nowMs = yield* Clock.currentTimeMillis;
					const abortCheckpoint: TurnFinishCheckpoint = {
						phase: "finish",
						outcome: "aborted",
						...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
					};
					memo = { ...memo, outcome: "aborted" };
					const abortCommit = yield* journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: task.id,
									expectedStatus: ["queued", "running", "sleeping", "parked"],
									status: "running",
									phase: "finish",
									wakeAtMs: null,
									wakeKey: null,
									checkpointJson: JSON.stringify(abortCheckpoint),
									memoJson: JSON.stringify(memo),
									updatedMs: nowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (
						abortCommit._tag === "PartialPrefix" &&
						abortCommit.reason.code === "stale_task_state"
					) {
						continue;
					}
					checkpoint = abortCheckpoint;
				}

				const deadline =
					checkpoint.phase === "retry"
						? checkpoint.untilMs
						: checkpoint.phase === "poll"
							? checkpoint.pollAtMs
							: undefined;
				if (deadline !== undefined && deadline > (yield* Clock.currentTimeMillis)) {
					if (task.status !== "sleeping" || task.wake_at_ms !== deadline) {
						yield* journal
							.commitBatch(
								[
									{
										_tag: "TransitionTask",
										taskId: task.id,
										status: "sleeping",
										phase: checkpoint.phase,
										wakeAtMs: deadline,
										updatedMs: yield* Clock.currentTimeMillis,
									},
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));
					}
					return { taskId: task.id, status: "sleeping", turnsExecuted: memo.turnsExecuted };
				}

				let result: TurnExecutionResult | undefined;
				switch (checkpoint.phase) {
					case "prepare":
						result = yield* stepPreparePhase(ctx, {
							conversationId,
							task,
							checkpoint,
							turnInput,
							maxTurns,
							memo,
						});
						break;
					case "request":
						result = yield* stepRequestPhase(ctx, {
							conversationId,
							task,
							activeTaskId,
							checkpoint,
							turnInput,
							memo,
						});
						break;
					case "retry":
						result = yield* stepRetryPhase(ctx, { task, checkpoint });
						break;
					case "poll":
						result = yield* stepPollPhase(ctx, { conversationId, task, checkpoint, memo });
						break;
					case "tools":
						result = yield* stepToolsPhase(ctx, {
							conversationId,
							task,
							activeTaskId,
							checkpoint,
							memo,
						});
						break;
					case "afterTools":
						result = yield* stepAfterToolsPhase(ctx, { conversationId, task, checkpoint, memo });
						break;
					case "yield":
						result = yield* stepYieldPhase(ctx, {
							conversationId,
							task,
							activeTaskId,
							checkpoint,
							maxTurns,
							memo,
						});
						break;
					case "finish":
						result = yield* stepFinishPhase(ctx, { conversationId, task, checkpoint, memo });
						break;
					case "drain":
						result = yield* stepDrainPhase(ctx, {
							conversationId,
							task,
							checkpoint,
							turnInput,
							memo,
						});
						break;
				}
				if (result !== undefined) {
					return result;
				}
			}
		});

	return {
		stepTurnTask,
		recoverCommittedLivePartial,
	};
}
