import type { ModelProviderKind } from "@hudson/protocol/harness-models";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import {
	type CapabilityName,
	InferenceFailure,
	InferenceRetryDeferred,
	InferenceSuspend,
	SseParseError,
	TransportError,
} from "../types.ts";
import { isPlainRecord } from "./common.ts";

export interface OverflowClassification {
	readonly isOverflow: boolean;
	readonly providerHint?: ModelProviderKind;
	readonly reason?: string;
	readonly observedTokens?: number;
	readonly limitTokens?: number;
}

const OPENAI_OVERFLOW_CODES = new Set([
	"context_length_exceeded",
	"string_above_max_length",
	"max_tokens_exceeded",
	"body_too_large",
	"payload_too_large",
]);

const OPENAI_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/maximum context length/iu,
	/context[_\s-]?length[_\s-]?exceeded/iu,
	/exceeds?\s+the\s+context\s+window/iu,
	/input\s+exceeds\s+the\s+context\s+window/iu,
	/reduce\s+the\s+length\s+of\s+the\s+messages/iu,
	/too\s+many\s+tokens/iu,
	/request\s+too\s+large/iu,
];

const ANTHROPIC_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/prompt\s+is\s+too\s+long:\s*(\d+)\s*tokens?\s*>\s*(\d+)\s*maximum/iu,
	/prompt\s+is\s+too\s+long/iu,
	/request_too_large/iu,
	/exceeds?\s+(?:the\s+)?maximum\s+context/iu,
];

const GOOGLE_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/exceeds\s+the\s+maximum\s+number\s+of\s+tokens\s+allowed/iu,
	/input\s+token\s+count\s*\(?(\d+)\)?\s*exceeds\s+the\s+maximum\s+(?:number\s+of\s+tokens\s+allowed\s*)?\(?(\d+)\)?/iu,
	/token\s+count\s+exceeds\s+the\s+maximum/iu,
	/maximum\s+number\s+of\s+tokens/iu,
];

function extractTokenNumbers(message: string): {
	readonly observedTokens?: number;
	readonly limitTokens?: number;
} {
	const anthropicMatch = /prompt\s+is\s+too\s+long:\s*(\d+)\s*tokens?\s*>\s*(\d+)/iu.exec(message);
	if (anthropicMatch) {
		const observed = Number(anthropicMatch[1]);
		const limit = Number(anthropicMatch[2]);
		return {
			...(Number.isSafeInteger(observed) ? { observedTokens: observed } : {}),
			...(Number.isSafeInteger(limit) ? { limitTokens: limit } : {}),
		};
	}
	const openaiMatch =
		/maximum\s+context\s+length\s+is\s+(\d+)\s+tokens.*?(?:resulted\s+in|requested)\s+(\d+)\s+tokens/iu.exec(
			message,
		);
	if (openaiMatch) {
		const limit = Number(openaiMatch[1]);
		const observed = Number(openaiMatch[2]);
		return {
			...(Number.isSafeInteger(observed) ? { observedTokens: observed } : {}),
			...(Number.isSafeInteger(limit) ? { limitTokens: limit } : {}),
		};
	}
	const googleMatch =
		/input\s+token\s+count\s*\(?(\d+)\)?\s*exceeds\s+the\s+maximum.*?\(?(\d+)\)?/iu.exec(message);
	if (googleMatch) {
		const observed = Number(googleMatch[1]);
		const limit = Number(googleMatch[2]);
		return {
			...(Number.isSafeInteger(observed) ? { observedTokens: observed } : {}),
			...(Number.isSafeInteger(limit) ? { limitTokens: limit } : {}),
		};
	}
	return {};
}

export function classifyContextOverflow(
	status: number | undefined,
	code: string | undefined,
	message: string | undefined,
): OverflowClassification {
	const normalizedCode = code?.trim().toLowerCase() ?? "";
	const text = message ?? "";
	const counts = extractTokenNumbers(text);

	if (status === 413) {
		return {
			isOverflow: true,
			reason: "http_413_payload_too_large",
			...counts,
		};
	}
	if (OPENAI_OVERFLOW_CODES.has(normalizedCode)) {
		return {
			isOverflow: true,
			providerHint: "openai",
			reason: normalizedCode,
			...counts,
		};
	}
	for (const pattern of ANTHROPIC_OVERFLOW_PATTERNS) {
		if (pattern.test(text)) {
			return {
				isOverflow: true,
				providerHint: "anthropic",
				reason: "anthropic_prompt_too_long",
				...counts,
			};
		}
	}
	for (const pattern of GOOGLE_OVERFLOW_PATTERNS) {
		if (pattern.test(text)) {
			return {
				isOverflow: true,
				providerHint: "google",
				reason: "google_token_limit_exceeded",
				...counts,
			};
		}
	}
	for (const pattern of OPENAI_OVERFLOW_PATTERNS) {
		if (pattern.test(text)) {
			return {
				isOverflow: true,
				providerHint: "openai",
				reason: "context_window_exceeded",
				...counts,
			};
		}
	}
	if (normalizedCode === "request_too_large") {
		return {
			isOverflow: true,
			providerHint: "anthropic",
			reason: normalizedCode,
			...counts,
		};
	}
	return { isOverflow: false };
}

