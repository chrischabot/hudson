import type { AgentKind, ToolExecutionResult } from "@hudson/agent/types";
import type { UsageMeasurement } from "@hudson/inference/types";
import type { ThinkingLevel } from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import type { TaskStatus } from "@hudson/store/journal";
import * as Schema from "effect/Schema";
import {
	RunnerError,
	type RunOutcomeKind,
	type TurnCheckpoint,
	type TurnToolSlot,
} from "../types.ts";
import {
	type JournalCommitFailure,
	type LivePartialDocumentPayload,
	Provenance,
	type TurnRunMemo,
	type TurnTaskInput,
} from "./types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isToolExecutionResult(value: unknown): value is ToolExecutionResult {
	return isRecord(value) && Array.isArray(value.content);
}

const isTurnToolSlot = (value: unknown): value is TurnToolSlot =>
	isRecord(value) &&
	typeof value.callId === "string" &&
	typeof value.name === "string" &&
	typeof value.argumentsJson === "string" &&
	typeof value.status === "string" &&
	typeof value.replayClass === "string";

export function mapJournalError(error: JournalCommitFailure): RunnerError {
	switch (error._tag) {
		case "FenceSupersededError":
			return new RunnerError({ code: "fence_lost", message: error.message });
		case "BusyBeforeBeginError":
			return new RunnerError({ code: "busy", message: error.message });
		case "StoreError":
		case "CommitOutcomeUnknownError":
			return new RunnerError({ code: "storage_failed", message: error.message });
	}
}

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function parseTurnInput(raw: string, conversationId: ConversationId): TurnTaskInput {
	const obj = parseJsonObject(raw);
	return {
		conversationId,
		...(typeof obj.firstEntryId === "number" ? { firstEntryId: obj.firstEntryId } : {}),
		...(typeof obj.initialSubmissionId === "number"
			? { initialSubmissionId: obj.initialSubmissionId }
			: {}),
		...(typeof obj.model === "string" ? { model: obj.model } : {}),
		...(typeof obj.thinkingLevel === "string"
			? { thinkingLevel: obj.thinkingLevel as ThinkingLevel }
			: {}),
		...(typeof obj.instructions === "string" ? { instructions: obj.instructions } : {}),
		...(typeof obj.maxTurns === "number" ? { maxTurns: obj.maxTurns } : {}),
		...(typeof obj.targetRunRef === "string" ? { targetRunRef: obj.targetRunRef } : {}),
		...(obj.compact === "manual" || obj.compact === "refresh" || obj.compact === "idle"
			? { compact: obj.compact }
			: {}),
	};
}

export function parseTurnMemo(raw: string | null | undefined): TurnRunMemo {
	const obj = parseJsonObject(raw);
	return {
		turnsExecuted: typeof obj.turnsExecuted === "number" ? obj.turnsExecuted : 0,
		...(typeof obj.firstEntryId === "number" ? { firstEntryId: obj.firstEntryId } : {}),
		...(typeof obj.answerEntryId === "number" ? { answerEntryId: obj.answerEntryId } : {}),
		...(typeof obj.outcome === "string" ? { outcome: obj.outcome as RunOutcomeKind } : {}),
		...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
		...(typeof obj.handoffText === "string" ? { handoffText: obj.handoffText } : {}),
		...(typeof obj.lastResponseId === "string" ? { lastResponseId: obj.lastResponseId } : {}),
		...(typeof obj.partialAttemptCounter === "number"
			? { partialAttemptCounter: obj.partialAttemptCounter }
			: {}),
	};
}

