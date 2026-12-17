import type { InferenceContentPart, InferenceMessage } from "@hudson/inference/types";
import {
	COMPACTION_ROLE_BUDGETS,
	type CompactionAdmission,
	type CompactionMethod,
	type CompactionReason,
	type CompactionRole,
	type CompactionRoleBudget,
	calibratedHardCeiling,
	computeModelCompactionBounds,
	evaluateCompactionAdmission,
	workingWindow,
} from "@hudson/protocol/harness-models";
import { utf8ByteLength } from "@hudson/shared/output";
import { attemptBound } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	type AgentKind,
	CHECKPOINT_MAX_ATTEMPTS,
	CheckpointOverflowError,
	CompactionController,
	type CompactionControllerService,
	type CompactionCut,
	CompactionError,
	OVERFLOW_REDUCTION_FRACTIONS,
} from "./types.ts";

export {
	COMPACTION_ROLE_BUDGETS,
	calibratedHardCeiling,
	computeModelCompactionBounds,
	evaluateCompactionAdmission,
	workingWindow,
};

export const BYTES_PER_ESTIMATED_TOKEN = 4;
export const COMPACTION_PINNED_TOKENS = 3_000;
export const COMPACTION_NOTES_TOKENS = 2_000;
export const COMPACTION_TAIL_OUTPUT_TOKENS = 2_000;
export const COMPACTION_RECENT_FILES_LIMIT = 5;
export const COMPACTION_SKILL_TOKENS = 5_000;
export const COMPACTION_ALL_SKILL_TOKENS = 25_000;
export const COMPACTION_IDLE_LEAD_MS = 300_000;
export const COMPACTION_IDLE_RATIO = 2.5;
export const COMPACTION_COLD_WAKE_RATIO = 1.5;
export const COMPACTION_DEFAULT_CACHE_LIFETIME_MS = 1_500_000;
export const COMPACTION_COORDINATOR_REFRESH_CHECKPOINTS = 4;
export const COMPACTION_RESET_MESSAGES = 12;
export const COMPACTION_RESET_MESSAGE_CHARS = 1_000;
export const COMPACTION_TRANSCRIPT_RESULT_MAX_CHARS = 2_000;
export const COMPACTION_TAIL_HINT_CODE_POINTS = 80;
export const DEFAULT_IMAGE_ESTIMATED_TOKENS = 1_600;

const RESERVED_TAG_RE =
	/<(?=\/?(?:hudson_|(?:source|skill_content|skills_reloaded|capabilities_update|capabilities)(?=[\s/>]|$)))/giu;
