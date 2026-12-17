import {
	boundToolResult,
	type ToolResultRedactor,
	type ToolResultSpillCallback,
	toolRoundLimits,
} from "@hudson/agent/result";
import type {
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
	ToolOutputBlock,
	ToolRegistryError,
	ToolRegistryService,
	ToolReplayClass,
} from "@hudson/agent/types";
import { INLINE_DEFAULT_TOKENS } from "@hudson/agent/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type {
	ConversationId,
	HostId,
	InteractionId,
	ProjectId,
	ThreadId,
} from "@hudson/protocol/ids";
import type {
	BusyBeforeBeginError,
	CommitOutcomeUnknownError,
	FenceSupersededError,
	StoreError,
} from "@hudson/store/errors";
import type { ThreadJournalService, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HookRegistry } from "./hooks.ts";
import { type HookBeforeToolVerdict, RunnerError, type ToolTaskCheckpoint } from "./types.ts";

const INTERNAL_MEMO_VERDICT_KEY = "__hudsonBeforeToolVerdict";
const INTERNAL_MEMO_EFFECT_KEY = "__hudsonEffectKey";
const INTERNAL_MEMO_INTERACTION_RESOLUTION_KEY = "__hudsonInteractionResolution";
const INTERNAL_MEMO_TOOL_PARK_KEY = "__hudsonToolPark";

export interface ToolTaskInput {
	readonly callId: string;
	readonly parentCallId?: string;
	readonly toolName: string;
	readonly toolKind?: "function" | "custom";
	readonly roundSize?: number;
	readonly argumentsJson: string;
	readonly replayClass: ToolReplayClass;
	readonly assistantEntryId: number;
	readonly turnTaskId: number;
}

export interface ToolReattachRecord {
	readonly cmdId: string;
	readonly callId: string;
	readonly hostId: string;
	readonly bootId: string | null;
	readonly state: string;
	readonly exitCode: number | null;
	readonly outBytes: number;
	readonly outSha256: string | null;
}

export type ToolRunOutcome =
	| {
			readonly kind: "completed";
			readonly taskId: number;
			readonly callId: string;
			readonly resultEntryId: number;
			readonly result: ToolExecutionResult;
			readonly interrupted: boolean;
	  }
	| {
			readonly kind: "parked";
			readonly taskId: number;
			readonly callId: string;
			readonly interactionId: InteractionId;
	  };

export interface ParkToolForInteractionInput {
	readonly taskId: number;
	readonly conversationId: ConversationId;
	readonly callId: string;
	readonly interactionId: InteractionId;
	readonly payload: Record<string, unknown>;
	readonly checkpoint: ToolTaskCheckpoint;
	readonly kind?: string;
	readonly audience?: string;
	readonly urgency?: string;
	readonly wait?: boolean;
	readonly defaultValue?: string | null;
	readonly expiresMs?: number | null;
	readonly remindMs?: number | null;
}

export interface AnswerInteractionCasInput {
	readonly id: InteractionId;
	readonly answerId: string;
	readonly resolution: Record<string, unknown>;
	readonly by: string;
	readonly via: string;
	readonly expectedRevision?: number;
	readonly unparkTask?: boolean;
}

export interface AnswerInteractionCasOutcome {
	readonly applied: boolean;
	readonly duplicate: boolean;
	readonly taskResumed: boolean;
	readonly unparkedTaskId: number | null;
	readonly revision: number;
	readonly winningResolution?: Record<string, unknown>;
}

export type KeyedEffectRecoveryOutcome =
	| ToolExecutionResult
	| { readonly status: "settled"; readonly result: ToolExecutionResult }
	| { readonly status: "unsent" }
	| { readonly status: "unknown"; readonly reason?: string }
	| "unsent"
	| "unknown";

export interface ToolRunnerDependencies {
	readonly journal: ThreadJournalService;
	readonly tools: ToolRegistryService;
	readonly hooks: HookRegistry;
	readonly threadId: ThreadId;
	readonly hostId: HostId;
	readonly cwd: string;
	readonly projectId?: ProjectId;
	readonly inlineTokenBudget?: number;
	readonly maxInlineImages?: number;
	readonly redact?: ToolResultRedactor;
	readonly spillOutput?: ToolResultSpillCallback;
	readonly recoverKeyedEffect?: (input: {
		readonly effectKey: string;
		readonly taskId: number;
		readonly callId: string;
		readonly toolName: string;
		readonly args: Record<string, unknown>;
		readonly memo?: Record<string, unknown>;
	}) => Effect.Effect<KeyedEffectRecoveryOutcome | undefined, ToolExecutionError>;
	readonly reattachTool?: (input: {
		readonly taskId: number;
		readonly callId: string;
		readonly toolName: string;
		readonly args: Record<string, unknown>;
		readonly command?: ToolReattachRecord;
		readonly memo?: Record<string, unknown>;
	}) => Effect.Effect<ToolExecutionResult | undefined, ToolExecutionError>;
}

export interface ToolRunnerService {
	readonly executeToolTask: (
		taskId: number,
		options?: { readonly signal?: AbortSignal },
	) => Effect.Effect<ToolRunOutcome, RunnerError>;
	readonly publishPartialOutput: (
		taskId: number,
		output: string,
	) => Effect.Effect<void, RunnerError>;
	readonly parkToolForInteraction: (
		input: ParkToolForInteractionInput,
	) => Effect.Effect<
		{ readonly taskId: number; readonly interactionId: InteractionId },
		RunnerError
	>;
	readonly answerInteractionCas: (
		input: AnswerInteractionCasInput,
	) => Effect.Effect<AnswerInteractionCasOutcome, RunnerError>;
}

