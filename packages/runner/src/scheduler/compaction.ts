import {
	COMPACTION_ROLE_BUDGETS,
	type CutEntryInput,
	estimateCalibratedTokens,
	evaluateCompactionAdmission,
	formatCheckpointEnvelope,
	formatCheckpointTranscript,
	makeCompactionController,
	resolveCompactionRole,
} from "@hudson/agent/compaction";
import {
	calibrateCompactionEstimate,
	executeRideCompaction,
	type RideCompactionCallRequest,
	type RideCompactionCallResponse,
} from "@hudson/agent/compaction-ride";
import {
	createPersistedContextState,
	deserializePersistedContextState,
	type PersistedContextState,
	syncPersistedContextSnapshots,
} from "@hudson/agent/context-snapshot";
import { layoutResponsesPayload } from "@hudson/agent/layout";
import { composePromptWithLeading } from "@hudson/agent/prompts";
import { CompactionError } from "@hudson/agent/types";
import type {
	InferenceMessage,
	InferenceProviderError,
	InferenceRequest,
} from "@hudson/inference/types";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { PromptSourceMask } from "@hudson/protocol/executive";
import {
	COMPRESSED_WORKING_WINDOW,
	findModelDescriptor,
	UNCOMPRESSED_WORKING_WINDOW,
} from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	commitPromptEpochAndContextUpdate,
	computePromptCacheKey,
	maybeEmitStatusMeterMessage,
	persistContextSnapshotDelta,
	readCompactionContextDocs,
	splitSkillsCatalogue,
} from "../boot-prompt-loader.ts";
import { RunnerError, type TurnRequestCheckpoint } from "../types.ts";
import {
	commitFinishTurn,
	deferProviderRetry,
	recordUsageAttempt,
	verifyRequestAuthority,
} from "./journal-ops.ts";
import { estimateInferenceMessageTokens, estimateMessageListTokens } from "./messages.ts";
import {
	mapJournalError,
	parseJsonObject,
	resolveAgentKindFromMeta,
	unknownUsageMeasurement,
} from "./parsing.ts";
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
		readonly appContextDocs?: ReadonlyArray<{ readonly familyKey: string; readonly text: string }>;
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
			loadedTools,
			mountDigest,
			privacy,
			forgetWatermark,
			contextState,
			promptProvenance,
			rawMessageEntries,
			appContextDocs = [],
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

		const docsState = yield* readCompactionContextDocs(deps.journal, conversationId);

		const repoCtxObj = parseJsonObject(docsState.repoPayload);
		const repositoryInstructions =
			typeof repoCtxObj.repositoryInstructions === "string"
				? repoCtxObj.repositoryInstructions
				: "";
		const scratchObj = parseJsonObject(docsState.scratchPayload);
		const scratchpadText = typeof scratchObj.text === "string" ? scratchObj.text : undefined;

		let persistedContext: PersistedContextState = docsState.statePayload
			? deserializePersistedContextState(docsState.statePayload)
			: createPersistedContextState();

		if (!docsState.statePayload && priorPrefix) {
			const baselineSync = syncPersistedContextSnapshots(persistedContext, {
				contextUpdates: {
					...(priorPrefix.environment ? { environment: priorPrefix.environment.text } : {}),
					...(priorPrefix.memory ? { memory: priorPrefix.memory.text } : {}),
				},
				...(priorPrefix.memoryMap !== undefined ? { memoryMap: priorPrefix.memoryMap } : {}),
				toolsJson: JSON.stringify(priorPrefix.tools),
				baseline: true,
			});
			persistedContext = baselineSync.nextState;
		}

		const {
			environment: _environment,
			memory: _memory,
			workspace: _workspace,
			directory: _directory,
			...staticContext
		} = deps.promptContext ?? {};
		const agentKind = resolveAgentKindFromMeta(contextState.meta.kind, deps.agentKind);
		const modelDescriptor = findModelDescriptor(checkpoint.model);
		const modelWindow = deps.contextWindow ?? modelDescriptor?.contextWindow ?? 200_000;
		const zstdConfirmed =
			deps.zstdConfirmed ?? modelDescriptor?.capabilities.zstdConfirmed ?? false;
		const { nonRepoSkills, repositorySkills: splitRepoSkills } = splitSkillsCatalogue(
			deps.promptSkills,
		);
		const repositorySkills =
			typeof repoCtxObj.repositorySkills === "string" && repoCtxObj.repositorySkills.length > 0
				? repoCtxObj.repositorySkills
				: splitRepoSkills;

		let resolvedInstructions: string | undefined = turnInput.instructions ?? deps.instructions;
		const leadingMessages: InferenceMessage[] = [];
		if (contextState.rendered) {
			resolvedInstructions = contextState.rendered.instructions;
			for (const content of contextState.rendered.leading) {
				const role =
					content.startsWith("<hudson_context ") &&
					!content.startsWith('<hudson_context kind="memory"')
						? "developer"
						: "user";
				leadingMessages.push({ role, content });
			}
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
				mutableContextAsLeading: true,
				...(repositoryInstructions ? { repositoryInstructions } : {}),
				...(repositorySkills ? { repositorySkills } : {}),
				...(deps.promptRole !== undefined ? { role: deps.promptRole } : {}),
				...(deps.promptCapabilities !== undefined ? { view: deps.promptCapabilities } : {}),
				...(nonRepoSkills !== undefined ? { skills: nonRepoSkills } : {}),
				...(prefix.memoryMap !== undefined ? { memory: { text: prefix.memoryMap } } : {}),
				context: {
					...staticContext,
					...(prefix.environment ? { environment: prefix.environment } : {}),
					...(prefix.memory ? { memory: prefix.memory } : {}),
					...(deps.promptContext?.workspace ? { workspace: deps.promptContext.workspace } : {}),
					...(deps.promptContext?.directory ? { directory: deps.promptContext.directory } : {}),
				},
				...(codemodeEnabled && deps.promptCodeMode !== undefined
					? { codeSection: deps.promptCodeMode }
					: {}),
				...(deps.enabledOverlays !== undefined ? { enabledOverlays: deps.enabledOverlays } : {}),
			});
			resolvedInstructions = composed.pin.sections.map((section) => section.text).join("\n\n");
			for (const frag of composed.leading) {
				leadingMessages.push({
					role: frag.role,
					content: `<hudson_context kind="${frag.kind}" rev="${frag.rev}">\n${frag.text}\n</hudson_context>`,
				});
			}
			const initialBaseline = syncPersistedContextSnapshots(persistedContext, {
				contextUpdates: {
					...(prefix.environment ? { environment: prefix.environment.text } : {}),
					...(prefix.memory ? { memory: prefix.memory.text } : {}),
					...(deps.promptContext?.workspace
						? { workspace: deps.promptContext.workspace.text }
						: {}),
					...(deps.promptContext?.directory
						? { directory: deps.promptContext.directory.text }
						: {}),
				},
				...(prefix.memoryMap !== undefined ? { memoryMap: prefix.memoryMap } : {}),
				toolsJson: JSON.stringify(prefix.tools),
				...(scratchpadText !== undefined ? { scratchpadText } : {}),
				appContextDocs,
				baseline: true,
			});
			persistedContext = initialBaseline.nextState;
		}

		const deltaSync = syncPersistedContextSnapshots(persistedContext, {
			contextUpdates: {
				...(environment ? { environment: environment.text } : {}),
				...(deps.promptContext?.memory ? { memory: deps.promptContext.memory.text } : {}),
				...(deps.promptContext?.workspace ? { workspace: deps.promptContext.workspace.text } : {}),
				...(deps.promptContext?.directory ? { directory: deps.promptContext.directory.text } : {}),
			},
			...(deps.promptMemory !== undefined ? { memoryMap: deps.promptMemory.text } : {}),
			toolsJson: JSON.stringify(exposedTools),
			...(scratchpadText !== undefined ? { scratchpadText } : {}),
			appContextDocs,
			baseline: false,
		});

		const persistedDelta = yield* persistContextSnapshotDelta({
			journal: deps.journal,
			conversationId,
			taskId: task.id,
			stateDocId: docsState.stateDocId,
			persistedContext,
			deltaSync,
		});
		persistedContext = persistedDelta.persistedContext;
		let liveEntries = [...rawMessageEntries, ...persistedDelta.appended];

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
		const checkpointMessage = (saved: typeof HardCheckpoint.Type): InferenceMessage => ({
			role: "developer",
			content: saved.envelope,
		});
		const previousHead = hardCheckpoint && checkpointMessage(hardCheckpoint);
		const requestTools = [...prefix.tools, ...loadedTools];
		const commonRepoRoot =
			typeof repoCtxObj.commonRepoRoot === "string" ? repoCtxObj.commonRepoRoot : undefined;
		const workspaceRoot =
			typeof repoCtxObj.workspaceRoot === "string" ? repoCtxObj.workspaceRoot : undefined;
		const cacheKeyInput = {
			commonRepoRoot,
			projectId: contextState.meta.project_id,
			workspaceRoot,
			threadId: deps.threadId,
			hostId: prefix.host_id,
			model: checkpoint.model,
		};
		const preCompactionCacheKey = computePromptCacheKey({
			...cacheKeyInput,
			prefixEpoch,
		});

		const allMessagesForEstimate: InferenceMessage[] = [
			...leadingMessages,
			...(previousHead ? [previousHead] : []),
			...liveEntries.map((entry) => entry.message),
		];
		const calibration = calibrateCompactionEstimate({
			model: checkpoint.model,
			prefixEpoch,
			instructions: resolvedInstructions ?? "",
			tools: requestTools,
			messages: allMessagesForEstimate,
			lastInputTokens: contextState.ctxRow?.last_input_tokens ?? null,
			persistedEstRatio: contextState.ctxRow?.est_ratio ?? null,
		});
		const rawEstimatedTokens =
			estimateCalibratedTokens(resolvedInstructions ?? "") +
			(requestTools.length > 0 ? estimateCalibratedTokens(JSON.stringify(requestTools)) : 0) +
			estimateMessageListTokens(allMessagesForEstimate);
		const estimatedLiveTokens = Math.max(calibration.estimatedTokens, rawEstimatedTokens);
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
		let newCut = false;
		let updatedCompactedHeadTokens: number | undefined;
		let updatedEstRatio: number | undefined = calibration.estRatio;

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
					estimatedTokens: estimateInferenceMessageTokens(entry.message, {
						includeEncryptedReasoning: true,
					}),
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
				const droppedEntries = liveEntries.slice(0, cut.firstKeptIndex);
				const dropped = [...(previousHead ? [previousHead] : []), ...cut.droppedMessages];
				let summaryText: string | undefined;
				let writtenAtIsoOverride: string | undefined;
				let pinnedForEpoch = "";
				let restoredForEpoch = "";

				if (deps.compactMessages) {
					const lengthStopped = false;
					const summaryResult = yield* Effect.result<
						string,
						RunnerError | InferenceProviderError,
						never
					>(
						deps.compactMessages({
							messages: dropped,
							cutCount: cut.firstKeptIndex,
							summaryTranscript: [
								hardCheckpoint?.checkpoint_text,
								formatCheckpointTranscript(cut.droppedMessages),
							]
								.filter(Boolean)
								.join("\n\n"),
						}),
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
					summaryText = summaryResult.success;
				} else {
					const lastCompactedHeadTokens = Math.max(
						contextState.ctxRow?.last_compacted_head_tokens ?? 0,
						persistedContext.lastCompactedHeadTokens,
					);
					let fallbackAttemptCounter = 0;
					const rideOutcome = yield* executeRideCompaction({
						conversationId: String(conversationId),
						taskId: task.id,
						role: compactionRole,
						kind: agentKind,
						trigger:
							turnInput.compact === "idle"
								? "idle"
								: forceOverflowCompaction
									? "overflow"
									: turnInput.compact !== undefined
										? "manual"
										: admission === "soft"
											? "soft"
											: "hard",
						forced: turnInput.compact !== undefined || forceOverflowCompaction,
						model: checkpoint.model,
						modelWindow,
						prefixEpoch,
						instructions: resolvedInstructions ?? "",
						tools: requestTools,
						promptCacheKey: preCompactionCacheKey,
						lastRequestAtMs:
							contextState.ctxRow?.last_request_ms ?? (yield* Clock.currentTimeMillis),
						lastInputTokens: contextState.ctxRow?.last_input_tokens ?? null,
						persistedEstRatio: contextState.ctxRow?.est_ratio ?? null,
						lastCompactedHeadTokens,
						preserveToolChoiceOnCompaction: true,
						firstKeptEntryId: lastDropped.entryId,
						tailHint: cut.tailHint,
						liveMessages: [...leadingMessages, ...dropped],
						droppedEntries,
						allLiveEntries: liveEntries,
						...(previousHead ? { priorCompactionHead: previousHead } : {}),
						...(scratchpadText !== undefined ? { scratchpadText } : {}),
						requireSummaryCheckpoint: turnInput.compact === "refresh" || forceOverflowCompaction,
						spillOutput: (data) =>
							Effect.succeed({ ref: `blob:${sha256Hex(data)}`, sizeBytes: data.byteLength }),
						recordFallbackAttemptUsage: (
							_req: RideCompactionCallRequest,
							res: RideCompactionCallResponse,
						) =>
							Effect.gen(function* () {
								fallbackAttemptCounter += 1;
								yield* recordUsageAttempt(deps, {
									conversationId,
									taskId: task.id,
									attempt: effectiveAttempt,
									discriminator: `compaction-tool-fallback-${lastDropped.entryId}-${fallbackAttemptCounter}`,
									modelId: checkpoint.model,
									outcome: "completed",
									usage: {
										...unknownUsageMeasurement(),
										inputTokens: res.inputTokens ?? null,
										outputTokens: res.outputTokens ?? null,
									},
								}).pipe(
									Effect.mapError(
										(err) => new CompactionError({ code: "storage_failed", message: err.message }),
									),
								);
							}),
						invokeModel: (req: RideCompactionCallRequest) =>
							deps.provider
								.complete({
									requestId: `${deps.threadId}:${conversationId}:checkpoint:${lastDropped.entryId}:${req.attemptKind}`,
									sessionId: `${deps.threadId}:${conversationId}`,
									model: checkpoint.model,
									provider: deps.provider.provider,
									purpose: "compaction",
									toolChoice: req.toolChoice,
									...(req.instructions ? { instructions: req.instructions } : {}),
									...(req.tools && req.tools.length > 0 ? { tools: req.tools } : {}),
									...(req.promptCacheKey ? { promptCacheKey: req.promptCacheKey } : {}),
									messages: req.messages,
									maxOutputTokens: req.maxOutputTokens,
								})
								.pipe(
									Effect.map(
										(response): RideCompactionCallResponse => ({
											text: response.text,
											finished: response.stopReason === "stop",
											lengthStopped: response.stopReason === "length",
											emittedToolCalls: response.toolCalls.length > 0,
											inputTokens: response.usage.inputTokens,
											outputTokens: response.usage.outputTokens,
										}),
									),
									Effect.catch((err) => {
										const nonRetryable =
											err._tag === "InferenceFailure" &&
											err.retryOwner === "none" &&
											err.fatal === true;
										if (nonRetryable) {
											return Effect.fail(
												new CompactionError({ code: "invalid_summary", message: err.message }),
											);
										}
										return Effect.succeed<RideCompactionCallResponse>({
											text: "",
											finished: false,
											retryableError: err,
										});
									}),
								),
					}).pipe(
						Effect.mapError(
							(err) => new RunnerError({ code: "storage_failed", message: err.message }),
						),
					);

					updatedEstRatio = rideOutcome.estRatio;
					if (rideOutcome.status === "local_cleared") {
						const editMap = new Map(
							rideOutcome.edits.map((edit) => [edit.targetEntryId, edit.messages[0]]),
						);
						liveEntries = liveEntries.map((entry) => ({
							entryId: entry.entryId,
							message: editMap.get(entry.entryId) ?? entry.message,
						}));
						const clearNowMs = yield* Clock.currentTimeMillis;
						yield* deps.journal
							.commitBatch(
								[
									{
										_tag: "UpdateContext",
										conversationId,
										estRatio: rideOutcome.estRatio,
										lastCompactionMs: clearNowMs,
										lastCompactionMethod: "local_clear",
									},
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));
					} else if (rideOutcome.status === "retry_deferred") {
						const retryErr =
							rideOutcome.providerError ??
							(rideOutcome.lengthStopped ? "checkpoint_length" : undefined);
						if (
							retryErr !== undefined &&
							(yield* deferProviderRetry(ctx, {
								conversationId,
								taskId: task.id,
								effectiveAttempt,
								error: retryErr,
								compaction: true,
							}))
						) {
							return { kind: "break" as const };
						}
						summaryText = rideOutcome.fallbackText;
						writtenAtIsoOverride = rideOutcome.writtenAtIso;
						pinnedForEpoch = rideOutcome.pinnedBlock;
						restoredForEpoch = rideOutcome.restoredBlock;
						updatedCompactedHeadTokens = rideOutcome.headTokens;
					} else if (rideOutcome.status === "compacted") {
						summaryText = rideOutcome.rawCheckpointText;
						writtenAtIsoOverride = rideOutcome.writtenAtIso;
						pinnedForEpoch = rideOutcome.pinnedBlock;
						restoredForEpoch = rideOutcome.restoredBlock;
						updatedCompactedHeadTokens = rideOutcome.headTokens;
					}
				}

				if (summaryText !== undefined) {
					const now = yield* Clock.currentTimeMillis;
					const writtenAtIso = writtenAtIsoOverride ?? new Date(now).toISOString();
					prefixEpoch = (contextState.ctxRow?.prefix_epoch ?? 1) + 1;
					if (pinnedForEpoch.length > 0) {
						leadingMessages.push({ role: "user", content: pinnedForEpoch });
					}
					hardCheckpoint = {
						cut_entry_id: lastDropped.entryId,
						checkpoint_text: summaryText,
						written_at_iso: writtenAtIso,
						envelope: formatCheckpointEnvelope({
							pinnedBlock: "",
							checkpointText: summaryText,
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
					if (
						restoredForEpoch.length > 0 &&
						restoredForEpoch !== "<hudson_restored_state>\n</hudson_restored_state>"
					) {
						const restoredCommitted = yield* deps.journal
							.commitBatch(
								[
									{
										_tag: "AppendEntry",
										conversationId,
										kind: "system",
										turnId: task.id,
										byTaskId: task.id,
										createdMs: now,
										payloadJson: JSON.stringify({
											role: "developer",
											contextSnapshot: true,
											contextKey: "restored_state",
											rev: prefixEpoch,
											text: restoredForEpoch,
										}),
										searchText: "",
									},
								],
								(applied) => {
									const out = applied.outcomes[0];
									return out && out._tag === "AppendEntry" ? out.entryId : 0;
								},
							)
							.pipe(Effect.mapError(mapJournalError));
						if (restoredCommitted._tag === "Committed" && restoredCommitted.value > 0) {
							liveEntries.unshift({
								entryId: restoredCommitted.value,
								message: { role: "developer", content: restoredForEpoch },
							});
						}
					}
				}
			}
		}

		yield* commitPromptEpochAndContextUpdate({
			journal: deps.journal,
			conversationId,
			renderedExists: Boolean(contextState.rendered),
			newCut,
			previousEpoch: contextState.ctxRow?.prefix_epoch ?? 1,
			prefixEpoch,
			prefix,
			resolvedInstructions,
			leadingMessages,
			hardCheckpoint,
			promptProvenance,
			mountDigest,
			audienceDigest: contextState.audienceDigest,
			forgetWatermark,
			memoryRevision: deps.promptContext?.memory?.rev ?? 0,
			updatedEstRatio,
			updatedCompactedHeadTokens,
			stateDocId: docsState.stateDocId,
			persistedContext,
		});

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

		const statusMeterMessage = yield* maybeEmitStatusMeterMessage({
			journal: deps.journal,
			conversationId,
			task,
			turnsExecuted: memo.turnsExecuted,
			effectiveMaxTurns: turnInput.maxTurns ?? ctx.defaultMaxTurns,
			estimatedLiveTokens,
			modelWindow,
			liveEntries,
		});

		const messages: InferenceMessage[] = [
			...leadingMessages,
			...(hardCheckpoint ? [checkpointMessage(hardCheckpoint)] : []),
			...liveEntries.map((entry) => entry.message),
			...(statusMeterMessage ? [statusMeterMessage] : []),
		];

		const promptCacheKey = computePromptCacheKey({
			...cacheKeyInput,
			prefixEpoch,
		});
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
			promptCacheKey,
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