const CHECKPOINT_PART_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?(\d+)[.)]\s*([^\n]+)/gm;
const PRIOR_PINNED_IN_SUMMARY_RE = /(<summary>\n)<hudson_pinned>[\s\S]*?<\/hudson_pinned>\n?/u;
const EMBEDDED_PINNED_RE = /<hudson_pinned>[\s\S]*?<\/hudson_pinned>/gu;
const CHECKPOINT_BLOCK_RE = /<hudson_checkpoint\b[^>]*>[\s\S]*?<\/hudson_checkpoint>/u;
const VALID_OUTPUT_REF_RE = /^(?:blob:[a-f0-9]{64}|cmd:cmd_[0-7][0-9A-HJKMNP-TV-Z]{25})$/u;
const TRUNCATED_REF_DIAGNOSTIC_RE =
	/^\[Full output: (blob:[a-f0-9]{64}|cmd:cmd_[0-7][0-9A-HJKMNP-TV-Z]{25}) \((\d+) bytes\b/u;

export const REQUIRED_CHECKPOINT_SECTIONS = [
	"Objective & constraints (quote critical wording).",
	"Done + evidence (commands, outputs, links, IDs).",
	"In progress: step, next action, running job/helper IDs.",
	"Decisions, rationale, assumptions.",
	"Failed attempts & dead ends.",
	"Open loops: promises, questions, timers, watches.",
	"Exact IDs, paths, figures.",
] as const;

export const MANAGER_CHECKPOINT_SECTION =
	"Each staff agent: assignment, blockers, priorities (cite record path/ID).";

export const CHIEF_CHECKPOINT_SECTION = "One-line status per project, owner waits, errands.";

export const BUILTIN_SUMMARY_PREFIX = "Prior history compacted:\n\n<summary>\n";
export const BUILTIN_SUMMARY_SUFFIX = "\n</summary>";

export const BUILTIN_SUMMARIZATION_SYSTEM_PROMPT =
	"Output only the summary in the exact requested format; do not continue or answer questions.";

export const BUILTIN_SUMMARIZATION_PROMPT = `Merge prior summary and new turns into this exact format (keep exact paths, symbols, errors):

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context`;

export interface ModelWindowSpec {
	readonly provider: string;
	readonly modelId: string;
	readonly contextWindow: number;
}

export interface CompactionModelOverride {
	readonly enabled?: boolean;
	readonly reserveTokens: number;
	readonly backgroundTokens: number;
	readonly keepRecentTokens: number;
}

export interface SavedCompactionProfileSettings {
	readonly enabled?: boolean;
	readonly reserveTokens?: number;
	readonly backgroundTokens?: number;
	readonly keepRecentTokens?: number;
	readonly modelOverrides?: Readonly<Record<string, CompactionModelOverride>>;
}

export interface CompactionProfileSettings {
	readonly role: CompactionRole;
	readonly budget: CompactionRoleBudget;
	readonly workingWindowTokens: number;
	readonly hardCeilingTokens: number;
	readonly effectiveHardTokens: number;
	readonly reserveTokens: number;
	readonly backgroundTokens: number;
	readonly keepRecentTokens: number;
	readonly enabled?: boolean;
	readonly modelOverrides?: Readonly<Record<string, CompactionModelOverride>>;
}

export type CompactionRoleSource =
	| { readonly role: CompactionRole }
	| { readonly kind: Exclude<AgentKind, "helper"> }
	| { readonly parentRole: CompactionRole; readonly handlesEvents: boolean };

export interface CutEntryInput {
	readonly entryId: number;
	readonly message: InferenceMessage;
	readonly estimatedTokens: number;
	readonly syntheticMissingResultCallIds?: readonly string[];
}

export interface SelectBalancedCutInput {
	readonly role: CompactionRole;
	readonly messages: readonly CutEntryInput[];
	readonly zstdConfirmed: boolean;
	readonly modelWindow?: number;
	readonly keepRecentTokens?: number;
	readonly hasHeadMarker?: boolean;
}

export interface CheckpointCompletionRequest {
	readonly method: "ride" | "utility" | "builtin";
	readonly purpose: "checkpoint";
	readonly attempt: "initial" | "reminder";
	readonly idempotencyKey: string;
	readonly messages: readonly InferenceMessage[];
	readonly instructions: string;
	readonly systemPrompt?: string;
	readonly toolChoice: "none";
	readonly reminder?: {
		readonly initial: string;
		readonly previousText?: string;
	};
}

export interface CheckpointCompletionReply {
	readonly text: string;
	readonly finished: boolean;
}

export interface CheckpointSuspensionNotice {
	readonly requestId: string;
	readonly reason: "checkpoint_overflow";
	readonly message: string;
}

export interface RunCompactionCheckpointInput {
	readonly conversationId: string;
	readonly taskId: number | string;
	readonly firstKeptEntryId: number;
	readonly role: CompactionRole;
	readonly kind?: AgentKind;
	readonly trigger?: CompactionReason;
	readonly errandFallback?: "utility";
	readonly allowBuiltinFallback?: boolean;
	readonly lastRequestAtMs: number;
	readonly cacheLifetimeMs?: number;
	readonly tailHint: string;
	readonly ownerInstructions?: string;
	readonly liveMessages: readonly InferenceMessage[];
	readonly rangeMessages: readonly InferenceMessage[];
	readonly priorCompactionHead?: InferenceMessage;
	readonly pinnedBlock: string;
	readonly restoredBlock: string;
	readonly complete: (
		request: CheckpointCompletionRequest,
	) => Effect.Effect<CheckpointCompletionReply, CheckpointOverflowError | CompactionError>;
	readonly onSuspend?: (notice: CheckpointSuspensionNotice) => Effect.Effect<void, CompactionError>;
}

export interface CompactionCheckpointOutcome {
	readonly status: "completed" | "declined";
	readonly method?: CompactionMethod;
	readonly summary?: string;
	readonly rawCheckpointText?: string;
	readonly writtenAtIso?: string;
}

export interface PinnedBlockInput {
	readonly assignment: string;
	readonly corrections: readonly string[];
	readonly interactions: readonly string[];
	readonly notes: string;
}

export interface RestoredPlanStep {
	readonly step: string;
	readonly status: string;
	readonly blockedOn?: string;
}

export interface RestoredSessionItem {
	readonly id: number;
	readonly command: string;
}

export interface RestoredBlockInput {
	readonly plan: readonly RestoredPlanStep[];
	readonly sessions: readonly RestoredSessionItem[];
	readonly helpers: readonly string[];
	readonly files: readonly string[];
}

export interface ReloadedSkillInput {
	readonly name: string;
	readonly text: string;
}

export interface TailOutputEntry {
	readonly entryId: number;
	readonly messages: readonly InferenceMessage[];
	readonly diagnostics?: readonly { readonly code: string; readonly message: string }[];
}

export interface TailOutputEdit {
	readonly targetEntryId: number;
	readonly action: "replace";
	readonly messages: readonly InferenceMessage[];
}

export interface TailOutputSpillResult {
	readonly ref: string;
	readonly sizeBytes?: number;
}

export interface TailOutputEditOptions {
	readonly calibration?: number;
	readonly tokenThreshold?: number;
	readonly resolveReference?: (entry: TailOutputEntry, callId: string) => string | undefined;
	readonly spillOutput: (
		data: Uint8Array,
		entry: TailOutputEntry,
		callId: string,
	) => Effect.Effect<TailOutputSpillResult, CompactionError>;
	readonly estimateImageTokens?: (
		part: Extract<InferenceContentPart, { readonly type: "image" }>,
	) => number;
}

export interface LearnedIdleCostModel {
	readonly coldProbability: number;
	readonly inputRate: number;
	readonly cachedRate: number;
	readonly outputRate: number;
	readonly expectedOutputTokens: number;
}

export interface CacheLifecycleState {
	readonly role: CompactionRole;
	readonly tokens: number;
	readonly lastRequestAtMs: number;
	readonly nowMs: number;
	readonly cacheLifetimeMs?: number;
	readonly errandColdWake?: "reset";
}

export interface IdleLifecycleState extends CacheLifecycleState {
	readonly idle: boolean;
	readonly learned?: LearnedIdleCostModel;
}

export type IdlePolicyAction =
	| {
			readonly action: "cancel";
			readonly reason: "work_queued" | "cache_cold" | "below_target" | "cost";
	  }
	| { readonly action: "schedule"; readonly atMs: number }
	| { readonly action: "compact"; readonly reason: "idle" };

export type ColdWakePolicyAction =
	| { readonly action: "keep"; readonly reason: "warm" | "below_target" | "below_soft" | "errand" }
	| { readonly action: "reset" | "utility"; readonly reason: "cold_wake" };

export interface WarmRefreshState {
	readonly request?: boolean;
	readonly compactions?: number;
	readonly lastQuiet?: { readonly atMs: number; readonly date: string; readonly zone: string };
	readonly baseline?: { readonly estimator: string; readonly tokens: number };
}

export interface QuietBoundary {
	readonly atMs: number;
	readonly date: string;
	readonly zone: string;
}

export type WarmRefreshReason = "requested" | "compactions" | "quiet_hours";

export function escapeCompactionPromptText(text: string): string {
	return text.replace(RESERVED_TAG_RE, "&lt;");
}

function clampCalibration(calibration: number): number {
	if (!Number.isFinite(calibration) || calibration < 1) return 1;
	if (calibration > 2.5) return 2.5;
	return calibration;
}

export function estimateCalibratedTokens(text: string, calibration = 1): number {
	const factor = clampCalibration(calibration);
	return Math.ceil((utf8ByteLength(text) * factor) / BYTES_PER_ESTIMATED_TOKEN);
}

function capUtf8ByTokens(text: string, maxTokens: number, calibration: number): string {
	if (maxTokens <= 0 || text.length === 0) return "";
	const factor = clampCalibration(calibration);
	if (estimateCalibratedTokens(text, factor) <= maxTokens) return text;
	const data = Buffer.from(text, "utf8");
	let stop = Math.min(data.length, Math.floor((BYTES_PER_ESTIMATED_TOKEN * maxTokens) / factor));
	while (stop > 0 && ((data[stop] ?? 0) & 0xc0) === 0x80) stop--;
	return data.subarray(0, stop).toString("utf8");
}

export function resolveCompactionRole(source: CompactionRoleSource): CompactionRole {
	if ("role" in source) return source.role;
	if ("kind" in source) {
		switch (source.kind) {
			case "ops":
			case "mission":
				return source.kind;
			case "manager":
				return "manager";
			case "chief":
				return "chief";
			case "errand":
				return "errand";
			case "thread":
			case "staff":
				return "staff";
		}
	}
	return source.handlesEvents ? "errand" : source.parentRole;
}

export function computeCompactionProfileSettings(input: {
	readonly role: CompactionRole;
	readonly modelWindow?: number;
	readonly zstdConfirmed: boolean;
	readonly models?: readonly ModelWindowSpec[];
	readonly saved?: SavedCompactionProfileSettings;
}): CompactionProfileSettings {
	const budget = COMPACTION_ROLE_BUDGETS[input.role];
	const bounds = computeModelCompactionBounds(input.role, input.modelWindow, input.zstdConfirmed);
	const overrides: Record<string, CompactionModelOverride> = {
		...input.saved?.modelOverrides,
	};
	const defaultWindow = workingWindow(input.modelWindow, input.zstdConfirmed);
	const ceiling = calibratedHardCeiling(input.zstdConfirmed);

	for (const model of input.models ?? []) {
		const key = `${model.provider}/${model.modelId}`;
		const modelEffectiveWindow = workingWindow(model.contextWindow, input.zstdConfirmed);
		const existing = overrides[key];
		if (modelEffectiveWindow === defaultWindow && !existing) continue;
		const limit = Math.min(modelEffectiveWindow, ceiling, budget.hard);
		overrides[key] = {
			...(existing?.enabled !== undefined ? { enabled: existing.enabled } : {}),
			reserveTokens: Math.max(0, modelEffectiveWindow - limit),
			backgroundTokens: Math.max(0, limit - budget.soft),
			keepRecentTokens: budget.tail,
		};
	}

	return {
		role: input.role,
		budget,
		workingWindowTokens: bounds.workingWindowTokens,
		hardCeilingTokens: bounds.hardCeilingTokens,
		effectiveHardTokens: bounds.effectiveHardTokens,
		reserveTokens: bounds.reserveTokens,
		backgroundTokens: bounds.backgroundTokens,
		keepRecentTokens: bounds.retainedTailTokens,
		...(input.saved?.enabled !== undefined ? { enabled: input.saved.enabled } : {}),
		...(Object.keys(overrides).length > 0 ? { modelOverrides: overrides } : {}),
	};
}

function isSyntheticMissingResultPart(
	part: Extract<InferenceContentPart, { readonly type: "tool_result" }>,
	syntheticMissingIds?: ReadonlySet<string>,
): boolean {
	if (syntheticMissingIds?.has(part.callId)) return true;
	return part.isError === true && part.output === "missing_result";
}

function isSyntheticMissingResultMessage(
	message: InferenceMessage,
	syntheticMissingIds?: ReadonlySet<string>,
): boolean {
	if (message.callId !== undefined && syntheticMissingIds?.has(message.callId)) {
		return true;
	}
	if (typeof message.content === "string") {
		return message.content === "missing_result" &&
			syntheticMissingIds !== undefined &&
			message.callId !== undefined
			? syntheticMissingIds.has(message.callId)
			: false;
	}
	return message.content.some(
		(part) =>
			part.type === "tool_result" && isSyntheticMissingResultPart(part, syntheticMissingIds),
	);
}

function extractToolCallIds(message: InferenceMessage): readonly string[] {
	if (message.role !== "assistant" || typeof message.content === "string") return [];
	const ids: string[] = [];
	for (const part of message.content) {
		if (part.type === "tool_call") ids.push(part.callId);
	}
	return ids;
}

function extractResolvedToolResultCallIds(
	message: InferenceMessage,
	syntheticMissingIds?: ReadonlySet<string>,
): readonly string[] {
	const ids: string[] = [];
	if (message.role === "tool" && message.callId !== undefined) {
		if (!isSyntheticMissingResultMessage(message, syntheticMissingIds)) {
			ids.push(message.callId);
		}
	}
	if (typeof message.content !== "string") {
		for (const part of message.content) {
			if (part.type === "tool_result" && !isSyntheticMissingResultPart(part, syntheticMissingIds)) {
				ids.push(part.callId);
			}
		}
	}
	return ids;
}

function extractAllToolResultCallIds(message: InferenceMessage): readonly string[] {
	const ids: string[] = [];
	if (message.role === "tool" && message.callId !== undefined) {
		ids.push(message.callId);
	}
	if (typeof message.content !== "string") {
		for (const part of message.content) {
			if (part.type === "tool_result") {
				ids.push(part.callId);
			}
		}
	}
	return ids;
}

function trackOpenCalls(
	open: Set<string>,
	message: InferenceMessage,
	syntheticMissingIds?: ReadonlySet<string>,
): void {
	if (message.role === "assistant") {
		for (const id of extractToolCallIds(message)) {
			open.add(id);
		}
	}
	for (const id of extractResolvedToolResultCallIds(message, syntheticMissingIds)) {
		open.delete(id);
	}
}

export function balancedMessagePrefix(
	messages: readonly InferenceMessage[],
	syntheticMissingIds?: ReadonlySet<string>,
): readonly InferenceMessage[] {
	const open = new Set<string>();
	let boundary = 0;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!message) continue;
		trackOpenCalls(open, message, syntheticMissingIds);
		if (open.size === 0) boundary = i + 1;
	}
	return messages.slice(0, boundary);
}

