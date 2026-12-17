import type { GoogleGenAI } from "@google/genai";
import { findModelDescriptor, type ThinkingLevel } from "@hudson/protocol/harness-models";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
	InferenceConfigError,
	type InferenceMessage,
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
	tokenCountOrNull,
	toolOutputImages,
} from "./common.ts";
import { classifyProviderFailure } from "./failures.ts";

export interface GoogleGeminiProviderConfig {
	readonly enabled: boolean;
	readonly apiKey: Redacted.Redacted<string>;
	readonly clock?: Clock.Clock;
	readonly onSdkClientCreated?: (client: GoogleGenAI) => void;
}

function convertMessagesToGeminiContents(messages: readonly InferenceMessage[]): {
	readonly systemParts: string[];
	readonly contents: Record<string, unknown>[];
} {
	const systemParts: string[] = [];
	const contents: Record<string, unknown>[] = [];
	for (const msg of messages) {
		if (msg.role === "system" || msg.role === "developer") {
			if (typeof msg.content === "string") {
				systemParts.push(msg.content);
			} else {
				for (const part of msg.content) {
					if (part.type === "text") systemParts.push(part.text);
				}
			}
			continue;
		}
		const role = msg.role === "assistant" ? "model" : "user";
		const parts: Record<string, unknown>[] = [];
		if (typeof msg.content === "string") {
			if (msg.role === "tool" && msg.name) {
				parts.push({
					functionResponse: {
						name: msg.name,
						response: { output: msg.content },
					},
				});
			} else {
				parts.push({ text: msg.content });
			}
		} else {
			const images = toolOutputImages(msg.content);
			for (const part of msg.content) {
				switch (part.type) {
					case "text":
						parts.push({ text: part.text });
						break;
					case "image":
						if (images.length) break;
						if (part.dataBase64) {
							parts.push({
								inlineData: {
									mimeType: part.mediaType,
									data: part.dataBase64,
								},
							});
						}
						break;
					case "tool_call": {
						let args: Record<string, unknown> = {};
						try {
							const parsed: unknown = JSON.parse(part.argumentsJson || "{}");
							if (isPlainRecord(parsed)) args = parsed;
						} catch {
							args = {};
						}
						parts.push({
							functionCall: {
								name: part.name,
								args,
							},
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
					case "reasoning":
						break;
				}
			}
		}
		if (parts.length > 0) {
			contents.push({ role, parts });
		}
	}
	return { systemParts, contents };
}

function resolveGeminiThinkingConfig(
	model: string,
	effort: ThinkingLevel | undefined,
): Record<string, unknown> {
	const resolvedEffort = effort ?? findModelDescriptor(model)?.defaultThinkingLevel ?? "high";
	if (resolvedEffort === "none") return { thinkingBudget: 0 };
	const level =
		resolvedEffort === "minimal"
			? "MINIMAL"
			: resolvedEffort === "low"
				? "LOW"
				: resolvedEffort === "medium"
					? "MEDIUM"
					: "HIGH";
	return { thinkingLevel: level, includeThoughts: true };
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
				const GoogleGenAICtor = yield* loadGoogleSdk();

				const client = new GoogleGenAICtor({
					apiKey: Redacted.value(config.apiKey),
				});
				config.onSdkClientCreated?.(client);

				const { systemParts, contents } = convertMessagesToGeminiContents(request.messages);
				if (request.instructions) {
					systemParts.unshift(request.instructions);
				}

				const functionDeclarations = request.tools
					?.filter((t) => t.kind === "function")
					.map((t) => ({
						name: t.name,
						description: t.description,
						...(t.parameters ? { parametersJsonSchema: t.parameters } : {}),
					}));

				const descriptor = findModelDescriptor(request.model);
				const maxOutputTokens = request.maxOutputTokens ?? descriptor?.capabilities.maxOutputTokens;
				const thinkingConfig = resolveGeminiThinkingConfig(request.model, request.reasoningEffort);

				const genConfig: Record<string, unknown> = {
					...(systemParts.length > 0 ? { systemInstruction: systemParts.join("\n\n") } : {}),
					...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
					...(thinkingConfig !== undefined ? { thinkingConfig } : {}),
					...(functionDeclarations && functionDeclarations.length > 0
						? { tools: [{ functionDeclarations }] }
						: {}),
					...(request.signal ? { abortSignal: request.signal } : {}),
				};

				return Stream.callback<InferenceStreamEvent, InferenceProviderError>((queue) =>
					Effect.gen(function* () {
						let emittedPartial = false;
						const outcome = yield* Effect.tryPromise({
							try: async () => {
								const iterator = await client.models.generateContentStream({
									model: request.model,
									contents,
									config: genConfig,
								});

								let started = false;
								let responseId = request.requestId;
								let text = "";
								let reasoningSummary = "";
								let inputTokens: number | null = null;
								let outputTokens: number | null = null;
								let cachedTokens: number | null = null;
								let reasoningTokens: number | null = null;
								let totalTokens: number | null = null;
								let stopReason: StopReason = "stop";
								const toolCalls: {
									readonly callId: string;
									readonly name: string;
									readonly argumentsJson: string;
								}[] = [];

								for await (const chunk of iterator as AsyncIterable<Record<string, unknown>>) {
									if (typeof chunk.responseId === "string" && chunk.responseId.length > 0) {
										responseId = chunk.responseId;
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
										if (first.finishReason === "MAX_TOKENS") stopReason = "length";
										else if (first.finishReason === "SAFETY") stopReason = "content_filter";
										const content = isPlainRecord(first.content) ? first.content : {};
										const parts = Array.isArray(content.parts) ? content.parts : [];
										for (let idx = 0; idx < parts.length; idx++) {
											const part = parts[idx];
											if (!isPlainRecord(part)) continue;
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
												const callId =
													typeof fc.id === "string"
														? fc.id
														: `gemini_call_${String(toolCalls.length)}`;
												const name = typeof fc.name === "string" ? fc.name : "";
												const argumentsJson = JSON.stringify(fc.args ?? {});
												toolCalls.push({ callId, name, argumentsJson });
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
									toolCalls,
									usage,
								};
								Queue.offerUnsafe(queue, {
									_tag: "ResponseCompleted",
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
	);
}
