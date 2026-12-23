import type {
	InferenceProviderError,
	InferenceRequest,
	InferenceResponse,
	InferenceStreamEvent,
} from "@hudson/inference/types";
import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type {
	RunnerError,
	RunOutcomeKind,
	TurnFinishCheckpoint,
	TurnRequestCheckpoint,
} from "../types.ts";
import { deferProviderRetry, recordUsageAttempt } from "./journal-ops.ts";
import {
	flushLivePartialDocument,
	recoverCommittedLivePartialWithDeps,
	retireOpenLiveDocument,
} from "./live-partial.ts";
import { mapJournalError, unknownUsageMeasurement } from "./parsing.ts";
import { makePartialViews } from "./partial-views.ts";
import type { PromptProvenance, TurnRunMemo, TurnSchedulerContext } from "./types.ts";

export function executeProviderStream(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly activeTaskId: number;
		readonly checkpoint: TurnRequestCheckpoint;
		readonly memo: TurnRunMemo;
		readonly effectiveAttempt: number;
		readonly finalRequest: InferenceRequest;
		readonly promptProvenance: PromptProvenance | undefined;
		readonly fenced: <A, E>(
			body: Effect.Effect<A, E>,
			partial?: boolean,
		) => Effect.Effect<Option.Option<A>, E | RunnerError>;
	},
): Effect.Effect<
	{ readonly kind: "break" } | { readonly kind: "completed"; readonly response: InferenceResponse },
	RunnerError
