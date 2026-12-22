import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { findModelDescriptor, type ThinkingLevel } from "@hudson/protocol/harness-models";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { InferenceFailure, type InferenceRequest, isLoopbackInferenceEndpoint } from "../types.ts";
import { customToolToFunctionFallback, isPlainRecord, type PendingToolCall } from "./common.ts";
import type { RunnerDaemonPort } from "./runner-session.ts";

export interface InferenceSearchSource {
	readonly url: string;
	readonly title?: string;
	readonly snippet?: string;
	readonly startIndex?: number;
	readonly endIndex?: number;
}

interface SearchItem {
	readonly outcome: "done" | "failed" | "unknown";
	readonly argsDigest: string;
}

export interface HostedSearchBinding {
	readonly threadId: string;
	readonly daemon: () => RunnerDaemonPort | undefined;
	readonly offer: (conversation: string, enabled: boolean) => void;
}

function searchObserver(port: RunnerDaemonPort, thread: string, conversation: string) {
	const items = new Map<string, SearchItem>();
	const note = (item: unknown) => {
		if (
			!isPlainRecord(item) ||
			item.type !== "web_search_call" ||
			typeof item.id !== "string" ||
			!item.id ||
			item.id.length > 512
		)
			return;
		const before = items.get(item.id);
		const outcome =
			item.status === "completed" ? "done" : item.status === "failed" ? "failed" : "unknown";
		if (before && outcome === "unknown") return;
		items.set(item.id, {
			outcome,
			argsDigest:
				item.action === undefined && before
					? before.argsDigest
					: sha256Hex(
							canonicalJson([thread, conversation, "openai", item.id, item.action ?? null]),
						),
		});
	};
	const observe = (type: string, event: Record<string, unknown>) => {
		if (type === "response.output_item.added" || type === "response.output_item.done")
			note(event.item);
		if (
			(type === "response.completed" ||
				type === "response.incomplete" ||
				type === "response.failed") &&
			isPlainRecord(event.response) &&
			Array.isArray(event.response.output)
		) {
			for (const item of event.response.output) note(item);
		}
	};
	const failed = () =>
		new InferenceFailure({
			code: "provider_error",
			message: "The host could not record hosted web search activity.",
			fatal: true,
			retryOwner: "none",
		});
	const flush = Effect.gen(function* () {
		for (const [itemId, item] of items) {
			const requestId = yield* mintUuidv7;
			const result = yield* port
				.call("inference.hostedSearch.audit", {
					conversation,
					itemId,
					...item,
					requestId,
					preview: "Hosted web search",
				})
				.pipe(Effect.mapError(failed));
			const ack = result.header.result;
			if (!isPlainRecord(ack) || ack.recorded !== true) return yield* failed();
			items.delete(itemId);
		}
	});
	return { observe, flush };
}

export type HostedSearchObserver = ReturnType<typeof searchObserver>;

export const prepareHostedSearch = (
	binding: HostedSearchBinding,
	request: InferenceRequest,
	qualified: boolean,
) =>
	Effect.gen(function* () {
		if (request.purpose !== "turn" || !request.sessionId?.startsWith(`${binding.threadId}:`))
			return;
		const conversation = request.sessionId.slice(binding.threadId.length + 1);
		if (!/^[1-9]\d{0,15}$/u.test(conversation)) return;
		binding.offer(conversation, false);
		const daemon = binding.daemon();
		if (!qualified || !daemon || request.toolChoice === "none") return;
		const reply = yield* daemon.call("inference.hostedSearch.settings", {}).pipe(Effect.option);
		const settings = reply._tag === "Some" ? reply.value.header.result : undefined;
		if (!isPlainRecord(settings) || settings.enabled !== true) return;
		binding.offer(conversation, true);
		return searchObserver(daemon, binding.threadId, conversation);
	});

export function withHostedSearch(request: InferenceRequest): InferenceRequest {
	return {
		...request,
		tools: [
			...(request.tools ?? []).filter(
				(tool) => tool.name !== "web_search" && tool.hostedType !== "web_search",
			),
			{
				kind: "hosted",
				name: "web_search",
				description: "Search the web.",
				hostedType: "web_search",
			},
		],
	};
}

export function makeAnthropicOriginStamp(model: string, baseUrl: string): string {
	const parsed = URL.parse(baseUrl);
	const origin = parsed ? parsed.origin : baseUrl.replace(/\/+$/u, "");
	return `${origin}::${model}`;
}

