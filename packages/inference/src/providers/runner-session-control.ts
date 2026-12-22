import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { modelFamilyClass, ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import { RunRecordSchema } from "@hudson/protocol/model-roles";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
	type CapabilityName,
	type InferenceContentPart,
	type InferenceMessage,
	type InferenceProviderError,
	type InferenceRequest,
	RETRY_5XX_STREAM_MAX_ATTEMPTS,
	RETRY_BASE_DELAY_MS,
	RETRY_MAX_BACKOFF_MS,
	RETRY_MAX_RETRY_AFTER_MS,
	RETRY_NETWORK_WINDOW_MS,
	RETRY_RATE_LIMIT_WINDOW_MS,
	type RetryBudgetClass,
	SPLIT_RETRY_DEFAULTS,
	type SplitRetryPolicy,
	type TokenGrant,
} from "../types.ts";
import { isPlainRecord } from "./common.ts";

export const PlanLeaseReply = Schema.Union([
	Schema.Struct({
		planLeaseId: Schema.String,
		expiresAt: Schema.Number,
		attemptGeneration: Schema.optionalKey(Schema.Int),
		model: Schema.optionalKey(Schema.NonEmptyString),
		effort: Schema.optionalKey(ThinkingLevelSchema),
		serviceTier: Schema.optionalKey(Schema.Literal("fast")),
		run: Schema.optionalKey(RunRecordSchema),
	}),
	Schema.Struct({
		denied: Schema.Literals(["auth_required", "usage_limit", "budget"]),
		detail: Schema.String,
	}),
]);

export const StreamBeginReply = Schema.Struct({ active: Schema.Boolean });
export const HoldWaitReply = Schema.Struct({
	held: Schema.Boolean,
	consent: Schema.optionalKey(Schema.Literals(["missing", "granted"])),
});
export const UnauthorizedReply = Schema.Struct({
	tokenId: Schema.String,
	generation: Schema.Int,
	refreshed: Schema.Boolean,
});
export const PinReply = Schema.Struct({
	profileId: Schema.String,
	modelClass: Schema.String,
	model: Schema.NonEmptyString,
	effort: Schema.NonEmptyString,
	verbosity: Schema.String,
	reasoningSummary: Schema.String,
	v: Schema.Literal(1),
	route: Schema.String,
	serviceTier: Schema.Literal("standard"),
	cacheKey: Schema.NonEmptyString,
	prefixEpoch: Schema.Int,
	pinnedAt: Schema.Int,
	pinnedBy: Schema.String,
});
export const RebindReply = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("rebound"),
		pin: PinReply,
		dropEncryptedReasoning: Schema.Literal(true),
		notice: Schema.Struct({ previousModel: Schema.String, model: Schema.String }),
	}),
	Schema.Struct({
		kind: Schema.Literal("suspended"),
		reason: Schema.Literal("auth_required"),
		detail: Schema.Literal("model_unavailable"),
	}),
]);

export const CAPABILITY_TO_PARAM: Readonly<Partial<Record<CapabilityName, string>>> = {
	asyncTools: "async",
	background: "background",
	configurationUpdate: "configuration_update",
	zstd: "content_encoding",
	nativeCompaction: "context_management",
	reasoningEncryptedInclude: "include",
	parallelToolCalls: "parallel_tool_calls",
	previousResponseId: "previous_response_id",
	promptCacheOptionsExplicit: "prompt_cache_breakpoint",
	promptCacheKey: "prompt_cache_key",
	promptCacheOptionsPrewarm: "prompt_cache_options.prewarm",
	promptCacheDiagnostics: "prompt_cache_options.comparison_response_id",
	promptCacheOptionsTtl: "prompt_cache_retention",
	promptCacheOptionsTtl12h: "prompt_cache_retention",
	promptCacheNestedTtl: "prompt_cache_options.ttl",
	promptCacheNestedTtl12h: "prompt_cache_options.ttl",
	reasoningEffort: "reasoning.effort",
	reasoningSummary: "reasoning.summary",
	reasoningContext: "reasoning.context",
	serviceTier: "service_tier",
	textVerbosity: "text.verbosity",
	textFormatStrict: "text.format.strict",
	toolChoiceAllowedTools: "tool_choice.allowed_tools",
	hostedTools: "web_search",
	customGrammarTools: "tools",
};

