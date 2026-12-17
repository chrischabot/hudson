import type { ConversationId } from "@hudson/protocol/ids";
import type { JournalOp } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RunnerError, type TurnRequestCheckpoint } from "../types.ts";
import {
	makeUsageSettlementKey,
	mapJournalError,
	parseLiveDocumentPayload,
	parseTurnCheckpoint,
} from "./parsing.ts";
import { buildAbortedPartialEntryPayload } from "./payloads.ts";
import { publishWithPermit } from "./provenance.ts";
import {
	LIVE_DOCUMENT_KIND,
	type LivePartialDocumentPayload,
	type TurnSchedulerDependencies,
} from "./types.ts";

function readOpenLivePartial(
	deps: TurnSchedulerDependencies,
	conversationId: number,
): Effect.Effect<
	| { readonly documentId: number; readonly payload: LivePartialDocumentPayload | undefined }
	| undefined,
	RunnerError
> {
	return deps.journal
		.read((tx) => {
			const doc = tx.getOpenDocument({
				kind: LIVE_DOCUMENT_KIND,
				scopeKind: "conversation",
				ownerId: conversationId,
				isFamily: false,
			});
			if (!doc) return undefined;
			const latest = tx.get<{ readonly payload_json: string }>(
				"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
				doc.id,
			);
			return {
				documentId: doc.id,
				payload: parseLiveDocumentPayload(latest?.payload_json),
			};
		})
		.pipe(Effect.mapError(mapJournalError));
}

export function retireOpenLiveDocument(
	deps: TurnSchedulerDependencies,
	conversationId: number,
): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		const open = yield* readOpenLivePartial(deps, conversationId);
		if (!open) return;
		const committed = yield* deps.journal
			.commitBatch([{ _tag: "RetireDocument", documentId: open.documentId }], () => undefined)
			.pipe(Effect.mapError(mapJournalError));
		if (
			committed._tag === "PartialPrefix" &&
			committed.reason.code !== "document_already_retired"
		) {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to retire live document ${open.documentId}: ${committed.reason.message}`,
				}),
			);
		}
	});
}

export function flushLivePartialDocument(
	deps: TurnSchedulerDependencies,
	conversationId: number,
	payload: LivePartialDocumentPayload,
	existingDocumentId: number | undefined,
): Effect.Effect<number, RunnerError> {
	return Effect.gen(function* () {
		const payloadJson = JSON.stringify(payload);
		if (existingDocumentId !== undefined) {
			const committed = yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "WriteDocRevision",
							documentId: existingDocumentId,
							revKind: "base",
							payloadJson,
						},
					],
					() => existingDocumentId,
				)
				.pipe(Effect.mapError(mapJournalError));
			if (committed._tag === "Committed") {
				return committed.value;
			}
		}

		const existing = yield* readOpenLivePartial(deps, conversationId);
		if (existing) {
			const committed = yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "WriteDocRevision",
							documentId: existing.documentId,
							revKind: "base",
							payloadJson,
						},
					],
					() => existing.documentId,
				)
				.pipe(Effect.mapError(mapJournalError));
			if (committed._tag === "Committed") {
				return committed.value;
			}
		}

		const created = yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "CreateDocument",
						kind: LIVE_DOCUMENT_KIND,
						definitionVersion: 1,
						scopeKind: "conversation",
						ownerId: conversationId,
						isFamily: false,
						historyMode: "latest",
						forkMode: "initial",
						initialPayloadJson: payloadJson,
					},
				],
				(applied) => {
					const out = applied.outcomes[0];
					return out && out._tag === "CreateDocument" ? out.documentId : 0;
				},
			)
			.pipe(Effect.mapError(mapJournalError));

		if (created._tag === "PartialPrefix") {
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to flush hudson.live partial document: ${created.reason.message}`,
				}),
			);
		}
		return created.value;
	});
}

