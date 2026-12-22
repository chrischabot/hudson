import { sha256Hex } from "@hudson/protocol/canonical";
import { findModelDescriptor, type ThinkingLevel } from "@hudson/protocol/harness-models";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { parseSseStream } from "../sse.ts";
import { parseRetryAfterMs, type sendGuardedRequest } from "../transport.ts";
import {
	type InferenceContentPart,
	InferenceFailure,
	type InferenceMessage,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceRequestFrame,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	type InferenceToolDefinition,
	isLoopbackInferenceEndpoint,
	type StopReason,
	type UsageAttemptBegin,
	type UsageLedgerService,
	type UsageMeasurement,
} from "../types.ts";

export const textEncoder = new TextEncoder();

export const NO_INPUT_TURN = "(no input)";

export function customToolToFunctionFallback(tool: InferenceToolDefinition): {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
} {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters ?? {
			type: "object",
			properties: { input: { type: "string" } },
			required: ["input"],
			additionalProperties: false,
		},
	};
}

export function normalizeCustomToolArgumentsJson(argumentsJson: string): string {
	try {
		const parsed: unknown = JSON.parse(argumentsJson);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return argumentsJson;
		}
	} catch {}
	return JSON.stringify({ input: argumentsJson });
}

export function parseToolArgumentsObject(
	rawJson: string,
	name: string,
	callId: string,
	code: "bad_request" | "provider_error",
): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		throw new InferenceFailure({
			code,
			message: `Truncated or invalid JSON arguments for "${name}" (${callId})`,
			fatal: code === "bad_request",
			retryOwner: code === "bad_request" ? "none" : "runner",
		});
	}
	if (!isPlainRecord(parsed)) {
		throw new InferenceFailure({
			code,
			message: `Truncated or non-object JSON arguments for "${name}" (${callId})`,
			fatal: code === "bad_request",
			retryOwner: code === "bad_request" ? "none" : "runner",
		});
	}
	return parsed;
}

export function partitionLeadingInstructions(
	instructions: string | undefined,
	messages: readonly InferenceMessage[],
): {
	readonly systemParts: string[];
	readonly turns: readonly {
		readonly message: InferenceMessage;
		readonly midStreamSysOrDev: boolean;
	}[];
} {
	const systemParts: string[] = [];
	if (instructions?.trim()) systemParts.push(instructions);
	const turns: { readonly message: InferenceMessage; readonly midStreamSysOrDev: boolean }[] = [];
	let seenConversationTurn = false;
	for (const msg of messages) {
		const isSysOrDev = msg.role === "system" || msg.role === "developer";
		if (isSysOrDev && !seenConversationTurn) {
			if (typeof msg.content === "string") {
				if (msg.content.trim()) systemParts.push(msg.content);
			} else {
				for (const part of msg.content) {
					if (part.type === "text" && part.text.trim()) systemParts.push(part.text);
				}
			}
			continue;
		}
		seenConversationTurn = true;
		turns.push({ message: msg, midStreamSysOrDev: isSysOrDev });
	}
	return { systemParts, turns };
}

export function buildRequestFrame(
	payload: Record<string, unknown>,
	sectionKeys: readonly string[],
	items: readonly unknown[],
): InferenceRequestFrame {
	const byteLength = textEncoder.encode(JSON.stringify(payload)).byteLength;
	const sectionDigests: Record<string, string> = {};
	for (const key of sectionKeys) {
		if (payload[key] !== undefined) {
			sectionDigests[key] = sha256Hex(textEncoder.encode(JSON.stringify(payload[key])));
		}
	}
	const itemDigests = items.map((item) => sha256Hex(textEncoder.encode(JSON.stringify(item))));
	return {
		byteLength,
		sectionDigests,
		itemDigests,
	};
}

export function openGuardedSseEventIterable(input: {
	readonly guardedSend: ReturnType<typeof sendGuardedRequest>;
	readonly idleTimeoutMs: number;
	readonly signal?: AbortSignal;
	readonly nowMs: number;
	readonly partialDiscarded: boolean;
	readonly providerLabel: string;
	readonly classifyFailure: (args: {
		readonly status?: number;
		readonly body?: unknown;
		readonly error?: unknown;
		readonly retryAfterMs?: number;
		readonly nowMs: number;
		readonly partialDiscarded: boolean;
		readonly aborted: boolean;
	}) => InferenceProviderError;
	readonly onHttpError?: (status: number, bodyText: string) => "retry" | undefined;
}): Effect.Effect<
	| { readonly kind: "retry" }
	| { readonly kind: "stream"; readonly iterable: AsyncIterable<Record<string, unknown>> },
	InferenceProviderError
