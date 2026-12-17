import { textRepresentsJson } from "@hudson/protocol/canonical";
import type { ModelProviderKind } from "@hudson/protocol/harness-models";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { SseFrame } from "../sse.ts";
import {
	type InferenceProviderError,
	type InferenceRequestFrame,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	SseParseError,
	type StopReason,
	type UsageMeasurement,
} from "../types.ts";
import { isPlainRecord, type PendingToolCall, tokenCountOrNull } from "./common.ts";
import { classifyProviderFailure } from "./failures.ts";
import type { HostedSearchObserver } from "./hosted-search.ts";

type ResponseCall = PendingToolCall & { itemId?: string; confirmed: boolean };

function sameArguments(call: ResponseCall, args: string) {
	if (call.argumentsJson === args) return true;
	if (call.toolKind === "custom") return false;
	try {
		return textRepresentsJson(call.argumentsJson, JSON.parse(args));
	} catch {
		return false;
	}
}

function hasRemovedReasoningTransform(value: unknown, depth = 0): boolean {
	if (depth >= 4) return false;
	if (Array.isArray(value)) {
		return value.some((item) => hasRemovedReasoningTransform(item, depth + 1));
	}
	if (!isPlainRecord(value)) return false;
	if (
		value.reasoning_removed === true ||
		value.type === "item_removed" ||
		(typeof value.reasoning_items_removed === "number" && value.reasoning_items_removed > 0) ||
		(typeof value.removed_reasoning_items === "number" && value.removed_reasoning_items > 0)
	) {
		return true;
	}
	if (
		(value.item_type === "reasoning" || value.type === "reasoning") &&
		(value.action === "removed" || value.action === "dropped" || value.removed === true)
	) {
		return true;
	}
	return hasRemovedReasoningTransform(value.transformations, depth + 1);
}

function parseOpenAIUsage(raw: unknown): UsageMeasurement {
	if (!isPlainRecord(raw)) {
		return {
			inputTokens: null,
			outputTokens: null,
			cachedTokens: null,
			reasoningTokens: null,
			totalTokens: null,
			estimatedPlanCredits: null,
			replay: false,
		};
	}
	const inputDetails = isPlainRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
	const outputDetails = isPlainRecord(raw.output_tokens_details) ? raw.output_tokens_details : {};
	return {
		inputTokens: tokenCountOrNull(raw.input_tokens),
		outputTokens: tokenCountOrNull(raw.output_tokens),
		cachedTokens: tokenCountOrNull(inputDetails.cached_tokens),
		reasoningTokens: tokenCountOrNull(outputDetails.reasoning_tokens),
		totalTokens: tokenCountOrNull(raw.total_tokens),
		estimatedPlanCredits: null,
		replay: false,
	};
}

export interface ObserveOpenAIResponsesOptions {
	readonly requestFrame?: InferenceRequestFrame;
	readonly ttl12h?: boolean;
	readonly search?: HostedSearchObserver;
	readonly model: string;
	readonly provider?: ModelProviderKind;
	readonly profileId?: InferenceProfileId;
	readonly newEpoch?: boolean;
	readonly nowMs?: number;
}

