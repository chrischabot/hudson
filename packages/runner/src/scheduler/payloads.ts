import {
	type InferenceProviderError,
	type InferenceResponse,
	RETRY_5XX_STREAM_MAX_ATTEMPTS,
	RETRY_BASE_DELAY_MS,
	RETRY_MAX_BACKOFF_MS,
	RETRY_RATE_LIMIT_WINDOW_MS,
} from "@hudson/inference/types";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { ThreadReadTx, ThreadSubmissionRow } from "@hudson/store/journal";
import type { RunnerError } from "../types.ts";
import { parseJsonObject } from "./parsing.ts";
import type { LivePartialDocumentPayload, PromptProvenance } from "./types.ts";

export function buildAssistantEntryPayload(
	response: InferenceResponse,
	opsReceiptsOnly: boolean,
	promptProvenance?: PromptProvenance,
	prefixEpoch?: number,
): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const contentParts: Record<string, unknown>[] = [];
	if (response.text.length > 0) {
		contentParts.push({ type: "text", text: response.text });
	}
	for (const call of response.toolCalls) {
		contentParts.push({
			type: "toolCall",
			id: call.callId,
			name: call.name,
			arguments: call.argumentsJson,
		});
	}
	const resolvedEpoch = prefixEpoch ?? promptProvenance?.epoch;
	const thoughtSigVal = Object.getOwnPropertyDescriptor(response, "thoughtSignatures")?.value;
	const callSignatures: Record<string, string> = {};
	for (const call of response.toolCalls) {
		const sig = Object.getOwnPropertyDescriptor(call, "thoughtSignature")?.value;
		if (typeof sig === "string" && sig.length > 0) {
			callSignatures[call.callId] = sig;
		}
	}
	const thoughtSignatures =
		thoughtSigVal !== undefined
			? thoughtSigVal
			: Object.keys(callSignatures).length > 0
				? callSignatures
				: undefined;
	const payload = {
		v: 1,
		kind: "assistant",
		...(opsReceiptsOnly ? { opsReceiptsOnly: true } : {}),
		...(promptProvenance ? { promptProvenance } : {}),
		...(resolvedEpoch !== undefined ? { prefixEpoch: resolvedEpoch } : {}),
		responseId: response.responseId,
		modelId: response.model,
		provider: response.provider,
		...(response.run ? { run: response.run } : {}),
		stopReason: response.stopReason,
		aborted: response.stopReason === "aborted",
		text: response.text,
		...(response.reasoningSummary !== undefined
			? { reasoningSummary: response.reasoningSummary }
			: {}),
		...(response.encryptedReasoning !== undefined
			? { encryptedReasoning: response.encryptedReasoning }
			: {}),
		...(thoughtSignatures !== undefined ? { thoughtSignatures } : {}),
		toolCalls: response.toolCalls,
		model: [
			{
				role: "assistant",
				content: contentParts.length > 0 ? contentParts : [{ type: "text", text: "" }],
			},
		],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: response.text,
	};
}

export function buildAbortedPartialEntryPayload(
	live: LivePartialDocumentPayload,
	provider: string,
): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const payload = {
		v: 1,
		kind: "assistant",
		...(live.promptProvenance ? { promptProvenance: live.promptProvenance } : {}),
		...(live.promptProvenance ? { prefixEpoch: live.promptProvenance.epoch } : {}),
		responseId: `aborted-partial-${live.taskId}-${live.attempt}`,
		modelId: live.model,
		provider,
		stopReason: "aborted",
		aborted: true,
		partialRecovered: true,
		text: live.text,
		...(live.reasoning.length > 0 ? { reasoningSummary: live.reasoning } : {}),
		toolCalls: [],
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text: live.text }],
			},
		],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: live.text,
	};
}