> {
	return Effect.gen(function* () {
		const aborted = input.signal?.aborted ?? false;
		const response = yield* Effect.mapError(input.guardedSend, (err) =>
			input.classifyFailure({
				error: err,
				nowMs: input.nowMs,
				partialDiscarded: input.partialDiscarded,
				aborted,
			}),
		);
		if (!response.ok) {
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), input.nowMs);
			const errorText = yield* Effect.promise(() =>
				response.text().catch(() => `HTTP ${String(response.status)}`),
			);
			if (input.onHttpError?.(response.status, errorText) === "retry") {
				return { kind: "retry" as const };
			}
			return yield* Effect.fail(
				input.classifyFailure({
					status: response.status,
					body: errorText,
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					nowMs: input.nowMs,
					partialDiscarded: input.partialDiscarded,
					aborted,
				}),
			);
		}
		if (!response.body) {
			return yield* Effect.fail(
				new InferenceRetryDeferred({
					reason: "stream_lost",
					retryAfterMs: 1_000,
					message: `${input.providerLabel} endpoint returned an empty response body`,
					partialDiscarded: input.partialDiscarded,
					retryOwner: "runner",
				}),
			);
		}
		const sseStream = parseSseStream(response.body, {
			idleTimeoutMs: input.idleTimeoutMs,
			...(input.signal ? { signal: input.signal } : {}),
		});
		const iterable = Stream.toAsyncIterable(
			sseStream.pipe(
				Stream.mapError((err) =>
					input.classifyFailure({
						error: err,
						nowMs: input.nowMs,
						partialDiscarded: input.partialDiscarded,
						aborted,
					}),
				),
				Stream.map((frame) => {
					const trimmed = frame.data.trim();
					if (!trimmed || trimmed === "[DONE]") return {};
					const parsed: unknown = JSON.parse(trimmed);
					return isPlainRecord(parsed) ? parsed : {};
				}),
			),
		);
		return { kind: "stream" as const, iterable };
	});
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function tokenCountOrNull(value: unknown): number | null {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		return value;
	}
	return null;
}

export interface PendingToolCall {
	callId: string;
	name: string;
	argumentsJson: string;
	outputIndex: number;
	doneEmitted: boolean;
	toolKind?: "function" | "custom";
}

export function collectCompleteFromStream(
	stream: Stream.Stream<InferenceStreamEvent, InferenceProviderError>,
): Effect.Effect<InferenceResponse, InferenceProviderError> {
	return Effect.gen(function* () {
		let completed: InferenceResponse | undefined;
		yield* Stream.runForEach(stream, (event) =>
			Effect.sync(() => {
				if (event._tag === "ResponseCompleted") {
					completed = event.response;
				}
			}),
		);
		if (!completed) {
			return yield* Effect.fail(
				new InferenceRetryDeferred({
					reason: "stream_lost",
					retryAfterMs: 1_000,
					message: "Inference stream completed without a terminal response",
					partialDiscarded: false,
					retryOwner: "runner",
				}),
			);
		}
		return completed;
	});
}