function extractVisibleNonSystemText(message: InferenceMessage): string {
	if (message.role === "system" || message.role === "developer") return "";
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

function extractTailHint(messages: readonly InferenceMessage[]): string {
	for (const message of messages) {
		const visible = extractVisibleNonSystemText(message);
		if (visible.length > 0) {
			return Array.from(visible).slice(0, COMPACTION_TAIL_HINT_CODE_POINTS).join("");
		}
	}
	return "";
}

function collectBalancedCutCandidates(entries: readonly CutEntryInput[], start: number): number[] {
	const lastResultIndex = new Map<string, number>();
	for (let k = 0; k < entries.length; k++) {
		const entry = entries[k];
		if (!entry) continue;
		for (const id of extractAllToolResultCallIds(entry.message)) {
			lastResultIndex.set(id, k);
		}
	}

	const activeFutureIds = new Set<string>();
	const expireBuckets: (string[] | undefined)[] = new Array(entries.length);
	const candidates: number[] = [];

	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!entry) continue;
		const { message } = entry;
		if (
			index >= start &&
			(message.role === "assistant" || message.role === "user") &&
			activeFutureIds.size === 0
		) {
			candidates.push(index);
		}

		const expiring = expireBuckets[index];
		if (expiring) {
			for (const id of expiring) {
				activeFutureIds.delete(id);
			}
			expireBuckets[index] = undefined;
		}

		if (message.role === "assistant") {
			for (const id of extractToolCallIds(message)) {
				const lastIdx = lastResultIndex.get(id);
				if (lastIdx !== undefined && lastIdx > index) {
					activeFutureIds.add(id);
					let bucket = expireBuckets[lastIdx];
					if (!bucket) {
						bucket = [];
						expireBuckets[lastIdx] = bucket;
					}
					bucket.push(id);
				}
			}
		}

		const missingIds = entry.syntheticMissingResultCallIds;
		const missing = missingIds && missingIds.length > 0 ? new Set(missingIds) : undefined;
		for (const id of extractResolvedToolResultCallIds(message, missing)) {
			activeFutureIds.delete(id);
		}
	}

	return candidates;
}