export function applyAnthropicHostedSearchPolicy(
	tools: readonly Record<string, unknown>[],
	request: InferenceRequest,
	baseUrl: string,
): Record<string, unknown>[] {
	const parsed = URL.parse(baseUrl);
	const origin = parsed?.origin ?? baseUrl.replace(/\/+$/u, "");
	const isFirstPartyOrLoopback =
		origin === "https://api.anthropic.com" || isLoopbackInferenceEndpoint(baseUrl);
	const supportsDynamic46 = /claude-(?:opus|sonnet|haiku)-4-(?:[6-9]|[1-9]\d)/iu.test(
		request.model,
	);
	const expectedStamp = makeAnthropicOriginStamp(request.model, baseUrl);
	const globalLegacySearch =
		request.zeroDataRetention === true || !isFirstPartyOrLoopback || !supportsDynamic46;

	return tools.map((tool) => {
		const toolType = typeof tool.type === "string" ? tool.type : "";
		if (!toolType.startsWith("web_search")) return tool;
		const toolName = typeof tool.name === "string" ? tool.name : "";
		const reqTool = (request.tools ?? []).find(
			(t) =>
				t.kind === "hosted" &&
				t.name === toolName &&
				(t.hostedOptions?.origin === undefined ||
					t.hostedOptions.origin === origin ||
					t.hostedOptions.origin.startsWith(`${origin}::`)),
		);
		const toolModelMismatch =
			reqTool !== undefined &&
			((reqTool.hostedOptions?.model !== undefined &&
				reqTool.hostedOptions.model !== request.model) ||
				(reqTool.hostedOptions?.origin?.includes("::") &&
					reqTool.hostedOptions.origin !== expectedStamp));
		if (!globalLegacySearch && !toolModelMismatch) return tool;
		const rest: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(tool)) {
			if (key === "type" || key === "dynamic_filtering" || key === "allowed_callers") continue;
			rest[key] = value;
		}
		return {
			type: "web_search_20250305",
			...rest,
		};
	});
}

export function extractAnthropicSearchSources(
	block: Record<string, unknown>,
): readonly InferenceSearchSource[] {
	if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) return [];
	const out: InferenceSearchSource[] = [];
	for (const item of block.content) {
		if (!isPlainRecord(item) || typeof item.url !== "string" || item.url.length === 0) continue;
		out.push({
			url: item.url,
			...(typeof item.title === "string" ? { title: item.title } : {}),
		});
	}
	return out;
}

export type ToolCallWithInitial = PendingToolCall & {
	readonly hasInitialInput: boolean;
	readonly corruptInitialInput: boolean;
	readonly initialInputJson: string;
};

export interface ActiveAnthropicBlock {
	readonly kind: "text" | "thinking" | "redacted_thinking" | "tool_use" | "server";
	text: string;
	thinking: string;
	signature: string;
	data: string;
	raw?: Record<string, unknown>;
	partialJson: string;
	tool?: ToolCallWithInitial;
}

export function finalizeAssistantRoundBlock(
	block: ActiveAnthropicBlock,
): Record<string, unknown> | undefined {
	if (block.kind === "text") return block.text ? { type: "text", text: block.text } : undefined;
	if (block.kind === "thinking") {
		return block.signature
			? { type: "thinking", thinking: block.thinking, signature: block.signature }
			: undefined;
	}
	if (block.kind === "redacted_thinking") {
		return block.data ? { type: "redacted_thinking", data: block.data } : undefined;
	}
	if (block.kind === "tool_use" && block.tool) {
		try {
			const input: unknown = block.tool.argumentsJson ? JSON.parse(block.tool.argumentsJson) : {};
			return { type: "tool_use", id: block.tool.callId, name: block.tool.name, input };
		} catch {
			return undefined;
		}
	}
	if (block.kind === "server" && block.raw) {
		if (!block.partialJson) return block.raw;
		try {
			return { ...block.raw, input: JSON.parse(block.partialJson) };
		} catch {
			return block.raw;
		}
	}
	return undefined;
}

export function createActiveAnthropicBlock(
	idx: number,
	block: Record<string, unknown>,
): ActiveAnthropicBlock {
	const t = block.type;
	const kind =
		t === "tool_use" || t === "thinking" || t === "redacted_thinking" || t === "text"
			? t
			: "server";
	return {
		kind,
		text: typeof block.text === "string" ? block.text : "",
		thinking: typeof block.thinking === "string" ? block.thinking : "",
		signature: typeof block.signature === "string" ? block.signature : "",
		data: typeof block.data === "string" ? block.data : "",
		partialJson: "",
		...(kind === "server" ? { raw: block } : {}),
		...(kind === "tool_use"
			? {
					tool: {
						callId: typeof block.id === "string" ? block.id : `tool_${String(idx)}`,
						name: typeof block.name === "string" ? block.name : "",
						argumentsJson: "",
						outputIndex: idx,
						doneEmitted: false,
						hasInitialInput: isPlainRecord(block.input) && Object.keys(block.input).length > 0,
						corruptInitialInput: block.input !== undefined && !isPlainRecord(block.input),
						initialInputJson: isPlainRecord(block.input) ? JSON.stringify(block.input) : "",
					},
				}
			: {}),
	};
}

