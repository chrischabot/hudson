import type Anthropic from "@anthropic-ai/sdk";
import { findModelDescriptor, type ThinkingLevel } from "@hudson/protocol/harness-models";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type { UnderlyingFetch } from "../transport.ts";
import {
	InferenceConfigError,
	type InferenceContentPart,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	type InferenceStreamEvent,
	type StopReason,
	type UsageMeasurement,
} from "../types.ts";
import {
	collectCompleteFromStream,
	isPlainRecord,
	type PendingToolCall,
	tokenCountOrNull,
	toolOutputImages,
} from "./common.ts";
import { classifyProviderFailure } from "./failures.ts";

export interface AnthropicMessagesProviderConfig {
	readonly enabled: boolean;
	readonly apiKey: Redacted.Redacted<string>;
	readonly baseURL?: string;
	readonly fetch?: UnderlyingFetch;
	readonly defaultHeaders?: Record<string, string>;
	readonly clock?: Clock.Clock;
	readonly onSdkClientCreated?: (client: Anthropic) => void;
}

function convertPartsToAnthropicBlocks(
	content: string | readonly InferenceContentPart[],
): string | readonly Record<string, unknown>[] {
	if (typeof content === "string") return content;
	const images = toolOutputImages(content);
	const blocks: Record<string, unknown>[] = [];
	for (const part of content) {
		switch (part.type) {
			case "text":
				blocks.push({ type: "text", text: part.text });
				break;
			case "image":
				if (images.length) break;
				if (part.dataBase64) {
					blocks.push({
						type: "image",
						source: {
							type: "base64",
							media_type: part.mediaType,
							data: part.dataBase64,
						},
					});
				} else if (part.url) {
					blocks.push({
						type: "image",
						source: {
							type: "url",
							url: part.url,
						},
					});
				}
				break;
			case "tool_call": {
				let parsedInput: Record<string, unknown> = {};
				try {
					const raw: unknown = JSON.parse(part.argumentsJson || "{}");
					if (isPlainRecord(raw)) parsedInput = raw;
				} catch {
					parsedInput = {};
				}
				blocks.push({
					type: "tool_use",
					id: part.callId,
					name: part.name,
					input: parsedInput,
				});
				break;
			}
			case "tool_result":
				blocks.push({
					type: "tool_result",
					tool_use_id: part.callId,
					content: images.length
						? [
								...(part.output ? [{ type: "text", text: part.output }] : []),
								...images.map((image) => ({
									type: "image",
									source: { type: "base64", media_type: image.mediaType, data: image.dataBase64 },
								})),
							]
						: part.output,
					...(part.isError ? { is_error: true } : {}),
				});
				break;
			case "reasoning":
				break;
		}
	}
	return blocks;
}

const ANTHROPIC_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
type AnthropicEffort = (typeof ANTHROPIC_EFFORT_ORDER)[number];

function resolveAnthropicReasoning(
	model: string,
	effort: ThinkingLevel | undefined,
): {
	readonly thinking?: { readonly type: "adaptive" | "disabled" };
	readonly output_config?: { readonly effort: AnthropicEffort };
} {
	const descriptor = findModelDescriptor(model);
	const resolvedEffort = effort ?? descriptor?.defaultThinkingLevel ?? "high";
	if (resolvedEffort === "none") return { thinking: { type: "disabled" } };
	const normalized: AnthropicEffort = resolvedEffort === "minimal" ? "low" : resolvedEffort;
	let effective: AnthropicEffort = normalized;
	if (descriptor) {
		const supported = descriptor.thinkingLevels.filter(
			(lvl): lvl is AnthropicEffort =>
				lvl === "low" || lvl === "medium" || lvl === "high" || lvl === "xhigh" || lvl === "max",
		);
		if (supported.length > 0 && !supported.includes(effective)) {
			const targetRank = ANTHROPIC_EFFORT_ORDER.indexOf(effective);
			const lower = supported.filter((lvl) => ANTHROPIC_EFFORT_ORDER.indexOf(lvl) <= targetRank);
			effective = lower.at(-1) ?? supported[0] ?? "high";
		}
	}
	return {
		thinking: { type: "adaptive" },
		output_config: { effort: effective },
	};
}