type JournalCommitFailure =
	| StoreError
	| BusyBeforeBeginError
	| FenceSupersededError
	| CommitOutcomeUnknownError;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapJournalError(error: JournalCommitFailure): RunnerError {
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

export function isReplaySafeToolClass(replayClass: ToolReplayClass): boolean {
	return replayClass === "read" || replayClass === "idempotent";
}

export function deriveToolEffectKey(
	threadId: string,
	conversationId: number,
	taskId: number,
	callId: string,
	toolName: string,
	args: Record<string, unknown>,
): string {
	const digest = sha256Hex(
		canonicalJson({
			conversationId,
			callId,
			toolName,
			args,
		}),
	);
	return derivedKey(threadId, `tool:${taskId}:${callId}`, digest);
}

export function extractToolResultText(result: ToolExecutionResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function synthesizeInterruptedToolResult(input: {
	readonly callId: string;
	readonly toolName: string;
	readonly replayClass: ToolReplayClass;
	readonly publishedPartialOutput?: string;
	readonly reason?: string;
}): ToolExecutionResult {
	const reason =
		input.reason ??
		`Tool "${input.toolName}" (${input.replayClass}) was interrupted after intent was committed and will not be blindly re-executed.`;
	const nextStep =
		"Inspect external state or durable receipts before deciding whether to retry or compensate.";
	const lines = [reason];
	if (input.publishedPartialOutput !== undefined && input.publishedPartialOutput.length > 0) {
		lines.push(`Partial output before interruption:\n${input.publishedPartialOutput}`);
	}
	lines.push(`Next step: ${nextStep}`);
	const content: readonly ToolOutputBlock[] = [{ type: "text", text: lines.join("\n\n") }];
	return {
		content,
		isError: true,
		structured: {
			interrupted: true,
			code: "interrupted",
			callId: input.callId,
			toolName: input.toolName,
			replayClass: input.replayClass,
			...(input.publishedPartialOutput !== undefined
				? { publishedPartialOutput: input.publishedPartialOutput }
				: {}),
			nextStep,
		},
	};
}

export function synthesizeReattachLostResult(input: {
	readonly callId: string;
	readonly toolName: string;
	readonly cmdId?: string;
	readonly reason?: string;
}): ToolExecutionResult {
	const reason =
		input.reason ??
		`Tool "${input.toolName}" could not verify or reattach to its prior execution after recovery (reattach_lost).`;
	const nextStep =
		"Verify whether the prior command or session is still running before issuing a replacement.";
	return {
		content: [{ type: "text", text: `${reason}\n\nNext step: ${nextStep}` }],
		isError: true,
		structured: {
			interrupted: true,
			code: "reattach_lost",
			callId: input.callId,
			toolName: input.toolName,
			replayClass: "reattachable",
			...(input.cmdId !== undefined ? { cmdId: input.cmdId } : {}),
			nextStep,
		},
	};
}

export function synthesizeKeyedRecoveryUnknownResult(input: {
	readonly callId: string;
	readonly toolName: string;
	readonly effectKey: string;
	readonly publishedPartialOutput?: string;
	readonly reason?: string;
}): ToolExecutionResult {
	const reason =
		input.reason ??
		`Keyed tool "${input.toolName}" (effectKey=${input.effectKey}) was interrupted after intent was committed and its remote outcome is unknown; refusing to mint a duplicate request.`;
	const nextStep = `Reconcile remote state using effectKey "${input.effectKey}" before retrying or compensating.`;
	const lines = [reason];
	if (input.publishedPartialOutput !== undefined && input.publishedPartialOutput.length > 0) {
		lines.push(`Partial output before interruption:\n${input.publishedPartialOutput}`);
	}
	lines.push(`Next step: ${nextStep}`);
	return {
		content: [{ type: "text", text: lines.join("\n\n") }],
		isError: true,
		structured: {
			interrupted: true,
			code: "keyed_recovery_unknown",
			callId: input.callId,
			toolName: input.toolName,
			replayClass: "keyed",
			effectKey: input.effectKey,
			...(input.publishedPartialOutput !== undefined
				? { publishedPartialOutput: input.publishedPartialOutput }
				: {}),
			nextStep,
		},
	};
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function parseToolCheckpoint(raw: string): ToolTaskCheckpoint {
	const parsed = parseJsonObject(raw);
	const callId = typeof parsed.callId === "string" ? parsed.callId : "";
	const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "";
	const finalArgs = isRecord(parsed.finalArgs) ? parsed.finalArgs : {};
	const replayClass = isReplayClass(parsed.replayClass) ? parsed.replayClass : "unrepeatable";
	const intentCommitted = parsed.intentCommitted === true;
	const parentCallId = typeof parsed.parentCallId === "string" ? parsed.parentCallId : undefined;
	const publishedPartialOutput =
		typeof parsed.publishedPartialOutput === "string" ? parsed.publishedPartialOutput : undefined;
	const interactionId =
		typeof parsed.interactionId === "string" ? (parsed.interactionId as InteractionId) : undefined;
	const nestedCallIds = Array.isArray(parsed.nestedCallIds)
		? parsed.nestedCallIds.filter((v): v is string => typeof v === "string")
		: undefined;
	const resultEntryId =
		typeof parsed.resultEntryId === "number" && parsed.resultEntryId > 0
			? parsed.resultEntryId
			: undefined;
	const toolKind =
		parsed.toolKind === "custom" || parsed.toolKind === "function" ? parsed.toolKind : undefined;
	const roundSize =
		typeof parsed.roundSize === "number" &&
		Number.isSafeInteger(parsed.roundSize) &&
		parsed.roundSize >= 1
			? parsed.roundSize
			: undefined;

	return {
		callId,
		toolName,
		...(toolKind !== undefined ? { toolKind } : {}),
		...(roundSize !== undefined ? { roundSize } : {}),
		finalArgs,
		replayClass,
		intentCommitted,
		...(parentCallId !== undefined ? { parentCallId } : {}),
		...(publishedPartialOutput !== undefined ? { publishedPartialOutput } : {}),
		...(interactionId !== undefined ? { interactionId } : {}),
		...(nestedCallIds !== undefined ? { nestedCallIds } : {}),
		...(resultEntryId !== undefined ? { resultEntryId } : {}),
	};
}

function isReplayClass(value: unknown): value is ToolReplayClass {
	return (
		value === "read" ||
		value === "idempotent" ||
		value === "keyed" ||
		value === "reattachable" ||
		value === "unrepeatable"
	);
}

function parseStoredBeforeToolVerdict(value: unknown): HookBeforeToolVerdict | undefined {
	if (!isRecord(value)) return undefined;
	if (value.action === "run") {
		return {
			action: "run",
			...(isRecord(value.memo) ? { memo: value.memo } : {}),
		};
	}
	if (
		value.action === "park" &&
		typeof value.interactionId === "string" &&
		isRecord(value.payload)
	) {
		return {
			action: "park",
			interactionId: value.interactionId as InteractionId,
			payload: value.payload,
			...(isRecord(value.memo) ? { memo: value.memo } : {}),
		};
	}
	if (value.action === "deny" && typeof value.reason === "string") {
		return {
			action: "deny",
			reason: value.reason,
			...(isRecord(value.memo) ? { memo: value.memo } : {}),
		};
	}
	return undefined;
}

function stripInternalMemo(memo: Record<string, unknown>): Record<string, unknown> | undefined {
	const out: Record<string, unknown> = {};
	let count = 0;
	for (const [key, value] of Object.entries(memo)) {
		if (
			key === INTERNAL_MEMO_VERDICT_KEY ||
			key === INTERNAL_MEMO_EFFECT_KEY ||
			key === INTERNAL_MEMO_INTERACTION_RESOLUTION_KEY
		) {
			continue;
		}
		out[key] = value;
		count += 1;
	}
	return count > 0 ? out : undefined;
}

export function isInteractionDeniedResolution(resolution: Record<string, unknown>): boolean {
	if (resolution.kind === "elicitation") return false;
	if (resolution.approved === false || resolution.allowed === false) return true;
	if (resolution.decision === "deny" || resolution.decision === "decline") return true;
	if (
		resolution.action === "deny" ||
		resolution.action === "decline" ||
		resolution.action === "cancel"
	) {
		return true;
	}
	return false;
}

function buildToolResultEntryPayload(input: {
	readonly callId: string;
	readonly toolName: string;
	readonly toolKind?: "function" | "custom";
	readonly replayClass: ToolReplayClass;
	readonly result: ToolExecutionResult;
	readonly interrupted: boolean;
}): { readonly payloadJson: string; readonly searchText: string } {
	const textContent = extractToolResultText(input.result);
	const payload = {
		v: 1,
		kind: "tool_result",
		callId: input.callId,
		toolName: input.toolName,
		...(input.toolKind !== undefined ? { toolKind: input.toolKind } : {}),
		replayClass: input.replayClass,
		isError: input.result.isError === true,
		interrupted: input.interrupted,
		result: input.result,
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: textContent,
	};
}

function toolErrorToResult(
	toolName: string,
	callId: string,
	error: ToolRegistryError | ToolExecutionError,
): { readonly result: ToolExecutionResult; readonly partialOutput?: string } {
	const partialOutput = error._tag === "ToolExecutionError" ? error.partialOutput : undefined;
	const text =
		partialOutput !== undefined && partialOutput.length > 0
			? `${error.message}\n\nPartial output:\n${partialOutput}`
			: error.message;
	return {
		result: {
			content: [{ type: "text", text }],
			isError: true,
			structured: {
				code: error.code,
				toolName,
				callId,
				message: error.message,
				...(partialOutput !== undefined ? { partialOutput } : {}),
			},
		},
		...(partialOutput !== undefined ? { partialOutput } : {}),
	};
}

export function parkToolForInteraction(
	journal: ThreadJournalService,
	input: ParkToolForInteractionInput,
): Effect.Effect<{ readonly taskId: number; readonly interactionId: InteractionId }, RunnerError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const payloadJson = canonicalJson(input.payload);
		const payloadDigest = sha256Hex(payloadJson);
		const questionField =
			typeof input.payload.question === "string"
				? input.payload.question
				: typeof input.payload.title === "string"
					? input.payload.title
					: payloadJson;
		const questionDigest = sha256Hex(questionField);
		const nextCheckpoint: ToolTaskCheckpoint = {
			...input.checkpoint,
			interactionId: input.interactionId,
		};

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): park tool task and create its open interaction row in one atomic ThreadJournal.commitBatch.
		const committed = yield* journal
			.commitBatch(
				[
					{
						_tag: "ParkToolWithInteraction",
						taskId: input.taskId,
						expectedTaskStatus: ["queued", "running", "sleeping"],
						phase: "parked",
						checkpointJson: JSON.stringify(nextCheckpoint),
						updatedMs: nowMs,
						interaction: {
							id: input.interactionId,
							conversationId: input.conversationId,
							kind:
								input.kind ??
								(typeof input.payload.kind === "string" ? input.payload.kind : "approval"),
							audience:
								input.audience ??
								(typeof input.payload.audience === "string" ? input.payload.audience : "owner"),
							toolCallId: input.callId,
							wait: input.wait ?? true,
							urgency:
								input.urgency ??
								(typeof input.payload.urgency === "string" ? input.payload.urgency : "blocking"),
							payloadJson,
							payloadDigest,
							questionDigest,
							defaultValue: input.defaultValue ?? null,
							createdMs: nowMs,
							expiresMs: input.expiresMs ?? null,
							remindMs: input.remindMs ?? null,
						},
					},
				],
				() => ({ taskId: input.taskId, interactionId: input.interactionId }),
			)
			.pipe(Effect.mapError(mapJournalError));

		if (committed._tag === "PartialPrefix") {
			return yield* Effect.fail(
				new RunnerError({
					code: "invalid_phase",
					message: `Failed to park tool task ${input.taskId}: ${committed.reason.message}`,
				}),
			);
		}
		return committed.value;
	});
}

