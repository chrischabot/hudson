import {
	buildTokenEstimateFrame,
	calibrateTokenRatio,
	estimatePastEncryptedReasoningTokens,
	TokenEstimator,
} from "@hudson/inference/providers/token-estimator";
import type {
	InferenceMessage,
	InferenceProviderError,
	InferenceRequest,
} from "@hudson/inference/types";
import {
	COMPACTION_ROLE_BUDGETS,
	type CompactionMethod,
	type CompactionReason,
	type CompactionRole,
} from "@hudson/protocol/harness-models";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import {
	balancedMessagePrefix,
	buildCheckpointRequest,
	buildPinnedBlock,
	buildRestoredBlock,
	buildTailOutputEdits,
	COMPACTION_DEFAULT_CACHE_LIFETIME_MS,
	formatCheckpointEnvelope,
	formatCheckpointTranscript,
	reduceOldestToolResults,
	runCompactionCheckpoint,
	type TailOutputEdit,
	type TailOutputEntry,
	type TailOutputSpillResult,
} from "./compaction.ts";
import { type AgentKind, type CheckpointOverflowError, CompactionError } from "./types.ts";

const COMPACTION_DEADLINE_MS = 120_000;
const DEFAULT_RESERVED_OUTPUT_TOKENS = 20_000;

export interface RideCompactionCallRequest {
	readonly messages: readonly InferenceMessage[];
	readonly instructions: string;
	readonly tools: InferenceRequest["tools"];
	readonly promptCacheKey?: string;
	readonly toolChoice: "auto" | "none";
	readonly maxOutputTokens: number;
	readonly attemptKind: "initial" | "reminder" | "tool_fallback" | "length_retry";
}

export interface RideCompactionCallResponse {
	readonly text: string;
	readonly finished: boolean;
	readonly lengthStopped?: boolean;
	readonly emittedToolCalls?: boolean;
	readonly retryableError?: InferenceProviderError;
	readonly inputTokens?: number | null;
	readonly outputTokens?: number | null;
}

interface ExecuteRideCompactionInput {
	readonly conversationId: string;
	readonly taskId: number | string;
	readonly role: CompactionRole;
	readonly kind?: AgentKind;
	readonly trigger?: CompactionReason;
	readonly forced?: boolean;
	readonly model: string;
	readonly modelWindow: number;
	readonly prefixEpoch: number;
	readonly instructions: string;
	readonly tools: InferenceRequest["tools"];
	readonly promptCacheKey?: string;
	readonly lastRequestAtMs: number;
	readonly lastInputTokens: number | null;
	readonly persistedEstRatio: number | null;
	readonly lastCompactedHeadTokens: number;
	readonly preserveToolChoiceOnCompaction?: boolean;
	readonly reasoningIncluded?: boolean;
	readonly firstKeptEntryId: number;
	readonly tailHint: string;
	readonly ownerInstructions?: string;
	readonly liveMessages: readonly InferenceMessage[];
	readonly droppedEntries: readonly {
		readonly entryId: number;
		readonly message: InferenceMessage;
	}[];
	readonly allLiveEntries: readonly {
		readonly entryId: number;
		readonly message: InferenceMessage;
	}[];
	readonly priorCompactionHead?: InferenceMessage;
	readonly scratchpadText?: string;
	readonly openInteractions?: readonly string[];
	readonly activeHelpers?: readonly string[];
	readonly runningSessions?: readonly { readonly id: number; readonly command: string }[];
	readonly spillOutput: (
		data: Uint8Array,
		entry: TailOutputEntry,
		callId: string,
	) => Effect.Effect<TailOutputSpillResult, CompactionError>;
	readonly invokeModel: (
		req: RideCompactionCallRequest,
	) => Effect.Effect<RideCompactionCallResponse, CompactionError | CheckpointOverflowError>;
	readonly recordFallbackAttemptUsage?: (
		req: RideCompactionCallRequest,
		res: RideCompactionCallResponse,
	) => Effect.Effect<void, CompactionError>;
	readonly requireSummaryCheckpoint?: boolean;
	readonly requireStructuredSections?: boolean;
}