export function recoverCommittedLivePartialWithDeps(
	deps: TurnSchedulerDependencies,
	conversationId: ConversationId,
	taskId: number,
): Effect.Effect<{ readonly recovered: boolean; readonly partialEntryId?: number }, RunnerError> {
	return Effect.gen(function* () {
		const { journal, provider, threadId } = deps;
		const open = yield* readOpenLivePartial(deps, conversationId);
		if (!open) {
			return { recovered: false };
		}
		const live = open.payload;
		if (!live || (live.text.length === 0 && live.reasoning.length === 0)) {
			yield* retireOpenLiveDocument(deps, conversationId);
			return { recovered: false };
		}

		const recoveredPrivacy = deps.promptSources ? yield* deps.promptSources([]) : undefined;
		if (
			recoveredPrivacy &&
			(!live.promptProvenance || recoveredPrivacy.epoch !== live.promptProvenance.epoch)
		) {
			yield* retireOpenLiveDocument(deps, conversationId);
			return { recovered: false };
		}
		const currentTask = yield* journal
			.read((tx) => tx.getTask(taskId))
			.pipe(Effect.mapError(mapJournalError));
		const currentCp =
			currentTask !== undefined
				? parseTurnCheckpoint(currentTask.checkpoint_json, currentTask.phase)
				: undefined;
		const shouldAdvanceRequest =
			currentTask !== undefined &&
			currentTask.status !== "completed" &&
			currentTask.status !== "failed" &&
			currentTask.status !== "aborted" &&
			currentCp !== undefined &&
			currentCp.phase === "request";

		const nowMs = yield* Clock.currentTimeMillis;
		const { payloadJson, searchText } = buildAbortedPartialEntryPayload(live, provider.provider);
		const settlementKey = makeUsageSettlementKey(
			threadId,
			conversationId,
			taskId,
			live.attempt,
			`partial-${open.documentId}`,
		);

		const advancedAttempt = shouldAdvanceRequest ? currentCp.attempt + 1 : live.attempt + 1;
		const ops: JournalOp[] = [
			{
				_tag: "RetireDocument",
				documentId: open.documentId,
			},
			{
				_tag: "AppendEntry",
				conversationId,
				kind: "assistant",
				turnId: taskId,
				byTaskId: taskId,
				createdMs: nowMs,
				payloadJson,
				searchText,
			},
			{
				_tag: "RecordUsageAttempt",
				conversationId,
				taskId,
				attempt: live.attempt,
				settlementKey,
				providerId: provider.provider,
				modelId: live.model,
				outcome: "interrupted",
				inputTokens: null,
				outputTokens: null,
				cachedTokens: null,
				reasoningTokens: null,
				createdMs: nowMs,
			},
		];
		if (shouldAdvanceRequest) {
			const advancedCheckpoint: TurnRequestCheckpoint = {
				...currentCp,
				attempt: advancedAttempt,
				cutoffEntryId: 0,
			};
			ops.push({
				_tag: "TransitionTask",
				taskId,
				expectedStatus: currentTask.status,
				expectedPhase: "request",
				status: currentTask.status,
				phase: "request",
				checkpointJson: JSON.stringify(advancedCheckpoint),
				updatedMs: nowMs,
			});
		}

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): convert a committed hudson.live partial into exactly 1 aborted assistant entry, retire the live doc, advance request attempt/cutoff if in request phase, and record interrupted NULL-token usage atomically.
		const append = journal
			.commitBatch(ops, (applied) => {
				const out = applied.outcomes.find((o) => o._tag === "AppendEntry");
				return out && out._tag === "AppendEntry" ? out.entryId : 0;
			})
			.pipe(Effect.mapError(mapJournalError));

		const published = recoveredPrivacy
			? yield* publishWithPermit(deps, recoveredPrivacy.epoch, recoveredPrivacy.activatedMs, append)
			: Option.some(yield* append);
		if (Option.isNone(published)) {
			yield* retireOpenLiveDocument(deps, conversationId);
			return { recovered: false };
		}
		const committed = published.value;
		if (committed._tag === "PartialPrefix") {
			if (committed.acceptedCount === 0 && committed.reason.code === "document_already_retired") {
				return { recovered: false };
			}
			if (committed.acceptedCount >= 3 && committed.reason.code === "stale_task_state") {
				const inserted = yield* journal
					.read((tx) =>
						tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
							conversationId,
							taskId,
						),
					)
					.pipe(Effect.mapError(mapJournalError));
				return {
					recovered: true,
					...(inserted !== undefined ? { partialEntryId: inserted.id } : {}),
				};
			}
			return yield* Effect.fail(
				new RunnerError({
					code: "storage_failed",
					message: `Failed to recover committed hudson.live partial: ${committed.reason.message}`,
				}),
			);
		}

		if (shouldAdvanceRequest && committed.value > 0) {
			const stampedCheckpoint: TurnRequestCheckpoint = {
				...currentCp,
				attempt: advancedAttempt,
				cutoffEntryId: committed.value,
			};
			const stampedCommit = yield* journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId,
							expectedStatus: currentTask.status,
							expectedPhase: "request",
							status: currentTask.status,
							phase: "request",
							checkpointJson: JSON.stringify(stampedCheckpoint),
							updatedMs: nowMs,
						},
					],
					() => undefined,
				)
				.pipe(Effect.mapError(mapJournalError));
			if (
				stampedCommit._tag === "PartialPrefix" &&
				stampedCommit.reason.code !== "stale_task_state"
			) {
				return yield* Effect.fail(
					new RunnerError({
						code: "storage_failed",
						message: `Failed to stamp recovered partial cutoff: ${stampedCommit.reason.message}`,
					}),
				);
			}
		}

		return { recovered: true, partialEntryId: committed.value };
	});
}
