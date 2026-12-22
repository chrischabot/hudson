import type { ToolReplayClass } from "@hudson/agent/types";
import type {
	InferenceProviderError,
	InferenceResponse,
	UsageMeasurement,
} from "@hudson/inference/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { PromptSourceMask } from "@hudson/protocol/executive";
import type { ConversationId } from "@hudson/protocol/ids";
import type {
	JournalOp,
	ThreadSubmissionRow,
	ThreadTaskRow,
	UsageOutcome,
} from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { ToolTaskInput } from "../tool-runner.ts";
import {
	RunnerError,
	type RunOutcomeKind,
	type ToolTaskCheckpoint,
	type TurnCheckpoint,
	type TurnFinishCheckpoint,
	type TurnRetryCheckpoint,
	type TurnToolSlot,
	type TurnToolsCheckpoint,
	type TurnYieldCheckpoint,
} from "../types.ts";
import { retireOpenLiveDocument } from "./live-partial.ts";
import {
	makeUsageSettlementKey,
	mapJournalError,
	parseArgumentsObject,
	parseJsonObject,
} from "./parsing.ts";
import {
	buildAssistantEntryPayload,
	buildUserSubmissionEntryPayload,
	computeSplitRetryPlan,
	guardedReasoningBurstDeferred,
	guardedRepetitionFailure,
} from "./payloads.ts";
import {
	type PrefixTool,
	type PromptProvenance,
	TOOL_TASK_KIND,
	type TurnRunMemo,
	type TurnSchedulerContext,
	type TurnSchedulerDependencies,
} from "./types.ts";

export function recordUsageAttempt(
	deps: TurnSchedulerDependencies,
	input: {
		readonly conversationId: number;
		readonly taskId: number;
		readonly attempt: number;
		readonly discriminator: string;
		readonly modelId: string;
		readonly outcome: UsageOutcome;
		readonly usage: UsageMeasurement;
	},
): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const settlementKey = makeUsageSettlementKey(
			deps.threadId,
			input.conversationId,
			input.taskId,
			input.attempt,
			input.discriminator,
		);
		const committed = yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "RecordUsageAttempt",
						conversationId: input.conversationId,
						taskId: input.taskId,
						attempt: input.attempt,
						settlementKey,
						providerId: deps.provider.provider,
						modelId: input.modelId,
						outcome: input.outcome,
						inputTokens: input.usage.inputTokens,
						outputTokens: input.usage.outputTokens,
						cachedTokens: input.usage.cachedTokens,
						reasoningTokens: input.usage.reasoningTokens,
						createdMs: nowMs,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));
		if (committed._tag === "PartialPrefix" && committed.reason.code !== "idempotency_conflict") {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to record usage attempt: ${committed.reason.message}`,
				}),
			);
		}
	});
}

export function placeQueuedSteersAtBoundary(
	deps: TurnSchedulerDependencies,
	conversationId: number,
	turnTaskId: number,
): Effect.Effect<number, RunnerError> {
	return Effect.gen(function* () {
		for (let attempt = 0; attempt < 5; attempt++) {
			const queued = yield* deps.journal
				.read((tx) =>
					tx.all<ThreadSubmissionRow>(
						"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' ORDER BY id ASC",
						conversationId,
					),
				)
				.pipe(Effect.mapError(mapJournalError));

			const writes: ThreadSubmissionRow[] = [];
			const steers: ThreadSubmissionRow[] = [];
			for (const sub of queued) {
				if (sub.kind === "passive_write") {
					writes.push(sub);
				} else if (sub.kind === "steer") {
					steers.push(sub);
				}
			}

			// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): place queued passive_write entries before eligible steers in original queue order at the post-tools boundary.
			const ordered = [...writes, ...steers];
			if (ordered.length === 0) return 0;

			const nowMs = yield* Clock.currentTimeMillis;
			const ops: JournalOp[] = [
				{
					_tag: "SettleSubmissions",
					submissionIds: ordered.map((s) => s.id),
					expectedStatus: ["queued"],
					status: "placed",
					settledMs: nowMs,
				},
			];
			for (const sub of ordered) {
				const { payloadJson, searchText } = buildUserSubmissionEntryPayload(sub);
				ops.push({
					_tag: "AppendEntry",
					conversationId,
					kind: "user",
					turnId: turnTaskId,
					byTaskId: turnTaskId,
					createdMs: nowMs,
					payloadJson,
					searchText,
				});
			}

			const committed = yield* deps.journal
				.commitBatch(ops, (applied) => {
					const mintedEntryIds: number[] = [];
					for (const out of applied.outcomes) {
						if (out._tag === "AppendEntry") {
							mintedEntryIds.push(out.entryId);
						}
					}
					return mintedEntryIds;
				})
				.pipe(Effect.mapError(mapJournalError));

			if (committed._tag === "PartialPrefix") {
				if (
					committed.acceptedCount === 0 &&
					(committed.reason.code === "stale_submission_state" ||
						committed.reason.code === "missing_submission")
				) {
					continue;
				}
				return yield* Effect.fail(
					new RunnerError({
						code: "storage_failed",
						message: `Failed to place queued steers: ${committed.reason.message}`,
					}),
				);
			}

			const linkOps: JournalOp[] = [];
			for (let idx = 0; idx < ordered.length; idx++) {
				const sub = ordered[idx];
				const entryId = committed.value[idx];
				if (sub !== undefined && entryId !== undefined) {
					linkOps.push({
						_tag: "SettleSubmissions",
						submissionIds: [sub.id],
						expectedStatus: ["placed"],
						status: "placed",
						placedEntryId: entryId,
					});
				}
			}
			if (linkOps.length > 0) {
				const linkCommitted = yield* deps.journal
					.commitBatch(linkOps, () => undefined)
					.pipe(Effect.mapError(mapJournalError));
				if (
					linkCommitted._tag === "PartialPrefix" &&
					linkCommitted.reason.code !== "stale_submission_state"
				) {
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Failed to link queued steers: ${linkCommitted.reason.message}`,
						}),
					);
				}
			}

			return ordered.length;
		}

		return yield* Effect.fail(
			new RunnerError({
				code: "storage_failed",
				message: "Failed to place queued steers after retries",
			}),
		);
	});
}

