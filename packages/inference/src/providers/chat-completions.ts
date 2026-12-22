import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type OpenAI from "openai";
import {
	buildChatCompletionsToolChoice,
	buildChatCompletionsTools,
	convertChatCompletionsMessages,
	detectRejectedOptionalParam,
	InferenceDialectRegistry,
	InferenceDialectRegistryLive,
	isOpenRouterBaseUrl,
	resolveDefaultDialect,
	type WireDialectPreset,
} from "../dialect-registry.ts";
import { guardReasoningBurst, guardRepetition } from "../guards.ts";
import { type LeftOutMemo, recordLeftOutMemo } from "../prompt-cache.ts";
import { parseSseStream } from "../sse.ts";
import {
	createHudsonGuardedFetch,
	type HudsonGuardedFetchConfig,
	parseRetryAfterMs,
	type UnderlyingFetch,
} from "../transport.ts";
import {
	CredentialError,
	EVENT_IDLE_TIMEOUT_MS,
	HEADER_TIMEOUT_MS,
	InferenceFailure,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceRequestFrame,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	type ModelCapabilities,
	type RunnerBinding,
	type RunnerCredentials,
	type StopReason,
	type TokenGrant,
	TransportError,
	type UsageMeasurement,
} from "../types.ts";
import { buildRequestFrame, collectCompleteFromStream, isPlainRecord } from "./common.ts";
import { classifyProviderFailure, parseAffordableOutputTokens } from "./failures.ts";

const DEFAULT_MAX_TOKENS = 16_384;
const MIN_AFFORDABLE_OUTPUT_TOKENS = 64;

export interface ChatCompletionsProviderConfig {
	readonly dialect?: WireDialectPreset;
	readonly providerKind?: InferenceRequest["provider"];
	readonly baseURL?: string;
	readonly apiKey?: Redacted.Redacted<string>;
	readonly credentials?: RunnerCredentials;
	readonly binding?: RunnerBinding;
	readonly getGrant?: (
		request: InferenceRequest,
	) => Effect.Effect<TokenGrant, InferenceProviderError>;
	readonly baseFetch?: UnderlyingFetch;
	readonly defaultHeaders?: Record<string, string>;
	readonly capabilities?: Partial<ModelCapabilities> | (() => Partial<ModelCapabilities>);
	readonly headerTimeoutMs?: number;
	readonly firstEventTimeoutMs?: number;
	readonly thinkingTimeoutMs?: number;
	readonly eventIdleTimeoutMs?: number;
	readonly openRouterReferer?: string;
	readonly openRouterTitle?: string;
	readonly clock?: Clock.Clock;
	readonly onSdkClientCreated?: (client: OpenAI) => void;
}

export function resolveChatCompletionsEndpoint(baseUrl: string, chatPath: string): string {
	const trimmed = baseUrl.replace(/\/+$/u, "");
	const cleanPath = chatPath.startsWith("/") ? chatPath : `/${chatPath}`;
	if (trimmed.endsWith(cleanPath)) return trimmed;
	return `${trimmed}${cleanPath}`;
}

function mapChatStopReason(reason: unknown): StopReason {
	if (reason === "stop") return "stop";
	if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
	if (reason === "length") return "length";
	if (reason === "content_filter") return "content_filter";
	return "stop";
}

function isImageRelatedError(status: number, body: string): boolean {
	if (status !== 400 && status !== 413 && status !== 422) return false;
	return /(?:image|vision|multimodal|exceed|too\s+many\s+images)/iu.test(body);
}

