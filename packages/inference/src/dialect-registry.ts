import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { applyLeftOutToMessages } from "./prompt-cache.ts";
import {
	customToolToFunctionFallback,
	isPlainRecord,
	normalizeCustomToolArgumentsJson,
} from "./providers/common.ts";
import { InferenceFailure, type InferenceRequest, type ModelCapabilities } from "./types.ts";

export type WireDialectPreset =
	| "openai"
	| "anthropic"
	| "google"
	| "google_interactions"
	| "ollama"
	| "lmstudio"
	| "openrouter"
	| "groq"
	| "deepseek"
	| "custom";

const OPENROUTER_CANONICAL_ORIGIN = "https://openrouter.ai";
const OPENROUTER_CANONICAL_BASE_URL = "https://openrouter.ai/api/v1";
export const GEMINI_INLINE_VIDEO_MAX_BYTES = 20 * 1024 * 1024;

const WireProtocolFamilySchema = Schema.Literals([
	"responses",
	"messages",
	"generate_content",
	"interactions",
	"chat_completions",
]);

const ReasoningWireFieldSchema = Schema.Literals([
	"none",
	"reasoning_content",
	"reasoning",
	"reasoning_details",
]);

const WireDialectPresetSchema = Schema.Literals([
	"openai",
	"anthropic",
	"google",
	"google_interactions",
	"ollama",
	"lmstudio",
	"openrouter",
	"groq",
	"deepseek",
	"custom",
]);

const WireDialectCapabilitiesSchema = Schema.Struct({
	instructionsInInput: Schema.Boolean,
	inlineDeveloperAsUser: Schema.Boolean,
	streamIncludeUsage: Schema.Boolean,
	reasoningField: ReasoningWireFieldSchema,
	strictOpenRouterOrigin: Schema.Boolean,
	allowInlineVideo: Schema.Boolean,
	maxInlineVideoBytes: Schema.Int,
	hostedWebSearchSupported: Schema.Boolean,
	zdrSupported: Schema.Boolean,
	customToolsFallbackToFunction: Schema.Boolean,
});

const WireDialectSpecSchema = Schema.Struct({
	id: WireDialectPresetSchema,
	protocol: WireProtocolFamilySchema,
	defaultBaseUrl: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	chatPath: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	capabilities: WireDialectCapabilitiesSchema,
	strippableParams: Schema.Array(Schema.String),
});

export type WireDialectSpec = typeof WireDialectSpecSchema.Type;

const BUILTIN_SPECS: Readonly<Record<WireDialectPreset, WireDialectSpec>> = {
	openai: {
		id: "openai",
		protocol: "responses",
		defaultBaseUrl: "https://api.openai.com/v1",
		chatPath: "/responses",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: false,
			streamIncludeUsage: false,
			reasoningField: "none",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: true,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"reasoning.effort",
			"reasoning.summary",
			"text.verbosity",
			"service_tier",
			"parallel_tool_calls",
			"prompt_cache_key",
			"prompt_cache_retention",
		],
	},
	anthropic: {
		id: "anthropic",
		protocol: "messages",
		defaultBaseUrl: "https://api.anthropic.com",
		chatPath: "/v1/messages",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: false,
			reasoningField: "none",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: true,
			zdrSupported: true,
			customToolsFallbackToFunction: true,
		},
		strippableParams: ["thinking", "output_config", "cache_control"],
	},
	google: {
		id: "google",
		protocol: "generate_content",
		defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
		chatPath: "/models",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: false,
			reasoningField: "none",
			strictOpenRouterOrigin: false,
			allowInlineVideo: true,
			maxInlineVideoBytes: GEMINI_INLINE_VIDEO_MAX_BYTES,
			hostedWebSearchSupported: true,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: ["thinkingConfig", "responseMimeType"],
	},
	google_interactions: {
		id: "google_interactions",
		protocol: "interactions",
		defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
		chatPath: "/interactions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: false,
			reasoningField: "none",
			strictOpenRouterOrigin: false,
			allowInlineVideo: true,
			maxInlineVideoBytes: GEMINI_INLINE_VIDEO_MAX_BYTES,
			hostedWebSearchSupported: true,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: ["thinking_level", "system_instruction"],
	},
	ollama: {
		id: "ollama",
		protocol: "chat_completions",
		defaultBaseUrl: "http://127.0.0.1:11434/v1",
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: true,
			reasoningField: "reasoning",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"stream_options",
			"parallel_tool_calls",
			"reasoning_effort",
			"max_completion_tokens",
			"store",
		],
	},
	lmstudio: {
		id: "lmstudio",
		protocol: "chat_completions",
		defaultBaseUrl: "http://127.0.0.1:1234/v1",
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: true,
			reasoningField: "reasoning_content",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"stream_options",
			"parallel_tool_calls",
			"reasoning_effort",
			"max_completion_tokens",
			"store",
		],
	},
	openrouter: {
		id: "openrouter",
		protocol: "chat_completions",
		defaultBaseUrl: OPENROUTER_CANONICAL_BASE_URL,
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: false,
			streamIncludeUsage: true,
			reasoningField: "reasoning_details",
			strictOpenRouterOrigin: true,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"reasoning",
			"reasoning_effort",
			"parallel_tool_calls",
			"stream_options",
			"store",
			"max_completion_tokens",
		],
	},
	groq: {
		id: "groq",
		protocol: "chat_completions",
		defaultBaseUrl: "https://api.groq.com/openai/v1",
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: true,
			reasoningField: "reasoning",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"reasoning_effort",
			"parallel_tool_calls",
			"stream_options",
			"max_completion_tokens",
			"service_tier",
		],
	},
	deepseek: {
		id: "deepseek",
		protocol: "chat_completions",
		defaultBaseUrl: "https://api.deepseek.com/v1",
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: true,
			reasoningField: "reasoning_content",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"reasoning_effort",
			"parallel_tool_calls",
			"stream_options",
			"max_completion_tokens",
		],
	},
	custom: {
		id: "custom",
		protocol: "chat_completions",
		defaultBaseUrl: "http://127.0.0.1:8080/v1",
		chatPath: "/chat/completions",
		capabilities: {
			instructionsInInput: false,
			inlineDeveloperAsUser: true,
			streamIncludeUsage: true,
			reasoningField: "reasoning_content",
			strictOpenRouterOrigin: false,
			allowInlineVideo: false,
			maxInlineVideoBytes: 0,
			hostedWebSearchSupported: false,
			zdrSupported: false,
			customToolsFallbackToFunction: true,
		},
		strippableParams: [
			"stream_options",
			"parallel_tool_calls",
			"reasoning_effort",
			"reasoning",
			"max_completion_tokens",
			"store",
			"service_tier",
		],
	},
};

