import type { InferenceMessage } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { investigatorAssignment } from "../investigator.ts";
import type { RunnerError, TurnRequestCheckpoint } from "../types.ts";
import { composeTurnPromptAndCompact } from "./compaction.ts";
import {
	commitFinishTurn,
	commitModelResponse,
	deferProviderRetry,
	verifyRequestAuthority,
} from "./journal-ops.ts";
import { recoverCommittedLivePartialWithDeps, retireOpenLiveDocument } from "./live-partial.ts";
import {
	discoveredForTurn,
	entryRowToInferenceMessage,
	hydrateUserAttachments,
	unsourcedInvestigationOutput,
} from "./messages.ts";
import { mapJournalError, parseJsonObject } from "./parsing.ts";
import { readPromptHistory } from "./prompt-history.ts";
import { resolvePromptProvenanceAndFence } from "./provenance.ts";
import { executeProviderStream } from "./stream-execution.ts";
import type {
	TurnExecutionResult,
	TurnRunMemo,
	TurnSchedulerContext,
	TurnTaskInput,
} from "./types.ts";

export function stepRequestPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly activeTaskId: number;
		readonly checkpoint: TurnRequestCheckpoint;
		readonly turnInput: TurnTaskInput;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps, emitLive } = ctx;
		const { conversationId, task, activeTaskId, checkpoint, turnInput, memo } = input;

		const recoveredPartial = yield* recoverCommittedLivePartialWithDeps(
			deps,
			conversationId,
			task.id,
		);
		let effectiveAttempt = checkpoint.attempt;
		let effectiveCutoff = checkpoint.cutoffEntryId;

		if (recoveredPartial.recovered) {
			effectiveAttempt = checkpoint.attempt + 1;
			effectiveCutoff = recoveredPartial.partialEntryId ?? 0;
		} else if (effectiveCutoff === 0) {
			const latestHead = yield* deps.journal
				.read((tx) => {
					const row = tx.get<{ readonly id: number }>(
						"SELECT id FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
						conversationId,
					);
					return row?.id ?? 0;
				})
				.pipe(Effect.mapError(mapJournalError));
			if (latestHead > 0) {
				effectiveCutoff = latestHead;
				const nowMs = yield* Clock.currentTimeMillis;
				const updatedReqCheckpoint: TurnRequestCheckpoint = {
					...checkpoint,
					attempt: effectiveAttempt,
					cutoffEntryId: effectiveCutoff,
				};
				yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "running",
								phase: "request",
								checkpointJson: JSON.stringify(updatedReqCheckpoint),
								updatedMs: nowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
			}
		}

		const emitIdle = (retrying: boolean) =>
			emitLive({
				conversationId,
				taskId: task.id,
				streaming: false,
				retrying,
				compacting: false,
				activeToolCount: 0,
				partialText: "",
				partialThinking: "",
			});
		const codemodeEnabled = deps.isCodeModeEnabled?.() ?? true;
		const rawExposedTools = yield* deps.tools.listExposed();
		const exposedTools = codemodeEnabled
			? rawExposedTools
			: rawExposedTools.filter((tool) => tool.name !== "exec");
		const mountDigest = sha256Hex(canonicalJson(exposedTools));
		const privacy = deps.promptSources ? yield* deps.promptSources([]) : undefined;
		if (privacy?.epoch === Number.MAX_SAFE_INTEGER) {
			yield* deferProviderRetry(ctx, {
				conversationId,
				taskId: task.id,
				effectiveAttempt,
				error: "mission_hold",
			});
			return undefined;
		}
		const forgetWatermark = privacy
			? privacy.epoch
			: deps.forgetWatermark
				? yield* deps.forgetWatermark()
				: 0;
		const contextState = yield* deps.journal
			.read((tx) =>
				readPromptHistory(
					tx,
					conversationId,
					effectiveCutoff || Number.MAX_SAFE_INTEGER,
					exposedTools,
					forgetWatermark,
					privacy?.activatedMs ?? forgetWatermark,
					!!deps.attestDreamContext,
					deps.agentKind,
				),
			)
			.pipe(Effect.mapError(mapJournalError));
		const investigation = deps.attestDreamContext
			? yield* deps.journal
					.read((tx) =>
						investigatorAssignment(
							tx,
							conversationId,
							effectiveCutoff || Number.MAX_SAFE_INTEGER,
							task.id,
						),
					)
					.pipe(Effect.mapError(mapJournalError))
			: undefined;

		const interrupt = Effect.gen(function* () {
			yield* retireOpenLiveDocument(deps, conversationId);
			yield* emitIdle(false);
			yield* commitFinishTurn(deps, task.id, memo, "interrupted", "source_authority_changed");
		});

		const provenance = yield* resolvePromptProvenanceAndFence({
			deps,
			taskId: task.id,
			entries: contextState.entries,
			scope: contextState.meta.project_id ?? contextState.meta.account_id ?? "",
			checkpointSources: contextState.rendered?.checkpointSources,
			privacy,
			investigation,
			onInterrupt: interrupt,
		});
		if (provenance.interrupted) {
			return undefined;
		}
		const { origins, visibleEntries, promptProvenance, sourcesCurrent, fenced } = provenance;

		const loadedNames =
			exposedTools.some((tool) => tool.name === "tool_search") &&
			!exposedTools.some((tool) => tool.name === "call_tool")
				? discoveredForTurn(visibleEntries, task.id)
				: [];
		const loadedTools = loadedNames.length
			? yield* deps.tools.listExposed({
					residentNames: [],
					loadedNames,
					allowedFilter: (tool) => tool.policy.deferred === true,
				})
			: [];
		const rawMessageEntries: {
			readonly entryId: number;
			readonly message: InferenceMessage;
		}[] = [];
		if (investigation)
			rawMessageEntries.push({
				entryId: investigation.entry,
				message: { role: "developer", content: investigation.message },
			});
		for (const row of visibleEntries) {
			const msg =
				row.kind === "user" && deps.readAttachmentBlob !== undefined
					? yield* hydrateUserAttachments(row, deps.readAttachmentBlob)
					: entryRowToInferenceMessage(row, !investigation || Boolean(origins.get(row.id)?.length));
			if (!msg) continue;
			rawMessageEntries.push({
				entryId: row.id,
				message:
					investigation &&
					row.kind === "tool_result" &&
					!origins.get(row.id)?.length &&
					Array.isArray(msg.content)
						? {
								...msg,
								content: msg.content.map((part) =>
									part.type === "tool_result"
										? { ...part, output: unsourcedInvestigationOutput(row, part) }
										: part,
								),
							}
						: msg,
			});
		}
		const appContextDocs = yield* deps.journal
			.read((tx) =>
				tx.all<{ readonly family_key: string; readonly payload_json: string }>(
					`SELECT d.family_key, r.payload_json
					 FROM thread_documents d
					 JOIN thread_doc_revisions r ON r.document_id = d.id
					 WHERE d.kind = 'hudson.app-context'
					   AND d.scope_kind = 'conversation'
					   AND d.owner_id = ?
					   AND d.retired_seq IS NULL
					   AND r.seq = (SELECT MAX(r2.seq) FROM thread_doc_revisions r2 WHERE r2.document_id = d.id)
					 ORDER BY d.id ASC`,
					conversationId,
				),
			)
			.pipe(Effect.catch(() => Effect.succeed([])));
		for (const doc of appContextDocs) {
			const parsed = parseJsonObject(doc.payload_json);
			if (typeof parsed.text === "string" && parsed.text.length > 0) {
				rawMessageEntries.push({
					entryId: 0,
					message: {
						role: "developer",
						content: `[MCP App context ${doc.family_key}]\n${parsed.text}`,
					},
				});
			}
		}
		if (
			!deps.attestDreamContext &&
			!contextState.legacyDerived &&
			memo.handoffText !== undefined &&
			memo.handoffText.length > 0 &&
			task.created_ms > (privacy?.activatedMs ?? forgetWatermark) &&
			(!privacy || privacy.epoch === 0)
		) {
			rawMessageEntries.push({
				entryId: 0,
				message: { role: "user", content: memo.handoffText },
			});
		}

		const composed = yield* composeTurnPromptAndCompact(ctx, {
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
		});
		if (composed.kind === "break") {
			return undefined;
		}
		const { finalRequest, ops } = composed;

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): fire beforeRequest crash cut strictly before invoking provider.stream() so cut 1 makes zero initial provider requests.
		yield* deps.hooks.runCrashCut("beforeRequest");
		yield* verifyRequestAuthority(
			deps,
			finalRequest.tools ?? [],
			privacy,
			forgetWatermark,
			loadedNames,
		);
		if (!(yield* sourcesCurrent)) {
			yield* interrupt;
			return undefined;
		}

		if (deps.admitModelTurn && !(yield* deps.admitModelTurn())) {
			yield* deferProviderRetry(ctx, {
				conversationId,
				taskId: task.id,
				effectiveAttempt,
				error: "mission_hold",
			});
			return undefined;
		}

		const streamRes = yield* executeProviderStream(ctx, {
			conversationId,
			task,
			activeTaskId,
			checkpoint,
			memo,
			effectiveAttempt,
			finalRequest,
			promptProvenance,
			fenced,
		});
		if (streamRes.kind === "break") {
			return undefined;
		}

		const nextMemoClean: TurnRunMemo =
			memo.handoffText !== undefined
				? {
						turnsExecuted: memo.turnsExecuted,
						...(memo.firstEntryId !== undefined ? { firstEntryId: memo.firstEntryId } : {}),
						...(memo.answerEntryId !== undefined ? { answerEntryId: memo.answerEntryId } : {}),
						...(memo.outcome !== undefined ? { outcome: memo.outcome } : {}),
					}
				: memo;

		yield* fenced(
			commitModelResponse(deps, {
				opsReceiptsOnly: ops,
				...(promptProvenance ? { promptProvenance } : {}),
				task,
				conversationId,
				attempt: effectiveAttempt,
				response: streamRes.response,
				memo: nextMemoClean,
			}),
		);
		return undefined;
	});
}