export function findKeepWatermarkRecordId(tx: ThreadReadTx, conversationId: number): number {
	const events = tx.all<{ readonly detail_json: string }>(
		"SELECT detail_json FROM thread_events WHERE kind = 'interrupt' ORDER BY id DESC",
	);
	let maxWatermark = 0;
	for (const event of events) {
		const detail = parseJsonObject(event.detail_json);
		if (
			detail.queuePolicy === "keep" &&
			detail.keepConversationId === conversationId &&
			typeof detail.keepThroughRecordId === "number" &&
			Number.isSafeInteger(detail.keepThroughRecordId) &&
			detail.keepThroughRecordId > maxWatermark
		) {
			maxWatermark = detail.keepThroughRecordId;
		}
	}
	return maxWatermark;
}

export function buildUserSubmissionEntryPayload(sub: ThreadSubmissionRow): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const subPayload = parseJsonObject(sub.payload_json);
	const text = typeof subPayload.text === "string" ? subPayload.text : "";
	const payload = {
		v: 1,
		kind: "user",
		submissionId: sub.id,
		requestId: sub.request_id,
		submissionKind: sub.kind,
		text,
		...(subPayload.attachments !== undefined ? { attachments: subPayload.attachments } : {}),
		...(subPayload.sender !== undefined ? { sender: subPayload.sender } : {}),
		...(subPayload.data !== undefined ? { data: subPayload.data } : {}),
		model: [{ role: "user", content: text }],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: text,
	};
}

export function guardedRepetitionFailure(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const tag = Object.getOwnPropertyDescriptor(error, "_tag")?.value;
	const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
	return tag === "InferenceFailure" && code === "repetition_detected";
}

export function guardedReasoningBurstDeferred(error: unknown): {
	readonly matched: boolean;
	readonly partialDiscarded: boolean;
} {
	if (typeof error !== "object" || error === null) {
		return { matched: false, partialDiscarded: false };
	}
	const tag = Object.getOwnPropertyDescriptor(error, "_tag")?.value;
	const reason = Object.getOwnPropertyDescriptor(error, "reason")?.value;
	const partialDiscarded =
		Object.getOwnPropertyDescriptor(error, "partialDiscarded")?.value === true;
	return {
		matched: tag === "InferenceRetryDeferred" && reason === "empty_reasoning_burst",
		partialDiscarded,
	};
}

function deterministicJitterFactor(seed: string): number {
	const digest = sha256Hex(seed);
	const slice = Number.parseInt(digest.slice(0, 8), 16);
	const fraction = Number.isFinite(slice) ? ((slice % 500_000) + 1) / 1_000_000 : 0.25;
	return 0.5 + fraction;
}

function isWindowedRateOrNetworkError(
	rawError: InferenceProviderError | RunnerError | "checkpoint_length" | "mission_hold",
	classified: InferenceProviderError | RunnerError | "checkpoint_length" | "mission_hold",
): boolean {
	if (
		typeof classified !== "string" &&
		classified._tag === "InferenceSuspend" &&
		(classified.reason === "plan_limited" ||
			classified.reason === "auth_required" ||
			classified.reason === "budget_paused")
	) {
		return false;
	}
	if (typeof rawError !== "string" && rawError._tag === "TransportError") {
		if (
			rawError.code === "network_error" ||
			rawError.code === "header_timeout" ||
			rawError.status === 429 ||
			rawError.status === 529 ||
			rawError.status === 408
		) {
			return true;
		}
	}
	if (typeof classified === "string") return false;
	if (classified._tag === "InferenceSuspend") {
		return classified.reason === "rate_limited" || classified.reason === "unavailable";
	}
	if (classified._tag === "CredentialError") {
		return classified.code === "rate_limited" || classified.code === "transient";
	}
	if (classified._tag === "InferenceRetryDeferred" && classified.reason === "transient_http") {
		return /429|529|408|network|timeout|rate[_\s-]?limit|overloaded/iu.test(classified.message);
	}
	return false;
}