export function isOpenRouterBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	const parsed = URL.parse(baseUrl);
	return parsed !== null && parsed.origin === OPENROUTER_CANONICAL_ORIGIN;
}

export function shouldHoistInstructionsToInput(
	model: string,
	options?: {
		readonly dialect?: WireDialectSpec;
		readonly capabilities?: Partial<ModelCapabilities>;
		readonly instructionsInInput?: boolean;
	},
): boolean {
	if (options?.instructionsInInput === true) return true;
	if (options?.dialect?.capabilities.instructionsInInput === true) return true;
	const match = /^gpt-(\d+)\.(\d+)/iu.exec(model.trim());
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return Number.isSafeInteger(major) && Number.isSafeInteger(minor)
		? major > 6 || (major === 6 && minor >= 2)
		: false;
}

function pinDialectForBaseUrl(spec: WireDialectSpec, baseUrl: string | undefined): WireDialectSpec {
	if (!spec.capabilities.strictOpenRouterOrigin || baseUrl === undefined) return spec;
	if (isOpenRouterBaseUrl(baseUrl)) return spec;
	return {
		...spec,
		capabilities: {
			...spec.capabilities,
			reasoningField: "none",
			strictOpenRouterOrigin: false,
		},
	};
}

export function resolveDefaultDialect(id: WireDialectPreset, baseUrl?: string): WireDialectSpec {
	return pinDialectForBaseUrl(BUILTIN_SPECS[id], baseUrl);
}

const decodeWireDialect = Schema.decodeUnknownEffect(WireDialectSpecSchema);

interface InferenceDialectRegistryService {
	readonly get: (id: WireDialectPreset, baseUrl?: string) => Effect.Effect<WireDialectSpec>;
	readonly list: () => Effect.Effect<readonly WireDialectSpec[]>;
	readonly register: (raw: unknown) => Effect.Effect<WireDialectSpec, InferenceFailure>;
	readonly registerBatch: (
		raws: readonly unknown[],
	) => Effect.Effect<readonly WireDialectSpec[], InferenceFailure>;
	readonly snapshot: () => Effect.Effect<ReadonlyMap<WireDialectPreset, WireDialectSpec>>;
	readonly rollback: (snap: ReadonlyMap<WireDialectPreset, WireDialectSpec>) => Effect.Effect<void>;
}

export class InferenceDialectRegistry extends Context.Service<
	InferenceDialectRegistry,
	InferenceDialectRegistryService
>()("@hudson/inference/InferenceDialectRegistry") {}

