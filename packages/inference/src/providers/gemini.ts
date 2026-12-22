import type { GoogleGenAI } from "@google/genai";
import { findModelDescriptor } from "@hudson/protocol/harness-models";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
	GEMINI_INLINE_VIDEO_MAX_BYTES,
	InferenceDialectRegistry,
	InferenceDialectRegistryLive,
	resolveDefaultDialect,
} from "../dialect-registry.ts";
import { guardReasoningBurst, guardRepetition } from "../guards.ts";
import { applyLeftOutToMessages, type LeftOutMemo, recordLeftOutMemo } from "../prompt-cache.ts";
import { createHudsonGuardedFetch, type UnderlyingFetch } from "../transport.ts";
import {
	InferenceConfigError,
	InferenceFailure,
	type InferenceMessage,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	type InferenceStreamEvent,
	type StopReason,
	TransportError,
	type UsageMeasurement,
} from "../types.ts";
import {
	buildRequestFrame,
	collectCompleteFromStream,
	isPlainRecord,
	NO_INPUT_TURN,
	normalizeCustomToolArgumentsJson,
	openGuardedSseEventIterable,
	parseToolArgumentsObject,
	partitionLeadingInstructions,
	textEncoder,
	tokenCountOrNull,
	toolOutputImages,
} from "./common.ts";
import { classifyProviderFailure } from "./failures.ts";
import {
	buildGeminiGenerateTools,
	buildGeminiInteractionsBody,
	buildGeminiToolConfig,
	buildGeminiTools,
	buildInteractionsInput,
	estimateInlineMediaBytes,
	extractGeminiGroundingSources,
	parseGeminiInteractionsChunk,
	resolveGeminiThinkingConfig,
} from "./hosted-search.ts";

const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const GEMINI_API_REVISION = "2026-05-20";
const GEMINI_SKIP_THOUGHT_VALIDATOR = "skip_thought_signature_validator";
const COURSE_CORRECTION_NOTE =
	"Your previous function call was malformed. Emit a valid tool call matching the declared JSON schema.";
const GEMINI_HEADER_TIMEOUT_MS = 600_000;
const GEMINI_FIRST_EVENT_TIMEOUT_MS = 420_000;
const GEMINI_THINKING_TIMEOUT_MS = 420_000;
const GEMINI_IDLE_TIMEOUT_MS = 120_000;

export interface GoogleGeminiProviderConfig {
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
	readonly onSdkClientCreated?: (client: GoogleGenAI) => void;
}

interface GeminiContentTurn {
	readonly role: "user" | "model";
	parts: Record<string, unknown>[];
}