export function splitRetryPolicyFor(error: InferenceProviderError): SplitRetryPolicy {
	const budgetClass: RetryBudgetClass =
		error._tag === "InferenceSuspend" &&
		(error.reason === "rate_limited" ||
			error.reason === "plan_limited" ||
			error.reason === "unavailable")
			? "rate_limit_or_network"
			: error._tag === "TransportError" &&
					(error.code === "network_error" || error.code === "header_timeout")
				? "rate_limit_or_network"
				: error._tag === "InferenceRetryDeferred" &&
						(error.reason === "transient_http" ||
							error.reason === "proxy_large_503" ||
							error.reason === "stream_lost")
					? "server_or_stream"
					: "none";
	if (budgetClass === "rate_limit_or_network") {
		return {
			budgetClass,
			windowMs:
				error._tag === "TransportError" ? RETRY_NETWORK_WINDOW_MS : RETRY_RATE_LIMIT_WINDOW_MS,
			baseDelayMs: SPLIT_RETRY_DEFAULTS.baseDelayMs,
			maxBackoffMs: SPLIT_RETRY_DEFAULTS.maxBackoffMs,
			maxRetryAfterMs: RETRY_MAX_RETRY_AFTER_MS,
		};
	}
	if (budgetClass === "server_or_stream") {
		return {
			budgetClass,
			maxAttempts: RETRY_5XX_STREAM_MAX_ATTEMPTS,
			baseDelayMs: RETRY_BASE_DELAY_MS,
			maxBackoffMs: RETRY_MAX_BACKOFF_MS,
			maxRetryAfterMs: SPLIT_RETRY_DEFAULTS.maxRetryAfterMs,
		};
	}
	return {
		budgetClass,
		baseDelayMs: SPLIT_RETRY_DEFAULTS.baseDelayMs,
		maxBackoffMs: SPLIT_RETRY_DEFAULTS.maxBackoffMs,
		maxRetryAfterMs: RETRY_MAX_RETRY_AFTER_MS,
	};
}

export function stripEncryptedReasoning(
	messages: readonly InferenceMessage[],
): readonly InferenceMessage[] {
	return messages.map((msg) => {
		if (typeof msg.content === "string") return msg;
		const next: InferenceContentPart[] = [];
		for (const part of msg.content) {
			if (part.type === "reasoning") {
				if (part.summary !== undefined && part.summary.length > 0) {
					next.push({ type: "reasoning", summary: part.summary });
				}
				continue;
			}
			next.push(part);
		}
		return { ...msg, content: next };
	});
}

export function stripParamFromPayload(
	payload: Record<string, unknown>,
	param: string,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...payload };
	if (
		param === "prompt_cache_breakpoint" ||
		/^input\[\d+\](?:\.(?:content|output)\[\d+\])?\.prompt_cache_breakpoint$/u.test(param)
	) {
		if (Array.isArray(out.input)) {
			out.input = out.input.map((item) => {
				if (!isPlainRecord(item)) return item;
				const nextItem: Record<string, unknown> = { ...item };
				delete nextItem.prompt_cache_breakpoint;
				if (Array.isArray(nextItem.content)) {
					nextItem.content = nextItem.content.map((part) => {
						if (!isPlainRecord(part)) return part;
						const nextPart = { ...part };
						delete nextPart.prompt_cache_breakpoint;
						return nextPart;
					});
				}
				return nextItem;
			});
		}
		return out;
	}
	if (param === "include[0]" || param === "include") {
		delete out.include;
		return out;
	}
	if (param === "async" || param === "tools[0].async") {
		if (Array.isArray(out.tools)) {
			out.tools = out.tools.map((tool) => {
				if (!isPlainRecord(tool)) return tool;
				const nextTool = { ...tool };
				delete nextTool.async;
				return nextTool;
			});
		}
		return out;
	}
	if (!param.includes(".")) {
		delete out[param];
		return out;
	}
	const [parentKey, childKey, grandChildKey] = param.split(".");
	if (!parentKey || !childKey || !isPlainRecord(out[parentKey])) return out;
	const parentCopy: Record<string, unknown> = { ...out[parentKey] };
	if (grandChildKey && isPlainRecord(parentCopy[childKey])) {
		const nestedCopy: Record<string, unknown> = { ...parentCopy[childKey] };
		delete nestedCopy[grandChildKey];
		if (Object.keys(nestedCopy).length === 0) delete parentCopy[childKey];
		else parentCopy[childKey] = nestedCopy;
	} else {
		delete parentCopy[childKey];
	}
	if (Object.keys(parentCopy).length === 0) delete out[parentKey];
	else out[parentKey] = parentCopy;
	return out;
}

export function validTokenId(grant: TokenGrant): string {
	return /^[a-f0-9]{16}$/u.test(grant.tokenId)
		? grant.tokenId
		: sha256Hex(Redacted.value(grant.accessToken)).slice(0, 16);
}

export function buildCurrentPin(input: {
	readonly profileId: string;
	readonly threadId: string;
	readonly baseURL: string | undefined;
	readonly req: InferenceRequest;
	readonly sessionPrefixEpoch: number | undefined;
	readonly nowMs: number;
}) {
	const { profileId, threadId, baseURL, req, sessionPrefixEpoch, nowMs } = input;
	const fallbackKey = sha256Hex(canonicalJson([threadId, req.model]));
	return {
		profileId,
		modelClass: modelFamilyClass(req.model),
		model: req.model,
		effort: req.reasoningEffort ?? "high",
		verbosity: req.textVerbosity ?? "medium",
		reasoningSummary: req.reasoningSummary ?? "auto",
		v: 1 as const,
		route: baseURL === undefined ? "siwc" : "loopback",
		serviceTier: "standard" as const,
		cacheKey:
			req.promptCacheKey && req.promptCacheKey.length > 0 ? req.promptCacheKey : fallbackKey,
		prefixEpoch: Math.max(0, Math.trunc(req.prefixEpoch ?? sessionPrefixEpoch ?? 1)),
		pinnedAt: nowMs,
		pinnedBy: "runner",
	};
}