export function estimateInlineMediaBytes(part: {
	readonly dataBase64?: string;
	readonly byteLength?: number;
}): number {
	if (typeof part.byteLength === "number" && Number.isFinite(part.byteLength)) {
		return part.byteLength;
	}
	if (!part.dataBase64) return 0;
	return Math.floor((part.dataBase64.replace(/=+$/u, "").length * 3) / 4);
}

export function buildGeminiTools(request: InferenceRequest): Record<string, unknown>[] {
	const allowed =
		request.toolChoice &&
		typeof request.toolChoice === "object" &&
		request.toolChoice.type === "allowed_tools"
			? new Set(request.toolChoice.tools)
			: undefined;
	const out: Record<string, unknown>[] = [];
	for (const tool of request.tools ?? []) {
		if (allowed && !allowed.has(tool.name)) continue;
		if (tool.kind === "function") {
			out.push({
				name: tool.name,
				description: tool.description,
				...(tool.parameters ? { parametersJsonSchema: tool.parameters } : {}),
			});
		} else if (tool.kind === "custom") {
			const fallback = customToolToFunctionFallback(tool);
			out.push({
				name: fallback.name,
				description: fallback.description,
				parametersJsonSchema: fallback.parameters,
			});
		}
	}
	return out;
}

export function buildGeminiToolConfig(
	toolChoice: InferenceRequest["toolChoice"],
	hasTools: boolean,
): Record<string, unknown> | undefined {
	if (toolChoice === undefined || !hasTools) return undefined;
	if (toolChoice === "none") return { functionCallingConfig: { mode: "NONE" } };
	if (toolChoice === "auto") return { functionCallingConfig: { mode: "AUTO" } };
	if (toolChoice === "required") return { functionCallingConfig: { mode: "ANY" } };
	if (toolChoice.type === "function") {
		return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [toolChoice.name] } };
	}
	return { functionCallingConfig: { mode: "AUTO" } };
}

export function resolveGeminiThinkingConfig(
	model: string,
	effort: ThinkingLevel | undefined,
): Record<string, unknown> {
	const resolved = effort ?? findModelDescriptor(model)?.defaultThinkingLevel ?? "high";
	if (resolved === "none") return { thinkingBudget: 0 };
	const level =
		resolved === "minimal"
			? "MINIMAL"
			: resolved === "low"
				? "LOW"
				: resolved === "medium"
					? "MEDIUM"
					: "HIGH";
	return { thinkingLevel: level, includeThoughts: true };
}

export function buildInteractionsInput(
	request: InferenceRequest,
	contents: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] {
	const nativeSteps: Record<string, unknown>[] = [];
	for (const msg of request.messages) {
		if (!Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part.type === "native_step") nativeSteps.push(part.step);
		}
	}
	if (nativeSteps.length > 0) return nativeSteps;
	return contents.map((turn) => ({
		role: turn.role === "model" ? "model" : "user",
		content: turn.parts,
	}));
}

export function buildGeminiGenerateTools(
	request: InferenceRequest,
	functionDeclarations: readonly Record<string, unknown>[],
): Record<string, unknown>[] | undefined {
	const allowed =
		request.toolChoice &&
		typeof request.toolChoice === "object" &&
		request.toolChoice.type === "allowed_tools"
			? new Set(request.toolChoice.tools)
			: undefined;
	const hasHostedSearch =
		request.toolChoice !== "none" &&
		request.capabilities?.hostedTools !== "no" &&
		(request.tools ?? []).some(
			(t) =>
				t.kind === "hosted" &&
				(!allowed || allowed.has(t.name)) &&
				(t.hostedType ?? t.name) === "web_search",
		);
	const tools: Record<string, unknown>[] = [];
	if (functionDeclarations.length > 0) tools.push({ functionDeclarations });
	if (hasHostedSearch) tools.push({ googleSearch: {} });
	return tools.length > 0 ? tools : undefined;
}

export function extractGeminiGroundingSources(
	candidate: Record<string, unknown>,
	out: Map<string, InferenceSearchSource>,
): void {
	const meta = isPlainRecord(candidate.groundingMetadata) ? candidate.groundingMetadata : undefined;
	if (!meta || !Array.isArray(meta.groundingChunks)) return;
	for (const chunk of meta.groundingChunks) {
		if (!isPlainRecord(chunk) || !isPlainRecord(chunk.web)) continue;
		const url = typeof chunk.web.uri === "string" ? chunk.web.uri : "";
		if (!url) continue;
		out.set(url, {
			url,
			...(typeof chunk.web.title === "string" ? { title: chunk.web.title } : {}),
		});
	}
}