export function selectBalancedCut(
	input: SelectBalancedCutInput,
): Effect.Effect<CompactionCut | undefined, CompactionError> {
	return Effect.try({
		try: () => {
			const profileSettings = computeCompactionProfileSettings({
				role: input.role,
				zstdConfirmed: input.zstdConfirmed,
				...(input.modelWindow !== undefined ? { modelWindow: input.modelWindow } : {}),
			});
			const keepRecentTarget = input.keepRecentTokens ?? profileSettings.keepRecentTokens;
			const start = input.hasHeadMarker ? 1 : 0;
			const entries = input.messages;
			if (entries.length <= start + 1) return undefined;

			const candidates = collectBalancedCutCandidates(entries, start);
			if (candidates.length === 0) return undefined;

			let keptTokens = 0;
			let cut: number | undefined;
			for (let index = entries.length - 1; index >= start; index--) {
				const item = entries[index];
				if (!item) continue;
				keptTokens += Math.max(0, item.estimatedTokens);
				if (keptTokens < keepRecentTarget) continue;
				cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);
				break;
			}

			if (cut === undefined || cut <= start) return undefined;

			const droppedSlice = entries.slice(0, cut);
			const keptSlice = entries.slice(cut);
			if (droppedSlice.length === 0 || keptSlice.length === 0) return undefined;

			const firstKept = entries[cut];
			if (!firstKept) return undefined;

			const droppedMessages = droppedSlice.map((entry) => entry.message);
			const keptMessages = keptSlice.map((entry) => entry.message);

			return {
				firstKeptIndex: cut,
				firstKeptEntryId: firstKept.entryId,
				droppedMessages,
				keptMessages,
				tailHint: extractTailHint(keptMessages),
			};
		},
		catch: (error) =>
			error instanceof CompactionError
				? error
				: new CompactionError({
						code: "no_cut",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

const EXECUTIVE_ROLES: ReadonlySet<string> = new Set(["manager", "chief", "ops", "mission"]);

export function expectedCheckpointSectionCount(roleOrKind: CompactionRole | AgentKind): number {
	return EXECUTIVE_ROLES.has(roleOrKind)
		? REQUIRED_CHECKPOINT_SECTIONS.length + 1
		: REQUIRED_CHECKPOINT_SECTIONS.length;
}

export function buildCheckpointRequest(input: {
	readonly role: CompactionRole;
	readonly kind?: AgentKind;
	readonly tailHint: string;
	readonly ownerInstructions?: string;
}): string {
	const tagKind = input.kind ?? (input.role === "reader" ? "staff" : input.role);
	const parts: string[] = [...REQUIRED_CHECKPOINT_SECTIONS];
	if (input.role === "mission" || input.role === "manager" || input.kind === "manager") {
		parts.push(MANAGER_CHECKPOINT_SECTION);
	} else if (input.role === "ops" || input.role === "chief" || input.kind === "chief") {
		parts.push(CHIEF_CHECKPOINT_SECTION);
	}
	const ownerExtra = input.ownerInstructions?.trim();
	return [
		`<hudson_compaction kind="${tagKind}">`,
		"Write a handoff checkpoint for fresh context (owner messages + notes stay verbatim). Exact numbered order:",
		...parts.map((part, index) => `${index + 1}. ${part}`),
		"Plain prose/lists; do not address the owner.",
		...(ownerExtra ? ["Owner instructions:", escapeCompactionPromptText(ownerExtra)] : []),
		"</hudson_compaction>",
		`From ${JSON.stringify(escapeCompactionPromptText(input.tailHint))} onward stays verbatim; summarize in one line.`,
	].join("\n");
}

export function validateCheckpointParts(
	text: string,
	roleOrCount: CompactionRole | AgentKind | number,
): boolean {
	const count =
		typeof roleOrCount === "number" ? roleOrCount : expectedCheckpointSectionCount(roleOrCount);
	const rows = [...text.matchAll(CHECKPOINT_PART_RE)];
	return (
		rows.length >= count &&
		rows
			.slice(0, count)
			.every((row, index) => Number(row[1]) === index + 1 && Boolean(row[2]?.trim()))
	);
}

function jsonUtf8Bytes(value: unknown): number {
	return utf8ByteLength(JSON.stringify(value));
}

function sliceUtf8ForJsonBudget(
	text: string,
	availableBytes: number,
	measureCandidate: (candidate: string) => number,
): string {
	if (availableBytes <= 0 || text.length === 0) return "";
	if (measureCandidate(text) <= availableBytes) return text;
	const data = Buffer.from(text, "utf8");
	const decodePrefix = (endByte: number): string => {
		let end = Math.max(0, Math.min(endByte, data.length));
		while (end > 0 && ((data[end] ?? 0) & 0xc0) === 0x80) end--;
		const decoded = data.subarray(0, end).toString("utf8");
		if (decoded.length > 0) {
			const lastCode = decoded.charCodeAt(decoded.length - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				return decoded.slice(0, -1);
			}
		}
		return decoded;
	};
	let low = 0;
	let high = Math.min(data.length, availableBytes);
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (measureCandidate(decodePrefix(mid)) <= availableBytes) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return decodePrefix(low);
}

function clipContentParts(
	parts: readonly InferenceContentPart[],
	budgetBytes: number,
): readonly InferenceContentPart[] {
	const kept: InferenceContentPart[] = [];
	let available = budgetBytes - 2;
	for (const part of parts) {
		const comma = kept.length > 0 ? 1 : 0;
		const size = jsonUtf8Bytes(part);
		if (size + comma <= available) {
			kept.push(part);
			available -= size + comma;
			continue;
		}
		if (part.type === "text") {
			const text = sliceUtf8ForJsonBudget(part.text, available - comma, (candidate) =>
				jsonUtf8Bytes({ ...part, text: candidate }),
			);
			if (text.length > 0) kept.push({ ...part, text });
			break;
		}
		if (part.type === "tool_result") {
			const output = sliceUtf8ForJsonBudget(part.output, available - comma, (candidate) =>
				jsonUtf8Bytes({ ...part, output: candidate }),
			);
			if (output.length > 0) kept.push({ ...part, output });
			break;
		}
		break;
	}
	return kept;
}

function isToolResultMessage(message: InferenceMessage): boolean {
	if (message.role === "tool") return true;
	if (typeof message.content === "string") return false;
	return message.content.some((part) => part.type === "tool_result");
}

export function reduceOldestToolResults(
	messages: readonly InferenceMessage[],
	fraction: number,
): readonly InferenceMessage[] {
	if (!Number.isFinite(fraction) || fraction >= 1) return [...messages];
	const clamped = Math.max(0, fraction);
	const original = jsonUtf8Bytes(messages);
	let excess = original - Math.floor(original * clamped);
	if (excess <= 0) return [...messages];

	return messages.map((message) => {
		if (excess <= 0 || !isToolResultMessage(message)) return message;
		if (message.role === "tool" && typeof message.content === "string") {
			const before = jsonUtf8Bytes(message.content);
			const target = Math.max(0, before - excess);
			const nextText = sliceUtf8ForJsonBudget(message.content, target, (candidate) =>
				jsonUtf8Bytes(candidate),
			);
			const after = jsonUtf8Bytes(nextText);
			excess -= Math.max(0, before - after);
			return { ...message, content: nextText };
		}
		if (typeof message.content === "string") return message;
		if (message.role === "tool") {
			const before = jsonUtf8Bytes(message.content);
			const nextContent = clipContentParts(message.content, Math.max(0, before - excess));
			const after = jsonUtf8Bytes(nextContent);
			excess -= Math.max(0, before - after);
			return { ...message, content: nextContent };
		}
		const updatedParts: InferenceContentPart[] = [];
		for (const part of message.content) {
			if (excess <= 0 || part.type !== "tool_result") {
				updatedParts.push(part);
				continue;
			}
			const before = jsonUtf8Bytes(part);
			const target = Math.max(0, before - excess);
			const nextOutput = sliceUtf8ForJsonBudget(part.output, target, (candidate) =>
				jsonUtf8Bytes({ ...part, output: candidate }),
			);
			const nextPart: InferenceContentPart = { ...part, output: nextOutput };
			const after = jsonUtf8Bytes(nextPart);
			excess -= Math.max(0, before - after);
			updatedParts.push(nextPart);
		}
		return { ...message, content: updatedParts };
	});
}

export function stripPriorPinnedBlock(
	messages: readonly InferenceMessage[],
	priorCompactionHead: InferenceMessage | undefined,
): readonly InferenceMessage[] {
	if (priorCompactionHead?.role !== "user") return messages;
	const firstUserIndex = messages.findIndex((message) => message.role === "user");
	if (firstUserIndex < 0) return messages;
	const first = messages[firstUserIndex];
	if (first?.role !== "user") return messages;
	if (JSON.stringify(first.content) !== JSON.stringify(priorCompactionHead.content)) {
		return messages;
	}
	const strip = (text: string): string => text.replace(PRIOR_PINNED_IN_SUMMARY_RE, "$1");
	const nextContent: InferenceMessage["content"] =
		typeof first.content === "string"
			? strip(first.content)
			: first.content.map((part) =>
					part.type === "text" ? { ...part, text: strip(part.text) } : part,
				);
	const result = [...messages];
	result[firstUserIndex] = { ...first, content: nextContent };
	return result;
}

function truncateTranscriptResult(text: string): string {
	if (text.length <= COMPACTION_TRANSCRIPT_RESULT_MAX_CHARS) return text;
	const remaining = text.length - COMPACTION_TRANSCRIPT_RESULT_MAX_CHARS;
	return `${text.slice(0, COMPACTION_TRANSCRIPT_RESULT_MAX_CHARS)}\n\n[... ${remaining} more characters truncated]`;
}

export function formatCheckpointTranscript(messages: readonly InferenceMessage[]): string {
	const paragraphs: string[] = [];
	for (const message of messages) {
		if (message.role === "system" || message.role === "developer") continue;
		const visible = extractVisibleNonSystemText(message);
		if (message.role === "user") {
			if (visible.length > 0) paragraphs.push(`[User]: ${visible}`);
			continue;
		}
		if (message.role === "assistant") {
			if (visible.length > 0) paragraphs.push(`[Assistant]: ${visible}`);
			if (typeof message.content !== "string") {
				const calls: string[] = [];
				for (const part of message.content) {
					if (part.type === "tool_call") {
						calls.push(`${part.name}(${part.argumentsJson})`);
					}
				}
				if (calls.length > 0) {
					paragraphs.push(`[Assistant tool calls]: ${calls.join("; ")}`);
				}
			}
			continue;
		}
		if (message.role === "tool") {
			if (typeof message.content === "string") {
				if (message.content.length > 0) {
					paragraphs.push(`[Tool result]: ${truncateTranscriptResult(message.content)}`);
				}
				continue;
			}
			const resultParts: string[] = [];
			for (const part of message.content) {
				if (part.type === "text") resultParts.push(part.text);
				else if (part.type === "tool_result") resultParts.push(part.output);
			}
			const joined = resultParts.join("\n");
			if (joined.length > 0) {
				paragraphs.push(`[Tool result]: ${truncateTranscriptResult(joined)}`);
			}
		}
	}
	return paragraphs.join("\n\n");
}

export function buildBuiltinSummaryPrompt(
	messages: readonly InferenceMessage[],
	ownerInstructions?: string,
): string {
	const focus = ownerInstructions?.trim()
		? `\n\nAdditional focus: ${ownerInstructions.trim()}`
		: "";
	return `<conversation>\n${formatCheckpointTranscript(messages)}\n</conversation>\n\n${BUILTIN_SUMMARIZATION_PROMPT}${focus}`;
}

export function wrapBuiltinSummary(summaryText: string): string {
	return `${BUILTIN_SUMMARY_PREFIX}${summaryText}${BUILTIN_SUMMARY_SUFFIX}`;
}

export function buildPinnedBlock(input: PinnedBlockInput, calibration = 1): string {
	const assignmentLines = [input.assignment, ...input.corrections].filter(
		(line) => line.length > 0,
	);
	const assignment = capUtf8ByTokens(
		escapeCompactionPromptText(assignmentLines.join("\n")),
		COMPACTION_PINNED_TOKENS,
		calibration,
	);
	const notes = capUtf8ByTokens(
		escapeCompactionPromptText(input.notes),
		COMPACTION_NOTES_TOKENS,
		calibration,
	);
	return [
		"<hudson_pinned>",
		assignment,
		...input.interactions.map(escapeCompactionPromptText),
		notes,
		"</hudson_pinned>",
	]
		.filter((line) => line.length > 0)
		.join("\n");
}

export function buildRestoredBlock(input: RestoredBlockInput): string {
	const rows = [
		...input.plan.map(
			(step) =>
				`${step.status}: ${step.step}${step.blockedOn ? ` (waiting for ${step.blockedOn})` : ""}`,
		),
		...input.sessions.map((session) => `Session ${session.id}: ${session.command}`),
		...input.helpers.map((name) => `Helper: ${name}`),
		...(input.sessions.length > 0 || input.helpers.length > 0
			? ["Already running; continue without duplicates."]
			: []),
		...[...new Set(input.files)]
			.slice(0, COMPACTION_RECENT_FILES_LIMIT)
			.map((path) => `File: ${path}`),
	];
	return [
		"<hudson_restored_state>",
		...rows.map(escapeCompactionPromptText),
		"</hudson_restored_state>",
	].join("\n");
}

export function buildReloadedSkillsBlock(
	skills: readonly ReloadedSkillInput[],
	calibration = 1,
): string {
	const open = "<skills_reloaded>\n";
	const close = "\n</skills_reloaded>";
	let room = COMPACTION_ALL_SKILL_TOKENS - estimateCalibratedTokens(open + close, calibration);
	const chunks: string[] = [];
	const seen = new Set<string>();
	for (const skill of skills) {
		if (seen.has(skill.name)) continue;
		seen.add(skill.name);
		const part = capUtf8ByTokens(
			escapeCompactionPromptText(`${skill.name}\n${skill.text}`),
			Math.min(room, COMPACTION_SKILL_TOKENS),
			calibration,
		);
		if (part.length === 0) break;
		chunks.push(part);
		room -= estimateCalibratedTokens(`${part}\n`, calibration);
		if (room <= 0) break;
	}
	return chunks.length > 0 ? `${open}${chunks.join("\n")}${close}` : "";
}

function findPriorTruncatedOutputRef(
	entry: TailOutputEntry,
): { readonly ref: string; readonly sizeBytes: number } | undefined {
	if (entry.messages.length !== 1 || !entry.diagnostics) return undefined;
	for (const diagnostic of entry.diagnostics) {
		if (diagnostic.code !== "truncated") continue;
		const match = TRUNCATED_REF_DIAGNOSTIC_RE.exec(diagnostic.message);
		if (match?.[1] && match[2]) {
			return { ref: match[1], sizeBytes: Number(match[2]) };
		}
	}
	return undefined;
}

function estimateToolMessageTokens(
	message: InferenceMessage,
	calibration: number,
	estimateImageTokens: (part: Extract<InferenceContentPart, { readonly type: "image" }>) => number,
): number {
	if (typeof message.content === "string") {
		return estimateCalibratedTokens(message.content, calibration);
	}
	const textChunks: string[] = [];
	let imageTokens = 0;
	for (const part of message.content) {
		if (part.type === "text") textChunks.push(part.text);
		else if (part.type === "tool_result") textChunks.push(part.output);
		else if (part.type === "image") imageTokens += estimateImageTokens(part);
	}
	return estimateCalibratedTokens(textChunks.join(""), calibration) + imageTokens;
}

function serializeToolMessageForSpill(message: InferenceMessage): Uint8Array {
	if (typeof message.content === "string") {
		return Buffer.from(message.content, "utf8");
	}
	const textOnly = message.content.every(
		(part) => part.type === "text" || part.type === "tool_result",
	);
	const payload = textOnly
		? message.content
				.map((part) =>
					part.type === "text" ? part.text : part.type === "tool_result" ? part.output : "",
				)
				.join("\n")
		: JSON.stringify(message.content);
	return Buffer.from(payload, "utf8");
}

export function buildTailOutputEdits(
	entries: readonly TailOutputEntry[],
	options: TailOutputEditOptions,
): Effect.Effect<readonly TailOutputEdit[], CompactionError> {
	return Effect.gen(function* () {
		const calibration = options.calibration ?? 1;
		const threshold = options.tokenThreshold ?? COMPACTION_TAIL_OUTPUT_TOKENS;
		const imageEstimator = options.estimateImageTokens ?? (() => DEFAULT_IMAGE_ESTIMATED_TOKENS);
		const edits: TailOutputEdit[] = [];

		for (const entry of entries) {
			let changed = false;
			const nextMessages: InferenceMessage[] = [];
			for (const message of entry.messages) {
				if (message.role !== "tool") {
					nextMessages.push(message);
					continue;
				}
				const tokenCount = estimateToolMessageTokens(message, calibration, imageEstimator);
				if (tokenCount <= threshold) {
					nextMessages.push(message);
					continue;
				}
				const callId = message.callId ?? "";
				const saved = findPriorTruncatedOutputRef(entry);
				let ref = options.resolveReference?.(entry, callId) ?? saved?.ref;
				let sizeBytes = ref !== undefined && ref === saved?.ref ? saved.sizeBytes : undefined;

				if (!ref) {
					const data = serializeToolMessageForSpill(message);
					const spilled = yield* options.spillOutput(data, entry, callId);
					ref = spilled.ref;
					sizeBytes = spilled.sizeBytes ?? data.byteLength;
				}
				if (!VALID_OUTPUT_REF_RE.test(ref)) {
					return yield* Effect.fail(
						new CompactionError({
							code: "storage_failed",
							message: `Invalid compaction output reference: ${ref}`,
						}),
					);
				}

				const toolName = message.name ?? "tool";
				const replacementText = `${toolName} returned ${tokenCount} tokens.${sizeBytes === undefined ? "" : ` Original output: ${sizeBytes} bytes.`} Full output: ${ref}.`;
				nextMessages.push({
					role: "tool",
					...(message.name !== undefined ? { name: message.name } : {}),
					...(message.callId !== undefined ? { callId: message.callId } : {}),
					content: [{ type: "text", text: replacementText }],
				});
				changed = true;
			}
			if (changed) {
				edits.push({
					targetEntryId: entry.entryId,
					action: "replace",
					messages: nextMessages,
				});
			}
		}
		return edits;
	});
}

export function buildColdResetContext(input: {
	readonly pinned: string;
	readonly lastSummary?: string;
	readonly visibleMessages: readonly { readonly role: string; readonly text: string }[];
	readonly restored: string;
}): string {
	const messages = input.visibleMessages
		.slice(-COMPACTION_RESET_MESSAGES)
		.map(({ role, text }) =>
			escapeCompactionPromptText(
				`${role}: ${Array.from(text).slice(0, COMPACTION_RESET_MESSAGE_CHARS).join("")}`,
			),
		);
	const matchedCheckpoint = input.lastSummary?.match(CHECKPOINT_BLOCK_RE)?.[0];
	const checkpoint =
		matchedCheckpoint ??
		(input.lastSummary !== undefined && input.lastSummary.length > 0
			? escapeCompactionPromptText(input.lastSummary)
			: undefined);
	return [input.pinned, checkpoint, ...messages, input.restored]
		.filter((chunk): chunk is string => chunk !== undefined && chunk.length > 0)
		.join("\n\n");
}

export function formatCheckpointEnvelope(input: {
	readonly pinnedBlock: string;
	readonly checkpointText: string;
	readonly restoredBlock: string;
	readonly writtenAtIso: string;
}): string {
	const cleaned = escapeCompactionPromptText(input.checkpointText.replace(EMBEDDED_PINNED_RE, ""));
	return [
		input.pinnedBlock,
		`<hudson_checkpoint written_at="${input.writtenAtIso}">`,
		"Compacted. Continue without restarting, redoing work, or repeating updates; check history/notes before asking.",
		cleaned,
		"</hudson_checkpoint>",
		input.restoredBlock,
	]
		.filter((part) => part.length > 0)
		.join("\n");
}

export function runCompactionCheckpoint(
	input: RunCompactionCheckpointInput,
): Effect.Effect<CompactionCheckpointOutcome, CheckpointOverflowError | CompactionError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const cacheLifetimeMs = input.cacheLifetimeMs ?? COMPACTION_DEFAULT_CACHE_LIFETIME_MS;
		const warm = nowMs - input.lastRequestAtMs <= cacheLifetimeMs;
		const instructions = buildCheckpointRequest({
			role: input.role,
			...(input.kind !== undefined ? { kind: input.kind } : {}),
			tailHint: input.tailHint,
			...(input.ownerInstructions !== undefined
				? { ownerInstructions: input.ownerInstructions }
				: {}),
		});
		const requiredCount = expectedCheckpointSectionCount(input.kind ?? input.role);
		const attempts = attemptBound(CHECKPOINT_MAX_ATTEMPTS);
		let attemptCount = 0;
		let lastObservation: string | undefined;

		const ask = (
			method: "ride" | "utility" | "builtin",
			attempt: "initial" | "reminder",
			messages: readonly InferenceMessage[],
			previousText?: string,
		): Effect.Effect<CheckpointCompletionReply, CheckpointOverflowError | CompactionError> =>
			Effect.gen(function* () {
				for (let index = 0; index < OVERFLOW_REDUCTION_FRACTIONS.length; index++) {
					const fraction = OVERFLOW_REDUCTION_FRACTIONS[index];
					if (fraction === undefined) break;
					if (!attempts.take(lastObservation)) break;
					attemptCount += 1;
					const preparedMessages =
						fraction === 1 ? messages : reduceOldestToolResults(messages, fraction);
					const idempotencyKey = JSON.stringify([
						input.conversationId,
						input.taskId,
						method,
						attempt,
						fraction,
					]);
					const requestInstructions =
						method === "builtin"
							? buildBuiltinSummaryPrompt(preparedMessages, input.ownerInstructions)
							: attempt === "reminder"
								? "Return all requested numbered parts in order."
								: instructions;
					const request: CheckpointCompletionRequest = {
						method,
						purpose: "checkpoint",
						attempt,
						idempotencyKey,
						messages: preparedMessages,
						instructions: requestInstructions,
						...(method === "builtin" ? { systemPrompt: BUILTIN_SUMMARIZATION_SYSTEM_PROMPT } : {}),
						...(attempt === "reminder"
							? {
									reminder: {
										initial: instructions,
										...(previousText !== undefined ? { previousText } : {}),
									},
								}
							: {}),
						toolChoice: "none",
					};

					const attemptOutcome = yield* Effect.result(input.complete(request));
					if (attemptOutcome._tag === "Success") {
						const reply = attemptOutcome.success;
						lastObservation = JSON.stringify([reply.finished, reply.text]);
						return reply;
					}
					if (!(attemptOutcome.failure instanceof CheckpointOverflowError)) {
						return yield* Effect.fail(attemptOutcome.failure);
					}
					lastObservation = "overflow";
				}

				const failureMessage =
					"The checkpoint still exceeds the model limit after reducing old tool results to 35% of the original request.";
				if (input.onSuspend) {
					yield* input.onSuspend({
						requestId: `checkpoint-overflow:${input.conversationId}:${String(input.taskId)}:${input.firstKeptEntryId}`,
						reason: "checkpoint_overflow",
						message: failureMessage,
					});
				}
				return yield* Effect.fail(
					new CheckpointOverflowError({
						attempt: attemptCount,
						fraction: OVERFLOW_REDUCTION_FRACTIONS[OVERFLOW_REDUCTION_FRACTIONS.length - 1] ?? 0.35,
						message: failureMessage,
					}),
				);
			});

		let checkpointText: string | undefined;
		let chosenMethod: CompactionMethod | undefined;

		if (warm && input.trigger !== "cold_wake") {
			const live = balancedMessagePrefix(input.liveMessages);
			let priorText: string | undefined;
			for (const attempt of ["initial", "reminder"] as const) {
				const reply = yield* ask("ride", attempt, live, priorText);
				priorText = reply.text;
				if (reply.finished && validateCheckpointParts(reply.text, requiredCount)) {
					checkpointText = reply.text;
					chosenMethod = "ride";
					break;
				}
			}
		}

		if (checkpointText === undefined) {
			const utilityAllowed =
				input.trigger === "cold_wake" ||
				EXECUTIVE_ROLES.has(input.role) ||
				(input.role === "errand" && input.errandFallback === "utility");

			if (utilityAllowed) {
				const utilityMessages = stripPriorPinnedBlock(
					input.rangeMessages,
					input.priorCompactionHead,
				);
				const reply = yield* ask("utility", "initial", utilityMessages);
				if (!reply.finished || !validateCheckpointParts(reply.text, requiredCount)) {
					return yield* Effect.fail(
						new CompactionError({
							code: "invalid_summary",
							message: "Utility checkpoint was incomplete",
						}),
					);
				}
				checkpointText = reply.text;
				chosenMethod = "utility";
			} else if (input.allowBuiltinFallback) {
				const reply = yield* ask("builtin", "initial", input.rangeMessages);
				if (!reply.finished || reply.text.trim().length === 0) {
					return yield* Effect.fail(
						new CompactionError({
							code: "invalid_summary",
							message: "Builtin compaction summary was incomplete",
						}),
					);
				}
				const writtenAtIso = new Date(nowMs).toISOString();
				return {
					status: "completed",
					method: "builtin",
					summary: wrapBuiltinSummary(reply.text.trim()),
					rawCheckpointText: reply.text.trim(),
					writtenAtIso,
				};
			} else {
				return { status: "declined" };
			}
		}

		const writtenAtIso = new Date(nowMs).toISOString();
		const summary = formatCheckpointEnvelope({
			pinnedBlock: input.pinnedBlock,
			checkpointText,
			restoredBlock: input.restoredBlock,
			writtenAtIso,
		});
		return {
			status: "completed",
			...(chosenMethod !== undefined ? { method: chosenMethod } : {}),
			summary,
			rawCheckpointText: checkpointText,
			writtenAtIso,
		};
	});
}

export function evaluateIdleAction(
	state: IdleLifecycleState,
	phase: "run_ended" | "timer_fired",
): IdlePolicyAction {
	const cacheLifetimeMs = state.cacheLifetimeMs ?? COMPACTION_DEFAULT_CACHE_LIFETIME_MS;
	const expiresAtMs = state.lastRequestAtMs + cacheLifetimeMs;
	if (!state.idle) return { action: "cancel", reason: "work_queued" };
	if (state.nowMs >= expiresAtMs) return { action: "cancel", reason: "cache_cold" };
	const triggerAtMs = Math.max(expiresAtMs - COMPACTION_IDLE_LEAD_MS, state.lastRequestAtMs);
	if (phase === "run_ended" || state.nowMs < triggerAtMs) {
		return { action: "schedule", atMs: Math.max(triggerAtMs, state.nowMs) };
	}
	const target = COMPACTION_ROLE_BUDGETS[state.role].target;
	if (state.learned) {
		const { coldProbability, inputRate, cachedRate, outputRate, expectedOutputTokens } =
			state.learned;
		const saving = coldProbability * (state.tokens - target) * inputRate;
		const cost = state.tokens * cachedRate + expectedOutputTokens * outputRate;
		if (saving <= cost) return { action: "cancel", reason: "cost" };
	} else if (state.tokens <= target * COMPACTION_IDLE_RATIO) {
		return { action: "cancel", reason: "below_target" };
	}
	return { action: "compact", reason: "idle" };
}

export function evaluateColdWakeAction(state: CacheLifecycleState): ColdWakePolicyAction {
	const cacheLifetimeMs = state.cacheLifetimeMs ?? COMPACTION_DEFAULT_CACHE_LIFETIME_MS;
	const { target, soft } = COMPACTION_ROLE_BUDGETS[state.role];
	if (state.nowMs - state.lastRequestAtMs < cacheLifetimeMs) {
		return { action: "keep", reason: "warm" };
	}
	if (state.tokens <= COMPACTION_COLD_WAKE_RATIO * target) {
		return { action: "keep", reason: "below_target" };
	}
	if (
		EXECUTIVE_ROLES.has(state.role) ||
		(state.role === "errand" && state.errandColdWake === "reset")
	) {
		return { action: "reset", reason: "cold_wake" };
	}
	if (state.role === "errand") {
		return { action: "keep", reason: "errand" };
	}
	if (state.tokens > soft) {
		return { action: "utility", reason: "cold_wake" };
	}
	return { action: "keep", reason: "below_soft" };
}

export function evaluateWarmRefreshPrecedence(
	state: WarmRefreshState | undefined,
	liveTokens: number,
	estimator: string,
	quiet?: QuietBoundary,
): WarmRefreshReason | undefined {
	if (state?.request) return "requested";
	if ((state?.compactions ?? 0) >= COMPACTION_COORDINATOR_REFRESH_CHECKPOINTS) {
		return "compactions";
	}
	if (!quiet || quiet.atMs <= (state?.lastQuiet?.atMs ?? Number.NEGATIVE_INFINITY)) {
		return undefined;
	}
	if (
		(state?.compactions ?? 0) > 0 ||
		(state?.baseline?.estimator === estimator && liveTokens > 2 * state.baseline.tokens)
	) {
		return "quiet_hours";
	}
	return undefined;
}

export function makeCompactionController(): CompactionControllerService {
	return {
		selectCut: (input) => selectBalancedCut(input),
		buildCheckpointRequest: (input) => buildCheckpointRequest(input),
	};
}

export const CompactionControllerLive: Layer.Layer<CompactionController> = Layer.succeed(
	CompactionController,
	makeCompactionController(),
);

export type { CompactionAdmission, CompactionMethod, CompactionReason, CompactionRole };