export function meterProvider(
	inner: InferenceProviderService,
	ledger: Pick<UsageLedgerService, "beginAttempt" | "finishAttempt">,
	describe: (
		request: InferenceRequest,
	) => Omit<UsageAttemptBegin, "settlementKey" | "provider" | "modelSlug" | "prefixEpoch">,
): InferenceProviderService {
	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const settlementKey = `utility:${request.requestId}:${yield* mintUuidv7}`;
				yield* ledger.beginAttempt({
					...describe(request),
					settlementKey,
					provider: inner.provider,
					modelSlug: request.model,
					prefixEpoch: request.prefixEpoch ?? 0,
				});
				let completed: { usage: UsageMeasurement; stop: StopReason } | undefined;
				return inner.stream(request).pipe(
					Stream.tap((event) =>
						Effect.sync(() => {
							if (event._tag === "ResponseCompleted")
								completed = { usage: event.usage, stop: event.stopReason };
						}),
					),
					Stream.onExit((exit) =>
						ledger.finishAttempt({
							settlementKey,
							outcome: completed
								? completed.stop === "stop" || completed.stop === "tool_calls"
									? "completed"
									: "incomplete"
								: Exit.hasInterrupts(exit)
									? "interrupted"
									: "failed",
							usage: completed?.usage ?? UNKNOWN_USAGE,
						}),
					),
				);
			}),
		);
	return {
		provider: inner.provider,
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

const UNKNOWN_USAGE: UsageMeasurement = {
	inputTokens: null,
	outputTokens: null,
	cachedTokens: null,
	reasoningTokens: null,
	totalTokens: null,
	estimatedPlanCredits: null,
	replay: false,
};

const RUNNING_PLACEHOLDER_TEXT = "RUNNING_PLACEHOLDER";
const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;

function settledBreakpointIndex(blocks: readonly Record<string, unknown>[]): number {
	const firstPlaceholder = blocks.findIndex((block) => {
		if (block.type !== "tool_result") return false;
		if (typeof block.content === "string") return block.content === RUNNING_PLACEHOLDER_TEXT;
		return (
			Array.isArray(block.content) &&
			block.content.length === 1 &&
			isPlainRecord(block.content[0]) &&
			block.content[0].type === "text" &&
			block.content[0].text === RUNNING_PLACEHOLDER_TEXT
		);
	});
	if (firstPlaceholder === 0) return -1;
	return firstPlaceholder > 0 ? firstPlaceholder - 1 : blocks.length - 1;
}

function decodeAnthropicReasoningPart(
	part: Extract<InferenceContentPart, { readonly type: "reasoning" }>,
	request: InferenceRequest,
	endpointOrigin: string,
): Record<string, unknown> | undefined {
	const sameEpoch =
		part.epoch === undefined ||
		request.prefixEpoch === undefined ||
		part.epoch === request.prefixEpoch;
	if (!sameEpoch || request.capabilities?.reasoningEncryptedInclude === "no") return undefined;
	const enc = part.encryptedContent;
	if (!enc) return undefined;
	if (enc.startsWith("redacted:")) {
		const data = enc.slice("redacted:".length);
		return data ? { type: "redacted_thinking", data } : undefined;
	}
	if (enc.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(enc);
			if (isPlainRecord(parsed)) {
				const originMatches =
					parsed.origin === undefined ||
					parsed.origin === endpointOrigin ||
					parsed.origin === `${endpointOrigin}::${request.model}`;
				const modelMatches = parsed.model === undefined || parsed.model === request.model;
				if (
					parsed.type === "thinking" &&
					typeof parsed.thinking === "string" &&
					typeof parsed.signature === "string" &&
					parsed.signature
				) {
					return originMatches && modelMatches
						? { type: "thinking", thinking: parsed.thinking, signature: parsed.signature }
						: undefined;
				}
				if (parsed.type === "redacted_thinking" && typeof parsed.data === "string" && parsed.data) {
					return originMatches && modelMatches
						? { type: "redacted_thinking", data: parsed.data }
						: undefined;
				}
				if (parsed.type === "server_tool_block" && isPlainRecord(parsed.block)) {
					const serverOriginOk =
						parsed.origin === endpointOrigin ||
						parsed.origin === `${endpointOrigin}::${request.model}`;
					if (serverOriginOk && modelMatches) {
						return parsed.block;
					}
					return part.summary !== undefined ? { type: "text", text: part.summary } : undefined;
				}
			}
		} catch {}
	}
	return part.summary !== undefined
		? { type: "thinking", thinking: part.summary, signature: enc }
		: undefined;
}