export function observeOpenAIResponsesStream<E, R>(
	frames: Stream.Stream<SseFrame, E, R>,
	options: ObserveOpenAIResponsesOptions,
): Stream.Stream<InferenceStreamEvent, InferenceProviderError, R> {
	return Stream.callback<InferenceStreamEvent, InferenceProviderError, R>((queue) =>
		Effect.gen(function* () {
			const provider: ModelProviderKind = options.provider ?? "openai";
			let responseId = "";
			let responseModel = options.model;
			let startedEmitted = false;
			let terminalSeen = false;
			let emittedPartial = false;
			const textByOutput = new Map<number, Map<number, string>>();
			const textPart = (index: number) => {
				const existing = textByOutput.get(index);
				if (existing) return existing;
				const parts = new Map<number, string>();
				textByOutput.set(index, parts);
				return parts;
			};
			const ordered = <A>(map: Map<number, A>) =>
				[...map].sort(([a], [b]) => a - b).map(([, value]) => value);
			let reasoningSummary = "";
			const encryptedReasoning: string[] = [];
			const pictures = new Set<string>();
			const byIndex = new Map<number, ResponseCall>();
			const byItem = new Map<string, ResponseCall>();
			const byCall = new Map<string, ResponseCall>();
			const toolCallOrder: ResponseCall[] = [];
			let incompleteOutput = false;

			const callFor = (
				outputIndex: number,
				custom: boolean,
				itemId: unknown,
				callId?: unknown,
				name?: unknown,
			) => {
				const slot = byIndex.get(outputIndex);
				const item = typeof itemId === "string" && itemId ? byItem.get(itemId) : undefined;
				const call = typeof callId === "string" && callId ? byCall.get(callId) : undefined;
				let tc = slot ?? item ?? call;
				if (
					tc &&
					((item && tc !== item) ||
						(call && tc !== call) ||
						(tc.itemId && itemId !== undefined && tc.itemId !== itemId) ||
						(tc.callId && callId !== undefined && tc.callId !== callId) ||
						(tc.name && name !== undefined && tc.name !== name) ||
						(tc.toolKind === "custom") !== custom)
				) {
					incompleteOutput = true;
					return;
				}
				if (!tc) {
					tc = {
						outputIndex,
						callId: "",
						name: "",
						argumentsJson: "",
						doneEmitted: false,
						confirmed: false,
						...(custom ? { toolKind: "custom" } : {}),
					};
					toolCallOrder.push(tc);
				}
				const wasNamed = tc.name && tc.callId;
				byIndex.set(outputIndex, tc);
				if (typeof itemId === "string" && itemId) {
					tc.itemId = itemId;
					byItem.set(itemId, tc);
				}
				if (typeof callId === "string" && callId) {
					tc.callId = callId;
					byCall.set(callId, tc);
				}
				if (typeof name === "string" && name) tc.name = name;
				if (!wasNamed && tc.callId && tc.name)
					Queue.offerUnsafe(queue, {
						_tag: "ToolCallStart",
						callId: tc.callId,
						name: tc.name,
						outputIndex: tc.outputIndex,
						...(tc.toolKind ? { toolKind: tc.toolKind } : {}),
					});
				return tc;
			};

			const confirm = (tc: ResponseCall, args: unknown) => {
				if (typeof args === "string") {
					if (tc.confirmed && !sameArguments(tc, args)) {
						incompleteOutput = true;
						return;
					}
					if (!tc.confirmed) tc.argumentsJson = args;
					tc.confirmed = true;
				}
				if (tc.doneEmitted || !tc.confirmed || !tc.name || !tc.callId) return;
				tc.doneEmitted = true;
				Queue.offerUnsafe(queue, {
					_tag: "ToolCallDone",
					callId: tc.callId,
					name: tc.name,
					outputIndex: tc.outputIndex,
					argumentsJson: tc.argumentsJson,
					...(tc.toolKind ? { toolKind: tc.toolKind } : {}),
				});
			};

			const finishCall = (item: Record<string, unknown>, outputIndex: number) => {
				if (item.status !== undefined && item.status !== "completed") {
					incompleteOutput = true;
					return;
				}
				const custom = item.type === "custom_tool_call";
				const tc = callFor(outputIndex, custom, item.id, item.call_id, item.name);
				if (tc) confirm(tc, custom ? item.input : item.arguments);
			};

			const handleFrame = (frame: SseFrame): Effect.Effect<void, InferenceProviderError> =>
				Effect.suspend<void, InferenceProviderError, never>(() => {
					if (terminalSeen) return Effect.void;
					const trimmed = frame.data.trim();
					if (trimmed.length === 0 || trimmed === "[DONE]") {
						return Effect.void;
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(trimmed);
					} catch {
						return Effect.fail(
							new SseParseError({
								code: "malformed_frame",
								message: "Malformed JSON payload in OpenAI Responses SSE frame",
							}),
						);
					}
					if (!isPlainRecord(parsed)) {
						return Effect.void;
					}
					const eventType = typeof parsed.type === "string" ? parsed.type : frame.event;

					options.search?.observe(eventType, parsed);
					switch (eventType) {
						case "response.created":
						case "response.in_progress": {
							const resp = isPlainRecord(parsed.response) ? parsed.response : {};
							if (typeof resp.id === "string" && resp.id.length > 0) {
								responseId = resp.id;
							}
							if (typeof resp.model === "string" && resp.model.length > 0) {
								responseModel = resp.model;
							}
							if (!startedEmitted) {
								startedEmitted = true;
								Queue.offerUnsafe(queue, {
									_tag: "ResponseStarted",
									responseId,
									model: responseModel,
								});
							}
							return Effect.void;
						}

						case "response.output_item.added": {
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							const item = isPlainRecord(parsed.item) ? parsed.item : {};
							if (item.type === "function_call" || item.type === "custom_tool_call") {
								const custom = item.type === "custom_tool_call";
								callFor(outputIndex, custom, item.id, item.call_id, item.name);
								emittedPartial = true;
							} else if (
								item.type === "reasoning" &&
								typeof item.encrypted_content === "string" &&
								item.encrypted_content.length > 0
							) {
								encryptedReasoning.push(item.encrypted_content);
								emittedPartial = true;
								Queue.offerUnsafe(queue, {
									_tag: "ReasoningEncrypted",
									encryptedContent: item.encrypted_content,
									outputIndex,
								});
							}
							return Effect.void;
						}

						case "response.output_text.delta": {
							const delta = typeof parsed.delta === "string" ? parsed.delta : "";
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							if (delta.length > 0) {
								const content = typeof parsed.content_index === "number" ? parsed.content_index : 0;
								const parts = textPart(outputIndex);
								parts.set(content, (parts.get(content) ?? "") + delta);
								emittedPartial = true;
								Queue.offerUnsafe(queue, {
									_tag: "TextDelta",
									delta,
									outputIndex,
								});
							}
							return Effect.void;
						}

						case "response.output_text.done": {
							const index = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							const content = typeof parsed.content_index === "number" ? parsed.content_index : 0;
							if (typeof parsed.text === "string") textPart(index).set(content, parsed.text);
							return Effect.void;
						}

						case "response.reasoning_summary_text.delta":
						case "response.reasoning.delta": {
							const delta = typeof parsed.delta === "string" ? parsed.delta : "";
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							if (delta.length > 0) {
								reasoningSummary += delta;
								emittedPartial = true;
								Queue.offerUnsafe(queue, {
									_tag: "ReasoningDelta",
									delta,
									outputIndex,
								});
							}
							return Effect.void;
						}

						case "response.function_call_arguments.delta":
						case "response.custom_tool_call_input.delta": {
							const delta = typeof parsed.delta === "string" ? parsed.delta : "";
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							const tc = callFor(
								outputIndex,
								eventType === "response.custom_tool_call_input.delta",
								parsed.item_id,
							);
							if (tc && !tc.confirmed && delta.length > 0) {
								emittedPartial = true;
								if (tc.callId)
									Queue.offerUnsafe(queue, {
										_tag: "ToolCallArgumentsDelta",
										callId: tc.callId,
										delta,
										outputIndex,
									});
							}
							return Effect.void;
						}

						case "response.function_call_arguments.done":
						case "response.custom_tool_call_input.done": {
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							const custom = eventType === "response.custom_tool_call_input.done";
							const tc = callFor(outputIndex, custom, parsed.item_id);
							if (tc) confirm(tc, custom ? parsed.input : parsed.arguments);
							return Effect.void;
						}

						case "response.output_item.done": {
							const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0;
							const item = isPlainRecord(parsed.item) ? parsed.item : {};
							if (item.type === "function_call" || item.type === "custom_tool_call") {
								finishCall(item, outputIndex);
							} else if (
								item.type === "reasoning" &&
								typeof item.encrypted_content === "string" &&
								item.encrypted_content.length > 0 &&
								!encryptedReasoning.includes(item.encrypted_content)
							) {
								encryptedReasoning.push(item.encrypted_content);
								Queue.offerUnsafe(queue, {
									_tag: "ReasoningEncrypted",
									encryptedContent: item.encrypted_content,
									outputIndex,
								});
							} else if (item.type === "image_generation_call" && typeof item.result === "string") {
								pictures.add(item.result);
							} else if (item.type === "message" && Array.isArray(item.content)) {
								if (item.status === "incomplete") incompleteOutput = true;
								for (const [index, part] of item.content.entries()) {
									if (isPlainRecord(part) && typeof part.text === "string") {
										textPart(outputIndex).set(index, part.text);
									}
								}
							}
							return Effect.void;
						}

						case "response.completed":
						case "response.incomplete": {
							terminalSeen = true;
							const resp = isPlainRecord(parsed.response) ? parsed.response : {};
							if (typeof resp.id === "string" && resp.id.length > 0) {
								responseId = resp.id;
							}
							if (typeof resp.model === "string" && resp.model.length > 0) {
								responseModel = resp.model;
							}
							if (!options.newEpoch && hasRemovedReasoningTransform(resp.input_transformations)) {
								return Effect.fail(
									classifyProviderFailure({
										reasoningRemoved: true,
										partialDiscarded: emittedPartial,
										...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
										...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
									}),
								);
							}
							const finalText: string[] = [];
							if (Array.isArray(resp.output)) {
								for (let idx = 0; idx < resp.output.length; idx++) {
									const item = resp.output[idx];
									if (!isPlainRecord(item)) continue;
									if (
										item.type === "reasoning" &&
										typeof item.encrypted_content === "string" &&
										item.encrypted_content.length > 0 &&
										!encryptedReasoning.includes(item.encrypted_content)
									) {
										encryptedReasoning.push(item.encrypted_content);
									}
									if (item.type === "function_call" || item.type === "custom_tool_call") {
										if (
											eventType === "response.completed" &&
											typeof item.call_id === "string" &&
											item.call_id &&
											typeof item.name === "string" &&
											item.name &&
											typeof (item.type === "function_call" ? item.arguments : item.input) ===
												"string"
										)
											finishCall(item, idx);
										else incompleteOutput = true;
									}
									if (item.type === "image_generation_call" && typeof item.result === "string")
										pictures.add(item.result);
									if (item.type === "message" && Array.isArray(item.content)) {
										if (item.status === "incomplete") incompleteOutput = true;
										for (const part of item.content) {
											if (isPlainRecord(part) && typeof part.text === "string") {
												finalText.push(part.text);
											}
										}
									}
								}
							}
							const text = finalText.length
								? finalText.join("")
								: ordered(textByOutput)
										.map((parts) => ordered(parts).join(""))
										.join("");
							const usage = parseOpenAIUsage(resp.usage);
							let stopReason: StopReason;
							if (
								eventType === "response.incomplete" ||
								resp.status === "incomplete" ||
								incompleteOutput ||
								toolCallOrder.some((tc) => !tc.doneEmitted || !tc.name || !tc.callId)
							) {
								const details = isPlainRecord(resp.incomplete_details)
									? resp.incomplete_details
									: {};
								if (details.reason === "max_output_tokens") {
									stopReason = "length";
								} else if (details.reason === "content_filter") {
									stopReason = "content_filter";
								} else {
									stopReason = "incomplete";
								}
							} else {
								stopReason = toolCallOrder.length > 0 ? "tool_calls" : "stop";
							}

							const toolCalls =
								stopReason !== "tool_calls"
									? []
									: toolCallOrder
											.sort((a, b) => a.outputIndex - b.outputIndex)
											.map((tc) => ({
												callId: tc.callId,
												name: tc.name,
												argumentsJson: tc.argumentsJson,
												...(tc.toolKind !== undefined ? { toolKind: tc.toolKind } : {}),
											}));

							const response: InferenceResponse = {
								responseId,
								model: responseModel,
								provider,
								stopReason,
								text,
								...(reasoningSummary.length > 0 ? { reasoningSummary } : {}),
								...(encryptedReasoning.length > 0 ? { encryptedReasoning } : {}),
								toolCalls,
								...(pictures.size > 0 ? { pictures: [...pictures] } : {}),
								usage,
								...(typeof resp.service_tier === "string"
									? { serviceTier: resp.service_tier }
									: {}),
							};

							const finish = () =>
								Queue.offerUnsafe(queue, {
									_tag: "ResponseCompleted",
									...(options.requestFrame ? { requestFrame: options.requestFrame } : {}),
									responseId,
									model: responseModel,
									stopReason,
									usage,
									response,
								});
							return options.search
								? options.search.flush.pipe(Effect.tap(() => Effect.sync(finish)))
								: Effect.sync(finish).pipe(Effect.asVoid);
						}

						case "response.failed": {
							terminalSeen = true;
							const resp = isPlainRecord(parsed.response) ? parsed.response : {};
							const errObj = resp.error ?? parsed.error ?? parsed;
							return Effect.fail(
								classifyProviderFailure({
									body: errObj,
									ttl12h: options.ttl12h ?? false,
									partialDiscarded: emittedPartial,
									...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
									...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
								}),
							);
						}

						case "error": {
							terminalSeen = true;
							const errObj = parsed.error ?? parsed;
							return Effect.fail(
								classifyProviderFailure({
									body: errObj,
									ttl12h: options.ttl12h ?? false,
									partialDiscarded: emittedPartial,
									...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
									...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
								}),
							);
						}

						default:
							return Effect.void;
					}
				});

			const runEffect = Stream.runForEach(
				Stream.mapError(
					frames,
					(err): InferenceProviderError =>
						classifyProviderFailure({
							error: err,
							partialDiscarded: emittedPartial,
							...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
							...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
						}),
				),
				handleFrame,
			);

			const outcome = yield* Effect.result(
				options.search
					? runEffect.pipe(Effect.ensuring(options.search.flush.pipe(Effect.ignore)))
					: runEffect,
			);
			if (outcome._tag === "Failure") {
				Queue.failCauseUnsafe(queue, Cause.fail(outcome.failure));
				return;
			}
			if (!terminalSeen) {
				Queue.failCauseUnsafe(
					queue,
					Cause.fail(
						new InferenceRetryDeferred({
							reason: "stream_lost",
							retryAfterMs: 1_000,
							message: "OpenAI Responses stream ended without a terminal event",
							partialDiscarded: emittedPartial,
							retryOwner: "runner",
						}),
					),
				);
				return;
			}
			Queue.endUnsafe(queue);
		}),
	);
}