export function answerInteractionCas(
	journal: ThreadJournalService,
	input: AnswerInteractionCasInput,
): Effect.Effect<AnswerInteractionCasOutcome, RunnerError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const resolutionJson = canonicalJson(input.resolution);

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): resolve open interaction via CAS and unpark its tool task atomically with idempotent replay by answerId.
		const committed = yield* journal
			.commitBatch(
				[
					{
						_tag: "AnswerInteractionCas",
						interactionId: input.id,
						answerId: input.answerId,
						...(input.expectedRevision !== undefined
							? { expectedRevision: input.expectedRevision }
							: {}),
						resolutionJson,
						resolvedBy: input.by,
						resolvedVia: input.via,
						resolvedMs: nowMs,
						deliveredMs: nowMs,
						unparkTask: input.unparkTask ?? true,
					},
				],
				(applied) => {
					const outcome = applied.outcomes[0];
					if (outcome && outcome._tag === "AnswerInteractionCas") {
						return outcome;
					}
					return undefined;
				},
			)
			.pipe(Effect.mapError(mapJournalError));

		if (committed._tag === "PartialPrefix") {
			if (committed.reason.code === "interaction_already_resolved") {
				const detail = committed.reason.detail ?? {};
				const winningResolution =
					typeof detail.resolutionJson === "string"
						? parseJsonObject(detail.resolutionJson)
						: undefined;
				const revision = typeof detail.revision === "number" ? detail.revision : 1;
				return {
					applied: false,
					duplicate: false,
					taskResumed: false,
					unparkedTaskId: null,
					revision,
					...(winningResolution !== undefined ? { winningResolution } : {}),
				};
			}
			return yield* Effect.fail(
				new RunnerError({
					code: committed.reason.code === "unknown_interaction" ? "wrong_target" : "stale_target",
					message: committed.reason.message,
				}),
			);
		}

		const outcome = committed.value;
		if (!outcome) {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Missing AnswerInteractionCas outcome for ${input.id}`,
				}),
			);
		}

		return {
			applied: !outcome.duplicate,
			duplicate: outcome.duplicate,
			taskResumed: outcome.unparkedTaskId !== null,
			unparkedTaskId: outcome.unparkedTaskId,
			revision: outcome.revision,
		};
	});
}

export function createToolRunner(deps: ToolRunnerDependencies): ToolRunnerService {
	const { journal, tools, hooks, threadId, hostId, cwd, projectId } = deps;
	const inlineTokenBudget = deps.inlineTokenBudget ?? INLINE_DEFAULT_TOKENS;

	const commitToolResult = (
		task: ThreadTaskRow,
		checkpoint: ToolTaskCheckpoint,
		result: ToolExecutionResult,
		interrupted: boolean,
		finalStatus?: "completed" | "failed" | "aborted",
	): Effect.Effect<ToolRunOutcome, RunnerError> =>
		Effect.gen(function* () {
			const turnTaskId = task.owner_task_id ?? task.id;
			for (let attempt = 0; attempt < 5; attempt++) {
				const nowMs = yield* Clock.currentTimeMillis;
				const latestState = yield* journal
					.read((tx) => {
						const row = tx.getTask(task.id);
						const existingEntry = tx.get<{ readonly id: number; readonly payload_json: string }>(
							"SELECT id, payload_json FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'tool_result' ORDER BY id DESC LIMIT 1",
							task.conversation_id,
							task.id,
						);
						return { row, existingEntry };
					})
					.pipe(Effect.mapError(mapJournalError));

				const currentStatus = latestState.row?.status ?? task.status;
				const abortRequested = latestState.row?.abort_requested === 1;
				const targetStatus: "completed" | "failed" | "aborted" =
					currentStatus === "aborted" || currentStatus === "completed" || currentStatus === "failed"
						? currentStatus
						: abortRequested
							? "aborted"
							: (finalStatus ?? "completed");
				const effectiveInterrupted = interrupted || targetStatus === "aborted" || abortRequested;
				const effectiveResult =
					targetStatus === "aborted" && !interrupted
						? synthesizeInterruptedToolResult({
								callId: checkpoint.callId,
								toolName: checkpoint.toolName,
								replayClass: checkpoint.replayClass,
								...(checkpoint.publishedPartialOutput !== undefined
									? { publishedPartialOutput: checkpoint.publishedPartialOutput }
									: {}),
								reason: `Tool "${checkpoint.toolName}" was stopped before completion.`,
							})
						: result;

				const baseBoundOptions = {
					...toolRoundLimits(inlineTokenBudget, checkpoint.roundSize),
					...(checkpoint.toolName === "read" ? { shape: "head" as const } : {}),
					...(deps.maxInlineImages !== undefined ? { maxInlineImages: deps.maxInlineImages } : {}),
					...(deps.redact !== undefined ? { redact: deps.redact } : {}),
				};
				// invariant(07 §4): never fall back to raw unredacted/unbounded tool output if spill fails; retry bounding without spill so secrets and inline token limits still hold.
				const boundedResult = yield* boundToolResult(effectiveResult, {
					...baseBoundOptions,
					...(latestState.existingEntry === undefined && deps.spillOutput !== undefined
						? { spill: deps.spillOutput }
						: {}),
				}).pipe(
					Effect.catch(() =>
						boundToolResult(effectiveResult, baseBoundOptions).pipe(
							Effect.orElseSucceed(
								(): ToolExecutionResult => ({
									content: [
										{
											type: "text",
											text: `[Tool output for "${checkpoint.toolName}" could not be persisted or bounded safely and was withheld.]`,
										},
									],
									isError: true,
									truncated: true,
								}),
							),
						),
					),
				);

				if (latestState.existingEntry !== undefined) {
					const existingEntryId = latestState.existingEntry.id;
					const existingPayload = parseJsonObject(latestState.existingEntry.payload_json);
					const existingRowResult = parseJsonObject(latestState.row?.result_json);
					const alreadyTerminalAndStamped =
						(currentStatus === "aborted" ||
							currentStatus === "completed" ||
							currentStatus === "failed") &&
						existingRowResult.resultEntryId === existingEntryId;
					if (alreadyTerminalAndStamped) {
						const storedResult = isRecord(existingRowResult.result)
							? (existingRowResult.result as unknown as ToolExecutionResult)
							: isRecord(existingPayload.result)
								? (existingPayload.result as unknown as ToolExecutionResult)
								: boundedResult;
						return {
							kind: "completed" as const,
							taskId: task.id,
							callId: checkpoint.callId,
							resultEntryId: existingEntryId,
							result: storedResult,
							interrupted:
								currentStatus === "aborted" ||
								existingRowResult.interrupted === true ||
								existingPayload.interrupted === true,
						};
					}

					const existingCheckpoint: ToolTaskCheckpoint = {
						...checkpoint,
						resultEntryId: existingEntryId,
					};
					const resultWithEntry = {
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						replayClass: checkpoint.replayClass,
						interrupted: effectiveInterrupted,
						result: boundedResult,
						resultEntryId: existingEntryId,
					};
					const existingCommit = yield* journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: task.id,
									status: targetStatus,
									phase: "finish",
									wakeAtMs: null,
									wakeKey: null,
									...(targetStatus === "aborted" ? { cancelOpenInteractions: true } : {}),
									checkpointJson: JSON.stringify(existingCheckpoint),
									memoJson: null,
									resultJson: JSON.stringify(resultWithEntry),
									updatedMs: nowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (existingCommit._tag === "PartialPrefix") {
						if (existingCommit.reason.code === "stale_task_state") {
							continue;
						}
						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Failed to finalize tool task ${task.id}: ${existingCommit.reason.message}`,
							}),
						);
					}
					return {
						kind: "completed" as const,
						taskId: task.id,
						callId: checkpoint.callId,
						resultEntryId: existingEntryId,
						result: boundedResult,
						interrupted: effectiveInterrupted,
					};
				}

				const { payloadJson, searchText } = buildToolResultEntryPayload({
					callId: checkpoint.callId,
					toolName: checkpoint.toolName,
					...(checkpoint.toolKind !== undefined ? { toolKind: checkpoint.toolKind } : {}),
					replayClass: checkpoint.replayClass,
					result: boundedResult,
					interrupted: effectiveInterrupted,
				});

				const resultPayload = {
					callId: checkpoint.callId,
					toolName: checkpoint.toolName,
					replayClass: checkpoint.replayClass,
					interrupted: effectiveInterrupted,
					result: boundedResult,
				};

				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): commit tool_result entry and complete the hudson.tool task (clearing memo_json) atomically in one transaction.
				const committed = yield* journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								expectedStatus:
									currentStatus === "aborted"
										? ["aborted"]
										: ["queued", "running", "sleeping", "parked"],
								...(targetStatus !== "aborted" ? { expectedAbortRequested: false } : {}),
								status: targetStatus,
								phase: "finish",
								wakeAtMs: null,
								wakeKey: null,
								...(targetStatus === "aborted" ? { cancelOpenInteractions: true } : {}),
								checkpointJson: JSON.stringify(checkpoint),
								memoJson: null,
								resultJson: JSON.stringify(resultPayload),
								updatedMs: nowMs,
							},
							{
								_tag: "AppendEntry",
								conversationId: task.conversation_id,
								kind: "tool_result",
								turnId: turnTaskId,
								byTaskId: task.id,
								createdMs: nowMs,
								payloadJson,
								searchText,
							},
						],
						(applied) => {
							const appendOutcome = applied.outcomes.find((o) => o._tag === "AppendEntry");
							return appendOutcome && appendOutcome._tag === "AppendEntry"
								? appendOutcome.entryId
								: 0;
						},
					)
					.pipe(Effect.mapError(mapJournalError));

				if (committed._tag === "PartialPrefix") {
					if (committed.acceptedCount === 0 && committed.reason.code === "stale_task_state") {
						continue;
					}
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Failed to commit tool_result for task ${task.id}: ${committed.reason.message}`,
						}),
					);
				}

				const resultEntryId = committed.value;
				const resultWithEntry = { ...resultPayload, resultEntryId };
				const checkpointWithEntry: ToolTaskCheckpoint = { ...checkpoint, resultEntryId };
				yield* journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								expectedStatus: [targetStatus],
								status: targetStatus,
								phase: "finish",
								...(targetStatus === "aborted" ? { cancelOpenInteractions: true } : {}),
								checkpointJson: JSON.stringify(checkpointWithEntry),
								resultJson: JSON.stringify(resultWithEntry),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));

				return {
					kind: "completed" as const,
					taskId: task.id,
					callId: checkpoint.callId,
					resultEntryId,
					result: boundedResult,
					interrupted: effectiveInterrupted,
				};
			}

			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to commit tool_result for task ${task.id} after retries`,
				}),
			);
		});

	const publishPartialOutput: ToolRunnerService["publishPartialOutput"] = (taskId, output) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const task = yield* journal
				.read((tx) => tx.getTask(taskId))
				.pipe(Effect.mapError(mapJournalError));
			if (!task) {
				return yield* Effect.fail(
					new RunnerError({ code: "wrong_target", message: `Tool task ${taskId} does not exist` }),
				);
			}
			const checkpoint = parseToolCheckpoint(task.checkpoint_json);
			const nextCheckpoint: ToolTaskCheckpoint = {
				...checkpoint,
				publishedPartialOutput: output,
			};
			const committed = yield* journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: task.id,
							status: task.status,
							phase: task.phase,
							checkpointJson: JSON.stringify(nextCheckpoint),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));

			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					new RunnerError({
						code: "storage_failed",
						message: `Failed to publish partial output for task ${taskId}: ${committed.reason.message}`,
					}),
				);
			}
		});

	const executeToolTask: ToolRunnerService["executeToolTask"] = (taskId, options) =>
		Effect.gen(function* () {
			const initialTask = yield* journal
				.read((tx) => tx.getTask(taskId))
				.pipe(Effect.mapError(mapJournalError));

			if (!initialTask) {
				return yield* Effect.fail(
					new RunnerError({ code: "wrong_target", message: `Tool task ${taskId} not found` }),
				);
			}
			if (initialTask.kind !== "hudson.tool") {
				return yield* Effect.fail(
					new RunnerError({
						code: "invalid_phase",
						message: `Task ${taskId} has kind "${initialTask.kind}", expected "hudson.tool"`,
					}),
				);
			}

			let checkpoint = parseToolCheckpoint(initialTask.checkpoint_json);

			const settleTaskRow = (
				taskRow: ThreadTaskRow,
				taskCheckpoint: ToolTaskCheckpoint = parseToolCheckpoint(taskRow.checkpoint_json),
			): Effect.Effect<ToolRunOutcome, RunnerError> =>
				Effect.gen(function* () {
					if (
						taskRow.status === "completed" ||
						taskRow.status === "failed" ||
						taskRow.status === "aborted"
					) {
						const parsedResult = parseJsonObject(taskRow.result_json);
						const storedEntryId =
							typeof parsedResult.resultEntryId === "number" && parsedResult.resultEntryId > 0
								? parsedResult.resultEntryId
								: taskCheckpoint.resultEntryId;
						const existingEntry = yield* journal
							.read((tx) =>
								storedEntryId !== undefined
									? tx.get<{ readonly id: number; readonly payload_json: string }>(
											"SELECT id, payload_json FROM thread_entries WHERE id = ?",
											storedEntryId,
										)
									: tx.get<{ readonly id: number; readonly payload_json: string }>(
											"SELECT id, payload_json FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'tool_result' ORDER BY id DESC LIMIT 1",
											taskRow.conversation_id,
											taskRow.id,
										),
							)
							.pipe(Effect.mapError(mapJournalError));

						if (existingEntry !== undefined || taskRow.status !== "aborted") {
							const entryPayload = existingEntry
								? parseJsonObject(existingEntry.payload_json)
								: undefined;
							const storedResult = isRecord(parsedResult.result)
								? (parsedResult.result as unknown as ToolExecutionResult)
								: entryPayload && isRecord(entryPayload.result)
									? (entryPayload.result as unknown as ToolExecutionResult)
									: { content: [], isError: taskRow.status !== "completed" };
							return {
								kind: "completed" as const,
								taskId: taskRow.id,
								callId: taskCheckpoint.callId,
								resultEntryId: existingEntry?.id ?? storedEntryId ?? 0,
								result: storedResult,
								interrupted:
									taskRow.status === "aborted" ||
									parsedResult.interrupted === true ||
									entryPayload?.interrupted === true,
							};
						}

						const interruptedResult = synthesizeInterruptedToolResult({
							callId: taskCheckpoint.callId,
							toolName: taskCheckpoint.toolName,
							replayClass: taskCheckpoint.replayClass,
							...(taskCheckpoint.publishedPartialOutput !== undefined
								? { publishedPartialOutput: taskCheckpoint.publishedPartialOutput }
								: {}),
							reason: `Tool "${taskCheckpoint.toolName}" was stopped before completion.`,
						});
						return yield* commitToolResult(
							taskRow,
							taskCheckpoint,
							interruptedResult,
							true,
							"aborted",
						);
					}

					const interruptedResult = synthesizeInterruptedToolResult({
						callId: taskCheckpoint.callId,
						toolName: taskCheckpoint.toolName,
						replayClass: taskCheckpoint.replayClass,
						...(taskCheckpoint.publishedPartialOutput !== undefined
							? { publishedPartialOutput: taskCheckpoint.publishedPartialOutput }
							: {}),
						reason: `Tool "${taskCheckpoint.toolName}" was stopped before completion.`,
					});
					return yield* commitToolResult(
						taskRow,
						taskCheckpoint,
						interruptedResult,
						true,
						"aborted",
					);
				});

			const settleStoppedOrTerminalTask = (
				targetTaskId: number,
			): Effect.Effect<ToolRunOutcome | undefined, RunnerError> =>
				Effect.gen(function* () {
					const latest = yield* journal
						.read((tx) => tx.getTask(targetTaskId))
						.pipe(Effect.mapError(mapJournalError));
					if (!latest) return undefined;
					const latestCp = parseToolCheckpoint(latest.checkpoint_json);
					if (
						latest.status === "completed" ||
						latest.status === "failed" ||
						latest.status === "aborted" ||
						latest.abort_requested === 1
					) {
						return yield* settleTaskRow(latest, latestCp);
					}
					if (latest.status === "parked") {
						const interactionId =
							latestCp.interactionId ?? (latest.wake_key as InteractionId | null);
						if (!interactionId) return undefined;
						const interaction = yield* journal
							.read((tx) => tx.getInteraction(interactionId))
							.pipe(Effect.mapError(mapJournalError));
						if (!interaction || interaction.status === "open") {
							return {
								kind: "parked" as const,
								taskId: latest.id,
								callId: latestCp.callId,
								interactionId,
							};
						}
						if (interaction.status === "cancelled" || interaction.status === "expired") {
							const deniedResult: ToolExecutionResult = {
								content: [
									{
										type: "text",
										text: `Interaction ${interactionId} ${interaction.status}; tool "${latestCp.toolName}" was not executed.`,
									},
								],
								isError: true,
								structured: {
									code: interaction.status,
									interactionId,
									callId: latestCp.callId,
									toolName: latestCp.toolName,
								},
							};
							return yield* commitToolResult(latest, latestCp, deniedResult, true);
						}
					}
					return undefined;
				});

			if (
				initialTask.status === "completed" ||
				initialTask.status === "failed" ||
				initialTask.status === "aborted" ||
				initialTask.abort_requested === 1
			) {
				return yield* settleTaskRow(initialTask, checkpoint);
			}

			const conversationId = initialTask.conversation_id as ConversationId;
			let rawMemo = parseJsonObject(initialTask.memo_json);
			let phase = initialTask.phase;

			if (phase === "parked" || initialTask.status === "parked") {
				const interactionId =
					checkpoint.interactionId ?? (initialTask.wake_key as InteractionId | null);
				if (!interactionId) {
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_phase",
							message: `Parked tool task ${taskId} has no interactionId`,
						}),
					);
				}
				const interaction = yield* journal
					.read((tx) => tx.getInteraction(interactionId))
					.pipe(Effect.mapError(mapJournalError));
				if (!interaction || interaction.status === "open") {
					return {
						kind: "parked" as const,
						taskId: initialTask.id,
						callId: checkpoint.callId,
						interactionId,
					};
				}
				if (interaction.status === "cancelled" || interaction.status === "expired") {
					const deniedResult: ToolExecutionResult = {
						content: [
							{
								type: "text",
								text: `Interaction ${interactionId} ${interaction.status}; tool "${checkpoint.toolName}" was not executed.`,
							},
						],
						isError: true,
						structured: {
							code: interaction.status,
							interactionId,
							callId: checkpoint.callId,
							toolName: checkpoint.toolName,
						},
					};
					return yield* commitToolResult(initialTask, checkpoint, deniedResult, true);
				}

				const resolution = parseJsonObject(interaction.resolution_json);
				if (isInteractionDeniedResolution(resolution)) {
					const reason =
						typeof resolution.reason === "string"
							? resolution.reason
							: "The owner declined, so this did not run.";
					const deniedResult: ToolExecutionResult = {
						content: [{ type: "text", text: reason }],
						isError: true,
						structured: {
							code: "denied",
							interactionId,
							callId: checkpoint.callId,
							toolName: checkpoint.toolName,
							resolution,
						},
					};
					const transformed = yield* hooks.runAfterTool({
						conversationId,
						taskId: initialTask.id,
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						replayClass: checkpoint.replayClass,
						result: deniedResult,
					});
					return yield* commitToolResult(initialTask, checkpoint, transformed, false);
				}

				rawMemo = {
					...rawMemo,
					[INTERNAL_MEMO_INTERACTION_RESOLUTION_KEY]: resolution,
					interactionResolution: resolution,
				};
				const nowMs = yield* Clock.currentTimeMillis;
				const unparkCommit = yield* journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: initialTask.id,
								expectedStatus: ["parked", "running", "queued", "sleeping"],
								expectedAbortRequested: false,
								status: "running",
								phase: "execute",
								wakeAtMs: null,
								wakeKey: null,
								memoJson: JSON.stringify(rawMemo),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				if (unparkCommit._tag === "PartialPrefix") {
					if (unparkCommit.reason.code === "stale_task_state") {
						const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
						if (settled) return settled;
					}
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_phase",
							message: `Failed to unpark tool task ${taskId}: ${unparkCommit.reason.message}`,
						}),
					);
				}
				phase = "execute";
			}

			if (phase === "prepare" || phase === "beforeTool") {
				const priorVerdict = parseStoredBeforeToolVerdict(rawMemo[INTERNAL_MEMO_VERDICT_KEY]);
				const userMemo = stripInternalMemo(rawMemo);

				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): re-enter beforeTool on recovery with durable memo_json so 1 committed verdict governs execution before the tool runs once.
				const hookVerdict = yield* hooks.runBeforeTool({
					conversationId,
					taskId: initialTask.id,
					callId: checkpoint.callId,
					toolName: checkpoint.toolName,
					args: checkpoint.finalArgs,
					replayClass: checkpoint.replayClass,
					...(userMemo !== undefined ? { memo: userMemo } : {}),
				});

				const effectiveVerdict = priorVerdict ?? hookVerdict;
				const nextMemo: Record<string, unknown> = {
					...rawMemo,
					...(hookVerdict.memo !== undefined ? hookVerdict.memo : {}),
					...(effectiveVerdict.memo !== undefined ? effectiveVerdict.memo : {}),
					[INTERNAL_MEMO_VERDICT_KEY]: effectiveVerdict,
				};
				rawMemo = nextMemo;

				const memoPartial =
					typeof nextMemo.publishedPartialOutput === "string"
						? nextMemo.publishedPartialOutput
						: undefined;
				if (memoPartial !== undefined && checkpoint.publishedPartialOutput === undefined) {
					checkpoint = { ...checkpoint, publishedPartialOutput: memoPartial };
				}

				const nowMs = yield* Clock.currentTimeMillis;
				const memoCommit = yield* journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: initialTask.id,
								expectedStatus: ["queued", "running", "sleeping"],
								expectedAbortRequested: false,
								status: "running",
								phase: "beforeTool",
								checkpointJson: JSON.stringify(checkpoint),
								memoJson: JSON.stringify(rawMemo),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));

				if (memoCommit._tag === "PartialPrefix") {
					if (memoCommit.reason.code === "stale_task_state") {
						const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
						if (settled) return settled;
					}
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_phase",
							message: `Failed to persist beforeTool memo for task ${taskId}: ${memoCommit.reason.message}`,
						}),
					);
				}

				yield* hooks.runCrashCut("beforeTool");

				if (effectiveVerdict.action === "park") {
					return yield* parkToolForInteraction(journal, {
						taskId: initialTask.id,
						conversationId,
						callId: checkpoint.callId,
						interactionId: effectiveVerdict.interactionId,
						payload: effectiveVerdict.payload,
						checkpoint,
					}).pipe(
						Effect.map(
							(res): ToolRunOutcome => ({
								kind: "parked" as const,
								taskId: res.taskId,
								callId: checkpoint.callId,
								interactionId: res.interactionId,
							}),
						),
						Effect.catch((err) =>
							Effect.gen(function* () {
								if (err.code === "invalid_phase") {
									const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
									if (settled) return settled;
								}
								return yield* Effect.fail(err);
							}),
						),
					);
				}

				if (effectiveVerdict.action === "deny") {
					const deniedResult: ToolExecutionResult = {
						content: [{ type: "text", text: effectiveVerdict.reason }],
						isError: true,
						structured: {
							code: "denied",
							callId: checkpoint.callId,
							toolName: checkpoint.toolName,
							reason: effectiveVerdict.reason,
						},
					};
					const transformed = yield* hooks.runAfterTool({
						conversationId,
						taskId: initialTask.id,
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						replayClass: checkpoint.replayClass,
						result: deniedResult,
					});
					return yield* commitToolResult(initialTask, checkpoint, transformed, false);
				}

				phase = "execute";
			}

			const isSafe = isReplaySafeToolClass(checkpoint.replayClass);
			const recoveringAfterIntent = checkpoint.intentCommitted === true;

			if (recoveringAfterIntent && checkpoint.replayClass === "unrepeatable") {
				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): never blindly re-execute an unrepeatable tool once intentCommitted is durable; synthesize interrupted result preserving publishedPartialOutput.
				const interruptedResult = synthesizeInterruptedToolResult({
					callId: checkpoint.callId,
					toolName: checkpoint.toolName,
					replayClass: "unrepeatable",
					...(checkpoint.publishedPartialOutput !== undefined
						? { publishedPartialOutput: checkpoint.publishedPartialOutput }
						: {}),
				});
				return yield* commitToolResult(initialTask, checkpoint, interruptedResult, true);
			}

			if (recoveringAfterIntent && checkpoint.replayClass === "reattachable") {
				const commandRow = yield* journal
					.read((tx) =>
						tx.get<{
							readonly cmd_id: string;
							readonly call_id: string;
							readonly host_id: string;
							readonly boot_id: string | null;
							readonly state: string;
							readonly exit_code: number | null;
							readonly out_bytes: number;
							readonly out_sha256: string | null;
						}>(
							"SELECT cmd_id, call_id, host_id, boot_id, state, exit_code, out_bytes, out_sha256 FROM thread_commands WHERE task_id = ? AND call_id = ? ORDER BY started_ms DESC LIMIT 1",
							initialTask.id,
							checkpoint.callId,
						),
					)
					.pipe(Effect.mapError(mapJournalError));

				const reattachRecord: ToolReattachRecord | undefined = commandRow
					? {
							cmdId: commandRow.cmd_id,
							callId: commandRow.call_id,
							hostId: commandRow.host_id,
							bootId: commandRow.boot_id,
							state: commandRow.state,
							exitCode: commandRow.exit_code,
							outBytes: commandRow.out_bytes,
							outSha256: commandRow.out_sha256,
						}
					: undefined;

				const userMemo = stripInternalMemo(rawMemo);
				if (deps.reattachTool) {
					const reattached = yield* deps
						.reattachTool({
							taskId: initialTask.id,
							callId: checkpoint.callId,
							toolName: checkpoint.toolName,
							args: checkpoint.finalArgs,
							...(reattachRecord !== undefined ? { command: reattachRecord } : {}),
							...(userMemo !== undefined ? { memo: userMemo } : {}),
						})
						.pipe(
							Effect.catch((error) =>
								Effect.succeed(
									synthesizeReattachLostResult({
										callId: checkpoint.callId,
										toolName: checkpoint.toolName,
										...(reattachRecord !== undefined ? { cmdId: reattachRecord.cmdId } : {}),
										reason: error.message,
									}),
								),
							),
						);
					if (reattached !== undefined) {
						const isLost =
							isRecord(reattached.structured) && reattached.structured.code === "reattach_lost";
						if (isLost) {
							return yield* commitToolResult(initialTask, checkpoint, reattached, true);
						}
						const transformed = yield* hooks.runAfterTool({
							conversationId,
							taskId: initialTask.id,
							callId: checkpoint.callId,
							toolName: checkpoint.toolName,
							replayClass: checkpoint.replayClass,
							result: reattached,
						});
						return yield* commitToolResult(initialTask, checkpoint, transformed, false);
					}
				}

				if (reattachRecord && reattachRecord.state === "exited") {
					const recovered: ToolExecutionResult = {
						content: [
							{
								type: "text",
								text: `Reattached to completed command ${reattachRecord.cmdId} (exitCode=${String(reattachRecord.exitCode ?? 0)}, outBytes=${reattachRecord.outBytes}).`,
							},
						],
						isError: (reattachRecord.exitCode ?? 0) !== 0,
						structured: {
							reattached: true,
							cmdId: reattachRecord.cmdId,
							exitCode: reattachRecord.exitCode,
							outBytes: reattachRecord.outBytes,
							outSha256: reattachRecord.outSha256,
						},
					};
					const transformed = yield* hooks.runAfterTool({
						conversationId,
						taskId: initialTask.id,
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						replayClass: checkpoint.replayClass,
						result: recovered,
					});
					return yield* commitToolResult(initialTask, checkpoint, transformed, false);
				}

				const lostResult = synthesizeReattachLostResult({
					callId: checkpoint.callId,
					toolName: checkpoint.toolName,
					...(reattachRecord !== undefined ? { cmdId: reattachRecord.cmdId } : {}),
				});
				return yield* commitToolResult(initialTask, checkpoint, lostResult, true);
			}

			const effectKey: string =
				typeof rawMemo[INTERNAL_MEMO_EFFECT_KEY] === "string"
					? rawMemo[INTERNAL_MEMO_EFFECT_KEY]
					: deriveToolEffectKey(
							threadId,
							initialTask.conversation_id,
							initialTask.id,
							checkpoint.callId,
							checkpoint.toolName,
							checkpoint.finalArgs,
						);

			if (typeof rawMemo[INTERNAL_MEMO_EFFECT_KEY] !== "string") {
				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): derive and persist one cause-derived effect key before execution so recovery never mints a replacement key for an uncertain keyed effect.
				rawMemo = { ...rawMemo, [INTERNAL_MEMO_EFFECT_KEY]: effectKey, effectKey };
			}

			if (!checkpoint.intentCommitted) {
				checkpoint = {
					...checkpoint,
					intentCommitted: true,
				};
				const nowMs = yield* Clock.currentTimeMillis;
				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): commit intentCommitted=true (and any publishedPartialOutput) to thread_tasks BEFORE invoking execute().
				const intentCommit = yield* journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: initialTask.id,
								expectedStatus: ["queued", "running", "sleeping"],
								expectedAbortRequested: false,
								status: "running",
								phase: "execute",
								checkpointJson: JSON.stringify(checkpoint),
								memoJson: JSON.stringify(rawMemo),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));

				if (intentCommit._tag === "PartialPrefix") {
					if (intentCommit.reason.code === "stale_task_state") {
						const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
						if (settled) return settled;
					}
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_phase",
							message: `Failed to commit execute intent for task ${taskId}: ${intentCommit.reason.message}`,
						}),
					);
				}
			}

			let rawResult: ToolExecutionResult | undefined;
			let keyedAllowReinvoke = false;
			if (recoveringAfterIntent && checkpoint.replayClass === "keyed") {
				if (!deps.recoverKeyedEffect) {
					// invariant(02-keyed-effect-recovery): never blindly mint a new keyed request after crash without confirmed unsent status from a recovery probe.
					const unknownResult = synthesizeKeyedRecoveryUnknownResult({
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						effectKey,
						...(checkpoint.publishedPartialOutput !== undefined
							? { publishedPartialOutput: checkpoint.publishedPartialOutput }
							: {}),
					});
					return yield* commitToolResult(initialTask, checkpoint, unknownResult, true);
				}

				const userMemo = stripInternalMemo(rawMemo);
				const probeOutcome = yield* deps
					.recoverKeyedEffect({
						effectKey,
						taskId: initialTask.id,
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						args: checkpoint.finalArgs,
						...(userMemo !== undefined ? { memo: userMemo } : {}),
					})
					.pipe(
						Effect.map((outcome) => ({ ok: true as const, outcome })),
						Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
					);

				if (!probeOutcome.ok) {
					const unknownResult = synthesizeKeyedRecoveryUnknownResult({
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						effectKey,
						...(checkpoint.publishedPartialOutput !== undefined
							? { publishedPartialOutput: checkpoint.publishedPartialOutput }
							: {}),
						reason: `Keyed recovery probe failed for "${checkpoint.toolName}" (effectKey=${effectKey}): ${probeOutcome.error.message}`,
					});
					return yield* commitToolResult(initialTask, checkpoint, unknownResult, true);
				}

				const recovered: unknown = probeOutcome.outcome;
				if (recovered === "unsent" || (isRecord(recovered) && recovered.status === "unsent")) {
					keyedAllowReinvoke = true;
				} else if (
					isRecord(recovered) &&
					recovered.status === "settled" &&
					isRecord(recovered.result) &&
					Array.isArray(recovered.result.content)
				) {
					rawResult = recovered.result as unknown as ToolExecutionResult;
				} else if (isRecord(recovered) && Array.isArray(recovered.content)) {
					rawResult = recovered as unknown as ToolExecutionResult;
				} else {
					const reason =
						isRecord(recovered) && typeof recovered.reason === "string"
							? recovered.reason
							: undefined;
					const unknownResult = synthesizeKeyedRecoveryUnknownResult({
						callId: checkpoint.callId,
						toolName: checkpoint.toolName,
						effectKey,
						...(checkpoint.publishedPartialOutput !== undefined
							? { publishedPartialOutput: checkpoint.publishedPartialOutput }
							: {}),
						...(reason !== undefined ? { reason } : {}),
					});
					return yield* commitToolResult(initialTask, checkpoint, unknownResult, true);
				}
			}

			let executeCrashCutFired = false;
			if (rawResult === undefined) {
				let accumulatedPartial = checkpoint.publishedPartialOutput ?? "";
				const execPublishPartial = (chunk: string): Effect.Effect<void> =>
					Effect.gen(function* () {
						if (chunk.length === 0) return;
						accumulatedPartial =
							accumulatedPartial.length > 0 ? `${accumulatedPartial}${chunk}` : chunk;
						checkpoint = {
							...checkpoint,
							publishedPartialOutput: accumulatedPartial,
						};
						yield* publishPartialOutput(initialTask.id, accumulatedPartial).pipe(Effect.ignore);
						if (!isSafe && !executeCrashCutFired) {
							executeCrashCutFired = true;
							// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): fire unsafeExecute crash cut mid-tool right after partial output is durable and before tools.invoke returns.
							yield* hooks.runCrashCut("unsafeExecute");
						}
					});

				const parkedFor = rawMemo[INTERNAL_MEMO_TOOL_PARK_KEY];
				const resolution = rawMemo[INTERNAL_MEMO_INTERACTION_RESOLUTION_KEY];
				const resumed =
					isRecord(parkedFor) &&
					checkpoint.interactionId !== undefined &&
					parkedFor.interactionId === checkpoint.interactionId &&
					isRecord(resolution)
						? {
								interactionId: checkpoint.interactionId,
								resolution,
								payload: isRecord(parkedFor.payload) ? parkedFor.payload : {},
							}
						: undefined;
				const execCtx: ToolExecutionContext = {
					threadId,
					conversationId,
					taskId: initialTask.id,
					callId: checkpoint.callId,
					...(checkpoint.parentCallId !== undefined
						? { parentCallId: checkpoint.parentCallId }
						: {}),
					hostId,
					...(projectId !== undefined ? { projectId } : {}),
					cwd,
					inlineTokenBudget: toolRoundLimits(inlineTokenBudget, checkpoint.roundSize).inlineLimit,
					effectKey,
					isRecovery: recoveringAfterIntent || keyedAllowReinvoke,
					publishPartialOutput: execPublishPartial,
					...(options?.signal !== undefined ? { signal: options.signal } : {}),
					...(resumed !== undefined ? { resumed } : {}),
				};

				const preInvokeTask = yield* journal
					.read((tx) => tx.getTask(initialTask.id))
					.pipe(Effect.mapError(mapJournalError));
				if (
					preInvokeTask &&
					(preInvokeTask.abort_requested === 1 ||
						preInvokeTask.status === "aborted" ||
						preInvokeTask.status === "completed" ||
						preInvokeTask.status === "failed")
				) {
					return yield* settleTaskRow(preInvokeTask, checkpoint);
				}

				const invoked = yield* tools
					.invoke(checkpoint.toolName, checkpoint.finalArgs, execCtx)
					.pipe(
						Effect.map((result) => ({
							result,
							partialOutput: undefined as string | undefined,
						})),
						Effect.catch((error) =>
							Effect.succeed(toolErrorToResult(checkpoint.toolName, checkpoint.callId, error)),
						),
					);
				rawResult = invoked.result;

				const park = invoked.result.park;
				if (park !== undefined) {
					const roundKey = derivedKey(
						threadId,
						`tool:${initialTask.id}:${checkpoint.callId}`,
						sha256Hex(`${effectKey}\0${park.interactionId}`),
					);
					rawMemo = {
						...rawMemo,
						[INTERNAL_MEMO_EFFECT_KEY]: roundKey,
						effectKey: roundKey,
						[INTERNAL_MEMO_TOOL_PARK_KEY]: {
							interactionId: park.interactionId,
							payload: park.payload,
						},
					};
					checkpoint = { ...checkpoint, intentCommitted: false };
					const parkNowMs = yield* Clock.currentTimeMillis;
					const parkPrepCommit = yield* journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: initialTask.id,
									expectedStatus: ["queued", "running", "sleeping"],
									expectedAbortRequested: false,
									status: "running",
									phase: "execute",
									memoJson: JSON.stringify(rawMemo),
									updatedMs: parkNowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (parkPrepCommit._tag === "PartialPrefix") {
						if (parkPrepCommit.reason.code === "stale_task_state") {
							const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
							if (settled) return settled;
						}
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_phase",
								message: `Failed to prepare park for task ${taskId}: ${parkPrepCommit.reason.message}`,
							}),
						);
					}
					// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): a call that needs the owner after it started parks with intentCommitted reset and a fresh effect key per owner round, so the answer re-invokes it with the resolution instead of replaying the parked receipt.
					return yield* parkToolForInteraction(journal, {
						taskId: initialTask.id,
						conversationId,
						callId: checkpoint.callId,
						interactionId: park.interactionId,
						payload: park.payload,
						checkpoint,
					}).pipe(
						Effect.map(
							(res): ToolRunOutcome => ({
								kind: "parked" as const,
								taskId: res.taskId,
								callId: checkpoint.callId,
								interactionId: res.interactionId,
							}),
						),
						Effect.catch((err) =>
							Effect.gen(function* () {
								if (err.code === "invalid_phase") {
									const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
									if (settled) return settled;
								}
								return yield* Effect.fail(err);
							}),
						),
					);
				}

				const refreshedTask = yield* journal
					.read((tx) => tx.getTask(initialTask.id))
					.pipe(Effect.mapError(mapJournalError));
				if (refreshedTask) {
					const refreshedCheckpoint = parseToolCheckpoint(refreshedTask.checkpoint_json);
					if (refreshedCheckpoint.publishedPartialOutput !== undefined) {
						checkpoint = {
							...checkpoint,
							publishedPartialOutput: refreshedCheckpoint.publishedPartialOutput,
						};
					}
				}

				const derivedPartial =
					checkpoint.publishedPartialOutput ??
					invoked.partialOutput ??
					(() => {
						const text = extractToolResultText(invoked.result);
						return text.length > 0 ? text : undefined;
					})();

				if (
					!isSafe &&
					derivedPartial !== undefined &&
					derivedPartial !== checkpoint.publishedPartialOutput
				) {
					checkpoint = {
						...checkpoint,
						publishedPartialOutput: derivedPartial,
					};
					const partialNowMs = yield* Clock.currentTimeMillis;
					const partialCommit = yield* journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: initialTask.id,
									expectedStatus: ["queued", "running", "sleeping"],
									expectedAbortRequested: false,
									status: "running",
									phase: "execute",
									checkpointJson: JSON.stringify(checkpoint),
									updatedMs: partialNowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (
						partialCommit._tag === "PartialPrefix" &&
						partialCommit.reason.code === "stale_task_state"
					) {
						const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
						if (settled) return settled;
					}
				}
			}

			if (!executeCrashCutFired) {
				yield* hooks.runCrashCut(isSafe ? "safeExecute" : "unsafeExecute");
			}

			const afterToolNowMs = yield* Clock.currentTimeMillis;
			const afterToolCommit = yield* journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: initialTask.id,
							expectedStatus: ["queued", "running", "sleeping"],
							expectedAbortRequested: false,
							status: "running",
							phase: "afterTool",
							checkpointJson: JSON.stringify(checkpoint),
							updatedMs: afterToolNowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			if (afterToolCommit._tag === "PartialPrefix") {
				if (afterToolCommit.reason.code === "stale_task_state") {
					const settled = yield* settleStoppedOrTerminalTask(initialTask.id);
					if (settled) return settled;
				}
				return yield* Effect.fail(
					new RunnerError({
						code: "invalid_phase",
						message: `Failed to transition to afterTool for task ${taskId}: ${afterToolCommit.reason.message}`,
					}),
				);
			}

			const finalResult = yield* hooks.runAfterTool({
				conversationId,
				taskId: initialTask.id,
				callId: checkpoint.callId,
				toolName: checkpoint.toolName,
				replayClass: checkpoint.replayClass,
				result: rawResult,
			});

			yield* hooks.runCrashCut(isSafe ? "afterSafeTool" : "afterUnsafeTool");

			return yield* commitToolResult(initialTask, checkpoint, finalResult, false);
		});

	return {
		executeToolTask,
		publishPartialOutput,
		parkToolForInteraction: (input) => parkToolForInteraction(journal, input),
		answerInteractionCas: (input) => answerInteractionCas(journal, input),
	};
}
