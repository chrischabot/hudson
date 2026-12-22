import type Anthropic from "@anthropic-ai/sdk";
import { findModelDescriptor } from "@hudson/protocol/harness-models";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
	InferenceDialectRegistry,
	InferenceDialectRegistryLive,
	resolveDefaultDialect,
} from "../dialect-registry.ts";
import { guardReasoningBurst, guardRepetition } from "../guards.ts";
import { applyLeftOutToMessages, type LeftOutMemo, recordLeftOutMemo } from "../prompt-cache.ts";
import { createHudsonGuardedFetch, type UnderlyingFetch } from "../transport.ts";
import {
	HEADER_TIMEOUT_MS,
	InferenceConfigError,
	InferenceFailure,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	type StopReason,
	TransportError,
	type UsageMeasurement,
} from "../types.ts";
import {
	buildAnthropicPayloadMessages,
	buildAnthropicToolChoice,
	buildAnthropicTools,
	buildRequestFrame,
	collectCompleteFromStream,
	isPlainRecord,
	openGuardedSseEventIterable,
	orderAnthropicBlocks,
	type PendingToolCall,
	parseToolArgumentsObject,
	resolveAnthropicReasoning,
	textEncoder,
	tokenCountOrNull,
} from "./common.ts";
import { classifyProviderFailure, parseAffordableOutputTokens } from "./failures.ts";
import {
	type ActiveAnthropicBlock,
	applyAnthropicHostedSearchPolicy,
	createActiveAnthropicBlock as createActiveBlock,
	extractAnthropicSearchSources,
	finalizeAssistantRoundBlock,
	type InferenceSearchSource,
	makeAnthropicOriginStamp,
	type ToolCallWithInitial,
} from "./hosted-search.ts";

const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_BETA = "thinking-binding-controls-2026-08-01";
const ANTHROPIC_FIRST_EVENT_TIMEOUT_MS = 420_000;
const ANTHROPIC_THINKING_TIMEOUT_MS = 420_000;
const ANTHROPIC_IDLE_TIMEOUT_MS = 120_000;
const MAX_PAUSE_TURN_CONTINUATIONS = 10;

export interface AnthropicMessagesProviderConfig {
	readonly enabled: boolean;
	readonly apiKey: Redacted.Redacted<string>;
	readonly baseURL?: string;
	readonly fetch?: UnderlyingFetch;
	readonly defaultHeaders?: Record<string, string>;
	readonly headerTimeoutMs?: number;
	readonly firstEventTimeoutMs?: number;
	readonly thinkingTimeoutMs?: number;
	readonly eventIdleTimeoutMs?: number;
	readonly clock?: Clock.Clock;
	readonly onSdkClientCreated?: (client: Anthropic) => void;
}

interface AnthropicStreamAccumulator {
	readonly queue: Queue.Enqueue<InferenceStreamEvent>;
	readonly request: InferenceRequest;
	readonly nowMs: number;
	emittedPartial: boolean;
	startedEmitted: boolean;
	responseId: string;
	model: string;
	text: string;
	reasoningSummary: string;
	readonly encryptedReasoning: string[];
	inputTokens: number | null;
	outputTokens: number | null;
	cachedTokens: number | null;
	stopReason: StopReason;
	readonly allToolCalls: PendingToolCall[];
	readonly sources: Map<string, InferenceSearchSource>;
	leftOut?: LeftOutMemo;
	readonly originStamp: string;
}

interface AnthropicRoundState {
	readonly blocks: Map<number, ActiveAnthropicBlock>;
	readonly blockOrder: ActiveAnthropicBlock[];
	readonly toolCalls: ToolCallWithInitial[];
	pauseTurn: boolean;
	maxTokens: boolean;
	sawStopReason: boolean;
	sawMessageStop: boolean;
	outputTokens: number | null;
}