export function isContextOverflow(
	status: number | undefined,
	code: string | undefined,
	message: string | undefined,
): boolean {
	return classifyContextOverflow(status, code, message).isOverflow;
}

const PARAM_TO_CAPABILITY: Readonly<Record<string, CapabilityName>> = {
	async: "asyncTools",
	"tools[0].async": "asyncTools",
	background: "background",
	configuration_update: "configurationUpdate",
	content_encoding: "zstd",
	"content-encoding": "zstd",
	zstd: "zstd",
	context_management: "nativeCompaction",
	include: "reasoningEncryptedInclude",
	"include[0]": "reasoningEncryptedInclude",
	parallel_tool_calls: "parallelToolCalls",
	previous_response_id: "previousResponseId",
	prompt_cache_breakpoint: "promptCacheOptionsExplicit",
	prompt_cache_key: "promptCacheKey",
	"prompt_cache_options.prewarm": "promptCacheOptionsPrewarm",
	"prompt_cache_options.comparison_response_id": "promptCacheDiagnostics",
	prompt_cache_retention: "promptCacheOptionsTtl",
	reasoning: "reasoningEffort",
	"reasoning.effort": "reasoningEffort",
	"reasoning.summary": "reasoningSummary",
	"reasoning.context": "reasoningContext",
	service_tier: "serviceTier",
	"text.verbosity": "textVerbosity",
	"text.format.strict": "textFormatStrict",
	"tool_choice.allowed_tools": "toolChoiceAllowedTools",
	web_search: "hostedTools",
};

export function mapRejectedParamToCapability(
	param: string | undefined,
	ttl12h = false,
): CapabilityName | undefined {
	if (!param) return undefined;
	if (param === "prompt_cache_options" || param === "prompt_cache_options.ttl")
		return ttl12h ? "promptCacheNestedTtl12h" : "promptCacheNestedTtl";
	if (param === "prompt_cache_retention" && ttl12h) return "promptCacheOptionsTtl12h";
	if (/^input\[\d+\](?:\.(?:content|output)\[\d+\])?\.prompt_cache_breakpoint$/u.test(param))
		return "promptCacheOptionsExplicit";
	return PARAM_TO_CAPABILITY[param];
}

function extractErrorDetails(body: unknown): {
	readonly code?: string;
	readonly message?: string;
	readonly param?: string;
	readonly type?: string;
} {
	if (typeof body === "string") {
		try {
			const parsed: unknown = JSON.parse(body);
			if (isPlainRecord(parsed)) return extractErrorDetails(parsed);
		} catch {
			return { message: body };
		}
		return { message: body };
	}
	if (!isPlainRecord(body)) return {};
	const inner = isPlainRecord(body.error) ? body.error : body;
	const code =
		typeof inner.code === "string"
			? inner.code
			: typeof body.code === "string"
				? body.code
				: undefined;
	const message =
		typeof inner.message === "string"
			? inner.message
			: typeof body.message === "string"
				? body.message
				: undefined;
	const param =
		typeof inner.param === "string"
			? inner.param
			: typeof body.param === "string"
				? body.param
				: undefined;
	const type =
		typeof inner.type === "string"
			? inner.type
			: typeof body.type === "string"
				? body.type
				: undefined;
	return {
		...(code !== undefined ? { code } : {}),
		...(message !== undefined ? { message } : {}),
		...(param !== undefined ? { param } : {}),
		...(type !== undefined ? { type } : {}),
	};
}

function canonicalCode(code: string | undefined): string {
	if (!code) return "";
	return code.replace(/^(?:subscription_sharing_|chatpass_)v2_/u, (m) =>
		m.startsWith("chatpass_") ? "chatpass_" : "subscription_sharing_",
	);
}