export function makeChatCompletionsProvider(
	config: ChatCompletionsProviderConfig,
): InferenceProviderService {
	let cachedOpenAICtor: typeof OpenAI | undefined;
	const learnedStrippedParams = new Map<string, Set<string>>();

	const loadOpenAISdk = (): Effect.Effect<typeof OpenAI, InferenceProviderError> =>
		Effect.tryPromise({
			try: async () => {
				if (cachedOpenAICtor) return cachedOpenAICtor;
				const mod = await import("openai");
				cachedOpenAICtor = mod.default;
				return mod.default;
			},
			catch: (error) =>
				new InferenceFailure({
					code: "provider_error",
					message: `Unable to load OpenAI SDK dynamically: ${error instanceof Error ? error.message : String(error)}`,
					fatal: true,
					retryOwner: "none",
				}),
		});

	const resolveToken = (
		request: InferenceRequest,
	): Effect.Effect<TokenGrant | undefined, InferenceProviderError> => {
		if (config.apiKey) {
			return Effect.succeed({
				accessToken: config.apiKey,
				tokenId: "chat-completions-key",
				expiresAtMs: Number.MAX_SAFE_INTEGER,
				generation: 1,
				shortGrant: false,
				profileId: "profile_chat_completions" as TokenGrant["profileId"],
			});
		}
		if (config.getGrant) return config.getGrant(request);
		if (config.credentials && config.binding) {
			const purpose = request.purpose === "admission" ? "turn" : request.purpose;
			return config.credentials.token({
				binding: config.binding,
				...(purpose !== undefined ? { purpose } : {}),
			});
		}
		return Effect.succeed(undefined);
	};

	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const clock = config.clock ?? (yield* Clock.Clock);
				const nowMs = yield* clock.currentTimeMillis;
				const preset = request.dialect ?? config.dialect ?? "custom";
				const rawBaseUrl = request.baseUrl ?? config.baseURL;
				const registryOpt = yield* Effect.serviceOption(InferenceDialectRegistry);
				const dialect = Option.isSome(registryOpt)
					? yield* registryOpt.value.get(preset, rawBaseUrl)
					: resolveDefaultDialect(preset, rawBaseUrl);
				const baseUrl = (rawBaseUrl ?? dialect.defaultBaseUrl).replace(/\/+$/u, "");
				const endpoint = resolveChatCompletionsEndpoint(baseUrl, dialect.chatPath);
				const grant = yield* resolveToken(request);

				if (!grant && preset !== "ollama" && preset !== "lmstudio" && preset !== "custom") {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `ChatCompletions (${dialect.id}) credentials are missing`,
						}),
					);
				}

				const stripKey = `${new URL(endpoint).origin}::${request.model}`;
				const learned = learnedStrippedParams.get(stripKey);
				const strippedSet = new Set<string>(learned ? [...learned] : []);
				const caps: Partial<ModelCapabilities> = {
					...(typeof config.capabilities === "function"
						? config.capabilities()
						: config.capabilities),
					...request.capabilities,
				};

				const guardedConfig: HudsonGuardedFetchConfig = {
					...(config.baseFetch ? { baseFetch: config.baseFetch } : {}),
					allowedOrigins: [new URL(endpoint).origin],
					capabilities: caps,
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					headerTimeoutMs: config.headerTimeoutMs ?? HEADER_TIMEOUT_MS,
					firstEventTimeoutMs:
						config.firstEventTimeoutMs ?? config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					thinkingTimeoutMs:
						config.thinkingTimeoutMs ?? config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					eventIdleTimeoutMs: config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					clock,
				};
				const guardedFetch = createHudsonGuardedFetch(guardedConfig);

				if (config.onSdkClientCreated && grant) {
					const OpenAICtor = yield* loadOpenAISdk();
					const sdkClient = new OpenAICtor({
						apiKey: Redacted.value(grant.accessToken),
						baseURL: baseUrl,
						fetch: guardedFetch,
						...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
						maxRetries: 0,
					});
					config.onSdkClientCreated(sdkClient);
				}

				const buildPayload = (
					activeRequest: InferenceRequest,
					activeMaxTokens: number | undefined,
				): { readonly body: Record<string, unknown>; readonly frame: InferenceRequestFrame } => {
					const messages = convertChatCompletionsMessages(activeRequest, dialect, strippedSet);
					const tools = buildChatCompletionsTools(activeRequest);
					const toolChoice = buildChatCompletionsToolChoice(
						activeRequest.toolChoice,
						tools.length > 0,
					);
					const body: Record<string, unknown> = {
						model: activeRequest.model,
						messages,
						stream: true,
					};
					if (
						dialect.capabilities.streamIncludeUsage &&
						!strippedSet.has("stream_options") &&
						activeRequest.streamOptions?.includeUsage !== false
					) {
						body.stream_options = { include_usage: true };
					}
					if (tools.length > 0) body.tools = tools;
					if (toolChoice !== undefined) body.tool_choice = toolChoice;
					if (
						activeRequest.parallelToolCalls !== undefined &&
						!strippedSet.has("parallel_tool_calls")
					) {
						body.parallel_tool_calls = activeRequest.parallelToolCalls;
					}
					if (activeMaxTokens !== undefined) {
						body.max_tokens = activeMaxTokens;
					}
					if (
						activeRequest.reasoningEffort !== undefined &&
						activeRequest.reasoningEffort !== "none" &&
						!strippedSet.has("reasoning_effort") &&
						!strippedSet.has("reasoning")
					) {
						body.reasoning_effort =
							activeRequest.reasoningEffort === "max" ? "high" : activeRequest.reasoningEffort;
					}
					const frame = buildRequestFrame(
						body,
						[
							"model",
							"tools",
							"tool_choice",
							"parallel_tool_calls",
							"max_tokens",
							"reasoning_effort",
						],
						messages,
					);
					return { body, frame };
				};

				const dispatchWithAdapters = (
					activeRequest: InferenceRequest,
					activeMaxTokens: number | undefined,
					affordableRetried: boolean,
					leftOutRetried: boolean,
					stripBudget: number,
				): Effect.Effect<
					{
						readonly response: Response;
						readonly frame: InferenceRequestFrame;
						readonly appliedLeftOut: LeftOutMemo | undefined;
					},
					InferenceProviderError
				> =>
					Effect.gen(function* () {
						const { body, frame } = buildPayload(activeRequest, activeMaxTokens);
						const headers = new Headers({
							...(grant ? { authorization: `Bearer ${Redacted.value(grant.accessToken)}` } : {}),
							"content-type": "application/json",
							accept: "text/event-stream",
							"x-client-request-id": activeRequest.requestId,
							...(activeRequest.sessionId ? { "session-id": activeRequest.sessionId } : {}),
							...(dialect.id === "openrouter" && isOpenRouterBaseUrl(baseUrl)
								? {
										"http-referer": config.openRouterReferer ?? "https://hudson.local",
										"x-title": config.openRouterTitle ?? "Hudson",
									}
								: {}),
						});

						const hasImages = activeRequest.messages.some(
							(m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
						);
						const sendEffect = hasImages
							? createHudsonGuardedFetch({ ...guardedConfig, meteredUpload: true }).send(endpoint, {
									method: "POST",
									headers,
									body: JSON.stringify(body),
									...(activeRequest.signal ? { signal: activeRequest.signal } : {}),
								})
							: guardedFetch.send(endpoint, {
									method: "POST",
									headers,
									body: JSON.stringify(body),
									...(activeRequest.signal ? { signal: activeRequest.signal } : {}),
								});

						const sendResult = yield* sendEffect.pipe(Effect.result);
						if (sendResult._tag === "Failure") {
							const err = sendResult.failure;
							if (
								!leftOutRetried &&
								hasImages &&
								err instanceof TransportError &&
								err.uploadUnfinished
							) {
								const memo = recordLeftOutMemo(activeRequest.messages, "image_upload_stalled");
								if (memo) {
									return yield* dispatchWithAdapters(
										{ ...activeRequest, leftOut: memo },
										activeMaxTokens,
										affordableRetried,
										true,
										stripBudget,
									);
								}
							}
							return yield* Effect.fail(
								classifyProviderFailure({
									error: err,
									nowMs,
									...(grant ? { profileId: grant.profileId } : {}),
									partialDiscarded: false,
								}),
							);
						}

						const response = sendResult.success;
						if (response.ok) {
							return { response, frame, appliedLeftOut: activeRequest.leftOut };
						}

						const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
						const errorText = yield* Effect.promise(() =>
							response.text().catch(() => `HTTP ${String(response.status)}`),
						);

						if (response.status === 402 && !affordableRetried) {
							const affordable = parseAffordableOutputTokens(errorText);
							const currentMax = activeMaxTokens ?? DEFAULT_MAX_TOKENS;
							if (
								affordable !== undefined &&
								affordable >= MIN_AFFORDABLE_OUTPUT_TOKENS &&
								affordable < currentMax
							) {
								return yield* dispatchWithAdapters(
									activeRequest,
									affordable,
									true,
									leftOutRetried,
									stripBudget,
								);
							}
						}

						if (!leftOutRetried && hasImages && isImageRelatedError(response.status, errorText)) {
							const memo = recordLeftOutMemo(activeRequest.messages, "image_exceeded");
							if (memo) {
								return yield* dispatchWithAdapters(
									{ ...activeRequest, leftOut: memo },
									activeMaxTokens,
									affordableRetried,
									true,
									stripBudget,
								);
							}
						}

						if ((response.status === 400 || response.status === 422) && stripBudget > 0) {
							const badParam = detectRejectedOptionalParam(errorText, dialect.strippableParams);
							if (badParam && !strippedSet.has(badParam)) {
								strippedSet.add(badParam);
								const persisted = learnedStrippedParams.get(stripKey) ?? new Set<string>();
								persisted.add(badParam);
								learnedStrippedParams.set(stripKey, persisted);
								return yield* dispatchWithAdapters(
									activeRequest,
									activeMaxTokens,
									affordableRetried,
									leftOutRetried,
									stripBudget - 1,
								);
							}
						}

						return yield* Effect.fail(
							classifyProviderFailure({
								status: response.status,
								body: errorText,
								...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
								nowMs,
								...(grant ? { profileId: grant.profileId } : {}),
								partialDiscarded: false,
							}),
						);
					});

				const { response, frame, appliedLeftOut } = yield* dispatchWithAdapters(
					request,
					request.maxOutputTokens,
					false,
					false,
					dialect.strippableParams.length,
				);

				if (!response.body) {
					return yield* Effect.fail(
						new InferenceRetryDeferred({
							reason: "stream_lost",
							retryAfterMs: 1_000,
							message: `ChatCompletions (${dialect.id}) endpoint returned empty response body`,
							partialDiscarded: false,
							retryOwner: "runner",
						}),
					);
				}

				const sseFrames = parseSseStream(response.body, {
					idleTimeoutMs: config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					...(request.signal ? { signal: request.signal } : {}),
				});

				return Stream.callback<InferenceStreamEvent, InferenceProviderError>((queue) =>
					Effect.gen(function* () {
						let responseId = request.requestId;
						let responseModel = request.model;
						let startedEmitted = false;
						let emittedPartial = false;
						let text = "";
						let reasoningSummary = "";
						const reasoningDetails: Record<string, unknown>[] = [];
						let stopReason: StopReason = "stop";
						let inputTokens: number | null = null;
						let outputTokens: number | null = null;
						let cachedTokens: number | null = null;
						let reasoningTokens: number | null = null;
						let totalTokens: number | null = null;
						const toolMap = new Map<
							number,
							{ callId: string; name: string; args: string; started: boolean }
						>();

						const emitStarted = () => {
							if (startedEmitted) return;
							startedEmitted = true;
							Queue.offerUnsafe(queue, {
								_tag: "ResponseStarted",
								responseId,
								model: responseModel,
							});
						};

						const outcome = yield* sseFrames
							.pipe(
								Stream.runForEach((sse) =>
									Effect.try({
										try: () => {
											if (sse.data === "[DONE]") return;
											const parsed: unknown = JSON.parse(sse.data);
											if (!isPlainRecord(parsed)) return;
											if (typeof parsed.id === "string" && parsed.id.length > 0) {
												responseId = parsed.id;
											}
											if (typeof parsed.model === "string" && parsed.model.length > 0) {
												responseModel = parsed.model;
											}
											if (isPlainRecord(parsed.error)) {
												throw classifyProviderFailure({
													body: parsed,
													nowMs,
													partialDiscarded: emittedPartial,
												});
											}
											emitStarted();

											if (isPlainRecord(parsed.usage)) {
												if (typeof parsed.usage.prompt_tokens === "number") {
													inputTokens = parsed.usage.prompt_tokens;
												}
												if (typeof parsed.usage.completion_tokens === "number") {
													outputTokens = parsed.usage.completion_tokens;
												}
												if (typeof parsed.usage.total_tokens === "number") {
													totalTokens = parsed.usage.total_tokens;
												}
												const pDetails = parsed.usage.prompt_tokens_details;
												if (isPlainRecord(pDetails) && typeof pDetails.cached_tokens === "number") {
													cachedTokens = pDetails.cached_tokens;
												}
												const cDetails = parsed.usage.completion_tokens_details;
												if (
													isPlainRecord(cDetails) &&
													typeof cDetails.reasoning_tokens === "number"
												) {
													reasoningTokens = cDetails.reasoning_tokens;
												}
											}

											const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
											const choice = choices[0];
											if (!isPlainRecord(choice)) return;
											if (typeof choice.finish_reason === "string") {
												stopReason = mapChatStopReason(choice.finish_reason);
											}

											const delta = isPlainRecord(choice.delta) ? choice.delta : undefined;
											if (!delta) return;

											if (typeof delta.content === "string" && delta.content.length > 0) {
												emittedPartial = true;
												text += delta.content;
												Queue.offerUnsafe(queue, {
													_tag: "TextDelta",
													delta: delta.content,
													outputIndex: 0,
												});
											}

											const reasoningChunk =
												typeof delta.reasoning_content === "string"
													? delta.reasoning_content
													: typeof delta.reasoning === "string"
														? delta.reasoning
														: undefined;
											if (reasoningChunk && reasoningChunk.length > 0) {
												emittedPartial = true;
												reasoningSummary += reasoningChunk;
												Queue.offerUnsafe(queue, {
													_tag: "ReasoningDelta",
													delta: reasoningChunk,
													outputIndex: 0,
												});
											}

											if (
												dialect.id === "openrouter" &&
												isOpenRouterBaseUrl(baseUrl) &&
												Array.isArray(delta.reasoning_details)
											) {
												for (const item of delta.reasoning_details) {
													if (!isPlainRecord(item)) continue;
													reasoningDetails.push(item);
													if (typeof item.text === "string" && item.text.length > 0) {
														emittedPartial = true;
														reasoningSummary += item.text;
														Queue.offerUnsafe(queue, {
															_tag: "ReasoningDelta",
															delta: item.text,
															outputIndex: 0,
														});
													}
												}
											}

											if (Array.isArray(delta.tool_calls)) {
												for (const rawTc of delta.tool_calls) {
													if (!isPlainRecord(rawTc)) continue;
													const idx = typeof rawTc.index === "number" ? rawTc.index : 0;
													const fn = isPlainRecord(rawTc.function) ? rawTc.function : undefined;
													const existing = toolMap.get(idx) ?? {
														callId:
															typeof rawTc.id === "string" && rawTc.id.length > 0
																? rawTc.id
																: `call_${String(idx)}`,
														name: typeof fn?.name === "string" ? fn.name : "",
														args: "",
														started: false,
													};
													if (typeof rawTc.id === "string" && rawTc.id.length > 0) {
														existing.callId = rawTc.id;
													}
													if (typeof fn?.name === "string" && fn.name.length > 0) {
														existing.name = fn.name;
													}
													if (!existing.started && existing.name.length > 0) {
														existing.started = true;
														emittedPartial = true;
														Queue.offerUnsafe(queue, {
															_tag: "ToolCallStart",
															callId: existing.callId,
															name: existing.name,
															outputIndex: idx,
														});
													}
													if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
														existing.args += fn.arguments;
														emittedPartial = true;
														Queue.offerUnsafe(queue, {
															_tag: "ToolCallArgumentsDelta",
															callId: existing.callId,
															delta: fn.arguments,
															outputIndex: idx,
														});
													}
													toolMap.set(idx, existing);
												}
											}
										},
										catch: (error) =>
											classifyProviderFailure({
												error,
												nowMs,
												partialDiscarded: emittedPartial,
												aborted: request.signal?.aborted ?? false,
											}),
									}),
								),
								Effect.mapError((error) =>
									classifyProviderFailure({
										error,
										nowMs,
										partialDiscarded: emittedPartial,
										aborted: request.signal?.aborted ?? false,
									}),
								),
							)
							.pipe(Effect.result);

						if (outcome._tag === "Failure") {
							Queue.failCauseUnsafe(queue, Cause.fail(outcome.failure));
							return;
						}

						emitStarted();
						const sortedCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]);
						const toolCalls = sortedCalls.map(([idx, tc]) => {
							const argumentsJson = tc.args.length > 0 ? tc.args : "{}";
							Queue.offerUnsafe(queue, {
								_tag: "ToolCallDone",
								callId: tc.callId,
								name: tc.name,
								argumentsJson,
								outputIndex: idx,
							});
							return {
								callId: tc.callId,
								name: tc.name,
								argumentsJson,
							};
						});

						const finalStop: StopReason =
							toolCalls.length > 0 && stopReason === "stop" ? "tool_calls" : stopReason;
						const usage: UsageMeasurement = {
							inputTokens,
							outputTokens,
							cachedTokens,
							reasoningTokens,
							totalTokens:
								totalTokens ??
								(inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null),
							estimatedPlanCredits: null,
							replay: false,
						};

						const providerKind = config.providerKind ?? request.provider;
						const responseObj: InferenceResponse = {
							responseId,
							model: responseModel,
							provider: providerKind,
							stopReason: finalStop,
							text,
							...(reasoningSummary ? { reasoningSummary } : {}),
							...(reasoningDetails.length > 0 ? { reasoningDetails } : {}),
							...(appliedLeftOut ? { leftOut: appliedLeftOut } : {}),
							toolCalls,
							usage,
						};

						Queue.offerUnsafe(queue, {
							_tag: "ResponseCompleted",
							requestFrame: frame,
							responseId,
							model: responseModel,
							stopReason: finalStop,
							usage,
							response: responseObj,
						});
						Queue.endUnsafe(queue);
					}),
				).pipe(guardRepetition(), guardReasoningBurst({ clock }));
			}),
		);

	return {
		provider: config.providerKind ?? "openai",
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

export function ChatCompletionsLive(
	config: ChatCompletionsProviderConfig,
): Layer.Layer<InferenceProvider> {
	return Layer.effect(
		InferenceProvider,
		Effect.map(Clock.Clock, (clock) =>
			makeChatCompletionsProvider({
				...config,
				clock: config.clock ?? clock,
			}),
		),
	).pipe(Layer.provide(InferenceDialectRegistryLive));
}