export function makeInferenceDialectRegistry(
	initial?: Readonly<Partial<Record<WireDialectPreset, WireDialectSpec>>>,
): Effect.Effect<InferenceDialectRegistryService> {
	return Effect.gen(function* () {
		const map = new Map<WireDialectPreset, WireDialectSpec>(
			Object.entries(BUILTIN_SPECS) as [WireDialectPreset, WireDialectSpec][],
		);
		if (initial) {
			for (const [id, spec] of Object.entries(initial)) {
				if (spec) map.set(id as WireDialectPreset, spec);
			}
		}
		const stateRef = yield* Ref.make<ReadonlyMap<WireDialectPreset, WireDialectSpec>>(map);

		const validateSpec = (raw: unknown): Effect.Effect<WireDialectSpec, InferenceFailure> =>
			decodeWireDialect(raw).pipe(
				Effect.mapError(
					(error) =>
						new InferenceFailure({
							code: "invalid_schema",
							message: `Invalid WireDialect specification: ${String(error)}`,
							fatal: true,
							retryOwner: "none",
						}),
				),
			);

		return {
			get: (id, baseUrl) =>
				Ref.get(stateRef).pipe(
					Effect.map((current) =>
						pinDialectForBaseUrl(current.get(id) ?? BUILTIN_SPECS[id], baseUrl),
					),
				),
			list: () => Ref.get(stateRef).pipe(Effect.map((current) => [...current.values()])),
			register: (raw) =>
				Effect.gen(function* () {
					const parsed = yield* validateSpec(raw);
					yield* Ref.update(stateRef, (current) => {
						const next = new Map(current);
						next.set(parsed.id, parsed);
						return next;
					});
					return parsed;
				}),
			registerBatch: (raws) =>
				Effect.gen(function* () {
					const validated: WireDialectSpec[] = [];
					for (const raw of raws) {
						validated.push(yield* validateSpec(raw));
					}
					yield* Ref.update(stateRef, (current) => {
						const next = new Map(current);
						for (const spec of validated) next.set(spec.id, spec);
						return next;
					});
					return validated;
				}),
			snapshot: () => Ref.get(stateRef),
			rollback: (snap) => Ref.set(stateRef, new Map(snap)),
		};
	});
}

export const InferenceDialectRegistryLive: Layer.Layer<InferenceDialectRegistry> = Layer.effect(
	InferenceDialectRegistry,
	makeInferenceDialectRegistry(),
);

export function buildChatCompletionsTools(
	request: InferenceRequest,
): readonly Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const tool of request.tools ?? []) {
		if (tool.kind === "hosted") continue;
		if (tool.kind === "custom") {
			out.push({ type: "function", function: customToolToFunctionFallback(tool) });
			continue;
		}
		out.push({
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters ?? { type: "object", properties: {} },
				...(tool.strict !== undefined ? { strict: tool.strict } : {}),
			},
		});
	}
	return out;
}

export function buildChatCompletionsToolChoice(
	choice: InferenceRequest["toolChoice"],
	hasTools: boolean,
): unknown {
	if (!hasTools || choice === undefined) return undefined;
	if (choice === "none" || choice === "auto" || choice === "required") return choice;
	if (choice.type === "function") return { type: "function", function: { name: choice.name } };
	return "auto";
}

function reorderToolBatches(
	rawMessages: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const result: Record<string, unknown>[] = [];
	const heldTools: Record<string, unknown>[] = [];
	const awaitingCallIds: string[] = [];
	const flushHeld = () => {
		if (awaitingCallIds.length === 0 || heldTools.length === 0) return;
		const stillAwaiting: string[] = [];
		for (const callId of awaitingCallIds) {
			const idx = heldTools.findIndex((msg) => msg.tool_call_id === callId);
			if (idx >= 0) {
				const [matched] = heldTools.splice(idx, 1);
				if (matched) result.push(matched);
			} else {
				stillAwaiting.push(callId);
			}
		}
		awaitingCallIds.length = 0;
		awaitingCallIds.push(...stillAwaiting);
	};
	for (const msg of rawMessages) {
		if (msg.role === "tool") {
			heldTools.push(msg);
			flushHeld();
			continue;
		}
		flushHeld();
		if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
			result.push(msg);
			for (const tc of msg.tool_calls) {
				if (isPlainRecord(tc) && typeof tc.id === "string" && tc.id.length > 0) {
					awaitingCallIds.push(tc.id);
				}
			}
			flushHeld();
			continue;
		}
		if (awaitingCallIds.length > 0) {
			for (const missingCallId of awaitingCallIds) {
				result.push({
					role: "tool",
					tool_call_id: missingCallId,
					content: "[Tool call result deferred]",
				});
			}
			awaitingCallIds.length = 0;
		}
		result.push(msg);
	}
	flushHeld();
	for (const orphan of heldTools) result.push(orphan);
	return result;
}