export function commitModelResponse(
	deps: TurnSchedulerDependencies,
	input: {
		readonly task: ThreadTaskRow;
		readonly conversationId: ConversationId;
		readonly attempt: number;
		readonly response: InferenceResponse;
		readonly opsReceiptsOnly: boolean;
		readonly promptProvenance?: PromptProvenance;
		readonly prefixEpoch?: number;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<{ readonly checkpoint: TurnCheckpoint; readonly memo: TurnRunMemo }, RunnerError> {
	return Effect.gen(function* () {
		const { journal, tools, threadId } = deps;
		const nowMs = yield* Clock.currentTimeMillis;
		const resolvedPrefixEpoch =
			input.prefixEpoch ??
			(yield* journal
				.read((tx) => tx.getContext(input.conversationId)?.prefix_epoch)
				.pipe(Effect.catch(() => Effect.succeed(undefined))));
		const { stopReason } = input.response;
		const incomplete =
			stopReason === "length" || stopReason === "content_filter" || stopReason === "incomplete";
		const terminal = incomplete || stopReason === "aborted" || stopReason === "error";
		const { payloadJson, searchText } = buildAssistantEntryPayload(
			terminal ? { ...input.response, toolCalls: [] } : input.response,
			input.opsReceiptsOnly,
			input.promptProvenance,
			resolvedPrefixEpoch,
		);
		const nextTurnsExecuted = input.memo.turnsExecuted + 1;
		const settlementKey = makeUsageSettlementKey(
			threadId,
			input.conversationId,
			input.task.id,
			input.attempt,
			input.response.responseId,
		);

		const usageOutcome: UsageOutcome =
			stopReason === "aborted"
				? "interrupted"
				: stopReason === "error"
					? "failed"
					: incomplete
						? "incomplete"
						: "completed";

		const nextMemo: TurnRunMemo = {
			...input.memo,
			turnsExecuted: nextTurnsExecuted,
			lastResponseId: input.response.responseId,
		};

		const ops: JournalOp[] = [
			{
				_tag: "AppendEntry",
				conversationId: input.conversationId,
				kind: "assistant",
				turnId: input.task.id,
				byTaskId: input.task.id,
				createdMs: nowMs,
				payloadJson,
				searchText,
			},
			{
				_tag: "RecordUsageAttempt",
				conversationId: input.conversationId,
				taskId: input.task.id,
				attempt: input.attempt,
				settlementKey,
				providerId: input.response.provider,
				modelId: input.response.model,
				outcome: usageOutcome,
				inputTokens: input.response.usage.inputTokens,
				outputTokens: input.response.usage.outputTokens,
				cachedTokens: input.response.usage.cachedTokens,
				reasoningTokens: input.response.usage.reasoningTokens,
				createdMs: nowMs,
			},
			{
				_tag: "UpdateContext",
				conversationId: input.conversationId,
				lastRequestMs: nowMs,
				lastInputTokens: input.response.usage.inputTokens,
				lastCachedTokens: input.response.usage.cachedTokens,
			},
		];

		if (terminal) {
			const outcome: RunOutcomeKind = stopReason === "aborted" ? "aborted" : "model_error";
			const failure = { outcome, ...(incomplete ? { reason: stopReason } : {}) };
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				...failure,
			};
			ops.push({
				_tag: "TransitionTask",
				taskId: input.task.id,
				status: "running",
				phase: "finish",
				checkpointJson: JSON.stringify(finishCheckpoint),
				memoJson: JSON.stringify({ ...nextMemo, ...failure }),
				updatedMs: nowMs,
			});
			const committed = yield* journal
				.commitBatch(ops, (applied) => {
					const appendOut = applied.outcomes[0];
					return appendOut && outTagIsAppendEntry(appendOut) ? appendOut.entryId : 0;
				})
				.pipe(Effect.mapError(mapJournalError));
			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					new RunnerError({
						code: "storage_failed",
						message: `Failed to commit terminal assistant response: ${committed.reason.message}`,
					}),
				);
			}
			const answerEntryId = committed.value > 0 ? committed.value : undefined;
			const stampedCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome,
				...(answerEntryId !== undefined ? { answerEntryId } : {}),
			};
			const stampedMemo: TurnRunMemo = {
				...nextMemo,
				...failure,
				...(answerEntryId !== undefined ? { answerEntryId } : {}),
			};
			yield* journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: input.task.id,
							status: "running",
							phase: "finish",
							checkpointJson: JSON.stringify(stampedCheckpoint),
							memoJson: JSON.stringify(stampedMemo),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return { checkpoint: stampedCheckpoint, memo: stampedMemo };
		}

		if (input.response.toolCalls.length > 0) {
			const roundSize = input.response.toolCalls.length;
			const initialSlots: TurnToolSlot[] = [];
			for (const call of input.response.toolCalls) {
				const registered = yield* tools.get(call.name);
				const resolvedToolKind: "function" | "custom" | undefined =
					call.toolKind ??
					(registered?.kind === "custom"
						? "custom"
						: registered?.kind === "function"
							? "function"
							: undefined);
				const parsedArgs = parseArgumentsObject(call.argumentsJson, resolvedToolKind === "custom");
				const replayClass: ToolReplayClass = registered
					? registered.resolveReplay
						? registered.resolveReplay(parsedArgs)
						: registered.policy.replay
					: "unrepeatable";
				initialSlots.push({
					callId: call.callId,
					name: call.name,
					argumentsJson: call.argumentsJson,
					...(resolvedToolKind !== undefined ? { toolKind: resolvedToolKind } : {}),
					status: "pending",
					replayClass,
				});
				const toolInput: ToolTaskInput = {
					callId: call.callId,
					toolName: call.name,
					...(resolvedToolKind !== undefined ? { toolKind: resolvedToolKind } : {}),
					roundSize,
					argumentsJson: call.argumentsJson,
					replayClass,
					assistantEntryId: 0,
					turnTaskId: input.task.id,
				};
				const toolCheckpoint: ToolTaskCheckpoint = {
					callId: call.callId,
					toolName: call.name,
					...(resolvedToolKind !== undefined ? { toolKind: resolvedToolKind } : {}),
					roundSize,
					finalArgs: parsedArgs,
					replayClass,
					intentCommitted: false,
				};
				ops.push({
					_tag: "UpsertTask",
					conversationId: input.conversationId,
					ownerTaskId: input.task.id,
					kind: TOOL_TASK_KIND,
					definitionVersion: 1,
					status: "queued",
					phase: "prepare",
					inputJson: JSON.stringify(toolInput),
					checkpointJson: JSON.stringify(toolCheckpoint),
					createdMs: nowMs,
					updatedMs: nowMs,
				});
			}

			const pendingCallIds = initialSlots.map((slot) => slot.callId);
			const initialToolsCheckpoint: TurnToolsCheckpoint = {
				phase: "tools",
				assistantEntryId: 0,
				toolTaskIds: [],
				pendingCallIds,
				slots: initialSlots,
			};
			ops.push({
				_tag: "TransitionTask",
				taskId: input.task.id,
				status: "running",
				phase: "tools",
				checkpointJson: JSON.stringify(initialToolsCheckpoint),
				memoJson: JSON.stringify(nextMemo),
				updatedMs: nowMs,
			});

			// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): commit assistant entry, usage, all child hudson.tool tasks, and transition to tools phase in one atomic batch.
			const committed = yield* journal
				.commitBatch(ops, (applied) => {
					let assistantEntryId = 0;
					const toolTaskIds: number[] = [];
					for (const out of applied.outcomes) {
						if (out._tag === "AppendEntry" && assistantEntryId === 0) {
							assistantEntryId = out.entryId;
						} else if (out._tag === "UpsertTask") {
							toolTaskIds.push(out.taskId);
						}
					}
					return { assistantEntryId, toolTaskIds };
				})
				.pipe(Effect.mapError(mapJournalError));

			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					new RunnerError({
						code: "storage_failed",
						message: `Failed to commit assistant tool round: ${committed.reason.message}`,
					}),
				);
			}

			const { assistantEntryId, toolTaskIds } = committed.value;
			const stampedSlots: TurnToolSlot[] = initialSlots.map((slot, idx) => {
				const mintedTaskId = toolTaskIds[idx];
				return mintedTaskId !== undefined ? { ...slot, taskId: mintedTaskId } : slot;
			});
			const stampedCheckpoint: TurnToolsCheckpoint = {
				phase: "tools",
				assistantEntryId,
				toolTaskIds,
				pendingCallIds,
				slots: stampedSlots,
			};
			yield* journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: input.task.id,
							status: "running",
							phase: "tools",
							checkpointJson: JSON.stringify(stampedCheckpoint),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));

			return { checkpoint: stampedCheckpoint, memo: nextMemo };
		}

		const initialYieldCheckpoint: TurnYieldCheckpoint = {
			phase: "yield",
			answerEntryId: 0,
			hookTaskIds: [],
		};
		ops.push({
			_tag: "TransitionTask",
			taskId: input.task.id,
			status: "running",
			phase: "yield",
			checkpointJson: JSON.stringify(initialYieldCheckpoint),
			memoJson: JSON.stringify(nextMemo),
			updatedMs: nowMs,
		});

		const committed = yield* journal
			.commitBatch(ops, (applied) => {
				const out = applied.outcomes[0];
				return out && out._tag === "AppendEntry" ? out.entryId : 0;
			})
			.pipe(Effect.mapError(mapJournalError));

		if (committed._tag === "PartialPrefix") {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to commit assistant answer: ${committed.reason.message}`,
				}),
			);
		}

		const answerEntryId = committed.value;
		const stampedYield: TurnYieldCheckpoint = {
			phase: "yield",
			answerEntryId,
			hookTaskIds: [],
		};
		const stampedMemo: TurnRunMemo = {
			...nextMemo,
			answerEntryId,
		};
		yield* journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId: input.task.id,
						status: "running",
						phase: "yield",
						checkpointJson: JSON.stringify(stampedYield),
						memoJson: JSON.stringify(stampedMemo),
						updatedMs: nowMs,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));

		return { checkpoint: stampedYield, memo: stampedMemo };
	});
}

function outTagIsAppendEntry(out: {
	readonly _tag: string;
}): out is { readonly _tag: "AppendEntry"; readonly entryId: number } {
	return out._tag === "AppendEntry";
}

export function commitFinishTurn(
	deps: TurnSchedulerDependencies,
	taskId: number,
	memo: TurnRunMemo,
	outcome: RunOutcomeKind,
	reason: string,
): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId,
						status: "running",
						phase: "finish",
						checkpointJson: JSON.stringify({ phase: "finish", outcome, reason }),
						memoJson: JSON.stringify({ ...memo, outcome, reason }),
						updatedMs: yield* Clock.currentTimeMillis,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));
	});
}

export function deferProviderRetry(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly taskId: number;
		readonly effectiveAttempt: number;
		readonly error: InferenceProviderError | RunnerError | "checkpoint_length" | "mission_hold";
		readonly compaction?: boolean;
	},
): Effect.Effect<boolean, RunnerError> {
	return Effect.gen(function* () {
		const { deps, emitLive } = ctx;
		const { conversationId, taskId, effectiveAttempt, error, compaction = false } = input;
		const now = yield* Clock.currentTimeMillis;
		let retryError = error;
		if (
			typeof error !== "string" &&
			(error._tag === "SseParseError" || error._tag === "TransportError")
		) {
			const { classifyProviderFailure } = yield* Effect.promise(
				() => import("@hudson/inference/providers"),
			);
			retryError = classifyProviderFailure({ error, nowMs: now });
		}

		if (guardedRepetitionFailure(retryError)) {
			yield* retireOpenLiveDocument(deps, conversationId);
			return false;
		}

		const burst = guardedReasoningBurstDeferred(retryError);
		const taskRow = yield* deps.journal
			.read((tx) => tx.getTask(taskId))
			.pipe(Effect.catch(() => Effect.succeed(undefined)));
		const memoObj = parseJsonObject(taskRow?.memo_json);
		const turnsExecuted = typeof memoObj.turnsExecuted === "number" ? memoObj.turnsExecuted : 0;

		if (burst.matched) {
			if (burst.partialDiscarded || memoObj.reasoningBurstRetriedTurn === turnsExecuted) {
				return false;
			}
			const nextMemo = { ...memoObj, reasoningBurstRetriedTurn: turnsExecuted };
			const retry: TurnRetryCheckpoint = {
				phase: "retry",
				attempt: effectiveAttempt,
				untilMs: now,
			};
			yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId,
							status: "sleeping",
							phase: "retry",
							wakeAtMs: now,
							wakeKey: null,
							checkpointJson: JSON.stringify(retry),
							memoJson: JSON.stringify(nextMemo),
							updatedMs: now,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			yield* emitLive({
				conversationId,
				taskId,
				streaming: false,
				retrying: true,
				compacting: false,
				activeToolCount: 0,
				partialText: "",
				partialThinking: "",
			});
			return true;
		}

		const { untilMs, nextMemoObj } = computeSplitRetryPlan({
			threadId: deps.threadId,
			taskId,
			effectiveAttempt,
			now,
			turnsExecuted,
			memoObj,
			rawError: error,
			retryError,
			compaction,
			...(deps.maxRetries !== undefined ? { maxRetries: deps.maxRetries } : {}),
		});

		if (untilMs === undefined) return false;
		if (
			typeof error !== "string" &&
			error._tag === "InferenceRetryDeferred" &&
			error.partialDiscarded
		)
			yield* retireOpenLiveDocument(deps, conversationId);
		const isOverflowRetry =
			typeof retryError !== "string" &&
			retryError._tag === "InferenceRetryDeferred" &&
			retryError.retryOwner === "compaction";
		const suspension =
			typeof retryError !== "string" && retryError._tag === "InferenceSuspend"
				? retryError.reason
				: undefined;
		const inferenceHold =
			suspension === "auth_required"
				? "auth_required"
				: suspension === "budget_paused"
					? "budget"
					: suspension === "plan_limited"
						? "usage_limit"
						: undefined;
		const retry: TurnRetryCheckpoint = {
			phase: "retry",
			...(error === "mission_hold" ? { admissionHold: true } : {}),
			...(inferenceHold ? { inferenceHold } : {}),
			...(isOverflowRetry ? { overflow: true } : {}),
			attempt: effectiveAttempt,
			untilMs: Math.max(now, untilMs),
		};
		yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId,
						status: "sleeping",
						phase: "retry",
						wakeAtMs: retry.untilMs,
						wakeKey: null,
						checkpointJson: JSON.stringify(retry),
						...(nextMemoObj !== undefined ? { memoJson: JSON.stringify(nextMemoObj) } : {}),
						updatedMs: now,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));
		yield* emitLive({
			conversationId,
			taskId,
			streaming: false,
			retrying: true,
			compacting: false,
			activeToolCount: 0,
			partialText: "",
			partialThinking: "",
		});
		return true;
	});
}

export function verifyRequestAuthority(
	deps: TurnSchedulerDependencies,
	declarations: readonly (typeof PrefixTool.Type)[],
	privacy: typeof PromptSourceMask.Type | undefined,
	forgetWatermark: number,
	loadedNames: readonly string[] = [],
): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		if (!deps.forgetWatermark) return;
		const current = yield* deps.tools.listExposed({ loadedNames });
		const mounted = new Set(current.map((t) => canonicalJson(t)));
		if (
			(!privacy && (yield* deps.forgetWatermark()) !== forgetWatermark) ||
			declarations.some((t) => !mounted.has(canonicalJson(t)))
		)
			return yield* new RunnerError({
				code: "invalid_phase",
				message: "Prompt authority changed before inference.",
			});
	});
}