> {
	return Effect.gen(function* () {
		const { deps, flushChars, flushMs, emitLive } = ctx;
		const {
			conversationId,
			task,
			activeTaskId,
			checkpoint,
			effectiveAttempt,
			finalRequest,
			promptProvenance,
			fenced,
		} = input;
		let memo = input.memo;

		const streamStartMs = yield* Clock.currentTimeMillis;
		let partialText = "";
		let partialReasoning = "";
		let unflushedChars = 0;
		let lastFlushMs = streamStartMs;
		let liveDocumentId: number | undefined;
		let earlyStreamCutFired = false;
		let midStreamCutFired = false;
		let completedResponse: InferenceResponse | undefined;
		const streamedToolCalls = new Map<string, { name: string; argumentsJson: string }>();
		const views = makePartialViews();

		yield* emitLive({
			conversationId,
			taskId: task.id,
			streaming: true,
			retrying: false,
			compacting: false,
			activeToolCount: 0,
			partialText: "",
			partialThinking: "",
			partialViews: [],
		});

		let streamInvalidated = false;
		const consumeEvent = (event: InferenceStreamEvent): Effect.Effect<boolean, RunnerError> =>
			Effect.gen(function* () {
				const applyEvent = Effect.gen(function* () {
					const eventNowMs = yield* Clock.currentTimeMillis;
					if (deps.onStreamEvent) {
						yield* deps.onStreamEvent({ event, atMs: eventNowMs });
					}

					let deltaChars = 0;
					let changed = true;
					switch (event._tag) {
						case "ResponseStarted":
							break;
						case "TextDelta": {
							partialText += event.delta;
							deltaChars = event.delta.length;
							break;
						}
						case "ReasoningDelta": {
							partialReasoning += event.delta;
							deltaChars = event.delta.length;
							break;
						}
						case "ReasoningEncrypted":
							break;
						case "ToolCallStart": {
							streamedToolCalls.set(event.callId, {
								name: event.name,
								argumentsJson: "",
							});
							views.start(event.callId, event.name);
							deltaChars = Math.max(1, event.name.length);
							break;
						}
						case "ToolCallArgumentsDelta": {
							const existingCall = streamedToolCalls.get(event.callId);
							if (existingCall) {
								existingCall.argumentsJson += event.delta;
							}
							deltaChars = event.delta.length;
							changed = views.push(event.callId, event.delta);
							break;
						}
						case "ToolCallDone": {
							streamedToolCalls.set(event.callId, {
								name: event.name,
								argumentsJson: event.argumentsJson,
							});
							break;
						}
						case "ResponseCompleted": {
							completedResponse = event.response;
							break;
						}
					}

					if (deltaChars > 0) {
						if (changed)
							yield* emitLive({
								conversationId,
								taskId: activeTaskId,
								streaming: true,
								retrying: false,
								compacting: false,
								activeToolCount: 0,
								partialText,
								partialThinking: partialReasoning,
								partialViews: views.current(),
							});

						if (!earlyStreamCutFired) {
							earlyStreamCutFired = true;
							// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): fire earlyStream crash cut right after the first delta and strictly before any durable hudson.live partial commit.
							yield* deps.hooks.runCrashCut("earlyStream");
						}

						unflushedChars += deltaChars;
						const elapsedSinceFlush = eventNowMs - lastFlushMs;
						const hasPartialContent = partialText.length > 0 || partialReasoning.length > 0;
						const streamedChars = partialText.length + partialReasoning.length;
						// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): each flush saves the whole partial reply, so a longer reply is saved less often and a stream writes a bounded amount per second.
						const growth = Math.max(1, streamedChars / flushChars);
						if (
							hasPartialContent &&
							(unflushedChars >= Math.max(flushChars, streamedChars / 4) ||
								elapsedSinceFlush >= flushMs * growth)
						) {
							liveDocumentId = yield* flushLivePartialDocument(
								deps,
								conversationId,
								{
									v: 1,
									taskId: activeTaskId,
									attempt: effectiveAttempt,
									model: finalRequest.model,
									text: partialText,
									reasoning: partialReasoning,
									updatedMs: eventNowMs,
									...(promptProvenance ? { promptProvenance } : {}),
								},
								liveDocumentId,
							);
							unflushedChars = 0;
							lastFlushMs = eventNowMs;

							if (!midStreamCutFired) {
								midStreamCutFired = true;
								// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): fire midStream crash cut strictly after an observed durable hudson.live commit succeeds.
								yield* deps.hooks.runCrashCut("midStream");
							}
						}
					}
				});
				if (event._tag === "ResponseStarted") yield* applyEvent;
				else streamInvalidated = Option.isNone(yield* fenced(applyEvent, true));
				return !streamInvalidated;
			});

		const streamExit = yield* Stream.runForEachWhile(
			deps.provider.stream(finalRequest),
			consumeEvent,
		).pipe(
			Effect.map(() => ({ ok: true as const })),
			Effect.catch((error: InferenceProviderError | RunnerError) =>
				error._tag === "RunnerError"
					? Effect.fail(error)
					: Effect.succeed({ ok: false as const, error }),
			),
		);

		if (streamInvalidated) return { kind: "break" as const };
		if (!streamExit.ok) {
			const providerError = streamExit.error;
			const errNowMs = yield* Clock.currentTimeMillis;

			yield* recordUsageAttempt(deps, {
				conversationId,
				taskId: task.id,
				attempt: effectiveAttempt,
				discriminator: `err-${errNowMs}`,
				modelId: checkpoint.model,
				outcome:
					providerError._tag === "InferenceFailure" && providerError.code === "aborted"
						? "interrupted"
						: "failed",
				usage: unknownUsageMeasurement(),
			});

			if (
				yield* deferProviderRetry(ctx, {
					conversationId,
					taskId: task.id,
					effectiveAttempt,
					error: providerError,
				})
			)
				return { kind: "break" as const };

			const failOutcome: RunOutcomeKind =
				providerError._tag === "InferenceFailure" && providerError.code === "aborted"
					? "aborted"
					: "model_error";
			const failReason: string | undefined =
				providerError._tag === "InferenceRetryDeferred" || providerError._tag === "InferenceSuspend"
					? providerError.reason
					: providerError._tag === "InferenceFailure" && failOutcome === "model_error"
						? `${providerError.code}${providerError.status !== undefined ? `:${providerError.status}` : ""}`
						: undefined;
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: failOutcome,
				...(failReason !== undefined ? { reason: failReason } : {}),
				...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
			};
			memo = {
				...memo,
				outcome: failOutcome,
				...(failReason !== undefined ? { reason: failReason } : {}),
			};
			yield* recoverCommittedLivePartialWithDeps(deps, conversationId, task.id);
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
							updatedMs: errNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return { kind: "break" as const };
		}

		if (completedResponse === undefined) {
			// invariant(01-inference-and-credentials §2.10): a stream that closes without a terminal ResponseCompleted event is stream_lost, never a normal completed stop.
			const lostNowMs = yield* Clock.currentTimeMillis;
			yield* recordUsageAttempt(deps, {
				conversationId,
				taskId: task.id,
				attempt: effectiveAttempt,
				discriminator: `stream-lost-${lostNowMs}`,
				modelId: checkpoint.model,
				outcome: "incomplete",
				usage: unknownUsageMeasurement(),
			});
			const finishCheckpoint: TurnFinishCheckpoint = {
				phase: "finish",
				outcome: "model_error",
				reason: "stream_lost",
				...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
			};
			memo = { ...memo, outcome: "model_error", reason: "stream_lost" };
			yield* recoverCommittedLivePartialWithDeps(deps, conversationId, task.id);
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
							updatedMs: lostNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			return { kind: "break" as const };
		}

		const finalResponse: InferenceResponse = completedResponse;

		if (liveDocumentId !== undefined) {
			yield* retireOpenLiveDocument(deps, conversationId);
		}

		yield* deps.hooks.runAfterResponse({
			conversationId,
			taskId: task.id,
			response: finalResponse,
		});

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): fire afterResponse crash cut before committing the assistant entry so cut 4 reissues cleanly and commits 1 final answer.
		yield* deps.hooks.runCrashCut("afterResponse");

		yield* emitLive({
			conversationId,
			taskId: task.id,
			streaming: false,
			retrying: false,
			compacting: false,
			activeToolCount: finalResponse.toolCalls.length,
			partialText: "",
			partialThinking: "",
		});

		return { kind: "completed" as const, response: finalResponse };
	});
}
