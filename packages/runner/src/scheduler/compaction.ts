import {
	buildCheckpointRequest,
	COMPACTION_ROLE_BUDGETS,
	type CutEntryInput,
	estimateCalibratedTokens,
	evaluateCompactionAdmission,
	formatCheckpointEnvelope,
	formatCheckpointTranscript,
	makeCompactionController,
	resolveCompactionRole,
} from "@hudson/agent/compaction";
import { layoutResponsesPayload } from "@hudson/agent/layout";
import { composePromptWithLeading } from "@hudson/agent/prompts";
import type {
	InferenceMessage,
	InferenceProviderError,
	InferenceRequest,
} from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { PromptSourceMask } from "@hudson/protocol/executive";
import {
	COMPRESSED_WORKING_WINDOW,
	findModelDescriptor,
	UNCOMPRESSED_WORKING_WINDOW,
} from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import type { JournalOp, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { RunnerError, type TurnRequestCheckpoint } from "../types.ts";
import { commitFinishTurn, deferProviderRetry, verifyRequestAuthority } from "./journal-ops.ts";
import { estimateInferenceMessageTokens } from "./messages.ts";
import { mapJournalError, parseJsonObject, resolveAgentKindFromMeta } from "./parsing.ts";
import type { PromptHistoryState } from "./prompt-history.ts";
import type {
	HardCheckpoint,
	PrefixTool,
	PromptProvenance,
	TurnRunMemo,
	TurnSchedulerContext,
	TurnTaskInput,
} from "./types.ts";

export function composeTurnPromptAndCompact(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly checkpoint: TurnRequestCheckpoint;
		readonly turnInput: TurnTaskInput;
		readonly memo: TurnRunMemo;
		readonly effectiveAttempt: number;
		readonly codemodeEnabled: boolean;
		readonly exposedTools: readonly (typeof PrefixTool.Type)[];
		readonly loadedTools: readonly (typeof PrefixTool.Type)[];
		readonly mountDigest: string;
		readonly privacy: typeof PromptSourceMask.Type | undefined;
		readonly forgetWatermark: number;
		readonly contextState: PromptHistoryState;
		readonly promptProvenance: PromptProvenance | undefined;
		readonly rawMessageEntries: readonly {
			readonly entryId: number;
			readonly message: InferenceMessage;
		}[];
	},
): Effect.Effect<
	| { readonly kind: "break" }
	| {
			readonly kind: "ready";
			readonly finalRequest: InferenceRequest;
			readonly ops: boolean;
	  },
	RunnerError
> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const {
			conversationId,
			task,
			checkpoint,
			turnInput,
			memo,
			effectiveAttempt,
			codemodeEnabled,
			exposedTools,
			mountDigest,
			privacy,
			forgetWatermark,
			contextState,
			promptProvenance,
			rawMessageEntries,
		} = input;

		let prefixEpoch = contextState.nextEpoch;
		const environment = deps.renderEnvironment
			? { rev: 1, text: deps.renderEnvironment(yield* Clock.currentTimeMillis) }
			: deps.promptContext?.environment;
		const freshPrefix = {
			prefix_epoch: prefixEpoch,
			host_id: contextState.meta.host_id,
			tools: exposedTools,
			...(environment ? { environment } : {}),
			...(deps.promptContext?.memory ? { memory: deps.promptContext.memory } : {}),
			...(deps.promptMemory ? { memoryMap: deps.promptMemory.text } : {}),
		};
		const priorPrefix = contextState.prefix;
		const prefix =
			priorPrefix?.prefix_epoch === prefixEpoch && priorPrefix.host_id === freshPrefix.host_id
				? priorPrefix
				: freshPrefix;
		let newCut = false;
		const deltas: InferenceMessage[] = [];
		if (prefix !== freshPrefix) {
			for (const key of ["environment", "memory", "memoryMap", "tools"] as const) {
				if (canonicalJson(prefix[key] ?? null) !== canonicalJson(freshPrefix[key] ?? null)) {
					deltas.push({
						role: key === "memory" ? "user" : "developer",
						content: JSON.stringify({
							contextUpdate: key,
							current: freshPrefix[key] ?? null,
						}),
					});
				}
			}
		}
		const {
			environment: _environment,
			memory: _memory,
			...otherContext
		} = deps.promptContext ?? {};
		const agentKind = resolveAgentKindFromMeta(contextState.meta.kind, deps.agentKind);
		const modelDescriptor = findModelDescriptor(checkpoint.model);
		const modelWindow = deps.contextWindow ?? modelDescriptor?.contextWindow ?? 200_000;
		const zstdConfirmed =
			deps.zstdConfirmed ?? modelDescriptor?.capabilities.zstdConfirmed ?? false;

		let resolvedInstructions: string | undefined = turnInput.instructions ?? deps.instructions;
		const leadingMessages: InferenceMessage[] = [];
		if (contextState.rendered) {
			resolvedInstructions = contextState.rendered.instructions;
			for (const content of contextState.rendered.leading)
				leadingMessages.push({ role: "user", content });
		} else if (resolvedInstructions === undefined) {
			const composed = composePromptWithLeading({
				release: deps.release ?? "1.0.0",
				epoch: prefixEpoch,
				effort: checkpoint.thinkingLevel,
				model: {
					id: checkpoint.model,
					family:
						findModelDescriptor(checkpoint.model)?.family ??
						(checkpoint.model.startsWith("gpt-5") ? "gpt-5" : "gpt-4"),
					contextWindow: modelWindow,
				},
				kind: agentKind,
				mount: prefix.tools.map((tool) => tool.name),
				...(deps.promptRole !== undefined ? { role: deps.promptRole } : {}),
				...(deps.promptCapabilities !== undefined ? { view: deps.promptCapabilities } : {}),
				...(deps.promptSkills !== undefined ? { skills: deps.promptSkills } : {}),
				...(prefix.memoryMap !== undefined ? { memory: { text: prefix.memoryMap } } : {}),
				context: {
					...otherContext,
					...(prefix.environment ? { environment: prefix.environment } : {}),
					...(prefix.memory ? { memory: prefix.memory } : {}),
				},
				...(codemodeEnabled && deps.promptCodeMode !== undefined
					? { codeSection: deps.promptCodeMode }
					: {}),
				...(deps.enabledOverlays !== undefined ? { enabledOverlays: deps.enabledOverlays } : {}),
			});
			resolvedInstructions = composed.pin.sections.map((section) => section.text).join("\n\n");
			for (const frag of composed.leading) {
				leadingMessages.push({
					role: "user",
					content: `<hudson_context kind="${frag.kind}" rev="${frag.rev}">\n${frag.text}\n</hudson_context>`,
				});
			}
		}

		const ops = agentKind === "ops";
		const mission = agentKind === "mission";
		const compactionRole = ops
			? "ops"
			: mission
				? "mission"
				: contextState.meta.role === "leaf" || contextState.meta.role === "reviewer"
					? "errand"
					: resolveCompactionRole(agentKind === "helper" ? { role: "staff" } : { kind: agentKind });
		const savedCheckpoint = contextState.checkpoint;
		let hardCheckpoint = contextState.visibleCheckpoint;
		let liveEntries = rawMessageEntries;
		const checkpointMessage = (saved: typeof HardCheckpoint.Type): InferenceMessage => ({
			role: "developer",
			content: saved.envelope,
		});
		const previousHead = hardCheckpoint && checkpointMessage(hardCheckpoint);
		const requestTools = [...prefix.tools, ...input.loadedTools];
		const rawEstimatedTokens =
			estimateCalibratedTokens(resolvedInstructions ?? "") +
			(requestTools.length > 0 ? estimateCalibratedTokens(JSON.stringify(requestTools)) : 0) +
			[
				...leadingMessages,
				...deltas,
				...(previousHead ? [previousHead] : []),
				...liveEntries.map((entry) => entry.message),
			].reduce((sum, msg) => sum + estimateInferenceMessageTokens(msg), 0);
		const estimatedLiveTokens = rawEstimatedTokens;
		const windowScale =
			modelWindow > COMPRESSED_WORKING_WINDOW
				? Math.min(modelWindow / UNCOMPRESSED_WORKING_WINDOW, 4)
				: 1;
		const admission = evaluateCompactionAdmission(
			compactionRole,
			Math.ceil(estimatedLiveTokens / windowScale),
			zstdConfirmed,
		);
		const forceOverflowCompaction = checkpoint.overflow === true;
		if (
			(turnInput.compact !== undefined ||
				forceOverflowCompaction ||
				admission === "hard" ||
				(admission === "soft" && memo.turnsExecuted === 0)) &&
			liveEntries.length > 1
		) {
			const cutInputs: CutEntryInput[] = liveEntries
				.filter((entry) => entry.entryId > 0)
				.map((entry) => ({
					...entry,
					estimatedTokens: estimateInferenceMessageTokens(entry.message),
				}));
			const overflowKeepRecent =
				checkpoint.attempt >= 2 ? 0 : Math.floor(COMPACTION_ROLE_BUDGETS[compactionRole].tail / 2);
			const cut = yield* (deps.compactionController ?? makeCompactionController())
				.selectCut({
					role: compactionRole,
					messages: cutInputs,
					zstdConfirmed,
					modelWindow,
					...(turnInput.compact === "refresh"
						? { keepRecentTokens: 0 }
						: forceOverflowCompaction
							? { keepRecentTokens: overflowKeepRecent }
							: {}),
				})
				.pipe(
					Effect.mapError(
						(error) => new RunnerError({ code: "storage_failed", message: error.message }),
					),
				);
			yield* verifyRequestAuthority(deps, exposedTools, privacy, forgetWatermark);
			if (deps.admitModelTurn && !(yield* deps.admitModelTurn())) {
				yield* deferProviderRetry(ctx, {
					conversationId,
					taskId: task.id,
					effectiveAttempt,
					error: "mission_hold",
				});
				return { kind: "break" as const };
			}
			const lastDropped = cut && cutInputs[cut.firstKeptIndex - 1];
			if (cut && lastDropped) {
				const dropped = [...(previousHead ? [previousHead] : []), ...cut.droppedMessages];
				let lengthStopped = false;
				const summaryResult = yield* Effect.result<
					string,
					RunnerError | InferenceProviderError,
					never
				>(
					deps.compactMessages
						? deps.compactMessages({
								messages: dropped,
								cutCount: cut.firstKeptIndex,
								summaryTranscript: [
									hardCheckpoint?.checkpoint_text,
									formatCheckpointTranscript(cut.droppedMessages),
								]
									.filter(Boolean)
									.join("\n\n"),
							})
						: deps.provider
								.complete({
									requestId: `${deps.threadId}:${conversationId}:checkpoint:${lastDropped.entryId}`,
									sessionId: `${deps.threadId}:${conversationId}`,
									model: checkpoint.model,
									provider: deps.provider.provider,
									purpose: "compaction",
									toolChoice: "none",
									instructions: buildCheckpointRequest({
										role: compactionRole,
										tailHint: cut.tailHint,
									}),
									messages: dropped,
									maxOutputTokens: Math.min(
										32768,
										COMPACTION_ROLE_BUDGETS[compactionRole].tail *
											2 ** Math.max(0, effectiveAttempt - 1),
									),
								})
								.pipe(
									Effect.map((response) => {
										lengthStopped = response.stopReason === "length";
										return response.stopReason === "stop" ? response.text : "";
									}),
								),
				);
				if (summaryResult._tag === "Failure" || !summaryResult.success.trim()) {
					if (
						summaryResult._tag === "Failure" &&
						(yield* deferProviderRetry(ctx, {
							conversationId,
							taskId: task.id,
							effectiveAttempt,
							error: summaryResult.failure,
							compaction: true,
						}))
					)
						return { kind: "break" as const };
					if (
						lengthStopped &&
						(yield* deferProviderRetry(ctx, {
							conversationId,
							taskId: task.id,
							effectiveAttempt,
							error: "checkpoint_length",
						}))
					)
						return { kind: "break" as const };
					yield* commitFinishTurn(
						deps,
						task.id,
						memo,
						"model_error",
						summaryResult._tag === "Failure"
							? summaryResult.failure.message
							: "Incomplete hard compaction checkpoint",
					);
					return { kind: "break" as const };
				}
				const summary = summaryResult.success;
				const now = yield* Clock.currentTimeMillis;
				const writtenAtIso = new Date(now).toISOString();
				prefixEpoch = (contextState.ctxRow?.prefix_epoch ?? 1) + 1;
				hardCheckpoint = {
					cut_entry_id: lastDropped.entryId,
					checkpoint_text: summary,
					written_at_iso: writtenAtIso,
					envelope: formatCheckpointEnvelope({
						pinnedBlock: "",
						checkpointText: summary,
						restoredBlock: "",
						writtenAtIso,
					}),
					memory_map_revision:
						deps.promptContext?.memory?.rev ??
						(deps.promptMemory ? sha256Hex(deps.promptMemory.text) : null),
					prefix_epoch: prefixEpoch,
				};
				if (!savedCheckpoint || hardCheckpoint.cut_entry_id >= savedCheckpoint.cut_entry_id) {
					newCut = true;
				}
				liveEntries = liveEntries.slice(cut.firstKeptIndex);
			}
		}
		if (!contextState.rendered || newCut) {
			const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
			const epochOp: JournalOp = {
				_tag: "SavePromptEpoch",
				conversationId,
				previousEpoch: contextState.ctxRow?.prefix_epoch ?? 1,
				prefixEpoch,
				environmentBytes: encoded(prefix.environment ?? null),
				toolsBytes: encoded(prefix.tools),
				prefixBytes: encoded({
					prefix: { ...prefix, prefix_epoch: prefixEpoch },
					instructions: resolvedInstructions,
					leading: leadingMessages.map((message) => message.content),
					...(hardCheckpoint && promptProvenance
						? { checkpointSources: promptProvenance.spans }
						: {}),
				}),
				mountDigest,
				audienceDigest: contextState.audienceDigest,
				forgetWatermark,
				memoryRevision: deps.promptContext?.memory?.rev ?? 0,
				writtenAtIso:
					hardCheckpoint?.written_at_iso ?? new Date(yield* Clock.currentTimeMillis).toISOString(),
				...(hardCheckpoint
					? {
							checkpoint: {
								cutEntryId: hardCheckpoint.cut_entry_id,
								text: hardCheckpoint.checkpoint_text,
								newCut,
							},
						}
					: {}),
			};
			const committed = yield* deps.journal
				.commitBatch([epochOp], () => undefined)
				.pipe(Effect.mapError(mapJournalError));
			if (committed._tag === "PartialPrefix")
				return yield* Effect.fail(
					new RunnerError({ code: "storage_failed", message: committed.reason.message }),
				);
		}
		if (turnInput.compact !== undefined) {
			yield* commitFinishTurn(
				deps,
				task.id,
				memo,
				"done",
				newCut ? `compacted:${turnInput.compact}` : "nothing_to_compact",
			);
			return { kind: "break" as const };
		}
		let statusMeterMessage: InferenceMessage | undefined;
		if (memo.turnsExecuted > 0) {
			const effectiveMaxTurns = turnInput.maxTurns ?? ctx.defaultMaxTurns;
			const currentTurn = memo.turnsExecuted + 1;
			const shouldEmitStatusMeter =
				currentTurn >= effectiveMaxTurns ||
				effectiveMaxTurns - currentTurn <= 2 ||
				estimatedLiveTokens >= Math.floor(modelWindow * 0.6) ||
				(currentTurn >= 10 && currentTurn % 5 === 0);
			if (shouldEmitStatusMeter) {
				const existingStatus = yield* deps.journal
					.read((tx) =>
						tx.get<{ readonly id: number; readonly payload_json: string }>(
							"SELECT id, payload_json FROM thread_entries WHERE conversation_id = ? AND kind = 'system' AND by_task_id = ? AND json_extract(payload_json, '$.harnessStatus') = 1 AND json_extract(payload_json, '$.turn') = ? ORDER BY id DESC LIMIT 1",
							conversationId,
							task.id,
							currentTurn,
						),
					)
					.pipe(Effect.catch(() => Effect.succeed(undefined)));
				if (existingStatus) {
					if (!liveEntries.some((entry) => entry.entryId === existingStatus.id)) {
						const parsed = parseJsonObject(existingStatus.payload_json);
						if (typeof parsed.text === "string" && parsed.text.length > 0) {
							statusMeterMessage = { role: "developer", content: parsed.text };
						}
					}
				} else {
					const meterNowMs = yield* Clock.currentTimeMillis;
					const usageTotals = yield* deps.journal
						.read((tx) =>
							tx.get<{ readonly inp: number; readonly cached: number; readonly outp: number }>(
								"SELECT COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(cached_tokens), 0) AS cached, COALESCE(SUM(output_tokens), 0) AS outp FROM thread_usage_attempts WHERE task_id = ?",
								task.id,
							),
						)
						.pipe(Effect.catch(() => Effect.succeed({ inp: 0, cached: 0, outp: 0 })));
					const elapsedSec = Math.max(0, Math.round((meterNowMs - task.created_ms) / 1000));
					const elapsedLabel =
						elapsedSec >= 60 ? `${(elapsedSec / 60).toFixed(1)}m` : `${elapsedSec}s`;
					const inp = usageTotals?.inp ?? 0;
					const cached = usageTotals?.cached ?? 0;
					const outp = usageTotals?.outp ?? 0;
					const finalTurnNote =
						currentTurn >= effectiveMaxTurns
							? " | final turn before limit — wrap up with current state and blockers"
							: "";
					const statusText = `[harness] turn ${currentTurn}/${effectiveMaxTurns} | context ~${estimatedLiveTokens}/${modelWindow} tokens | total in ${inp} (cached ${cached}) out ${outp} | ${elapsedLabel} elapsed | ${new Date(meterNowMs).toISOString()}${finalTurnNote}`;
					const committedStatus = yield* deps.journal
						.commitBatch(
							[
								{
									_tag: "AppendEntry",
									conversationId,
									kind: "system",
									turnId: task.id,
									byTaskId: task.id,
									createdMs: meterNowMs,
									payloadJson: JSON.stringify({
										role: "developer",
										harnessStatus: true,
										turn: currentTurn,
										text: statusText,
									}),
									searchText: "",
								},
							],
							() => true,
						)
						.pipe(Effect.catch(() => Effect.succeed(undefined)));
					if (committedStatus && committedStatus._tag === "Committed") {
						statusMeterMessage = { role: "developer", content: statusText };
					}
				}
			}
		}
		const messages: InferenceMessage[] = [
			...leadingMessages,
			...(hardCheckpoint ? [checkpointMessage(hardCheckpoint)] : []),
			...liveEntries.map((entry) => entry.message),
			...(statusMeterMessage ? [statusMeterMessage] : []),
			...deltas,
		];

		const layout = {
			model: checkpoint.model,
			residentNames: prefix.tools.map((tool) => tool.name),
			currentEpoch: prefixEpoch,
		};
		const baseRequest: InferenceRequest = {
			requestId: `${deps.threadId}:turn:${task.id}:g${memo.turnsExecuted + 1}:a${effectiveAttempt}`,
			sessionId: `${deps.threadId}:${conversationId}`,
			model: checkpoint.model,
			provider: deps.provider.provider,
			...(resolvedInstructions !== undefined ? { instructions: resolvedInstructions } : {}),
			messages,
			...(requestTools.length > 0 ? { tools: requestTools } : {}),
			promptCacheKey: sha256Hex(
				canonicalJson([deps.threadId, conversationId, prefix.host_id, prefixEpoch]),
			),
			promptCacheTtl: ["chief", "manager", "ops", "mission"].includes(compactionRole)
				? "12h"
				: "30m",
			reasoningEffort: checkpoint.thinkingLevel,
			prefixEpoch,
			purpose: "turn",
			layoutPayload: (payload) => layoutResponsesPayload(payload, layout),
		};

		const finalRequest = yield* deps.hooks.runBeforeRequest({
			conversationId,
			taskId: task.id,
			request: baseRequest,
		});

		return { kind: "ready" as const, finalRequest, ops };
	});
}