type RideCompactionOutcome =
	| {
			readonly status: "skipped";
			readonly reason: "stuck_head_backoff";
			readonly headTokens: number;
			readonly estRatio: number;
	  }
	| {
			readonly status: "local_cleared";
			readonly edits: readonly TailOutputEdit[];
			readonly headTokens: number;
			readonly estRatio: number;
	  }
	| {
			readonly status: "retry_deferred";
			readonly providerError?: InferenceProviderError;
			readonly lengthStopped: boolean;
			readonly fallbackText: string;
			readonly pinnedBlock: string;
			readonly restoredBlock: string;
			readonly writtenAtIso: string;
			readonly headTokens: number;
			readonly estRatio: number;
	  }
	| {
			readonly status: "compacted";
			readonly method: CompactionMethod | "fallback";
			readonly usedFallback: boolean;
			readonly rawCheckpointText: string;
			readonly envelope: string;
			readonly pinnedBlock: string;
			readonly restoredBlock: string;
			readonly writtenAtIso: string;
			readonly headTokens: number;
			readonly estRatio: number;
	  };

function extractTextFromMessage(message: InferenceMessage): string {
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

function buildRidePinnedBlockFromMessages(
	messages: readonly InferenceMessage[],
	options?: {
		readonly openInteractions?: readonly string[];
		readonly scratchpadText?: string;
		readonly calibration?: number;
	},
): string {
	let assignment = "";
	const corrections: string[] = [];
	let seenAssistant = false;
	for (const msg of messages) {
		if (msg.role === "assistant") {
			seenAssistant = true;
			continue;
		}
		if (msg.role !== "user") continue;
		const text = extractTextFromMessage(msg).trim();
		if (!text || text.startsWith("<hudson_context ")) continue;
		if (!assignment) {
			assignment = text.slice(0, 2_000);
		} else if (seenAssistant) {
			corrections.push(text.slice(0, 600));
		}
	}
	return buildPinnedBlock(
		{
			assignment,
			corrections: corrections.slice(-4),
			interactions: options?.openInteractions ?? [],
			notes: options?.scratchpadText ?? "",
		},
		options?.calibration ?? 1,
	);
}

function buildRideRestoredBlockFromMessages(
	messages: readonly InferenceMessage[],
	options?: {
		readonly sessions?: readonly { readonly id: number; readonly command: string }[];
		readonly helpers?: readonly string[];
	},
): string {
	let plan: { readonly step: string; readonly status: string }[] = [];
	const files: string[] = [];
	const helpers = new Set<string>(options?.helpers ?? []);

	for (const msg of messages) {
		if (msg.role !== "assistant" || typeof msg.content === "string") continue;
		for (const part of msg.content) {
			if (part.type !== "tool_call") continue;
			try {
				const args = JSON.parse(part.argumentsJson) as Record<string, unknown>;
				if (part.name === "update_plan" && Array.isArray(args.plan)) {
					const parsedPlan: { readonly step: string; readonly status: string }[] = [];
					for (const item of args.plan) {
						if (
							item !== null &&
							typeof item === "object" &&
							typeof (item as { step?: unknown }).step === "string" &&
							typeof (item as { status?: unknown }).status === "string"
						) {
							parsedPlan.push({
								step: (item as { step: string }).step,
								status: (item as { status: string }).status,
							});
						}
					}
					if (parsedPlan.length > 0) plan = parsedPlan;
				}
				if (typeof args.path === "string" && args.path.length > 0) {
					files.push(args.path);
				}
				if (part.name === "spawn_agent" && typeof args.name === "string") {
					helpers.add(args.name);
				}
			} catch {}
		}
	}

	return buildRestoredBlock({
		plan,
		sessions: options?.sessions ?? [],
		helpers: [...helpers],
		files: files.slice(-5),
	});
}

function computeEffectiveCompactionSpan(
	role: CompactionRole,
	modelWindow: number,
): {
	readonly triggerTokens: number;
	readonly targetTokens: number;
	readonly effectiveSpan: number;
} {
	const budget = COMPACTION_ROLE_BUDGETS[role];
	const windowTrigger = Math.max(
		budget.tail + 1,
		Math.floor(modelWindow * 0.8) - DEFAULT_RESERVED_OUTPUT_TOKENS,
	);
	const triggerTokens = Math.min(windowTrigger, budget.hard);
	const effectiveSpan =
		triggerTokens < windowTrigger ? triggerTokens + DEFAULT_RESERVED_OUTPUT_TOKENS : modelWindow;
	return {
		triggerTokens,
		targetTokens: Math.min(budget.target, Math.floor(triggerTokens / 2)),
		effectiveSpan,
	};
}

function shouldBackoffStuckHead(input: {
	readonly lastCompactedHeadTokens: number;
	readonly headTokens: number;
	readonly effectiveSpan: number;
	readonly forced?: boolean;
}): boolean {
	if (input.forced) return false;
	if (input.lastCompactedHeadTokens <= 0) return false;
	return input.headTokens < input.lastCompactedHeadTokens + Math.floor(input.effectiveSpan / 10);
}

export function calibrateCompactionEstimate(input: {
	readonly model: string;
	readonly prefixEpoch: number;
	readonly instructions: string;
	readonly tools: InferenceRequest["tools"];
	readonly messages: readonly InferenceMessage[];
	readonly lastInputTokens: number | null;
	readonly persistedEstRatio: number | null;
	readonly reasoningIncluded?: boolean;
}): {
	readonly estimatedTokens: number;
	readonly estRatio: number;
	readonly pastReasoningTokens: number;
} {
	const estimator = new TokenEstimator(input.persistedEstRatio ?? 1);
	const payload = {
		model: input.model,
		instructions: input.instructions,
		...(input.tools && input.tools.length > 0 ? { tools: input.tools } : {}),
		input: input.messages,
	};
	const frame = buildTokenEstimateFrame(input.model, input.prefixEpoch, payload, input.messages);
	const pastReasoningTokens = estimatePastEncryptedReasoningTokens(input.messages, {
		...(input.reasoningIncluded !== undefined
			? { reasoningIncluded: input.reasoningIncluded }
			: {}),
	});

	let estRatio = estimator.ratio;
	if (input.lastInputTokens !== null && input.lastInputTokens > 0 && frame.bytes > 0) {
		estRatio = calibrateTokenRatio(frame.bytes, input.lastInputTokens);
		estimator.recordUsage(frame, input.lastInputTokens, { items: input.messages });
	}
	const result = estimator.estimate(frame, input.messages);
	const estimatedTokens = Math.max(result.estimatedTokens, pastReasoningTokens);
	return {
		estimatedTokens,
		estRatio,
		pastReasoningTokens,
	};
}

function buildDeterministicFallbackSummary(
	droppedMessages: readonly InferenceMessage[],
	calibration = 1,
): string {
	const reduced = reduceOldestToolResults(droppedMessages, 0.35);
	const transcript = formatCheckpointTranscript(reduced).trim();
	const capped =
		transcript.length > 12_000
			? `${transcript.slice(0, 12_000)}\n\n[... truncated for deterministic compaction fallback]`
			: transcript;
	if (capped.length > 0) {
		return `Compacted history fallback (summary model unavailable; preserved key turns):\n\n${capped}`;
	}
	const count = droppedMessages.length;
	return `Compacted ${count} earlier history items (calibration ${calibration.toFixed(2)}).`;
}

export function executeRideCompaction(
	input: ExecuteRideCompactionInput,
): Effect.Effect<RideCompactionOutcome, CompactionError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const { targetTokens, effectiveSpan } = computeEffectiveCompactionSpan(
			input.role,
			input.modelWindow,
		);
		const droppedMsgs = input.droppedEntries.map((entry) => entry.message);
		const headCal = calibrateCompactionEstimate({
			model: input.model,
			prefixEpoch: input.prefixEpoch,
			instructions: input.instructions,
			tools: input.tools,
			messages: droppedMsgs,
			lastInputTokens: null,
			persistedEstRatio: input.persistedEstRatio,
			...(input.reasoningIncluded !== undefined
				? { reasoningIncluded: input.reasoningIncluded }
				: {}),
		});
		const fullCal = calibrateCompactionEstimate({
			model: input.model,
			prefixEpoch: input.prefixEpoch,
			instructions: input.instructions,
			tools: input.tools,
			messages: input.allLiveEntries.map((e) => e.message),
			lastInputTokens: input.lastInputTokens,
			persistedEstRatio: input.persistedEstRatio,
			...(input.reasoningIncluded !== undefined
				? { reasoningIncluded: input.reasoningIncluded }
				: {}),
		});

		if (
			shouldBackoffStuckHead({
				lastCompactedHeadTokens: input.lastCompactedHeadTokens,
				headTokens: headCal.estimatedTokens,
				effectiveSpan,
				...(input.forced !== undefined ? { forced: input.forced } : {}),
			})
		) {
			return {
				status: "skipped" as const,
				reason: "stuck_head_backoff" as const,
				headTokens: headCal.estimatedTokens,
				estRatio: fullCal.estRatio,
			};
		}

		if (!input.requireSummaryCheckpoint) {
			const protectedToolEntryIds = new Set<number>();
			for (let idx = input.allLiveEntries.length - 1; idx >= 0; idx--) {
				const entry = input.allLiveEntries[idx];
				if (entry && entry.message.role === "tool") {
					protectedToolEntryIds.add(entry.entryId);
					if (protectedToolEntryIds.size >= 2) break;
				}
			}
			const tailInput: TailOutputEntry[] = input.droppedEntries
				.filter(
					(entry) =>
						!protectedToolEntryIds.has(entry.entryId) &&
						!(entry.message.role === "tool" && entry.message.name === "tool_search"),
				)
				.map((entry) => ({
					entryId: entry.entryId,
					messages: [entry.message],
				}));
			const edits = yield* buildTailOutputEdits(tailInput, {
				calibration: fullCal.estRatio,
				spillOutput: input.spillOutput,
			});
			if (edits.length > 0) {
				const editMap = new Map(edits.map((edit) => [edit.targetEntryId, edit.messages[0]]));
				const clearedMessages = input.allLiveEntries.map(
					(entry) => editMap.get(entry.entryId) ?? entry.message,
				);
				const afterClear = calibrateCompactionEstimate({
					model: input.model,
					prefixEpoch: input.prefixEpoch,
					instructions: input.instructions,
					tools: input.tools,
					messages: clearedMessages,
					lastInputTokens: null,
					persistedEstRatio: fullCal.estRatio,
				});
				if (afterClear.estimatedTokens <= targetTokens) {
					return {
						status: "local_cleared" as const,
						edits,
						headTokens: afterClear.estimatedTokens,
						estRatio: fullCal.estRatio,
					};
				}
			}
		}

		const pinnedBlock = buildRidePinnedBlockFromMessages(droppedMsgs, {
			...(input.openInteractions !== undefined ? { openInteractions: input.openInteractions } : {}),
			...(input.scratchpadText !== undefined ? { scratchpadText: input.scratchpadText } : {}),
			calibration: fullCal.estRatio,
		});
		const restoredBlock = buildRideRestoredBlockFromMessages(droppedMsgs, {
			...(input.runningSessions !== undefined ? { sessions: input.runningSessions } : {}),
			...(input.activeHelpers !== undefined ? { helpers: input.activeHelpers } : {}),
		});

		const preserveToolChoice = input.preserveToolChoiceOnCompaction !== false;
		const checkpointPrompt = buildCheckpointRequest({
			role: input.role,
			...(input.kind !== undefined ? { kind: input.kind } : {}),
			tailHint: input.tailHint,
			...(input.ownerInstructions !== undefined
				? { ownerInstructions: input.ownerInstructions }
				: {}),
		});

		let lastRetryableError: InferenceProviderError | undefined;
		let lastLengthStopped = false;
		const callRideModel = (
			messages: readonly InferenceMessage[],
			attempt: "initial" | "reminder",
		): Effect.Effect<
			{ readonly text: string; readonly finished: boolean },
			CompactionError | CheckpointOverflowError
		> =>
			Effect.gen(function* () {
				const promptMessages: InferenceMessage[] = [
					...messages,
					{
						role: "user",
						content:
							attempt === "reminder"
								? "Return all requested numbered parts in order."
								: checkpointPrompt,
					},
				];
				const firstReq: RideCompactionCallRequest = {
					messages: promptMessages,
					instructions: input.instructions,
					tools: input.tools,
					...(input.promptCacheKey !== undefined ? { promptCacheKey: input.promptCacheKey } : {}),
					toolChoice: preserveToolChoice ? "auto" : "none",
					maxOutputTokens: Math.min(32_768, COMPACTION_ROLE_BUDGETS[input.role].tail * 2),
					attemptKind: attempt,
				};
				const invokeChecked = (req: RideCompactionCallRequest) =>
					Effect.gen(function* () {
						const res = yield* input.invokeModel(req);
						if (res.retryableError !== undefined) {
							lastRetryableError = res.retryableError;
							return yield* Effect.fail(
								new CompactionError({
									code: "invalid_summary",
									message: res.retryableError.message,
								}),
							);
						}
						return res;
					});
				let currentReq = firstReq;
				let activeRes = yield* invokeChecked(currentReq);
				if (activeRes.emittedToolCalls && preserveToolChoice) {
					if (input.recordFallbackAttemptUsage) {
						yield* input.recordFallbackAttemptUsage(currentReq, activeRes);
					}
					currentReq = {
						...currentReq,
						toolChoice: "none",
						attemptKind: "tool_fallback",
					};
					activeRes = yield* invokeChecked(currentReq);
				}
				if (activeRes.lengthStopped) {
					const bumpedTokens = Math.min(
						65_536,
						Math.max(currentReq.maxOutputTokens * 2, currentReq.maxOutputTokens + 4_096),
					);
					if (bumpedTokens > currentReq.maxOutputTokens) {
						currentReq = {
							...currentReq,
							maxOutputTokens: bumpedTokens,
							attemptKind: "length_retry",
						};
						activeRes = yield* invokeChecked(currentReq);
					}
					if (activeRes.lengthStopped) {
						lastLengthStopped = true;
						return yield* Effect.fail(
							new CompactionError({
								code: "invalid_summary",
								message: "Compaction checkpoint stopped on max_output_tokens",
							}),
						);
					}
				}
				return { text: activeRes.text, finished: activeRes.finished };
			});

		let acceptedUnstructured: string | undefined;
		const checkpointExit = yield* Effect.result(
			runCompactionCheckpoint({
				conversationId: input.conversationId,
				taskId: input.taskId,
				firstKeptEntryId: input.firstKeptEntryId,
				role: input.role,
				...(input.kind !== undefined ? { kind: input.kind } : {}),
				...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
				allowBuiltinFallback: true,
				lastRequestAtMs: input.lastRequestAtMs,
				cacheLifetimeMs: COMPACTION_DEFAULT_CACHE_LIFETIME_MS,
				tailHint: input.tailHint,
				...(input.ownerInstructions !== undefined
					? { ownerInstructions: input.ownerInstructions }
					: {}),
				liveMessages: input.liveMessages,
				rangeMessages: droppedMsgs,
				...(input.priorCompactionHead !== undefined
					? { priorCompactionHead: input.priorCompactionHead }
					: {}),
				pinnedBlock,
				restoredBlock,
				complete: (req) =>
					Effect.gen(function* () {
						const res = yield* callRideModel(
							req.method === "ride" ? balancedMessagePrefix(req.messages) : req.messages,
							req.attempt,
						);
						if (
							!input.requireStructuredSections &&
							res.finished &&
							res.text.trim().length > 0 &&
							acceptedUnstructured === undefined
						) {
							acceptedUnstructured = res.text.trim();
							return {
								text: `1. ${acceptedUnstructured}\n2. -\n3. -\n4. -\n5. -\n6. -\n7. -\n8. -`,
								finished: true,
							};
						}
						return { text: res.text, finished: res.finished };
					}),
			}).pipe(Effect.timeout(Duration.millis(COMPACTION_DEADLINE_MS))),
		);

		const writtenAtIso = new Date(nowMs).toISOString();
		if (checkpointExit._tag === "Success" && checkpointExit.success.status === "completed") {
			const outcome = checkpointExit.success;
			const rawCheckpointText =
				acceptedUnstructured ?? outcome.rawCheckpointText ?? outcome.summary ?? "";
			if (rawCheckpointText.trim().length > 0) {
				const envelope = formatCheckpointEnvelope({
					pinnedBlock,
					checkpointText: rawCheckpointText,
					restoredBlock,
					writtenAtIso,
				});
				return {
					status: "compacted" as const,
					method: outcome.method ?? "ride",
					usedFallback: false,
					rawCheckpointText,
					envelope,
					pinnedBlock,
					restoredBlock,
					writtenAtIso,
					headTokens: headCal.estimatedTokens,
					estRatio: fullCal.estRatio,
				};
			}
		}

		const fallbackText = buildDeterministicFallbackSummary(droppedMsgs, fullCal.estRatio);
		if (lastRetryableError !== undefined || lastLengthStopped) {
			return {
				status: "retry_deferred" as const,
				...(lastRetryableError !== undefined ? { providerError: lastRetryableError } : {}),
				lengthStopped: lastLengthStopped,
				fallbackText,
				pinnedBlock,
				restoredBlock,
				writtenAtIso,
				headTokens: headCal.estimatedTokens,
				estRatio: fullCal.estRatio,
			};
		}

		const envelope = formatCheckpointEnvelope({
			pinnedBlock,
			checkpointText: fallbackText,
			restoredBlock,
			writtenAtIso,
		});
		return {
			status: "compacted" as const,
			method: "fallback" as const,
			usedFallback: true,
			rawCheckpointText: fallbackText,
			envelope,
			pinnedBlock,
			restoredBlock,
			writtenAtIso,
			headTokens: headCal.estimatedTokens,
			estRatio: fullCal.estRatio,
		};
	});
}