export function parseTurnCheckpoint(raw: string, fallbackPhase: string): TurnCheckpoint {
	const obj = parseJsonObject(raw);
	const phase = typeof obj.phase === "string" ? obj.phase : fallbackPhase;
	switch (phase) {
		case "prepare":
			return {
				phase: "prepare",
				attempt: typeof obj.attempt === "number" ? obj.attempt : 1,
				...(obj.compacted === true ? { compacted: true } : {}),
				...(obj.overflow === true ? { overflow: true } : {}),
				...(obj.threshold === true ? { threshold: true } : {}),
			};
		case "request":
			return {
				phase: "request",
				attempt: typeof obj.attempt === "number" ? obj.attempt : 1,
				...(obj.compacted === true ? { compacted: true } : {}),
				...(obj.overflow === true ? { overflow: true } : {}),
				model: typeof obj.model === "string" ? obj.model : "",
				thinkingLevel:
					typeof obj.thinkingLevel === "string" ? (obj.thinkingLevel as ThinkingLevel) : "high",
				cutoffEntryId: typeof obj.cutoffEntryId === "number" ? obj.cutoffEntryId : 0,
				...(isRecord(obj.streamOptions) ? { streamOptions: obj.streamOptions } : {}),
			};
		case "retry":
			return {
				phase: "retry",
				attempt: typeof obj.attempt === "number" ? obj.attempt : 1,
				...(obj.compacted === true ? { compacted: true } : {}),
				...(obj.overflow === true ? { overflow: true } : {}),
				...(obj.admissionHold === true ? { admissionHold: true } : {}),
				...(obj.inferenceHold === "auth_required" ||
				obj.inferenceHold === "budget" ||
				obj.inferenceHold === "usage_limit"
					? { inferenceHold: obj.inferenceHold }
					: {}),
				untilMs: typeof obj.untilMs === "number" ? obj.untilMs : 0,
				...(typeof obj.pollHandle === "string" ? { pollHandle: obj.pollHandle } : {}),
			};
		case "poll":
			return {
				phase: "poll",
				attempt: typeof obj.attempt === "number" ? obj.attempt : 1,
				...(obj.compacted === true ? { compacted: true } : {}),
				model: typeof obj.model === "string" ? obj.model : "",
				...(typeof obj.thinkingLevel === "string"
					? { thinkingLevel: obj.thinkingLevel as ThinkingLevel }
					: {}),
				cutoffEntryId: typeof obj.cutoffEntryId === "number" ? obj.cutoffEntryId : 0,
				handle: typeof obj.handle === "string" ? obj.handle : "",
				pollAtMs: typeof obj.pollAtMs === "number" ? obj.pollAtMs : 0,
			};
		case "tools": {
			const toolTaskIds = Array.isArray(obj.toolTaskIds)
				? obj.toolTaskIds.filter((v): v is number => typeof v === "number")
				: [];
			const pendingCallIds = Array.isArray(obj.pendingCallIds)
				? obj.pendingCallIds.filter((v): v is string => typeof v === "string")
				: [];
			const slots = Array.isArray(obj.slots) ? obj.slots.filter(isTurnToolSlot) : [];
			return {
				phase: "tools",
				assistantEntryId: typeof obj.assistantEntryId === "number" ? obj.assistantEntryId : 0,
				toolTaskIds,
				pendingCallIds,
				slots,
			};
		}
		case "afterTools": {
			const completedCallIds = Array.isArray(obj.completedCallIds)
				? obj.completedCallIds.filter((v): v is string => typeof v === "string")
				: [];
			const hookTaskIds = Array.isArray(obj.hookTaskIds)
				? obj.hookTaskIds.filter((v): v is number => typeof v === "number")
				: [];
			return {
				phase: "afterTools",
				assistantEntryId: typeof obj.assistantEntryId === "number" ? obj.assistantEntryId : 0,
				completedCallIds,
				hookTaskIds,
			};
		}
		case "yield": {
			const hookTaskIds = Array.isArray(obj.hookTaskIds)
				? obj.hookTaskIds.filter((v): v is number => typeof v === "number")
				: [];
			return {
				phase: "yield",
				answerEntryId: typeof obj.answerEntryId === "number" ? obj.answerEntryId : 0,
				hookTaskIds,
			};
		}
		case "finish":
			return {
				phase: "finish",
				...(typeof obj.answerEntryId === "number" ? { answerEntryId: obj.answerEntryId } : {}),
				outcome: typeof obj.outcome === "string" ? (obj.outcome as RunOutcomeKind) : "done",
				...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
			};
		case "drain": {
			const hookTaskIds = Array.isArray(obj.hookTaskIds)
				? obj.hookTaskIds.filter((v): v is number => typeof v === "number")
				: [];
			return {
				phase: "drain",
				...(typeof obj.answerEntryId === "number" ? { answerEntryId: obj.answerEntryId } : {}),
				hookTaskIds,
			};
		}
		default:
			return { phase: "prepare", attempt: 1 };
	}
}

export function parseLiveDocumentPayload(
	raw: string | undefined,
): LivePartialDocumentPayload | undefined {
	if (!raw) return undefined;
	const obj = parseJsonObject(raw);
	if (typeof obj.taskId !== "number" || typeof obj.model !== "string") {
		return undefined;
	}
	return {
		v: 1,
		taskId: obj.taskId,
		attempt: typeof obj.attempt === "number" ? obj.attempt : 1,
		model: obj.model,
		...(Schema.is(Provenance)(obj.promptProvenance)
			? { promptProvenance: obj.promptProvenance }
			: {}),
		text: typeof obj.text === "string" ? obj.text : "",
		reasoning: typeof obj.reasoning === "string" ? obj.reasoning : "",
		updatedMs: typeof obj.updatedMs === "number" ? obj.updatedMs : 0,
	};
}

export function parseArgumentsObject(
	argumentsJson: string,
	isCustomTool = false,
): Record<string, unknown> {
	if (isCustomTool) {
		try {
			const parsed: unknown = JSON.parse(argumentsJson);
			if (isRecord(parsed) && typeof parsed.input === "string") {
				return parsed;
			}
		} catch {
			// invariant(07-agent-core §2.3.3): custom grammar tool calls arrive as raw grammar text (e.g., V4A patch) and bind directly to { input }.
		}
		return { input: argumentsJson };
	}
	return parseJsonObject(argumentsJson);
}

export function outcomeToTerminalTaskStatus(outcome: RunOutcomeKind): TaskStatus {
	switch (outcome) {
		case "done":
		case "turn_limit":
		case "nothing_to_answer":
		case "reset":
			return "completed";
		case "aborted":
		case "interrupted":
			return "aborted";
		case "model_error":
		case "no_model":
		case "faulted":
		case "orphaned":
		case "restart_limit":
			return "failed";
	}
}

export function resolveAgentKindFromMeta(
	metaKind: string | undefined,
	override?: AgentKind,
): AgentKind {
	if (override !== undefined) return override;
	switch (metaKind) {
		case "project":
			return "manager";
		case "thread":
		case "manager":
		case "staff":
		case "chief":
		case "errand":
		case "helper":
			return metaKind;
		default:
			return "thread";
	}
}

export function unknownUsageMeasurement(): UsageMeasurement {
	return {
		inputTokens: null,
		outputTokens: null,
		cachedTokens: null,
		reasoningTokens: null,
		totalTokens: null,
		estimatedPlanCredits: null,
		replay: false,
	};
}

export function makeUsageSettlementKey(
	threadId: string,
	conversationId: number,
	taskId: number,
	attempt: number,
	discriminator: string,
): string {
	return `usage:${threadId}:${conversationId}:${taskId}:a${attempt}:${discriminator}`;
}