function convertMessageToGeminiParts(
	msg: InferenceMessage,
	request: InferenceRequest,
	asTaggedSystemOrDeveloper: boolean,
): Effect.Effect<readonly Record<string, unknown>[], InferenceFailure> {
	return Effect.try({
		try: () => {
			const wrapTaggedText = (text: string): string =>
				asTaggedSystemOrDeveloper ? `<${msg.role}>\n${text}\n</${msg.role}>` : text;
			const parts: Record<string, unknown>[] = [];
			if (typeof msg.content === "string") {
				if (msg.role === "tool" && msg.name) {
					parts.push({
						functionResponse: {
							name: msg.name,
							response: { output: msg.content },
						},
					});
				} else if (msg.content.trim().length > 0) {
					parts.push({ text: wrapTaggedText(msg.content) });
				}
				return parts;
			}

			const images = toolOutputImages(msg.content);
			for (const part of msg.content) {
				switch (part.type) {
					case "text":
						if (part.text.trim().length > 0) parts.push({ text: wrapTaggedText(part.text) });
						break;
					case "image":
						if (!images.length && part.dataBase64) {
							parts.push({ inlineData: { mimeType: part.mediaType, data: part.dataBase64 } });
						}
						break;
					case "video": {
						const videoBytes = estimateInlineMediaBytes(part);
						if (videoBytes > GEMINI_INLINE_VIDEO_MAX_BYTES) {
							throw new InferenceFailure({
								code: "bad_request",
								message: `Gemini inline video (${String(videoBytes)} bytes) exceeds 20 MiB limit`,
								fatal: true,
								retryOwner: "none",
							});
						}
						if (part.dataBase64) {
							parts.push({ inlineData: { mimeType: part.mediaType, data: part.dataBase64 } });
						} else if (part.url) {
							parts.push({ fileData: { mimeType: part.mediaType, fileUri: part.url } });
						}
						break;
					}
					case "tool_call": {
						const rawJson =
							part.toolKind === "custom"
								? normalizeCustomToolArgumentsJson(part.argumentsJson)
								: part.argumentsJson;
						const args = rawJson.trim()
							? parseToolArgumentsObject(rawJson, part.name, part.callId, "bad_request")
							: {};
						const thoughtSig = request.skipThoughtSignatureValidator
							? GEMINI_SKIP_THOUGHT_VALIDATOR
							: (part.thoughtSignature ?? GEMINI_SKIP_THOUGHT_VALIDATOR);
						parts.push({
							functionCall: { ...(part.callId ? { id: part.callId } : {}), name: part.name, args },
							thoughtSignature: thoughtSig,
						});
						break;
					}
					case "tool_result":
						parts.push({
							functionResponse: {
								name: part.name,
								response: { output: part.output },
								...(images.length
									? {
											parts: images.map((image) => ({
												inlineData: { mimeType: image.mediaType, data: image.dataBase64 },
											})),
										}
									: {}),
							},
						});
						break;
					case "reasoning": {
						const sameEpoch =
							part.epoch === undefined ||
							request.prefixEpoch === undefined ||
							part.epoch === request.prefixEpoch;
						if (
							sameEpoch &&
							request.capabilities?.reasoningEncryptedInclude !== "no" &&
							part.encryptedContent
						) {
							parts.push({
								thought: true,
								...(part.summary ? { text: part.summary } : {}),
								thoughtSignature: part.encryptedContent,
							});
						}
						break;
					}
				}
			}
			return parts;
		},
		catch: (error) =>
			error instanceof InferenceFailure
				? error
				: new InferenceFailure({
						code: "bad_request",
						message: error instanceof Error ? error.message : String(error),
						fatal: true,
						retryOwner: "none",
					}),
	});
}

function convertMessagesToGeminiContents(request: InferenceRequest): Effect.Effect<
	{
		readonly systemParts: string[];
		readonly contents: Record<string, unknown>[];
		readonly appliedLeftOut: LeftOutMemo | undefined;
	},
	InferenceFailure
> {
	return Effect.gen(function* () {
		const leftOutApplied = applyLeftOutToMessages(request);
		const { systemParts, turns: partitionedTurns } = partitionLeadingInstructions(
			request.instructions,
			leftOutApplied.messages,
		);
		const turns: GeminiContentTurn[] = [];

		for (const { message: msg, midStreamSysOrDev } of partitionedTurns) {
			const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
			const parts = yield* convertMessageToGeminiParts(msg, request, midStreamSysOrDev);
			if (parts.length === 0) continue;

			const prev = turns.at(-1);
			if (role === "user" && prev?.role === "user") {
				prev.parts.push(...parts);
			} else if (role === "model" && prev?.role === "model") {
				turns.push({ role: "user", parts: [{ text: NO_INPUT_TURN }] });
				turns.push({ role: "model", parts: [...parts] });
			} else {
				turns.push({ role, parts: [...parts] });
			}
		}
		return {
			systemParts,
			contents: turns.map((turn) => ({ role: turn.role, parts: turn.parts })),
			appliedLeftOut: leftOutApplied.memo,
		};
	});
}