function handleAnthropicSseEvent(
	rawEvent: Record<string, unknown>,
	acc: AnthropicStreamAccumulator,
	round: AnthropicRoundState,
): void {
	const eventType = rawEvent.type;
	if (eventType === "error") {
		throw classifyProviderFailure({
			body: isPlainRecord(rawEvent.error) ? rawEvent.error : rawEvent,
			nowMs: acc.nowMs,
			partialDiscarded: acc.emittedPartial,
			aborted: acc.request.signal?.aborted ?? false,
		});
	}
	if (eventType === "message_start" && isPlainRecord(rawEvent.message)) {
		const msg = rawEvent.message;
		if (typeof msg.id === "string") acc.responseId = msg.id;
		if (typeof msg.model === "string") acc.model = msg.model;
		if (isPlainRecord(msg.usage)) {
			const inTok = tokenCountOrNull(msg.usage.input_tokens);
			const outTok = tokenCountOrNull(msg.usage.output_tokens);
			const cacheTok = tokenCountOrNull(msg.usage.cache_read_input_tokens);
			if (inTok !== null) acc.inputTokens = inTok;
			if (outTok !== null) round.outputTokens = outTok;
			if (cacheTok !== null) acc.cachedTokens = cacheTok;
		}
		if (!acc.startedEmitted) {
			acc.startedEmitted = true;
			Queue.offerUnsafe(acc.queue, {
				_tag: "ResponseStarted",
				responseId: acc.responseId,
				model: acc.model,
			});
		}
		return;
	}
	if (eventType === "content_block_start" && isPlainRecord(rawEvent.content_block)) {
		const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
		const active = createActiveBlock(idx, rawEvent.content_block);
		round.blocks.set(idx, active);
		round.blockOrder.push(active);
		if (active.kind === "tool_use" && active.tool) {
			round.toolCalls.push(active.tool);
			acc.emittedPartial = true;
			Queue.offerUnsafe(acc.queue, {
				_tag: "ToolCallStart",
				callId: active.tool.callId,
				name: active.tool.name,
				outputIndex: idx,
			});
		}
		return;
	}
	if (eventType === "content_block_delta" && isPlainRecord(rawEvent.delta)) {
		const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
		const delta = rawEvent.delta;
		const active = round.blocks.get(idx);
		if (delta.type === "text_delta" && typeof delta.text === "string") {
			acc.text += delta.text;
			if (active) active.text += delta.text;
			acc.emittedPartial = true;
			Queue.offerUnsafe(acc.queue, { _tag: "TextDelta", delta: delta.text, outputIndex: idx });
		} else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
			acc.reasoningSummary += delta.thinking;
			if (active) active.thinking += delta.thinking;
			acc.emittedPartial = true;
			Queue.offerUnsafe(acc.queue, {
				_tag: "ReasoningDelta",
				delta: delta.thinking,
				outputIndex: idx,
			});
		} else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
			if (active) active.signature += delta.signature;
		} else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
			if (active?.kind === "tool_use" && active.tool) {
				active.tool.argumentsJson += delta.partial_json;
				acc.emittedPartial = true;
				Queue.offerUnsafe(acc.queue, {
					_tag: "ToolCallArgumentsDelta",
					callId: active.tool.callId,
					delta: delta.partial_json,
					outputIndex: idx,
				});
			} else if (active?.kind === "server") {
				active.partialJson += delta.partial_json;
			}
		}
		return;
	}
	if (eventType === "content_block_stop") {
		const idx = typeof rawEvent.index === "number" ? rawEvent.index : 0;
		const active = round.blocks.get(idx);
		if (active?.kind === "tool_use" && active.tool && !active.tool.doneEmitted) {
			const tc = active.tool;
			let resolvedArgs: string;
			if (tc.argumentsJson.length > 0) {
				parseToolArgumentsObject(tc.argumentsJson, tc.name, tc.callId, "provider_error");
				resolvedArgs = tc.argumentsJson;
			} else if (tc.corruptInitialInput) {
				throw new InferenceFailure({
					code: "provider_error",
					message: `Malformed non-object initial input for tool_use "${tc.name}" (${tc.callId})`,
					fatal: false,
					retryOwner: "runner",
				});
			} else {
				resolvedArgs = tc.initialInputJson || "{}";
			}
			tc.argumentsJson = resolvedArgs;
			tc.doneEmitted = true;
			acc.allToolCalls.push(tc);
			Queue.offerUnsafe(acc.queue, {
				_tag: "ToolCallDone",
				callId: tc.callId,
				name: tc.name,
				argumentsJson: resolvedArgs,
				outputIndex: idx,
			});
		} else if (active?.kind === "thinking" && active.signature) {
			const encoded = JSON.stringify({
				type: "thinking",
				thinking: active.thinking,
				signature: active.signature,
				origin: acc.originStamp.split("::")[0],
				model: acc.model,
			});
			acc.encryptedReasoning.push(encoded);
			Queue.offerUnsafe(acc.queue, {
				_tag: "ReasoningEncrypted",
				encryptedContent: encoded,
				outputIndex: idx,
			});
		} else if (active?.kind === "redacted_thinking" && active.data) {
			const encoded = `redacted:${active.data}`;
			acc.encryptedReasoning.push(encoded);
			Queue.offerUnsafe(acc.queue, {
				_tag: "ReasoningEncrypted",
				encryptedContent: encoded,
				outputIndex: idx,
			});
		} else if (active?.kind === "server" && active.raw) {
			for (const src of extractAnthropicSearchSources(active.raw)) {
				acc.sources.set(src.url, src);
			}
			const blockPayload = finalizeAssistantRoundBlock(active) ?? active.raw;
			const encoded = JSON.stringify({
				type: "server_tool_block",
				origin: acc.originStamp.split("::")[0],
				model: acc.model,
				block: blockPayload,
			});
			acc.encryptedReasoning.push(encoded);
		}
		return;
	}
	if (eventType === "message_stop") {
		round.sawMessageStop = true;
		return;
	}
	if (eventType === "message_delta") {
		if (isPlainRecord(rawEvent.delta)) {
			const sr = rawEvent.delta.stop_reason;
			if (typeof sr === "string" && sr.length > 0) round.sawStopReason = true;
			if (sr === "pause_turn") round.pauseTurn = true;
			else if (sr === "model_context_window_exceeded") {
				throw new InferenceRetryDeferred({
					reason: "context_overflow",
					retryAfterMs: 0,
					message: "Anthropic model_context_window_exceeded",
					partialDiscarded: acc.emittedPartial,
					retryOwner: "compaction",
				});
			} else if (sr === "tool_use") acc.stopReason = "tool_calls";
			else if (sr === "max_tokens") {
				round.maxTokens = true;
				acc.stopReason = "length";
			} else if (sr === "refusal") acc.stopReason = "content_filter";
			else if (sr === "end_turn" || sr === "stop_sequence") acc.stopReason = "stop";
		}
		if (isPlainRecord(rawEvent.usage)) {
			const outCount = tokenCountOrNull(rawEvent.usage.output_tokens);
			if (outCount !== null) round.outputTokens = outCount;
		}
	}
}