export function computeSplitRetryPlan(input: {
	readonly threadId: string;
	readonly taskId: number;
	readonly effectiveAttempt: number;
	readonly now: number;
	readonly turnsExecuted: number;
	readonly memoObj: Record<string, unknown>;
	readonly rawError: InferenceProviderError | RunnerError | "checkpoint_length" | "mission_hold";
	readonly retryError: InferenceProviderError | RunnerError | "checkpoint_length" | "mission_hold";
	readonly compaction: boolean;
	readonly maxRetries?: number;
}): {
	readonly untilMs: number | undefined;
	readonly nextMemoObj?: Record<string, unknown>;
} {
	const {
		threadId,
		taskId,
		effectiveAttempt,
		now,
		turnsExecuted,
		memoObj,
		rawError,
		retryError,
		compaction,
		maxRetries,
	} = input;
	const jitter = deterministicJitterFactor(`${threadId}:${taskId}:${effectiveAttempt}`);
	const isWindowed = isWindowedRateOrNetworkError(rawError, retryError);
	if (retryError === "mission_hold") {
		return { untilMs: now + 5000 };
	}
	if (isWindowed) {
		const existingWindowStart =
			typeof memoObj.retryWindowStartMs === "number" && memoObj.retryWindowTurn === turnsExecuted
				? memoObj.retryWindowStartMs
				: now;
		const windowDeadlineMs = existingWindowStart + RETRY_RATE_LIMIT_WINDOW_MS;
		if (now >= windowDeadlineMs) return { untilMs: undefined };
		let serverUntilMs: number | undefined;
		if (typeof retryError !== "string") {
			if (retryError._tag === "InferenceSuspend" && retryError.retryAtMs !== undefined) {
				serverUntilMs = retryError.retryAtMs;
			} else if (retryError._tag === "CredentialError" && retryError.retryAtMs !== undefined) {
				serverUntilMs = retryError.retryAtMs;
			} else if (retryError._tag === "InferenceRetryDeferred") {
				serverUntilMs = now + Math.max(0, retryError.retryAfterMs);
			}
		}
		if (serverUntilMs !== undefined && serverUntilMs - now > RETRY_RATE_LIMIT_WINDOW_MS) {
			return { untilMs: undefined };
		}
		let untilMs: number;
		if (serverUntilMs !== undefined && serverUntilMs > now) {
			const spread = Math.round((serverUntilMs - now) * (jitter - 0.5) * 0.25);
			untilMs = Math.min(windowDeadlineMs, serverUntilMs + Math.max(0, spread));
		} else {
			const expDelay = Math.min(
				RETRY_MAX_BACKOFF_MS,
				RETRY_BASE_DELAY_MS * 2 ** Math.min(10, Math.max(0, effectiveAttempt - 1)),
			);
			untilMs = Math.min(windowDeadlineMs, now + Math.ceil(expDelay * jitter));
		}
		return {
			untilMs,
			nextMemoObj: {
				...memoObj,
				retryWindowStartMs: existingWindowStart,
				retryWindowTurn: turnsExecuted,
			},
		};
	}
	const attemptLimit = maxRetries ?? RETRY_5XX_STREAM_MAX_ATTEMPTS;
	if (effectiveAttempt >= attemptLimit) return { untilMs: undefined };
	if (retryError === "checkpoint_length") return { untilMs: now };
	if (retryError._tag === "InferenceRetryDeferred") {
		return { untilMs: now + Math.max(0, retryError.retryAfterMs) };
	}
	if (retryError._tag === "InferenceSuspend") {
		return {
			untilMs:
				retryError.retryAtMs ??
				(retryError.retryOwner !== "owner" || compaction ? now + 30_000 : undefined),
		};
	}
	if (
		retryError._tag === "CredentialError" &&
		["expired", "generation_stale", "frozen"].includes(retryError.code)
	) {
		return { untilMs: retryError.retryAtMs ?? now + 30_000 };
	}
	return { untilMs: undefined };
}