export function buildGeminiInteractionsBody(input: {
	readonly request: InferenceRequest;
	readonly contents: readonly Record<string, unknown>[];
	readonly systemParts: readonly string[];
	readonly functionDeclarations: readonly Record<string, unknown>[];
	readonly maxOutputTokens: number | undefined;
	readonly thinkingConfig: Record<string, unknown>;
}): Record<string, unknown> {
	const { request, contents, systemParts, functionDeclarations, maxOutputTokens, thinkingConfig } =
		input;
	const hasHostedSearch =
		request.toolChoice !== "none" &&
		request.capabilities?.hostedTools !== "no" &&
		(request.tools ?? []).some(
			(t) => t.kind === "hosted" && (t.hostedType ?? t.name) === "web_search",
		);
	const tools: Record<string, unknown>[] = [
		...functionDeclarations.map((fn) => ({ type: "function", ...fn })),
		...(hasHostedSearch ? [{ type: "google_search" }] : []),
	];
	return {
		model: request.model,
		input: buildInteractionsInput(request, contents),
		stream: true,
		...(systemParts.length > 0 ? { system_instruction: systemParts.join("\n\n") } : {}),
		...(request.previousInteractionId
			? { previous_interaction_id: request.previousInteractionId }
			: {}),
		...(tools.length > 0 ? { tools } : {}),
		generation_config: {
			...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
			...(thinkingConfig.thinkingLevel
				? { thinking_level: String(thinkingConfig.thinkingLevel).toLowerCase() }
				: {}),
		},
	};
}

interface ParsedInteractionsChunk {
	readonly startedResponseId?: string;
	readonly interactionId?: string;
	readonly completedStep?: Record<string, unknown>;
	readonly error?: string;
	readonly textDelta?: string;
	readonly thoughtDelta?: string;
	readonly toolCall?: {
		readonly callId: string;
		readonly name: string;
		readonly argumentsJson: string;
	};
	readonly usage?: {
		readonly input?: number;
		readonly output?: number;
		readonly cached?: number;
		readonly reasoning?: number;
	};
}

export function parseGeminiInteractionsChunk(
	chunk: Record<string, unknown>,
	toolCount: number,
	courseCorrectionNote: string,
): ParsedInteractionsChunk {
	const eventType = typeof chunk.event_type === "string" ? chunk.event_type : "";
	const interactionId = typeof chunk.interaction_id === "string" ? chunk.interaction_id : undefined;
	if (eventType === "error" || eventType === "malformed_function_call") {
		return {
			...(interactionId ? { interactionId } : {}),
			error:
				eventType === "malformed_function_call"
					? `Gemini Interactions malformed_function_call: ${courseCorrectionNote}`
					: String(chunk.message ?? "Gemini Interactions error"),
		};
	}
	const delta = isPlainRecord(chunk.delta) ? chunk.delta : undefined;
	const usage = isPlainRecord(chunk.usage) ? chunk.usage : undefined;
	const toolCall =
		delta?.type === "function_call" && typeof delta.name === "string"
			? {
					callId: typeof delta.id === "string" ? delta.id : `gemini_call_${String(toolCount)}`,
					name: delta.name,
					argumentsJson: JSON.stringify(isPlainRecord(delta.arguments) ? delta.arguments : {}),
				}
			: undefined;
	return {
		...(interactionId ? { interactionId } : {}),
		...(interactionId && (eventType === "interaction.start" || eventType === "step.start")
			? { startedResponseId: interactionId }
			: {}),
		...(eventType === "step.complete" && isPlainRecord(chunk.step)
			? { completedStep: chunk.step }
			: {}),
		...(delta?.type === "text" && typeof delta.text === "string" ? { textDelta: delta.text } : {}),
		...(delta?.type === "thought" && typeof delta.text === "string"
			? { thoughtDelta: delta.text }
			: {}),
		...(toolCall ? { toolCall } : {}),
		...(usage
			? {
					usage: {
						...(typeof usage.input_tokens === "number" ? { input: usage.input_tokens } : {}),
						...(typeof usage.output_tokens === "number" ? { output: usage.output_tokens } : {}),
						...(typeof usage.cached_tokens === "number" ? { cached: usage.cached_tokens } : {}),
						...(typeof usage.reasoning_tokens === "number"
							? { reasoning: usage.reasoning_tokens }
							: {}),
					},
				}
			: {}),
	};
}