export function makeAnthropicMessagesProvider(
	config: AnthropicMessagesProviderConfig,
): InferenceProviderService {
	let cachedAnthropicCtor: typeof Anthropic | undefined;

	const loadAnthropicSdk = (): Effect.Effect<typeof Anthropic, InferenceProviderError> => {
		if (!config.enabled) {
			return Effect.fail(
				new InferenceConfigError({
					code: "unsupported_provider",
					message: "Anthropic Messages provider requires explicit owner opt-in",
				}),
			);
		}
		if (cachedAnthropicCtor) return Effect.succeed(cachedAnthropicCtor);
		return Effect.tryPromise({
			try: async () => {
				// invariant(S4): dynamically import @anthropic-ai/sdk strictly on first opt-in turn
				const mod = await import("@anthropic-ai/sdk");
				cachedAnthropicCtor = mod.default;
				return mod.default;
			},
			catch: (error) =>
				new InferenceConfigError({
					code: "invalid_config",
					message:
						error instanceof Error
							? `Failed to load @anthropic-ai/sdk: ${error.message}`
							: "Failed to load @anthropic-ai/sdk",
				}),
		});
	};

	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const clock = config.clock ?? (yield* Clock.Clock);
				const nowMs = yield* clock.currentTimeMillis;
				const AnthropicCtor = yield* loadAnthropicSdk();

				const client = new AnthropicCtor({
					apiKey: Redacted.value(config.apiKey),
					...(config.baseURL ? { baseURL: config.baseURL } : {}),
					...(config.fetch ? { fetch: config.fetch } : {}),
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					maxRetries: 0,
				});
				config.onSdkClientCreated?.(client);

				const systemParts: string[] = [];
				if (request.instructions) systemParts.push(request.instructions);
				const messages: Record<string, unknown>[] = [];
				for (const msg of request.messages) {
					if (msg.role === "system" || msg.role === "developer") {
						if (typeof msg.content === "string") {
							systemParts.push(msg.content);
						} else {
							for (const p of msg.content) {
								if (p.type === "text") systemParts.push(p.text);
							}
						}
						continue;
					}
					messages.push({
						role: msg.role === "assistant" ? "assistant" : "user",
						content: convertPartsToAnthropicBlocks(msg.content),
					});
				}

				const tools = request.tools
					?.filter((t) => t.kind === "function")
					.map((t) => ({
						name: t.name,
						description: t.description,
						input_schema: t.parameters ?? { type: "object", properties: {} },
					}));

				const descriptor = findModelDescriptor(request.model);
				const maxTokens =
					request.maxOutputTokens ?? descriptor?.capabilities.maxOutputTokens ?? 32_768;
				const reasoningFields = resolveAnthropicReasoning(request.model, request.reasoningEffort);

				const body: Record<string, unknown> = {
					model: request.model,
					max_tokens: maxTokens,
					messages,
					stream: true,
					...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
					...(tools && tools.length > 0 ? { tools } : {}),
					...reasoningFields,
				};

				return Stream.callback<InferenceStreamEvent, InferenceProviderError>((queue) =>
					Effect.gen(function* () {
						let emittedPartial = false;
						const outcome = yield* Effect.tryPromise({
							try: async () => {
								const rawStream = await client.messages.create(
									body as unknown as Parameters<Anthropic["messages"]["create"]>[0] & {
										readonly stream: true;
									},
									request.signal ? { signal: request.signal } : undefined,
								);

								let responseId = "";
								let model = request.model;
								let text = "";
								let reasoningSummary = "";
								let inputTokens: number | null = null;
								let outputTokens: number | null = null;
								let cachedTokens: number | null = null;
								let stopReason: StopReason = "stop";
								const blockTools = new Map<number, PendingToolCall>();
								const toolOrder: PendingToolCall[] = [];

								for await (const rawEvent of rawStream as AsyncIterable<Record<string, unknown>>) {
									const eventType = rawEvent.type;
									if (eventType === "message_start" && isPlainRecord(rawEvent.message)) {
										const msg = rawEvent.message;
										if (typeof msg.id === "string") responseId = msg.id;
										if (typeof msg.model === "string") model = msg.model;
										if (isPlainRecord(msg.usage)) {
											inputTokens = tokenCountOrNull(msg.usage.input_tokens);
											outputTokens = tokenCountOrNull(msg.usage.output_tokens);
											cachedTokens = tokenCountOrNull(msg.usage.cache_read_input_tokens);
										}
										Queue.offerUnsafe(queue, {
											_tag: "ResponseStarted",
											responseId,
											model,
										});
									} else if (
										eventType === "content_block_start" &&
										isPlainRecord(rawEvent.content_block)
									) {
										const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
										const block = rawEvent.content_block;
										if (block.type === "tool_use") {
											const tc: PendingToolCall = {
												callId: typeof block.id === "string" ? block.id : `tool_${String(idx)}`,
												name: typeof block.name === "string" ? block.name : "",
												argumentsJson: "",
												outputIndex: idx,
												doneEmitted: false,
											};
											blockTools.set(idx, tc);
											toolOrder.push(tc);
											emittedPartial = true;
											Queue.offerUnsafe(queue, {
												_tag: "ToolCallStart",
												callId: tc.callId,
												name: tc.name,
												outputIndex: idx,
											});
										}
									} else if (eventType === "content_block_delta" && isPlainRecord(rawEvent.delta)) {
										const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
										const delta = rawEvent.delta;
										if (delta.type === "text_delta" && typeof delta.text === "string") {
											text += delta.text;
											emittedPartial = true;
											Queue.offerUnsafe(queue, {
												_tag: "TextDelta",
												delta: delta.text,
												outputIndex: idx,
											});
										} else if (
											delta.type === "thinking_delta" &&
											typeof delta.thinking === "string"
										) {
											reasoningSummary += delta.thinking;
											emittedPartial = true;
											Queue.offerUnsafe(queue, {
												_tag: "ReasoningDelta",
												delta: delta.thinking,
												outputIndex: idx,
											});
										} else if (
											delta.type === "input_json_delta" &&
											typeof delta.partial_json === "string"
										) {
											const tc = blockTools.get(idx);
											if (tc) {
												tc.argumentsJson += delta.partial_json;
												emittedPartial = true;
												Queue.offerUnsafe(queue, {
													_tag: "ToolCallArgumentsDelta",
													callId: tc.callId,
													delta: delta.partial_json,
													outputIndex: idx,
												});
											}
										}
									} else if (eventType === "content_block_stop") {
										const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
										const tc = blockTools.get(idx);
										if (tc && !tc.doneEmitted) {
											tc.doneEmitted = true;
											Queue.offerUnsafe(queue, {
												_tag: "ToolCallDone",
												callId: tc.callId,
												name: tc.name,
												argumentsJson: tc.argumentsJson || "{}",
												outputIndex: idx,
											});
										}
									} else if (eventType === "message_delta") {
										if (isPlainRecord(rawEvent.delta)) {
											const sr = rawEvent.delta.stop_reason;
											if (sr === "tool_use") stopReason = "tool_calls";
											else if (sr === "max_tokens") stopReason = "length";
											else if (sr === "refusal") stopReason = "content_filter";
											else if (sr === "end_turn" || sr === "stop_sequence") stopReason = "stop";
										}
										if (isPlainRecord(rawEvent.usage)) {
											const outCount = tokenCountOrNull(rawEvent.usage.output_tokens);
											if (outCount !== null) outputTokens = outCount;
										}
									}
								}

								const totalTokens =
									inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
								const usage: UsageMeasurement = {
									inputTokens,
									outputTokens,
									cachedTokens,
									reasoningTokens: null,
									totalTokens,
									estimatedPlanCredits: null,
									replay: false,
								};
								const response: InferenceResponse = {
									responseId,
									model,
									provider: "anthropic",
									stopReason:
										toolOrder.length > 0 && stopReason === "stop" ? "tool_calls" : stopReason,
									text,
									...(reasoningSummary.length > 0 ? { reasoningSummary } : {}),
									toolCalls: toolOrder.map((tc) => ({
										callId: tc.callId,
										name: tc.name,
										argumentsJson: tc.argumentsJson || "{}",
									})),
									usage,
								};
								Queue.offerUnsafe(queue, {
									_tag: "ResponseCompleted",
									responseId,
									model,
									stopReason: response.stopReason,
									usage,
									response,
								});
							},
							catch: (error) =>
								classifyProviderFailure({
									error,
									nowMs,
									partialDiscarded: emittedPartial,
									aborted: request.signal?.aborted ?? false,
								}),
						}).pipe(Effect.result);

						if (outcome._tag === "Failure") {
							Queue.failCauseUnsafe(queue, Cause.fail(outcome.failure));
							return;
						}
						Queue.endUnsafe(queue);
					}),
				);
			}),
		);

	return {
		provider: "anthropic",
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

export function AnthropicMessagesLive(
	config: AnthropicMessagesProviderConfig,
): Layer.Layer<InferenceProvider> {
	return Layer.effect(
		InferenceProvider,
		Effect.map(Clock.Clock, (clock) =>
			makeAnthropicMessagesProvider({
				...config,
				clock: config.clock ?? clock,
			}),
		),
	);
}