function convertMessageToAnthropicBlocks(
	msg: InferenceMessage,
	request: InferenceRequest,
	endpointOrigin: string,
	asTaggedSystemOrDeveloper: boolean,
): Effect.Effect<readonly Record<string, unknown>[], InferenceFailure> {
	return Effect.try({
		try: () => {
			const wrap = (t: string) =>
				asTaggedSystemOrDeveloper ? `<${msg.role}>\n${t}\n</${msg.role}>` : t;
			if (typeof msg.content === "string") {
				if (msg.role === "tool" && msg.callId) {
					return [{ type: "tool_result", tool_use_id: msg.callId, content: msg.content }];
				}
				return msg.content.trim() ? [{ type: "text", text: wrap(msg.content) }] : [];
			}
			const images = toolOutputImages(msg.content);
			const blocks: Record<string, unknown>[] = [];
			for (const part of msg.content) {
				if (part.type === "text" && part.text.trim()) {
					blocks.push({ type: "text", text: wrap(part.text) });
				} else if (part.type === "image" && !images.length) {
					const source = part.dataBase64
						? { type: "base64", media_type: part.mediaType, data: part.dataBase64 }
						: part.url
							? { type: "url", url: part.url }
							: undefined;
					if (source) blocks.push({ type: "image", source });
				} else if (part.type === "tool_call") {
					const rawJson =
						part.toolKind === "custom"
							? normalizeCustomToolArgumentsJson(part.argumentsJson)
							: part.argumentsJson;
					const input = rawJson.trim()
						? parseToolArgumentsObject(rawJson, part.name, part.callId, "bad_request")
						: {};
					blocks.push({ type: "tool_use", id: part.callId, name: part.name, input });
				} else if (part.type === "tool_result") {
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
				} else if (part.type === "reasoning") {
					const replayed = decodeAnthropicReasoningPart(part, request, endpointOrigin);
					if (replayed) blocks.push(replayed);
				}
			}
			return blocks;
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

export function orderAnthropicBlocks(
	role: "user" | "assistant",
	blocks: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const first: Record<string, unknown>[] = [];
	const rest: Record<string, unknown>[] = [];
	for (const block of blocks) {
		const priority =
			role === "user"
				? block.type === "tool_result"
				: block.type === "thinking" || block.type === "redacted_thinking";
		(priority ? first : rest).push(block);
	}
	return [...first, ...rest];
}

export function buildAnthropicPayloadMessages(request: InferenceRequest, endpointOrigin: string) {
	return Effect.gen(function* () {
		const { systemParts, turns } = partitionLeadingInstructions(
			request.instructions,
			request.messages,
		);
		const wireMessages: {
			role: "user" | "assistant";
			content: Record<string, unknown>[];
			hasCacheControl: boolean;
		}[] = [];
		const hasExplicitBreakpoints = request.messages.some((msg) => msg.cacheControl !== undefined);

		for (const { message: msg, midStreamSysOrDev } of turns) {
			const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
			const blocks = yield* convertMessageToAnthropicBlocks(
				msg,
				request,
				endpointOrigin,
				midStreamSysOrDev,
			);
			if (blocks.length === 0) continue;
			const prev = wireMessages.at(-1);
			if (role === "user" && prev?.role === "user") {
				prev.content = orderAnthropicBlocks("user", [...prev.content, ...blocks]);
				if (msg.cacheControl !== undefined) prev.hasCacheControl = true;
			} else {
				if (role === "assistant" && prev?.role === "assistant") {
					wireMessages.push({
						role: "user",
						content: [{ type: "text", text: NO_INPUT_TURN }],
						hasCacheControl: false,
					});
				}
				wireMessages.push({
					role,
					content: orderAnthropicBlocks(role, blocks),
					hasCacheControl: msg.cacheControl !== undefined,
				});
			}
		}

		const maxMsgBreakpoints = Math.max(
			0,
			ANTHROPIC_MAX_CACHE_BREAKPOINTS -
				(systemParts.length > 0 && request.purpose !== "utility" ? 1 : 0),
		);
		const cacheControl = { type: "ephemeral", ttl: "1h" } as const;
		if (hasExplicitBreakpoints || request.purpose !== "utility") {
			let remaining = hasExplicitBreakpoints ? maxMsgBreakpoints : Math.min(2, maxMsgBreakpoints);
			for (let i = wireMessages.length - 1; i >= 0 && remaining > 0; i--) {
				const turn = wireMessages[i];
				if (!turn || (hasExplicitBreakpoints ? !turn.hasCacheControl : turn.role !== "user")) {
					continue;
				}
				const idx =
					turn.role === "user" ? settledBreakpointIndex(turn.content) : turn.content.length - 1;
				const block = idx >= 0 ? turn.content[idx] : undefined;
				if (block) {
					turn.content[idx] = { ...block, cache_control: cacheControl };
					remaining--;
				}
			}
		}
		return {
			systemParts,
			messages: wireMessages.map((m) => ({ role: m.role, content: m.content })),
		};
	});
}

const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
type AnthropicEffort = (typeof ANTHROPIC_EFFORT_ORDER)[number];

export function buildAnthropicTools(
	request: InferenceRequest,
	baseURL: string,
	endpointOrigin: string,
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	const allowed =
		request.toolChoice &&
		typeof request.toolChoice === "object" &&
		request.toolChoice.type === "allowed_tools"
			? new Set(request.toolChoice.tools)
			: undefined;
	const hostedAllowed =
		request.capabilities?.hostedTools !== "no" &&
		(endpointOrigin === ANTHROPIC_DEFAULT_BASE_URL ||
			isLoopbackInferenceEndpoint(baseURL) ||
			request.capabilities?.hostedTools === "yes");
	const usesModernSearch = /claude-(?:opus|sonnet|haiku)-4-(?:[6-9]|[1-9]\d)/iu.test(request.model);

	for (const tool of request.tools ?? []) {
		if (allowed && !allowed.has(tool.name)) continue;
		if (tool.kind === "function") {
			out.push({
				name: tool.name,
				description: tool.description,
				input_schema: tool.parameters ?? { type: "object", properties: {} },
			});
		} else if (tool.kind === "custom") {
			const fallback = customToolToFunctionFallback(tool);
			out.push({
				name: fallback.name,
				description: fallback.description,
				input_schema: fallback.parameters,
			});
		} else if (tool.kind === "hosted" && hostedAllowed) {
			const originOpt = tool.hostedOptions?.origin;
			const expectedOriginStamp = `${endpointOrigin}::${request.model}`;
			if (originOpt !== undefined) {
				const bareMatch = originOpt === endpointOrigin;
				const stampedSameOrigin =
					originOpt.startsWith(`${endpointOrigin}::`) || originOpt === expectedOriginStamp;
				if (!bareMatch && !stampedSameOrigin) {
					continue;
				}
			}
			const restOptions: Record<string, string> = {};
			for (const [k, v] of Object.entries(tool.hostedOptions ?? {})) {
				if (k !== "origin" && k !== "model") restOptions[k] = v;
			}
			const hostedType = tool.hostedType ?? tool.name;
			const modelMatches =
				(tool.hostedOptions?.model === undefined || tool.hostedOptions.model === request.model) &&
				(originOpt === undefined || !originOpt.includes("::") || originOpt === expectedOriginStamp);
			out.push({
				type:
					hostedType === "web_search"
						? usesModernSearch && modelMatches
							? "web_search_20260318"
							: "web_search_20250305"
						: hostedType,
				name: tool.name,
				...restOptions,
			});
		}
	}
	return out;
}

export function buildAnthropicToolChoice(
	toolChoice: InferenceRequest["toolChoice"],
	parallelToolCalls: boolean | undefined,
	hasTools: boolean,
): Record<string, unknown> | undefined {
	if (toolChoice === undefined || !hasTools) return undefined;
	const disableParallel = parallelToolCalls === false ? { disable_parallel_tool_use: true } : {};
	if (toolChoice === "none") return { type: "none" };
	if (toolChoice === "auto") return { type: "auto", ...disableParallel };
	if (toolChoice === "required") return { type: "any", ...disableParallel };
	if (toolChoice.type === "function") {
		return { type: "tool", name: toolChoice.name, ...disableParallel };
	}
	return { type: "auto", ...disableParallel };
}

export function resolveAnthropicReasoning(model: string, effort: ThinkingLevel | undefined) {
	const descriptor = findModelDescriptor(model);
	const resolvedEffort = effort ?? descriptor?.defaultThinkingLevel ?? "high";
	if (resolvedEffort === "none") return { thinking: { type: "disabled" as const } };
	const normalized: AnthropicEffort = resolvedEffort === "minimal" ? "low" : resolvedEffort;
	let effective: AnthropicEffort = normalized;
	if (descriptor) {
		const supported = descriptor.thinkingLevels.filter(
			(lvl): lvl is AnthropicEffort =>
				lvl === "low" || lvl === "medium" || lvl === "high" || lvl === "xhigh" || lvl === "max",
		);
		if (supported.length > 0 && !supported.includes(effective)) {
			const rank = ANTHROPIC_EFFORT_ORDER.indexOf(effective);
			effective =
				supported.filter((lvl) => ANTHROPIC_EFFORT_ORDER.indexOf(lvl) <= rank).at(-1) ??
				supported[0] ??
				"high";
		}
	}
	return {
		thinking: {
			type: "adaptive" as const,
			display: "summarized" as const,
			block_binding: { prefix_mismatch_behavior: "drop_block" as const },
		},
		output_config: { effort: effective },
	};
}

export const toolOutputImages = (content: readonly InferenceContentPart[]) => {
	const images: Extract<InferenceContentPart, { type: "image" }>[] = [];
	if (content[0]?.type !== "tool_result") return images;
	for (const part of content.slice(1)) {
		if (part.type !== "image") return [];
		if (part.dataBase64) images.push(part);
	}
	return images;
};