function executeAnthropicRoundLoop(input: {
	readonly acc: AnthropicStreamAccumulator;
	readonly initialMessages: readonly Record<string, unknown>[];
	readonly buildBody: (
		msgs: readonly Record<string, unknown>[],
		maxTok: number,
	) => Record<string, unknown>;
	readonly initialMaxTokens: number;
	readonly customCreateHook:
		| {
				readonly fn: Anthropic["messages"]["create"];
				readonly ctx: Anthropic["messages"];
		  }
		| undefined;
	readonly guardedFetch: ReturnType<typeof createHudsonGuardedFetch>;
	readonly endpoint: string;
	readonly apiKey: Redacted.Redacted<string>;
	readonly betaHeader: string;
	readonly idleTimeoutMs: number;
	readonly hasImages: boolean;
	readonly rebuildMessagesForLeftOut: (
		memo: LeftOutMemo,
	) => Effect.Effect<readonly Record<string, unknown>[], InferenceFailure>;
}): Effect.Effect<void, InferenceProviderError> {
	return Effect.gen(function* () {
		const {
			acc,
			buildBody,
			customCreateHook,
			guardedFetch,
			endpoint,
			apiKey,
			betaHeader,
			idleTimeoutMs,
			hasImages,
			rebuildMessagesForLeftOut,
		} = input;
		const { request, nowMs } = acc;
		let currentMessages = [...input.initialMessages];
		let maxTokens = input.initialMaxTokens;
		let affordableRetried = false;
		let leftOutRetried = false;
		let continuations = 0;

		while (true) {
			const roundBody = buildBody(currentMessages, maxTokens);
			let eventIterable: AsyncIterable<Record<string, unknown>>;
			if (customCreateHook) {
				eventIterable = (yield* Effect.tryPromise({
					try: async () =>
						(await Reflect.apply(
							customCreateHook.fn,
							customCreateHook.ctx,
							request.signal ? [roundBody, { signal: request.signal }] : [roundBody],
						)) as AsyncIterable<Record<string, unknown>>,
					catch: (error) =>
						classifyProviderFailure({
							error,
							nowMs,
							partialDiscarded: acc.emittedPartial,
							aborted: request.signal?.aborted ?? false,
						}),
				})) as AsyncIterable<Record<string, unknown>>;
			} else {
				const openResult = yield* openGuardedSseEventIterable({
					guardedSend: guardedFetch.send(endpoint, {
						method: "POST",
						headers: makeAnthropicHeaders(apiKey, betaHeader, request.requestId),
						body: textEncoder.encode(JSON.stringify(roundBody)),
						...(request.signal ? { signal: request.signal } : {}),
					}),
					idleTimeoutMs,
					...(request.signal ? { signal: request.signal } : {}),
					nowMs,
					partialDiscarded: acc.emittedPartial,
					providerLabel: "Anthropic Messages",
					classifyFailure: classifyProviderFailure,
					onHttpError: (status, errorText) => {
						if (status === 402 && !affordableRetried) {
							const affordable = parseAffordableOutputTokens(errorText);
							if (affordable !== undefined && affordable > 0 && affordable < maxTokens) {
								affordableRetried = true;
								maxTokens = affordable;
								return "retry";
							}
						}
						return undefined;
					},
				}).pipe(Effect.result);
				if (openResult._tag === "Failure") {
					const err = openResult.failure;
					if (
						!leftOutRetried &&
						hasImages &&
						continuations === 0 &&
						err instanceof TransportError &&
						err.uploadUnfinished
					) {
						const memo = recordLeftOutMemo(request.messages, "image_upload_stalled");
						if (memo) {
							leftOutRetried = true;
							acc.leftOut = memo;
							currentMessages = [...(yield* rebuildMessagesForLeftOut(memo))];
							continue;
						}
					}
					return yield* Effect.fail(err);
				}
				if (openResult.success.kind === "retry") continue;
				eventIterable = openResult.success.iterable;
			}

			const round: AnthropicRoundState = {
				blocks: new Map(),
				blockOrder: [],
				toolCalls: [],
				pauseTurn: false,
				maxTokens: false,
				sawStopReason: false,
				sawMessageStop: false,
				outputTokens: null,
			};
			yield* Effect.tryPromise({
				try: async () => {
					for await (const rawEvent of eventIterable) handleAnthropicSseEvent(rawEvent, acc, round);
				},
				catch: (error) =>
					classifyProviderFailure({
						error,
						nowMs,
						partialDiscarded: acc.emittedPartial,
						aborted: request.signal?.aborted ?? false,
					}),
			});
			if (round.outputTokens !== null)
				acc.outputTokens = (acc.outputTokens ?? 0) + round.outputTokens;
			for (const tc of round.toolCalls) {
				if (
					!tc.doneEmitted ||
					(round.maxTokens && tc.argumentsJson === "{}" && !tc.hasInitialInput)
				) {
					return yield* Effect.fail(
						new InferenceFailure({
							code: "provider_error",
							message: `Truncated tool_use block for "${tc.name}" (${tc.callId})`,
							fatal: false,
							retryOwner: "runner",
						}),
					);
				}
			}
			if (!round.sawStopReason && !round.sawMessageStop) {
				return yield* Effect.fail(
					new InferenceRetryDeferred({
						reason: "stream_lost",
						retryAfterMs: 1_000,
						message: "Anthropic Messages stream ended without message_delta or message_stop",
						partialDiscarded: acc.emittedPartial,
						retryOwner: "runner",
					}),
				);
			}
			if (!round.pauseTurn) break;
			if (continuations >= MAX_PAUSE_TURN_CONTINUATIONS) {
				acc.stopReason = "incomplete";
				break;
			}
			continuations++;
			const assistantBlocks = round.blockOrder
				.map(finalizeAssistantRoundBlock)
				.filter((b): b is Record<string, unknown> => b !== undefined);
			if (assistantBlocks.length > 0) {
				currentMessages.push({
					role: "assistant",
					content: orderAnthropicBlocks("assistant", assistantBlocks),
				});
			}
		}
	});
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
				if (!config.enabled) {
					return yield* Effect.fail(
						new InferenceConfigError({
							code: "unsupported_provider",
							message: "Anthropic Messages provider requires explicit owner opt-in",
						}),
					);
				}

				const baseURL = (config.baseURL ?? ANTHROPIC_DEFAULT_BASE_URL).replace(/\/+$/u, "");
				const endpointOrigin = new URL(baseURL).origin;
				const endpoint = baseURL.endsWith("/v1") ? `${baseURL}/messages` : `${baseURL}/v1/messages`;
				const idleTimeoutMs = config.eventIdleTimeoutMs ?? ANTHROPIC_IDLE_TIMEOUT_MS;
				const registryOpt = yield* Effect.serviceOption(InferenceDialectRegistry);
				if (registryOpt._tag === "Some") yield* registryOpt.value.get("anthropic", baseURL);
				else resolveDefaultDialect("anthropic", baseURL);
				const hasImages = request.messages.some(
					(m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
				);

				const guardedFetch = createHudsonGuardedFetch({
					...(config.fetch ? { baseFetch: config.fetch } : {}),
					allowedOrigins: [endpointOrigin],
					...(request.capabilities ? { capabilities: request.capabilities } : {}),
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					headerTimeoutMs: config.headerTimeoutMs ?? HEADER_TIMEOUT_MS,
					firstEventTimeoutMs: config.firstEventTimeoutMs ?? ANTHROPIC_FIRST_EVENT_TIMEOUT_MS,
					thinkingTimeoutMs: config.thinkingTimeoutMs ?? ANTHROPIC_THINKING_TIMEOUT_MS,
					eventIdleTimeoutMs: idleTimeoutMs,
					...(hasImages ? { meteredUpload: true } : {}),
					clock,
				});

				let customCreateHook:
					| {
							readonly fn: Anthropic["messages"]["create"];
							readonly ctx: Anthropic["messages"];
					  }
					| undefined;
				if (config.onSdkClientCreated) {
					const AnthropicCtor = yield* loadAnthropicSdk();
					const client = new AnthropicCtor({
						apiKey: Redacted.value(config.apiKey),
						baseURL,
						fetch: guardedFetch,
						...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
						maxRetries: 0,
					});
					const originalCreate = client.messages.create;
					config.onSdkClientCreated(client);
					if (client.messages.create !== originalCreate) {
						customCreateHook = { fn: client.messages.create, ctx: client.messages };
					}
				}

				const originStamp = makeAnthropicOriginStamp(request.model, baseURL);
				const leftOutApplied = applyLeftOutToMessages(request);
				const initialReq =
					leftOutApplied.memo !== undefined
						? { ...request, messages: leftOutApplied.messages }
						: request;
				const { systemParts, messages } = yield* buildAnthropicPayloadMessages(
					initialReq,
					endpointOrigin,
				);
				const rawTools = buildAnthropicTools(initialReq, baseURL, endpointOrigin);
				const tools = applyAnthropicHostedSearchPolicy(rawTools, initialReq, baseURL);
				const toolChoice = buildAnthropicToolChoice(
					request.toolChoice,
					request.parallelToolCalls,
					tools.length > 0,
				);
				const descriptor = findModelDescriptor(request.model);
				const initialMaxTokens =
					request.maxOutputTokens ?? descriptor?.capabilities.maxOutputTokens ?? 32_768;
				const reasoningFields = resolveAnthropicReasoning(request.model, request.reasoningEffort);
				const systemPayload =
					systemParts.length > 0
						? [
								{
									type: "text",
									text: systemParts.join("\n\n"),
									...(request.purpose !== "utility"
										? { cache_control: { type: "ephemeral", ttl: "1h" } }
										: {}),
								},
							]
						: undefined;

				const buildBody = (
					currentMessages: readonly Record<string, unknown>[],
					maxTokens: number,
				) => ({
					model: request.model,
					max_tokens: maxTokens,
					messages: currentMessages,
					stream: true,
					...(systemPayload ? { system: systemPayload } : {}),
					...(tools.length > 0 ? { tools } : {}),
					...(toolChoice ? { tool_choice: toolChoice } : {}),
					...reasoningFields,
				});

				const initialFrame = buildRequestFrame(
					buildBody(messages, initialMaxTokens),
					["model", "system", "tools", "tool_choice", "thinking", "output_config", "max_tokens"],
					messages,
				);

				return Stream.callback<InferenceStreamEvent, InferenceProviderError>((queue) =>
					Effect.gen(function* () {
						const acc: AnthropicStreamAccumulator = {
							queue,
							request,
							nowMs,
							emittedPartial: false,
							startedEmitted: false,
							responseId: "",
							model: request.model,
							text: "",
							reasoningSummary: "",
							encryptedReasoning: [],
							inputTokens: null,
							outputTokens: null,
							cachedTokens: null,
							stopReason: "stop",
							allToolCalls: [],
							sources: new Map(),
							...(leftOutApplied.memo ? { leftOut: leftOutApplied.memo } : {}),
							originStamp,
						};
						const outcome = yield* executeAnthropicRoundLoop({
							acc,
							initialMessages: messages,
							buildBody,
							initialMaxTokens,
							customCreateHook,
							guardedFetch,
							endpoint,
							apiKey: config.apiKey,
							betaHeader: config.defaultHeaders?.["anthropic-beta"] ?? ANTHROPIC_BETA,
							idleTimeoutMs,
							hasImages,
							rebuildMessagesForLeftOut: (memo) =>
								Effect.map(
									buildAnthropicPayloadMessages(
										{
											...request,
											messages: applyLeftOutToMessages({ ...request, leftOut: memo }).messages,
										},
										endpointOrigin,
									),
									(res) => res.messages,
								),
						}).pipe(Effect.result);

						if (outcome._tag === "Failure") {
							Queue.failCauseUnsafe(queue, Cause.fail(outcome.failure));
							return;
						}
						const totalTokens =
							acc.inputTokens !== null && acc.outputTokens !== null
								? acc.inputTokens + acc.outputTokens
								: null;
						const usage: UsageMeasurement = {
							inputTokens: acc.inputTokens,
							outputTokens: acc.outputTokens,
							cachedTokens: acc.cachedTokens,
							reasoningTokens: null,
							totalTokens,
							estimatedPlanCredits: null,
							replay: false,
						};
						const finalStopReason =
							acc.allToolCalls.length > 0 && acc.stopReason === "stop"
								? "tool_calls"
								: acc.stopReason;
						const response: InferenceResponse = {
							responseId: acc.responseId,
							model: acc.model,
							provider: "anthropic",
							stopReason: finalStopReason,
							text: acc.text,
							...(acc.reasoningSummary ? { reasoningSummary: acc.reasoningSummary } : {}),
							...(acc.encryptedReasoning.length > 0
								? { encryptedReasoning: acc.encryptedReasoning }
								: {}),
							...(acc.sources.size > 0 ? { sources: [...acc.sources.values()] } : {}),
							...(acc.leftOut ? { leftOut: acc.leftOut } : {}),
							...(acc.originStamp ? { thoughtSignatures: { _origin: acc.originStamp } } : {}),
							toolCalls: acc.allToolCalls.map((tc) => ({
								callId: tc.callId,
								name: tc.name,
								argumentsJson: tc.argumentsJson,
							})),
							usage,
						};
						Queue.offerUnsafe(queue, {
							_tag: "ResponseCompleted",
							requestFrame: initialFrame,
							responseId: acc.responseId,
							model: acc.model,
							stopReason: finalStopReason,
							usage,
							response,
						});
						Queue.endUnsafe(queue);
					}),
				).pipe(guardRepetition(), guardReasoningBurst({ clock }));
			}),
		);

	return {
		provider: "anthropic",
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

function makeAnthropicHeaders(
	apiKey: Redacted.Redacted<string>,
	betaHeader: string,
	requestId: string,
): Headers {
	return new Headers({
		"x-api-key": Redacted.value(apiKey),
		"anthropic-version": ANTHROPIC_VERSION,
		"anthropic-beta": betaHeader,
		"content-type": "application/json",
		accept: "text/event-stream",
		"x-client-request-id": requestId,
	});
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
	).pipe(Layer.provide(InferenceDialectRegistryLive));
}