export interface ProviderFailureInput {
	readonly ttl12h?: boolean;
	readonly status?: number;
	readonly code?: string;
	readonly message?: string;
	readonly param?: string;
	readonly body?: unknown;
	readonly error?: unknown;
	readonly retryAfterMs?: number;
	readonly nowMs?: number;
	readonly profileId?: InferenceProfileId;
	readonly partialDiscarded?: boolean;
	readonly reasoningRemoved?: boolean;
	readonly aborted?: boolean;
}

export function classifyProviderFailure(
	input: ProviderFailureInput,
): InferenceSuspend | InferenceRetryDeferred | InferenceFailure {
	const partialDiscarded = input.partialDiscarded ?? false;
	const nowMs = input.nowMs ?? 0;

	if (input.aborted) {
		return new InferenceFailure({
			code: "aborted",
			message: input.message ?? "Inference request aborted",
			fatal: true,
			retryOwner: "none",
		});
	}

	if (input.error instanceof InferenceSuspend) return input.error;
	if (input.error instanceof InferenceRetryDeferred) return input.error;
	if (input.error instanceof InferenceFailure) return input.error;

	if (input.error instanceof TransportError) {
		const err = input.error;
		switch (err.code) {
			case "aborted":
				return new InferenceFailure({
					code: "aborted",
					message: err.message,
					fatal: true,
					retryOwner: "none",
				});
			case "origin_forbidden":
			case "redirect_forbidden":
				return new InferenceFailure({
					code: "bad_request",
					...(err.status !== undefined ? { status: err.status } : {}),
					message: err.message,
					fatal: true,
					retryOwner: "none",
				});
			case "payload_too_large":
				return new InferenceRetryDeferred({
					reason: "context_overflow",
					retryAfterMs: 0,
					message: err.message,
					partialDiscarded,
					retryOwner: "compaction",
				});
			case "proxy_large_503":
				return new InferenceRetryDeferred({
					reason: "proxy_large_503",
					retryAfterMs: err.retryAfterMs ?? 1_000,
					message: err.message,
					partialDiscarded,
					retryOwner: "runner",
				});
			case "websocket_prefix_mismatch":
			case "websocket_closed":
				return new InferenceRetryDeferred({
					reason: "websocket_fallback",
					retryAfterMs: 0,
					message: err.message,
					partialDiscarded,
					retryOwner: "runner",
				});
			case "idle_timeout":
				return new InferenceRetryDeferred({
					reason: "stream_lost",
					retryAfterMs: 1_000,
					message: err.message,
					partialDiscarded,
					retryOwner: "runner",
				});
			case "header_timeout":
			case "network_error":
				return new InferenceRetryDeferred({
					reason: "transient_http",
					retryAfterMs: err.retryAfterMs ?? 1_000,
					message: err.message,
					partialDiscarded,
					retryOwner: "runner",
				});
		}
	}

	if (input.error instanceof SseParseError) {
		const err = input.error;
		if (err.code === "aborted") {
			return new InferenceFailure({
				code: "aborted",
				message: err.message,
				fatal: true,
				retryOwner: "none",
			});
		}
		if (err.code === "missing_terminal" || err.code === "idle_timeout") {
			return new InferenceRetryDeferred({
				reason: "stream_lost",
				retryAfterMs: 1_000,
				message: err.message,
				partialDiscarded,
				retryOwner: "runner",
			});
		}
		return new InferenceFailure({
			code: "provider_error",
			message: err.message,
			fatal: false,
			retryOwner: "runner",
		});
	}

	if (
		input.error instanceof Error &&
		(input.error.name === "AbortError" ||
			(typeof DOMException !== "undefined" &&
				input.error instanceof DOMException &&
				input.error.name === "AbortError"))
	) {
		return new InferenceFailure({
			code: "aborted",
			message: input.error.message || "Inference request aborted",
			fatal: true,
			retryOwner: "none",
		});
	}

	const extracted = extractErrorDetails(input.body ?? input.error);
	const status =
		input.status ??
		(isPlainRecord(input.error) && typeof input.error.status === "number"
			? input.error.status
			: undefined);
	const code = canonicalCode(input.code ?? extracted.code ?? extracted.type);
	const param = input.param ?? extracted.param;
	const message =
		input.message ??
		extracted.message ??
		(input.error instanceof Error ? input.error.message : "Provider inference failure");
	const retryAfterMs = input.retryAfterMs;
	const retryAtMs = retryAfterMs !== undefined ? nowMs + retryAfterMs : undefined;

	if (input.reasoningRemoved) {
		return new InferenceRetryDeferred({
			reason: "reasoning_rejected",
			retryAfterMs: 0,
			message: message || "Provider removed saved reasoning items",
			partialDiscarded,
			retryOwner: "runner",
		});
	}

	if (
		code === "invalid_encrypted_content" ||
		code === "invalid_encrypted_reasoning" ||
		code === "encrypted_content_invalid" ||
		code === "organization_mismatch"
	) {
		return new InferenceRetryDeferred({
			reason: "reasoning_rejected",
			retryAfterMs: 0,
			message,
			partialDiscarded,
			retryOwner: "runner",
		});
	}

	if (
		code === "subscription_sharing_usage_limit_exceeded" ||
		code === "subscription_sharing_workplace_individual_usage_limit_exceeded"
	) {
		return new InferenceSuspend({
			reason: "plan_limited",
			...(retryAtMs !== undefined ? { retryAtMs } : {}),
			...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
			message,
			retryOwner: "governor",
		});
	}

	if (
		status === 401 ||
		status === 403 ||
		code === "authentication_error" ||
		code === "invalid_api_key" ||
		code === "expired_token" ||
		code === "token_expired" ||
		code === "invalid_token" ||
		code === "chatpass_scope_not_authorized" ||
		code === "chatpass_invalid_authorization_context" ||
		code === "subscription_sharing_user_not_eligible" ||
		code === "subscription_sharing_client_not_enabled"
	) {
		return new InferenceSuspend({
			reason: "auth_required",
			...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
			message,
			retryOwner: "owner",
		});
	}

	const overflow = classifyContextOverflow(status, code, message);
	if (overflow.isOverflow) {
		return new InferenceRetryDeferred({
			reason: "context_overflow",
			retryAfterMs: 0,
			message,
			partialDiscarded,
			retryOwner: "compaction",
		});
	}

	if (
		status === 429 ||
		code === "rate_limit_exceeded" ||
		code === "slow_down" ||
		code === "resource_exhausted" ||
		code === "RESOURCE_EXHAUSTED"
	) {
		return new InferenceSuspend({
			reason: "rate_limited",
			...(retryAtMs !== undefined ? { retryAtMs } : {}),
			...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
			message,
			retryOwner: "governor",
		});
	}

	if (
		status === 503 ||
		code === "subscription_sharing_usage_unavailable" ||
		code === "subscription_sharing_user_unavailable" ||
		code === "temporarily_unavailable" ||
		code === "server_is_overloaded" ||
		code === "overloaded_error"
	) {
		return new InferenceSuspend({
			reason: "unavailable",
			...(retryAtMs !== undefined ? { retryAtMs } : {}),
			...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
			message,
			retryOwner: "governor",
		});
	}

	if (
		code === "subscription_sharing_unsupported_capability" ||
		code === "unsupported_parameter" ||
		code === "unknown_parameter"
	) {
		const rejectedCapability = mapRejectedParamToCapability(param, input.ttl12h);
		return new InferenceRetryDeferred({
			reason: "capability_rejected",
			retryAfterMs: 0,
			message,
			...(param !== undefined ? { rejectedParam: param } : {}),
			...(rejectedCapability !== undefined ? { rejectedCapability } : {}),
			partialDiscarded,
			retryOwner: "runner",
		});
	}

	if (
		status === 500 ||
		status === 502 ||
		status === 504 ||
		code === "server_error" ||
		code === "internal_error" ||
		code === "api_error"
	) {
		return new InferenceRetryDeferred({
			reason: "transient_http",
			retryAfterMs: retryAfterMs ?? 1_000,
			message,
			partialDiscarded,
			retryOwner: "runner",
		});
	}

	if (status === 404 || code === "model_not_found" || code === "model_unavailable") {
		return new InferenceFailure({
			code: "model_not_found",
			...(status !== undefined ? { status } : {}),
			message,
			fatal: true,
			retryOwner: "none",
		});
	}

	if (
		code === "invalid_json_schema" ||
		code === "invalid_schema" ||
		/invalid[_\s]schema/iu.test(message)
	) {
		return new InferenceFailure({
			code: "invalid_schema",
			...(status !== undefined ? { status } : {}),
			message,
			fatal: true,
			retryOwner: "none",
		});
	}

	if (
		(status !== undefined && status >= 400 && status < 500) ||
		code === "invalid_request_error" ||
		code === "bad_request" ||
		code === "content_policy_violation" ||
		code === "safety_violation" ||
		code === "content_filter"
	) {
		return new InferenceFailure({
			code: "bad_request",
			...(status !== undefined ? { status } : {}),
			message,
			fatal: true,
			retryOwner: "none",
		});
	}

	return new InferenceFailure({
		code: "provider_error",
		...(status !== undefined ? { status } : {}),
		message,
		fatal: false,
		retryOwner: "runner",
	});
}