export function makeGoogleGeminiProvider(
	config: GoogleGeminiProviderConfig,
): InferenceProviderService {
	let cachedGoogleCtor: typeof GoogleGenAI | undefined;

	const loadGoogleSdk = (): Effect.Effect<typeof GoogleGenAI, InferenceProviderError> => {
		if (!config.enabled) {
			return Effect.fail(
				new InferenceConfigError({
					code: "unsupported_provider",
					message: "Google Gemini provider requires explicit owner opt-in",
				}),
			);
		}
		if (cachedGoogleCtor) return Effect.succeed(cachedGoogleCtor);
		return Effect.tryPromise({
			try: async () => {
				// invariant(S4): dynamically import @google/genai strictly on first opt-in turn
				const mod = await import("@google/genai");
				cachedGoogleCtor = mod.GoogleGenAI;
				return mod.GoogleGenAI;
			},
			catch: (error) =>
				new InferenceConfigError({
					code: "invalid_config",
					message:
						error instanceof Error
							? `Failed to load @google/genai: ${error.message}`
							: "Failed to load @google/genai",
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
							message: "Google Gemini provider requires explicit owner opt-in",
						}),
					);
				}

				const isInteractions =
					request.geminiApiMode === "interactions" || request.dialect === "google_interactions";
				const baseURL = (config.baseURL ?? GEMINI_DEFAULT_BASE_URL).replace(/\/+$/u, "");
				const endpointOrigin = new URL(baseURL).origin;
				const versionBase =
					baseURL.endsWith("/v1beta") || baseURL.endsWith("/v1") ? baseURL : `${baseURL}/v1beta`;
				const endpoint = isInteractions
					? `${versionBase}/interactions?alt=sse`
					: `${versionBase}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
				const registryOpt = yield* Effect.serviceOption(InferenceDialectRegistry);
				if (registryOpt._tag === "Some") {
					yield* registryOpt.value.get(isInteractions ? "google_interactions" : "google", baseURL);
				} else {
					resolveDefaultDialect(isInteractions ? "google_interactions" : "google", baseURL);
				}
				const hasMedia = request.messages.some(
					(m) =>
						Array.isArray(m.content) &&
						m.content.some((p) => p.type === "image" || p.type === "video"),
				);

				const guardedFetch = createHudsonGuardedFetch({
					...(config.fetch ? { baseFetch: config.fetch } : {}),
					allowedOrigins: [endpointOrigin],
					...(request.capabilities ? { capabilities: request.capabilities } : {}),
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					headerTimeoutMs: config.headerTimeoutMs ?? GEMINI_HEADER_TIMEOUT_MS,
					firstEventTimeoutMs: config.firstEventTimeoutMs ?? GEMINI_FIRST_EVENT_TIMEOUT_MS,
					thinkingTimeoutMs: config.thinkingTimeoutMs ?? GEMINI_THINKING_TIMEOUT_MS,
					eventIdleTimeoutMs: config.eventIdleTimeoutMs ?? GEMINI_IDLE_TIMEOUT_MS,
					...(hasMedia ? { meteredUpload: true } : {}),
					clock,
				});

				let customGenerateHook: GoogleGenAI["models"]["generateContentStream"] | undefined;
				if (config.onSdkClientCreated) {
					const GoogleGenAICtor = yield* loadGoogleSdk();
					const client = new GoogleGenAICtor({
						apiKey: Redacted.value(config.apiKey),
						...(config.baseURL ? { httpOptions: { baseUrl: baseURL } } : {}),
					});
					const originalGenerate = client.models.generateContentStream;
					config.onSdkClientCreated(client);
					if (client.models.generateContentStream !== originalGenerate) {
						customGenerateHook = client.models.generateContentStream.bind(client.models);
					}
				}

				const { systemParts, contents, appliedLeftOut } =
					yield* convertMessagesToGeminiContents(request);
				const functionDeclarations = buildGeminiTools(request);
				const generateTools = buildGeminiGenerateTools(request, functionDeclarations);
				const toolConfig = buildGeminiToolConfig(
					request.toolChoice,
					functionDeclarations.length > 0,
				);
				const descriptor = findModelDescriptor(request.model);
				const maxOutputTokens = request.maxOutputTokens ?? descriptor?.capabilities.maxOutputTokens;
				const thinkingConfig = resolveGeminiThinkingConfig(request.model, request.reasoningEffort);

				const genConfig: Record<string, unknown> = {
					...(systemParts.length > 0 ? { systemInstruction: systemParts.join("\n\n") } : {}),
					...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
					...(thinkingConfig !== undefined ? { thinkingConfig } : {}),
					...(generateTools ? { tools: generateTools } : {}),
					...(toolConfig ? { toolConfig } : {}),
					...(request.signal ? { abortSignal: request.signal } : {}),
				};

				const httpBody: Record<string, unknown> = isInteractions
					? buildGeminiInteractionsBody({
							request,
							contents,
							systemParts,
							functionDeclarations,
							maxOutputTokens,
							thinkingConfig,
						})
					: {
							contents,
							...(systemParts.length > 0
								? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } }
								: {}),
							...(generateTools ? { tools: generateTools } : {}),
							...(toolConfig ? { toolConfig } : {}),
							generationConfig: {
								...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
								thinkingConfig,
							},
						};
				const frame = buildRequestFrame(
					httpBody,
					isInteractions
						? ["model", "system_instruction", "tools", "generation_config"]
						: ["systemInstruction", "tools", "toolConfig", "generationConfig"],
					contents,
				);

				return Stream.callback<InferenceStreamEvent, InferenceProviderError>((queue) =>
					Effect.gen(function* () {
						let emittedPartial = false;
						let currentBody = httpBody;
						let currentLeftOut = appliedLeftOut;
						const outcome = yield* Effect.gen(function* () {
							let iterator: AsyncIterable<Record<string, unknown>>;
							if (customGenerateHook && !isInteractions) {
								iterator = (yield* Effect.tryPromise({
									try: async () =>
										(await customGenerateHook({
											model: request.model,
											contents,
											config: genConfig,
										})) as AsyncIterable<Record<string, unknown>>,
									catch: (error) =>
										classifyProviderFailure({
											error,
											nowMs,
											partialDiscarded: emittedPartial,
											aborted: request.signal?.aborted ?? false,
										}),
								})) as AsyncIterable<Record<string, unknown>>;
							} else {
								const openStream = (
									bodyToSend: Record<string, unknown>,
									retriedLeftOut: boolean,
								): Effect.Effect<
									AsyncIterable<Record<string, unknown>> | undefined,
									InferenceProviderError
								> =>
									Effect.gen(function* () {
										const openRes = yield* openGuardedSseEventIterable({
											guardedSend: guardedFetch.send(endpoint, {
												method: "POST",
												headers: new Headers({
													"x-goog-api-key": Redacted.value(config.apiKey),
													"content-type": "application/json",
													accept: "text/event-stream",
													"x-client-request-id": request.requestId,
													...(isInteractions ? { "api-revision": GEMINI_API_REVISION } : {}),
												}),
												body: textEncoder.encode(JSON.stringify(bodyToSend)),
												...(request.signal ? { signal: request.signal } : {}),
											}),
											idleTimeoutMs: config.eventIdleTimeoutMs ?? GEMINI_IDLE_TIMEOUT_MS,
											...(request.signal ? { signal: request.signal } : {}),
											nowMs,
											partialDiscarded: emittedPartial,
											providerLabel: isInteractions
												? "Google Gemini Interactions"
												: "Google Gemini",
											classifyFailure: classifyProviderFailure,
										}).pipe(Effect.result);
										if (openRes._tag === "Failure") {
											const err = openRes.failure;
											if (
												!retriedLeftOut &&
												hasMedia &&
												err instanceof TransportError &&
												err.uploadUnfinished
											) {
												const memo = recordLeftOutMemo(request.messages, "image_upload_stalled");
												if (memo) {
													const next = yield* convertMessagesToGeminiContents({
														...request,
														leftOut: memo,
													});
													currentLeftOut = next.appliedLeftOut;
													const retryBody = isInteractions
														? {
																...bodyToSend,
																input: buildInteractionsInput(request, next.contents),
															}
														: { ...bodyToSend, contents: next.contents };
													currentBody = retryBody;
													return yield* openStream(retryBody, true);
												}
											}
											return yield* Effect.fail(err);
										}
										if (openRes.success.kind === "retry") return undefined;
										return openRes.success.iterable;
									});
								const openedIter = yield* openStream(currentBody, false);
								if (!openedIter) return;
								iterator = openedIter;
							}

							yield* Effect.tryPromise({
								try: async () => {
									let started = false;
									let responseId = request.requestId;
									let text = "";
									let reasoningSummary = "";
									const encryptedReasoning: string[] = [];
									let inputTokens: number | null = null;
									let outputTokens: number | null = null;
									let cachedTokens: number | null = null;
									let reasoningTokens: number | null = null;
									let totalTokens: number | null = null;
									let stopReason: StopReason = "stop";
									let interactionId: string | undefined;
									const nativeSteps: Record<string, unknown>[] = [];
									const sources = new Map<
										string,
										{ readonly url: string; readonly title?: string }
									>();
									const toolCalls: {
										readonly callId: string;
										readonly name: string;
										readonly argumentsJson: string;
										readonly thoughtSignature?: string;
									}[] = [];

									for await (const chunk of iterator) {
										if (isPlainRecord(chunk.error)) {
											throw classifyProviderFailure({
												body: chunk,
												nowMs,
												partialDiscarded: emittedPartial,
												aborted: request.signal?.aborted ?? false,
											});
										}
										if (typeof chunk.interaction_id === "string")
											interactionId = chunk.interaction_id;
										if (typeof chunk.responseId === "string" && chunk.responseId.length > 0) {
											responseId = chunk.responseId;
										}
										if (isInteractions && typeof chunk.event_type === "string") {
											const parsed = parseGeminiInteractionsChunk(
												chunk,
												toolCalls.length,
												COURSE_CORRECTION_NOTE,
											);
											if (parsed.error) {
												throw new InferenceFailure({
													code: "provider_error",
													message: parsed.error,
													fatal: false,
													retryOwner: "runner",
												});
											}
											if (parsed.startedResponseId !== undefined && !started) {
												started = true;
												if (parsed.startedResponseId) responseId = parsed.startedResponseId;
												Queue.offerUnsafe(queue, {
													_tag: "ResponseStarted",
													responseId,
													model: request.model,
												});
											}
											if (parsed.completedStep) nativeSteps.push(parsed.completedStep);
											if (parsed.textDelta) {
												text += parsed.textDelta;
												emittedPartial = true;
												Queue.offerUnsafe(queue, {
													_tag: "TextDelta",
													delta: parsed.textDelta,
													outputIndex: 0,
												});
											}
											if (parsed.thoughtDelta) {
												reasoningSummary += parsed.thoughtDelta;
												emittedPartial = true;
												Queue.offerUnsafe(queue, {
													_tag: "ReasoningDelta",
													delta: parsed.thoughtDelta,
													outputIndex: 0,
												});
											}
											if (parsed.toolCall) {
												const tc = parsed.toolCall;
												toolCalls.push(tc);
												emittedPartial = true;
												Queue.offerUnsafe(queue, {
													_tag: "ToolCallStart",
													callId: tc.callId,
													name: tc.name,
													outputIndex: toolCalls.length - 1,
												});
												Queue.offerUnsafe(queue, {
													_tag: "ToolCallDone",
													callId: tc.callId,
													name: tc.name,
													argumentsJson: tc.argumentsJson,
													outputIndex: toolCalls.length - 1,
												});
											}
											if (parsed.usage) {
												inputTokens = parsed.usage.input ?? inputTokens;
												outputTokens = parsed.usage.output ?? outputTokens;
												cachedTokens = parsed.usage.cached ?? cachedTokens;
												reasoningTokens = parsed.usage.reasoning ?? reasoningTokens;
											}
											continue;
										}
										if (!started) {
											started = true;
											Queue.offerUnsafe(queue, {
												_tag: "ResponseStarted",
												responseId,
												model: request.model,
											});
										}
										if (isPlainRecord(chunk.usageMetadata)) {
											const um = chunk.usageMetadata;
											const p = tokenCountOrNull(um.promptTokenCount);
											const c = tokenCountOrNull(um.candidatesTokenCount);
											const cached = tokenCountOrNull(um.cachedContentTokenCount);
											const thoughts = tokenCountOrNull(um.thoughtsTokenCount);
											const total = tokenCountOrNull(um.totalTokenCount);
											if (p !== null) inputTokens = p;
											if (c !== null) outputTokens = c;
											if (cached !== null) cachedTokens = cached;
											if (thoughts !== null) reasoningTokens = thoughts;
											if (total !== null) totalTokens = total;
										}
										const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
										const first = candidates[0];
										if (isPlainRecord(first)) {
											extractGeminiGroundingSources(first, sources);
											if (first.finishReason === "MALFORMED_FUNCTION_CALL") {
												throw new InferenceFailure({
													code: "provider_error",
													message: "Gemini returned finishReason MALFORMED_FUNCTION_CALL",
													fatal: false,
													retryOwner: "runner",
												});
											}
											if (first.finishReason === "MAX_TOKENS") stopReason = "length";
											else if (first.finishReason === "SAFETY") stopReason = "content_filter";
											const content = isPlainRecord(first.content) ? first.content : {};
											const parts = Array.isArray(content.parts) ? content.parts : [];
											if (
												first.finishReason === "MAX_TOKENS" &&
												(toolCalls.length > 0 ||
													parts.some((p) => isPlainRecord(p) && isPlainRecord(p.functionCall)))
											) {
												throw new InferenceFailure({
													code: "provider_error",
													message: "Gemini functionCall truncated under finishReason MAX_TOKENS",
													fatal: false,
													retryOwner: "runner",
												});
											}
											for (let idx = 0; idx < parts.length; idx++) {
												const part = parts[idx];
												if (!isPlainRecord(part)) continue;
												if (
													typeof part.thoughtSignature === "string" &&
													part.thoughtSignature.length > 0
												) {
													encryptedReasoning.push(part.thoughtSignature);
													Queue.offerUnsafe(queue, {
														_tag: "ReasoningEncrypted",
														encryptedContent: part.thoughtSignature,
														outputIndex: idx,
													});
												}
												if (part.thought === true && typeof part.text === "string") {
													reasoningSummary += part.text;
													emittedPartial = true;
													Queue.offerUnsafe(queue, {
														_tag: "ReasoningDelta",
														delta: part.text,
														outputIndex: idx,
													});
												} else if (typeof part.text === "string" && part.text.length > 0) {
													text += part.text;
													emittedPartial = true;
													Queue.offerUnsafe(queue, {
														_tag: "TextDelta",
														delta: part.text,
														outputIndex: idx,
													});
												} else if (isPlainRecord(part.functionCall)) {
													const fc = part.functionCall;
													if (typeof fc.name !== "string" || fc.name.trim().length === 0) {
														throw new InferenceFailure({
															code: "provider_error",
															message: "Gemini returned functionCall with missing or empty name",
															fatal: false,
															retryOwner: "runner",
														});
													}
													if (fc.args !== undefined && !isPlainRecord(fc.args)) {
														throw new InferenceFailure({
															code: "provider_error",
															message: `Gemini returned malformed non-object args for functionCall "${fc.name}"`,
															fatal: false,
															retryOwner: "runner",
														});
													}
													const callId =
														typeof fc.id === "string"
															? fc.id
															: `gemini_call_${String(toolCalls.length)}`;
													const name = fc.name;
													const argumentsJson = JSON.stringify(fc.args ?? {});
													const partSig =
														typeof part.thoughtSignature === "string" &&
														part.thoughtSignature.length > 0
															? part.thoughtSignature
															: undefined;
													toolCalls.push({
														callId,
														name,
														argumentsJson,
														...(partSig ? { thoughtSignature: partSig } : {}),
													});
													emittedPartial = true;
													Queue.offerUnsafe(queue, {
														_tag: "ToolCallStart",
														callId,
														name,
														outputIndex: idx,
													});
													Queue.offerUnsafe(queue, {
														_tag: "ToolCallDone",
														callId,
														name,
														argumentsJson,
														outputIndex: idx,
													});
												}
											}
										}
									}

									const usage: UsageMeasurement = {
										inputTokens,
										outputTokens,
										cachedTokens,
										reasoningTokens,
										totalTokens,
										estimatedPlanCredits: null,
										replay: false,
									};
									const finalStop: StopReason =
										toolCalls.length > 0 && stopReason === "stop" ? "tool_calls" : stopReason;
									const response: InferenceResponse = {
										responseId,
										model: request.model,
										provider: "google",
										stopReason: finalStop,
										text,
										...(reasoningSummary.length > 0 ? { reasoningSummary } : {}),
										...(encryptedReasoning.length > 0 ? { encryptedReasoning } : {}),
										...(currentLeftOut ? { leftOut: currentLeftOut } : {}),
										...(nativeSteps.length > 0 ? { nativeSteps } : {}),
										...(sources.size > 0 ? { sources: [...sources.values()] } : {}),
										...(interactionId ? { interactionId } : {}),
										toolCalls,
										usage,
									};
									Queue.offerUnsafe(queue, {
										_tag: "ResponseCompleted",
										requestFrame: frame,
										responseId,
										model: request.model,
										stopReason: finalStop,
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
							});
						}).pipe(Effect.result);

						if (outcome._tag === "Failure") {
							Queue.failCauseUnsafe(queue, Cause.fail(outcome.failure));
							return;
						}
						Queue.endUnsafe(queue);
					}),
				).pipe(guardRepetition(), guardReasoningBurst({ clock }));
			}),
		);

	return {
		provider: "google",
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

export function GoogleGeminiLive(
	config: GoogleGeminiProviderConfig,
): Layer.Layer<InferenceProvider> {
	return Layer.effect(
		InferenceProvider,
		Effect.map(Clock.Clock, (clock) =>
			makeGoogleGeminiProvider({
				...config,
				clock: config.clock ?? clock,
			}),
		),
	).pipe(Layer.provide(InferenceDialectRegistryLive));
}