export function convertChatCompletionsMessages(
	request: InferenceRequest,
	dialect: WireDialectSpec,
	strippedParams: ReadonlySet<string>,
): Record<string, unknown>[] {
	const leftOutApplied = applyLeftOutToMessages(request);
	const out: Record<string, unknown>[] = [];
	const customNames = new Set(
		(request.tools ?? []).filter((t) => t.kind === "custom").map((t) => t.name),
	);
	if (request.instructions && request.instructions.trim().length > 0) {
		out.push({ role: "system", content: request.instructions });
	}
	let seenNonSystem = false;
	for (const msg of leftOutApplied.messages) {
		const isSystemLike = msg.role === "system" || msg.role === "developer";
		if (!isSystemLike) seenNonSystem = true;
		if (isSystemLike) {
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter(
								(p): p is { readonly type: "text"; readonly text: string } => p.type === "text",
							)
							.map((p) => p.text)
							.join("\n");
			out.push(
				!seenNonSystem
					? {
							role:
								msg.role === "developer" && dialect.capabilities.inlineDeveloperAsUser
									? "system"
									: msg.role,
							content: text,
						}
					: { role: "user", content: `[${msg.role}]\n${text}` },
			);
			continue;
		}
		if (msg.role === "tool") {
			if (typeof msg.content === "string") {
				out.push({ role: "tool", tool_call_id: msg.callId ?? "", content: msg.content });
			} else {
				for (const part of msg.content) {
					if (part.type === "tool_result") {
						out.push({ role: "tool", tool_call_id: part.callId, content: part.output });
					} else if (part.type === "text" && msg.callId) {
						out.push({ role: "tool", tool_call_id: msg.callId, content: part.text });
					}
				}
			}
			continue;
		}
		if (typeof msg.content === "string") {
			out.push({ role: msg.role, content: msg.content });
			continue;
		}
		const contentParts: Record<string, unknown>[] = [];
		const toolCalls: Record<string, unknown>[] = [];
		const reasoningText: string[] = [];
		const reasoningDetails: Record<string, unknown>[] = [];
		for (const part of msg.content) {
			if (part.type === "text") contentParts.push({ type: "text", text: part.text });
			else if (part.type === "image") {
				const url =
					part.url ??
					(part.dataBase64 ? `data:${part.mediaType};base64,${part.dataBase64}` : undefined);
				if (url) {
					contentParts.push({
						type: "image_url",
						image_url: { url, ...(part.detail ? { detail: part.detail } : {}) },
					});
				}
			} else if (part.type === "tool_call") {
				const isCustom = part.toolKind === "custom" || customNames.has(part.name);
				toolCalls.push({
					id: part.callId,
					type: "function",
					function: {
						name: part.name,
						arguments: isCustom
							? normalizeCustomToolArgumentsJson(part.argumentsJson)
							: part.argumentsJson,
					},
				});
			} else if (part.type === "reasoning") {
				if (part.summary) reasoningText.push(part.summary);
				if (part.reasoningDetails) {
					for (const detail of part.reasoningDetails) reasoningDetails.push(detail);
				}
			}
		}
		const content =
			contentParts.length === 0
				? msg.role === "assistant"
					? null
					: ""
				: contentParts.every((p) => p.type === "text")
					? contentParts.map((p) => String(p.text)).join("")
					: contentParts;
		if (msg.role === "assistant") {
			const entry: Record<string, unknown> = { role: "assistant", content };
			if (toolCalls.length > 0) entry.tool_calls = toolCalls;
			if (!strippedParams.has("reasoning")) {
				if (
					dialect.capabilities.reasoningField === "reasoning_details" &&
					reasoningDetails.length > 0
				) {
					entry.reasoning_details = reasoningDetails;
				} else if (
					(dialect.capabilities.reasoningField === "reasoning_content" ||
						dialect.capabilities.reasoningField === "reasoning") &&
					reasoningText.length > 0
				) {
					entry[dialect.capabilities.reasoningField] = reasoningText.join("\n");
				}
			}
			out.push(entry);
		} else {
			out.push({ role: msg.role, content });
		}
	}
	return reorderToolBatches(out);
}

export function detectRejectedOptionalParam(
	errorBody: string,
	strippableParams: readonly string[],
): string | undefined {
	const lower = errorBody.toLowerCase();
	for (const param of strippableParams) {
		if (
			lower.includes(param.toLowerCase()) &&
			/(?:unsupported|unknown|unrecognized|invalid|not\s+allowed|forbidden|extra\s+inputs)/iu.test(
				errorBody,
			)
		) {
			return param;
		}
	}
	return undefined;
}
