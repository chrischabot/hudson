import { Buffer } from "node:buffer";
import type { JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { type ExternalHarnessKind, ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import { encodeUlidAt } from "@hudson/shared/identity";
import type { JournalOp, ThreadEntryRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
	canAttemptHandoffDelivery,
	formatTurnPromptText,
	type TurnPromptAttachment,
	transitionHandoffState,
} from "../handoff.ts";
import {
	type HudsonLiveViewState,
	LIVE_PARTIAL_FLUSH_CHARS,
	LIVE_PARTIAL_FLUSH_MS,
	RunnerError,
	type RunOutcomeKind,
} from "../types.ts";
import {
	lacksOrigin,
	mapFaultToStoredHarnessError,
	mintReviewDispatchToken,
	missionOf,
	resolveHarnessAutonomy,
	verifyHumanOrigin,
} from "./policy.ts";
import {
	buildUpsertDocumentOp,
	endExternalRun,
	extractEntryRecoveryText,
	getSubmissionById,
	listOpenSubmissions,
	mapJournalError,
	readConversationDoc,
	reconstructInboxItemFromSubmission,
	recoverExternalRuns,
} from "./runs.ts";
import { HudsonTranscriptProjector } from "./transcript-projector.ts";
import {
	type ActiveExternalHandle,
	BUS_REVIEW_DOC_KIND,
	type BusReviewDocState,
	EXTERNAL_INBOX_DOC_KIND,
	EXTERNAL_RUN_TASK_KIND,
	ExternalHarnessRuntime,
	type ExternalHarnessRuntimeConfig,
	type ExternalHarnessRuntimeService,
	type ExternalInboxDocState,
	type ExternalInboxItem,
	type ExternalRunOutcome,
	HARNESS_DOC_KIND,
	HARNESS_SESSION_DOC_KIND,
	type HarnessDocState,
	type HarnessSessionDocState,
	type PendingOwnerReviewItem,
	type StoredReviewSender,
	TODOS_DOC_KIND,
	USAGE_DOC_KIND,
} from "./types.ts";

const reviewIdAt = (nowMs: number): string => `rev_${encodeUlidAt(nowMs)}`;

const EXTERNAL_USAGE_PROVIDERS = {
	codex: "openai",
	claude: "anthropic",
	antigravity: "google",
} as const satisfies Record<ExternalHarnessKind, string>;

function outcomeToRunOutcomeKind(outcome: ExternalRunOutcome): RunOutcomeKind {
	if (outcome === "answered") return "done";
	return outcome;
}

export function makeExternalHarnessRuntime(
	config: ExternalHarnessRuntimeConfig,
): Effect.Effect<ExternalHarnessRuntimeService> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const nowMs = () => clock.currentTimeMillisUnsafe();
		const activeHandles = new Map<number, ActiveExternalHandle>();
		const inboxLocks = new Map<number, Semaphore.Semaphore>();
		const withInboxLock = <A, E>(
			conversationId: number,
			effect: Effect.Effect<A, E>,
		): Effect.Effect<A, E> =>
			Effect.suspend(() => {
				let lock = inboxLocks.get(conversationId);
				if (!lock) {
					lock = Semaphore.makeUnsafe(1);
					inboxLocks.set(conversationId, lock);
				}
				return lock.withPermits(1)(effect);
			});

		const materializeAttachments = (
			items: readonly ExternalInboxItem[],
		): Effect.Effect<readonly TurnPromptAttachment[], RunnerError> =>
			Effect.gen(function* () {
				const results: TurnPromptAttachment[] = [];
				for (const item of items) {
					for (const raw of item.attachments ?? []) {
						const sha256Val =
							typeof raw.sha256 === "string"
								? raw.sha256
								: typeof raw.hash === "string"
									? raw.hash
									: undefined;
						const mimeType =
							typeof raw.mediaType === "string"
								? raw.mediaType
								: typeof raw.mimeType === "string"
									? raw.mimeType
									: "application/octet-stream";
						const name = typeof raw.name === "string" ? raw.name : "attachment";
						if (mimeType.startsWith("image/") && sha256Val && config.readBlob) {
							const readExit = yield* Effect.exit(config.readBlob(sha256Val));
							if (Exit.isSuccess(readExit)) {
								results.push({
									kind: "image",
									sha256: sha256Val,
									mimeType,
									dataBase64: Buffer.from(readExit.value).toString("base64"),
									name,
								});
							}
						} else if (typeof raw.stagedPath === "string" && sha256Val) {
							results.push({
								kind: "file",
								sha256: sha256Val,
								mimeType,
								stagedPath: raw.stagedPath,
								bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
								name,
							});
						}
					}
				}
				return results;
			});

		const deliver: ExternalHarnessRuntimeService["deliver"] = (conversationId, envelope, options) =>
			withInboxLock(
				conversationId,
				Effect.gen(function* () {
					const now = nowMs();
					const state = yield* config.journal
						.read((tx) => {
							const harnessDoc = readConversationDoc<HarnessDocState>(
								tx,
								conversationId,
								HARNESS_DOC_KIND,
								{ harness: "native" },
							);
							const reviewDoc = readConversationDoc<BusReviewDocState>(
								tx,
								conversationId,
								BUS_REVIEW_DOC_KIND,
								{ pending: {} },
							);
							const inboxDoc = readConversationDoc<ExternalInboxDocState>(
								tx,
								conversationId,
								EXTERNAL_INBOX_DOC_KIND,
								{ items: [] },
							);
							const existingSub = tx.getSubmission(conversationId, envelope.requestId);
							const activeTasks = tx
								.listTasks({ conversationId })
								.filter(
									(t) =>
										t.kind === EXTERNAL_RUN_TASK_KIND &&
										t.status !== "completed" &&
										t.status !== "failed" &&
										t.status !== "aborted",
								);
							return { harnessDoc, reviewDoc, inboxDoc, existingSub, activeTasks };
						})
						.pipe(Effect.mapError(mapJournalError("Failed reading external delivery state")));

					const autonomy = resolveHarnessAutonomy(state.harnessDoc);
					const verifiedToken =
						options?.humanToken ??
						verifyHumanOrigin(envelope.sender, {
							...(config.allowOwnerChannel ? { allowOwnerChannel: true } : {}),
							nowMs: now,
						});

					const mission = verifiedToken ? undefined : missionOf(envelope.sender);
					const origin = { humanVerified: Boolean(verifiedToken), ...(mission ? { mission } : {}) };

					if (autonomy === "interactive_only" && !verifiedToken && !mission) {
						const existingReview = Object.values(state.reviewDoc.pending).find(
							(item) => item.originRequestId === envelope.requestId,
						);
						if (existingReview) {
							return {
								requestId: envelope.requestId,
								placed: "held" as const,
								duplicate: true,
								entryId: existingReview.entryId,
								reviewId: existingReview.reviewId,
							};
						}

						const reviewId = reviewIdAt(now);
						const sender: StoredReviewSender = envelope.sender ?? {
							kind: "service",
							id: "system",
						};
						const senderLabel = `${sender.kind} ${sender.id}`;

						const committed = yield* config.journal
							.commitBatch(
								[
									{
										_tag: "AppendEntry",
										conversationId,
										kind: "notice",
										createdMs: now,
										payloadJson: JSON.stringify({
											kind: "hudson.notice",
											type: "pending_owner_review",
											reviewId,
											originRequestId: envelope.requestId,
											senderLabel,
											text: envelope.text,
											receivedAt: now,
											...(envelope.data ? { originData: envelope.data } : {}),
										}),
										searchText: envelope.text,
									},
								],
								(applied) => {
									const first = applied.outcomes[0];
									return first && first._tag === "AppendEntry" ? first.entryId : 0;
								},
							)
							.pipe(Effect.mapError(mapJournalError("Failed appending review notice")));

						const entryId = committed._tag === "Committed" ? committed.value : 0;
						const record: PendingOwnerReviewItem = {
							reviewId,
							originRequestId: envelope.requestId,
							kind: envelope.kind,
							entryId,
							sender,
							content: envelope.text,
							originalWhenBusy: envelope.whenBusy ?? "follow_up",
							wantsReceipt: Boolean(options?.wantsReceipt),
							receivedAt: now,
							status: "pending",
							...(envelope.data ? { entryData: envelope.data as JsonObject } : {}),
						};
						const nextReviewDoc: BusReviewDocState = {
							pending: { ...state.reviewDoc.pending, [reviewId]: record },
						};
						const docOp = yield* config.journal
							.read((tx) =>
								buildUpsertDocumentOp(
									tx,
									conversationId,
									BUS_REVIEW_DOC_KIND,
									"latest",
									"initial",
									nextReviewDoc,
								),
							)
							.pipe(Effect.mapError(mapJournalError("Failed preparing review doc")));
						yield* config.journal
							.commitBatch([docOp], () => undefined)
							.pipe(Effect.mapError(mapJournalError("Failed committing review item")));

						return {
							requestId: envelope.requestId,
							placed: "held" as const,
							duplicate: false,
							entryId,
							reviewId,
						};
					}

					const effectiveWhenBusy: "steer" | "follow_up" =
						state.harnessDoc.harness === "antigravity"
							? "follow_up"
							: (envelope.whenBusy ?? (envelope.kind === "steer" ? "steer" : "follow_up"));

					const isBusy = state.activeTasks.length > 0 || activeHandles.has(conversationId);
					const attachments = (envelope.attachments ?? []).map((att) => ({
						sha256: att.sha256,
						mediaType: att.mediaType,
						...(att.name ? { name: att.name } : {}),
						...(att.bytes !== undefined ? { bytes: att.bytes } : {}),
					})) as JsonObject[];

					if (state.existingSub) {
						if (state.existingSub.status === "queued" && !isBusy) {
							const retryItem: ExternalInboxItem = {
								submissionId: state.existingSub.id,
								requestId: envelope.requestId,
								...(state.existingSub.placed_entry_id !== null
									? { entryId: state.existingSub.placed_entry_id }
									: {}),
								kind: "input",
								whenBusy: effectiveWhenBusy,
								onAbort: envelope.onAbort ?? "withdraw",
								content: envelope.text,
								...(attachments.length > 0 ? { attachments } : {}),
								...origin,
								createdAt: state.existingSub.created_ms,
							};
							const retryInboxOp = yield* config.journal
								.read((tx) => {
									const liveInbox = readConversationDoc<ExternalInboxDocState>(
										tx,
										conversationId,
										EXTERNAL_INBOX_DOC_KIND,
										{ items: [] },
									);
									const alreadyPresent = liveInbox.items.some(
										(item) => item.submissionId === retryItem.submissionId,
									);
									const nextInbox: ExternalInboxDocState = {
										items: alreadyPresent ? liveInbox.items : [...liveInbox.items, retryItem],
									};
									return buildUpsertDocumentOp(
										tx,
										conversationId,
										EXTERNAL_INBOX_DOC_KIND,
										"latest",
										"initial",
										nextInbox,
									);
								})
								.pipe(Effect.mapError(mapJournalError("Failed preparing retry inbox update")));
							yield* config.journal
								.commitBatch(
									[
										retryInboxOp,
										{
											_tag: "UpsertTask",
											conversationId,
											kind: EXTERNAL_RUN_TASK_KIND,
											definitionVersion: 1,
											status: "queued",
											phase: "prepare",
											background: false,
											inputJson: JSON.stringify({
												conversationId,
												triggerEntryId: state.existingSub.placed_entry_id ?? 0,
												triggerSubmissionId: state.existingSub.id,
												...origin,
											}),
											checkpointJson: JSON.stringify({ phase: "prepare", turns: 0 }),
											createdMs: now,
											updatedMs: now,
										},
									],
									() => undefined,
								)
								.pipe(
									Effect.mapError(mapJournalError("Failed committing retry external run task")),
								);
							return {
								requestId: envelope.requestId,
								submissionId: state.existingSub.id,
								placed: "run" as const,
								duplicate: true,
								...(state.existingSub.placed_entry_id !== null
									? { entryId: state.existingSub.placed_entry_id }
									: {}),
							};
						}
						return {
							requestId: envelope.requestId,
							submissionId: state.existingSub.id,
							placed: "duplicate" as const,
							duplicate: true,
							...(state.existingSub.placed_entry_id !== null
								? { entryId: state.existingSub.placed_entry_id }
								: {}),
						};
					}

					if (isBusy) {
						const placed: "steer" | "follow_up" = effectiveWhenBusy;
						const subCommit = yield* config.journal
							.commitBatch(
								[
									{
										_tag: "SubmitInput",
										conversationId,
										requestId: envelope.requestId,
										kind: envelope.kind,
										status: "queued",
										payloadJson: JSON.stringify({
											text: envelope.text,
											whenBusy: effectiveWhenBusy,
											onAbort: envelope.onAbort ?? "withdraw",
											...origin,
											...(envelope.data ? { data: envelope.data } : {}),
										}),
										createdMs: now,
									},
								],
								(applied) => {
									const first = applied.outcomes[0];
									return first && first._tag === "SubmitInput" ? first.submissionId : 0;
								},
							)
							.pipe(Effect.mapError(mapJournalError("Failed creating queued external submission")));

						const submissionId = subCommit._tag === "Committed" ? subCommit.value : 0;
						const nextItem: ExternalInboxItem = {
							submissionId,
							requestId: envelope.requestId,
							kind: placed === "steer" ? "steer" : "input",
							whenBusy: effectiveWhenBusy,
							onAbort: envelope.onAbort ?? "withdraw",
							content: envelope.text,
							...(attachments.length > 0 ? { attachments } : {}),
							...origin,
							createdAt: now,
						};
						const inboxOp = yield* config.journal
							.read((tx) => {
								const liveInbox = readConversationDoc<ExternalInboxDocState>(
									tx,
									conversationId,
									EXTERNAL_INBOX_DOC_KIND,
									{ items: [] },
								);
								const alreadyPresent = liveInbox.items.some(
									(item) => item.submissionId === nextItem.submissionId,
								);
								const nextInbox: ExternalInboxDocState = {
									items: alreadyPresent ? liveInbox.items : [...liveInbox.items, nextItem],
								};
								return buildUpsertDocumentOp(
									tx,
									conversationId,
									EXTERNAL_INBOX_DOC_KIND,
									"latest",
									"initial",
									nextInbox,
								);
							})
							.pipe(Effect.mapError(mapJournalError("Failed preparing inbox update")));
						yield* config.journal
							.commitBatch([inboxOp], () => undefined)
							.pipe(Effect.mapError(mapJournalError("Failed committing external inbox item")));

						activeHandles.get(conversationId)?.notifyInbox();
						return {
							requestId: envelope.requestId,
							submissionId,
							placed,
							duplicate: false,
						};
					}

					const existingUserEntry = yield* config.journal
						.read((tx) =>
							tx.get<{ readonly id: number }>(
								"SELECT id FROM thread_entries WHERE conversation_id = ? AND kind = 'user' AND json_extract(payload_json, '$.requestId') = ? ORDER BY id DESC LIMIT 1",
								conversationId,
								envelope.requestId,
							),
						)
						.pipe(Effect.mapError(mapJournalError("Failed checking existing external user entry")));

					let entryId = existingUserEntry?.id ?? 0;
					if (entryId === 0) {
						const entryCommit = yield* config.journal
							.commitBatch(
								[
									{
										_tag: "AppendEntry",
										conversationId,
										kind: "user",
										createdMs: now,
										payloadJson: JSON.stringify({
											requestId: envelope.requestId,
											model: [{ role: "user", content: envelope.text, timestamp: now }],
											...(envelope.data ? { data: envelope.data } : {}),
										}),
										searchText: envelope.text,
									},
								],
								(applied) => {
									const first = applied.outcomes[0];
									return first && first._tag === "AppendEntry" ? first.entryId : 0;
								},
							)
							.pipe(Effect.mapError(mapJournalError("Failed appending external user entry")));
						entryId = entryCommit._tag === "Committed" ? entryCommit.value : 0;
					}
					const subAndTaskCommit = yield* config.journal
						.commitBatch(
							[
								{
									_tag: "SubmitInput",
									conversationId,
									requestId: envelope.requestId,
									kind: envelope.kind,
									status: "queued",
									placedEntryId: entryId,
									payloadJson: JSON.stringify({
										text: envelope.text,
										whenBusy: effectiveWhenBusy,
										onAbort: envelope.onAbort ?? "withdraw",
										...origin,
										...(envelope.data ? { data: envelope.data } : {}),
									}),
									createdMs: now,
								},
							],
							(applied) => {
								const first = applied.outcomes[0];
								return first && first._tag === "SubmitInput" ? first.submissionId : 0;
							},
						)
						.pipe(Effect.mapError(mapJournalError("Failed placing external submission")));

					const submissionId = subAndTaskCommit._tag === "Committed" ? subAndTaskCommit.value : 0;
					const nextItem: ExternalInboxItem = {
						submissionId,
						requestId: envelope.requestId,
						entryId,
						kind: "input",
						whenBusy: effectiveWhenBusy,
						onAbort: envelope.onAbort ?? "withdraw",
						content: envelope.text,
						...(attachments.length > 0 ? { attachments } : {}),
						...origin,
						createdAt: now,
					};
					const inboxOp = yield* config.journal
						.read((tx) => {
							const liveInbox = readConversationDoc<ExternalInboxDocState>(
								tx,
								conversationId,
								EXTERNAL_INBOX_DOC_KIND,
								{ items: [] },
							);
							const alreadyPresent = liveInbox.items.some(
								(item) => item.submissionId === nextItem.submissionId,
							);
							const nextInbox: ExternalInboxDocState = {
								items: alreadyPresent ? liveInbox.items : [...liveInbox.items, nextItem],
							};
							return buildUpsertDocumentOp(
								tx,
								conversationId,
								EXTERNAL_INBOX_DOC_KIND,
								"latest",
								"initial",
								nextInbox,
							);
						})
						.pipe(Effect.mapError(mapJournalError("Failed preparing idle inbox update")));

					yield* config.journal
						.commitBatch(
							[
								inboxOp,
								{
									_tag: "UpsertTask",
									conversationId,
									kind: EXTERNAL_RUN_TASK_KIND,
									definitionVersion: 1,
									status: "queued",
									phase: "prepare",
									background: false,
									inputJson: JSON.stringify({
										conversationId,
										triggerEntryId: entryId,
										triggerSubmissionId: submissionId,
										...origin,
										...(envelope.data ? { data: envelope.data } : {}),
									}),
									checkpointJson: JSON.stringify({ phase: "prepare", turns: 0 }),
									createdMs: now,
									updatedMs: now,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError("Failed committing external run task")));

					return {
						requestId: envelope.requestId,
						submissionId,
						placed: "run" as const,
						duplicate: false,
						entryId,
					};
				}),
			);

		const dispatchPendingReview: ExternalHarnessRuntimeService["dispatchPendingReview"] = (
			conversationId,
			params,
		) =>
			Effect.gen(function* () {
				const now = nowMs();
				const reviewDoc = yield* config.journal
					.read((tx) =>
						readConversationDoc<BusReviewDocState>(tx, conversationId, BUS_REVIEW_DOC_KIND, {
							pending: {},
						}),
					)
					.pipe(Effect.mapError(mapJournalError("Failed reading pending review")));

				const item = reviewDoc.pending[params.reviewId];
				if (item?.status !== "pending") {
					return { dispatched: false };
				}

				const token = mintReviewDispatchToken(now);
				const delivered = yield* deliver(
					conversationId,
					{
						requestId: item.originRequestId,
						kind: item.kind,
						text: params.editedText ?? item.content,
						whenBusy: params.whenBusy ?? item.originalWhenBusy,
						onAbort: "withdraw",
						sender: { kind: "owner_device", id: params.deviceId, humanVerified: true },
						data: {
							...(item.entryData ?? {}),
							reviewId: item.reviewId,
							originRequestId: item.originRequestId,
							derivedFrom: [item.entryId],
						},
					},
					{ wantsReceipt: item.wantsReceipt, humanToken: token },
				);

				if (delivered.placed === "held") {
					return { dispatched: false };
				}

				const updatedItem: PendingOwnerReviewItem = {
					...item,
					status: "dispatched",
					...(delivered.submissionId !== undefined
						? { dispatchedSubmissionId: delivered.submissionId }
						: {}),
					resolvedAt: now,
				};
				const nextReviewDoc: BusReviewDocState = {
					pending: { ...reviewDoc.pending, [item.reviewId]: updatedItem },
				};
				const docOp = yield* config.journal
					.read((tx) =>
						buildUpsertDocumentOp(
							tx,
							conversationId,
							BUS_REVIEW_DOC_KIND,
							"latest",
							"initial",
							nextReviewDoc,
						),
					)
					.pipe(Effect.mapError(mapJournalError("Failed preparing dispatched review doc")));
				yield* config.journal
					.commitBatch([docOp], () => undefined)
					.pipe(Effect.mapError(mapJournalError("Failed committing dispatched review doc")));

				return {
					dispatched: true,
					...(delivered.submissionId !== undefined ? { submissionId: delivered.submissionId } : {}),
					requestId: item.originRequestId,
				};
			});

		const dismissPendingReview: ExternalHarnessRuntimeService["dismissPendingReview"] = (
			conversationId,
			reviewId,
		) =>
			Effect.gen(function* () {
				const now = nowMs();
				const reviewDoc = yield* config.journal
					.read((tx) =>
						readConversationDoc<BusReviewDocState>(tx, conversationId, BUS_REVIEW_DOC_KIND, {
							pending: {},
						}),
					)
					.pipe(Effect.mapError(mapJournalError("Failed reading pending review for dismiss")));

				const item = reviewDoc.pending[reviewId];
				if (item?.status !== "pending") {
					return { dismissed: false };
				}

				const updatedItem: PendingOwnerReviewItem = {
					...item,
					status: "withdrawn",
					resolvedAt: now,
				};
				const nextReviewDoc: BusReviewDocState = {
					pending: { ...reviewDoc.pending, [reviewId]: updatedItem },
				};
				const docOp = yield* config.journal
					.read((tx) =>
						buildUpsertDocumentOp(
							tx,
							conversationId,
							BUS_REVIEW_DOC_KIND,
							"latest",
							"initial",
							nextReviewDoc,
						),
					)
					.pipe(Effect.mapError(mapJournalError("Failed preparing dismissed review doc")));

				yield* config.journal
					.commitBatch(
						[
							docOp,
							{
								_tag: "AppendEntry",
								conversationId,
								kind: "notice",
								createdMs: now,
								payloadJson: JSON.stringify({
									kind: "hudson.notice",
									type: "pending_owner_review_dismissed",
									reviewId,
									originRequestId: item.originRequestId,
									resolvedAt: now,
								}),
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError("Failed committing dismissed review")));

				return {
					dismissed: true,
					originRequestId: item.originRequestId,
					wantsReceipt: item.wantsReceipt,
				};
			});

		const lookupReviewStatus: ExternalHarnessRuntimeService["lookupReviewStatus"] = (
			conversationId,
			originRequestId,
		) =>
			config.journal
				.read((tx) => {
					const reviewDoc = readConversationDoc<BusReviewDocState>(
						tx,
						conversationId,
						BUS_REVIEW_DOC_KIND,
						{ pending: {} },
					);
					const item = Object.values(reviewDoc.pending).find(
						(entry) => entry.originRequestId === originRequestId,
					);
					if (!item) return undefined;
					if (item.status === "pending") return { status: "queued" as const };
					if (item.status === "withdrawn") return { status: "aborted" as const };
					return {
						status: "dispatched" as const,
						...(item.dispatchedSubmissionId !== undefined
							? { dispatchedSubmissionId: item.dispatchedSubmissionId }
							: {}),
					};
				})
				.pipe(Effect.mapError(mapJournalError("Failed looking up review status")));

		const runExternalTask: ExternalHarnessRuntimeService["runExternalTask"] = (
			conversationId,
			taskId,
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					let runEnded = false;
					yield* Effect.addFinalizer(() =>
						runEnded
							? Effect.void
							: withInboxLock(
									conversationId,
									Effect.gen(function* () {
										const currentHandle = activeHandles.get(conversationId);
										if (currentHandle && currentHandle.taskId === taskId) {
											activeHandles.delete(conversationId);
										}
										if (!runEnded) {
											runEnded = true;
											yield* endExternalRun(config.journal, conversationId, taskId, "faulted", {
												detail: "External harness run exited before completion",
												...(config.emitRunEndEntry !== undefined
													? { emitRunEndEntry: config.emitRunEndEntry }
													: {}),
											}).pipe(Effect.ignore);
										}
									}),
								),
					);

					const setup = yield* config.journal
						.read((tx) => {
							const task = tx.getTask(taskId);
							const harnessDoc = readConversationDoc<HarnessDocState>(
								tx,
								conversationId,
								HARNESS_DOC_KIND,
								{ harness: "native" },
							);
							const sessionDoc = readConversationDoc<HarnessSessionDocState>(
								tx,
								conversationId,
								HARNESS_SESSION_DOC_KIND,
								{ hostId: "" },
							);
							const inboxDoc = readConversationDoc<ExternalInboxDocState>(
								tx,
								conversationId,
								EXTERNAL_INBOX_DOC_KIND,
								{ items: [] },
							);

							let triggerEntryId = 0;
							let triggerSubmissionId = 0;
							let humanVerified = false,
								mission: string | undefined;
							if (task) {
								try {
									const parsed = JSON.parse(task.input_json) as Record<string, unknown>;
									triggerEntryId =
										typeof parsed.triggerEntryId === "number" ? parsed.triggerEntryId : 0;
									triggerSubmissionId =
										typeof parsed.triggerSubmissionId === "number" ? parsed.triggerSubmissionId : 0;
									humanVerified = parsed.humanVerified === true;
									if (typeof parsed.mission === "string") mission = parsed.mission;
								} catch {
									// invariant(02 §2.1): tolerate malformed legacy input JSON and rely on inbox fallback
								}
							}

							const readyItems: ExternalInboxItem[] = [];
							for (const item of inboxDoc.items) {
								const sub = getSubmissionById(tx, item.submissionId);
								if (sub && (sub.status === "queued" || sub.status === "placed")) {
									readyItems.push(item);
								}
							}

							if (readyItems.length === 0 && triggerEntryId > 0) {
								const recent = tx.all<ThreadEntryRow>(
									"SELECT * FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 32",
									conversationId,
								);
								const triggerEntry = recent.find((entry) => entry.id === triggerEntryId);
								const recoveredText = triggerEntry ? extractEntryRecoveryText(triggerEntry) : "";
								if (recoveredText.length > 0) {
									readyItems.push({
										submissionId: triggerSubmissionId,
										requestId: `recover-${triggerSubmissionId}`,
										kind: "input",
										whenBusy: "follow_up",
										onAbort: "keep",
										humanVerified,
										...(mission ? { mission } : {}),
										entryId: triggerEntryId,
										content: recoveredText,
										createdAt: nowMs(),
									});
								}
							}

							return {
								harnessDoc,
								sessionDoc,
								autonomy: resolveHarnessAutonomy(harnessDoc),
								readyItems,
								triggerEntryId,
								humanVerified,
								mission,
							};
						})
						.pipe(Effect.mapError(mapJournalError("Failed snapshotting external task state")));

					if (setup.harnessDoc.harness === "native") {
						yield* withInboxLock(
							conversationId,
							Effect.gen(function* () {
								yield* endExternalRun(config.journal, conversationId, taskId, "faulted", {
									detail: "External run task invoked on a native conversation",
									turns: 0,
									...(config.emitRunEndEntry !== undefined
										? { emitRunEndEntry: config.emitRunEndEntry }
										: {}),
								});
								runEnded = true;
							}),
						);
						return {
							taskId,
							outcome: "faulted" as const,
							turns: 0,
							detail: "External run task invoked on a native conversation",
						};
					}

					const harnessKind: ExternalHarnessKind = setup.harnessDoc.harness;
					const cwd = yield* config.cwdForConversation(conversationId);
					const bridgeInfo = config.mcpBridgeForConversation
						? yield* config.mcpBridgeForConversation(conversationId, taskId)
						: undefined;

					yield* config.journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId,
									status: "running",
									phase: "spawn",
									checkpointJson: JSON.stringify({ phase: "spawn", turns: 0 }),
									updatedMs: nowMs(),
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError("Failed transitioning external task to spawn")));

					const turnAbort = new AbortController();
					const session = yield* config
						.openDriver(
							harnessKind,
							{
								harness: harnessKind,
								threadId: config.threadId,
								conversationId: conversationId as ConversationId,
								cwd,
								...(setup.harnessDoc.model ? { model: setup.harnessDoc.model } : {}),
								...(Schema.is(ThinkingLevelSchema)(setup.harnessDoc.effort)
									? { effort: setup.harnessDoc.effort }
									: {}),
								...(setup.harnessDoc.mode ? { permissionMode: setup.harnessDoc.mode } : {}),
								...(setup.sessionDoc.nativeSessionId
									? { resumeSessionId: setup.sessionDoc.nativeSessionId }
									: {}),
								...(setup.sessionDoc.forkOrigin
									? { forkFromSessionId: setup.sessionDoc.forkOrigin.parentNativeSessionId }
									: {}),
								...(bridgeInfo
									? { mcpBridgeUrl: bridgeInfo.url, mcpBearerToken: bridgeInfo.bearerToken }
									: {}),
								...(config.accessLevel ? { accessLevel: config.accessLevel } : {}),
								...(config.accessLevel === "sealed" ? { sealed: true } : {}),
								signal: turnAbort.signal,
							},
							{ doc: setup.harnessDoc, taskId },
						)
						.pipe(
							Effect.catch((fault) =>
								Effect.gen(function* () {
									const storedErr = mapFaultToStoredHarnessError(fault, nowMs());
									const nextSession: HarnessSessionDocState = {
										...setup.sessionDoc,
										lastError: storedErr,
									};
									yield* withInboxLock(
										conversationId,
										Effect.gen(function* () {
											const docOp = yield* config.journal
												.read((tx) =>
													buildUpsertDocumentOp(
														tx,
														conversationId,
														HARNESS_SESSION_DOC_KIND,
														"latest",
														"initial",
														nextSession,
													),
												)
												.pipe(
													Effect.mapError(mapJournalError("Failed preparing driver error doc")),
												);
											yield* config.journal
												.commitBatch([docOp], () => undefined)
												.pipe(Effect.mapError(mapJournalError("Failed committing driver error")));
											yield* endExternalRun(config.journal, conversationId, taskId, "model_error", {
												detail: fault.message,
												turns: 0,
												...(config.emitRunEndEntry !== undefined
													? { emitRunEndEntry: config.emitRunEndEntry }
													: {}),
											});
											runEnded = true;
										}),
									);
									return yield* Effect.fail(
										new RunnerError({ code: "invalid_boot", message: fault.message }),
									);
								}),
							),
						);

					const steerLock = yield* Semaphore.make(1);
					const deliveredSteerIds = new Set<number>();
					let turnActive = false;

					const drainMidTurnSteers = (): Effect.Effect<void, RunnerError> =>
						steerLock.withPermits(1)(
							Effect.gen(function* () {
								if (!turnActive || !session.capabilities.midTurnSteer || !session.steerTurn) return;
								const candidates = yield* withInboxLock(
									conversationId,
									config.journal
										.read((tx) => {
											const inbox = readConversationDoc<ExternalInboxDocState>(
												tx,
												conversationId,
												EXTERNAL_INBOX_DOC_KIND,
												{ items: [] },
											);
											const eligible: ExternalInboxItem[] = [];
											for (const item of inbox.items) {
												if (deliveredSteerIds.has(item.submissionId)) continue;
												if (item.whenBusy !== "steer" && item.kind !== "steer") continue;
												if (lacksOrigin(setup.autonomy, item)) continue;
												const sub = getSubmissionById(tx, item.submissionId);
												if (sub && (sub.status === "queued" || sub.status === "placed")) {
													eligible.push(item);
												}
											}
											return eligible;
										})
										.pipe(Effect.mapError(mapJournalError("Failed reading mid-turn steer inbox"))),
								);

								if (candidates.length === 0) return;

								for (const steer of candidates) {
									const steerToken = steer.humanVerified
										? `ht_steer_${hexEncode(randomBytes(6))}`
										: undefined;
									if (lacksOrigin(setup.autonomy, steer)) continue;

									const now = nowMs();
									// invariant(02 §2.1): serialize inbox read+remove+commit under inboxLock so concurrent deliver calls are never overwritten before mid-turn steer dispatch.
									const claimOutcome = yield* withInboxLock(
										conversationId,
										Effect.gen(function* () {
											const prepared = yield* config.journal
												.read((tx) => {
													const inbox = readConversationDoc<ExternalInboxDocState>(
														tx,
														conversationId,
														EXTERNAL_INBOX_DOC_KIND,
														{ items: [] },
													);
													const stillPresent = inbox.items.some(
														(item) => item.submissionId === steer.submissionId,
													);
													if (!stillPresent) return undefined;
													const remaining: ExternalInboxDocState = {
														items: inbox.items.filter(
															(item) => item.submissionId !== steer.submissionId,
														),
													};
													return buildUpsertDocumentOp(
														tx,
														conversationId,
														EXTERNAL_INBOX_DOC_KIND,
														"latest",
														"initial",
														remaining,
													);
												})
												.pipe(
													Effect.mapError(mapJournalError("Failed preparing steer inbox removal")),
												);
											if (!prepared) return undefined;

											const commitOps: JournalOp[] = [prepared];
											if (steer.entryId === undefined) {
												commitOps.push({
													_tag: "AppendEntry",
													conversationId,
													kind: "user",
													createdMs: now,
													payloadJson: JSON.stringify({
														requestId: steer.requestId,
														model: [{ role: "user", content: steer.content ?? "", timestamp: now }],
														delivery: "steer",
													}),
													searchText: steer.content ?? "",
												});
											}
											commitOps.push({
												_tag: "SettleSubmissions",
												submissionIds: [steer.submissionId],
												status: "placed",
											});

											const committed = yield* config.journal
												.commitBatch(commitOps, (applied) => {
													for (const out of applied.outcomes) {
														if (out._tag === "AppendEntry") return out.entryId;
													}
													return steer.entryId;
												})
												.pipe(Effect.mapError(mapJournalError("Failed committing mid-turn steer")));

											if (committed._tag === "PartialPrefix") {
												return yield* Effect.fail(
													new RunnerError({
														code: "storage_failed",
														message: `Failed committing mid-turn steer ${steer.requestId}: ${committed.reason.message}`,
													}),
												);
											}
											return { mintedEntryId: committed.value };
										}),
									);
									if (!claimOutcome) continue;

									const mintedEntryId = claimOutcome.mintedEntryId;
									const steerExit = yield* Effect.exit(
										session.steerTurn({
											text: steer.content ?? "",
											...(steerToken ? { humanToken: steerToken } : {}),
											...(steer.mission ? { mission: steer.mission } : {}),
										}),
									);
									if (!Exit.isSuccess(steerExit)) {
										// invariant(02 §2.1): restore unaccepted steer item to inbox under inboxLock with its entryId so post-turn follow-up delivers it once without duplicating entries or clobbering concurrent deliveries.
										const restoredItem: ExternalInboxItem =
											mintedEntryId !== undefined ? { ...steer, entryId: mintedEntryId } : steer;
										yield* withInboxLock(
											conversationId,
											Effect.gen(function* () {
												const restoreOp = yield* config.journal
													.read((tx) => {
														const inbox = readConversationDoc<ExternalInboxDocState>(
															tx,
															conversationId,
															EXTERNAL_INBOX_DOC_KIND,
															{ items: [] },
														);
														const exists = inbox.items.some(
															(item) => item.submissionId === restoredItem.submissionId,
														);
														const nextItems = exists ? inbox.items : [restoredItem, ...inbox.items];
														return buildUpsertDocumentOp(
															tx,
															conversationId,
															EXTERNAL_INBOX_DOC_KIND,
															"latest",
															"initial",
															{ items: nextItems } satisfies ExternalInboxDocState,
														);
													})
													.pipe(Effect.mapError(mapJournalError("Failed preparing steer restore")));
												yield* config.journal
													.commitBatch([restoreOp], () => undefined)
													.pipe(
														Effect.mapError(mapJournalError("Failed committing steer restore")),
													);
											}),
										);
										break;
									}
									deliveredSteerIds.add(steer.submissionId);
								}
							}),
						);

					const inboxWakeQueue = yield* Queue.sliding<void>(1);
					const inboxWorkerFiber = yield* Effect.forkScoped(
						Effect.forever(
							Queue.take(inboxWakeQueue).pipe(
								Effect.andThen(drainMidTurnSteers().pipe(Effect.ignore)),
							),
						).pipe(Effect.catchCause(() => Effect.void)),
					);

					const handle: ActiveExternalHandle = {
						conversationId,
						taskId,
						session,
						abortController: turnAbort,
						notifyInbox: () => {
							if (!turnActive) return;
							Queue.offerUnsafe(inboxWakeQueue, undefined);
						},
					};
					activeHandles.set(conversationId, handle);

					yield* Effect.addFinalizer(() =>
						Effect.gen(function* () {
							const current = activeHandles.get(conversationId);
							if (current && current.taskId === taskId) {
								activeHandles.delete(conversationId);
							}
							yield* Queue.shutdown(inboxWakeQueue);
							yield* Fiber.interrupt(inboxWorkerFiber).pipe(Effect.ignore);
						}),
					);

					const activeProcess = session.processIdentity();
					let sessionDocState: HarnessSessionDocState = {
						...setup.sessionDoc,
						hostId: config.hostId,
						...(activeProcess ? { activeProcess } : {}),
						...(config.accessRevision !== undefined
							? { lastAccessRevision: config.accessRevision }
							: {}),
					};

					const consumedIds = new Set(setup.readyItems.map((item) => item.submissionId));
					yield* withInboxLock(
						conversationId,
						Effect.gen(function* () {
							const startupNow = nowMs();
							const startupOps = yield* config.journal
								.read((tx) => {
									const inbox = readConversationDoc<ExternalInboxDocState>(
										tx,
										conversationId,
										EXTERNAL_INBOX_DOC_KIND,
										{ items: [] },
									);
									const remaining: ExternalInboxDocState = {
										items: inbox.items.filter((item) => !consumedIds.has(item.submissionId)),
									};
									const ops: JournalOp[] = [
										buildUpsertDocumentOp(
											tx,
											conversationId,
											HARNESS_SESSION_DOC_KIND,
											"latest",
											"initial",
											sessionDocState,
										),
										buildUpsertDocumentOp(
											tx,
											conversationId,
											EXTERNAL_INBOX_DOC_KIND,
											"latest",
											"initial",
											remaining,
										),
										{
											_tag: "TransitionTask",
											taskId,
											status: "running",
											phase: "running",
											checkpointJson: JSON.stringify({ phase: "running", turns: 0 }),
											updatedMs: startupNow,
										} satisfies JournalOp,
									];
									const queuedToPlace: number[] = [];
									for (const item of setup.readyItems) {
										const sub =
											item.submissionId > 0 ? getSubmissionById(tx, item.submissionId) : undefined;
										if (item.entryId === undefined && sub?.placed_entry_id === null) {
											ops.push({
												_tag: "AppendEntry",
												conversationId,
												kind: "user",
												createdMs: startupNow,
												payloadJson: JSON.stringify({
													requestId: item.requestId,
													model: [
														{ role: "user", content: item.content ?? "", timestamp: startupNow },
													],
													delivery: item.whenBusy === "steer" ? "steer" : "follow_up",
												}),
												searchText: item.content ?? "",
											});
										}
										if (sub && sub.status === "queued") {
											queuedToPlace.push(sub.id);
										}
									}
									if (queuedToPlace.length > 0) {
										ops.push({
											_tag: "SettleSubmissions",
											submissionIds: queuedToPlace,
											status: "placed",
										});
									}
									return ops;
								})
								.pipe(Effect.mapError(mapJournalError("Failed preparing external startup commit")));

							yield* config.journal
								.commitBatch(startupOps, () => undefined)
								.pipe(Effect.mapError(mapJournalError("Failed committing external startup state")));
						}),
					);

					let handoffPrefix: string | undefined;
					if (canAttemptHandoffDelivery(sessionDocState.handoff) && sessionDocState.handoff) {
						// invariant(02 §2.1): commit prepared -> pending before sending handoff capsule externally.
						const pendingHandoff = yield* transitionHandoffState(
							sessionDocState.handoff,
							"pending",
						);
						sessionDocState = { ...sessionDocState, handoff: pendingHandoff };
						const pendingOp = yield* config.journal
							.read((tx) =>
								buildUpsertDocumentOp(
									tx,
									conversationId,
									HARNESS_SESSION_DOC_KIND,
									"latest",
									"initial",
									sessionDocState,
								),
							)
							.pipe(Effect.mapError(mapJournalError("Failed preparing pending handoff")));
						yield* config.journal
							.commitBatch([pendingOp], () => undefined)
							.pipe(Effect.mapError(mapJournalError("Failed committing pending handoff")));

						const summaryText = pendingHandoff.summaryText ?? "";
						if (session.capabilities.historyInjection && session.injectHistory) {
							const injected = yield* session
								.injectHistory(summaryText)
								.pipe(Effect.orElseSucceed(() => false));
							if (injected) {
								const finalHandoff = yield* transitionHandoffState(pendingHandoff, "injected");
								sessionDocState = { ...sessionDocState, handoff: finalHandoff };
								const afterOp = yield* config.journal
									.read((tx) =>
										buildUpsertDocumentOp(
											tx,
											conversationId,
											HARNESS_SESSION_DOC_KIND,
											"latest",
											"initial",
											sessionDocState,
										),
									)
									.pipe(
										Effect.mapError(mapJournalError("Failed preparing post-injection handoff")),
									);
								yield* config.journal
									.commitBatch([afterOp], () => undefined)
									.pipe(
										Effect.mapError(mapJournalError("Failed committing post-injection handoff")),
									);
							} else {
								// invariant(02 §2.1): keep handoff in pending until inline prompt delivery is observed on the turn stream.
								handoffPrefix = summaryText;
							}
						} else {
							handoffPrefix = summaryText;
						}
					}

					const projector = new HudsonTranscriptProjector({
						harness: harnessKind,
						modelId: setup.harnessDoc.model ?? harnessKind,
						nowMs,
						...(config.writeBlob ? { writeBlob: config.writeBlob } : {}),
					});
					let usageAttempts = 0;

					const publishLivePartial = (streaming: boolean, lastOutcome?: RunOutcomeKind) => {
						const liveView = config.liveView;
						if (!liveView) return Effect.void;
						return Effect.gen(function* () {
							const current = yield* liveView.currentState();
							const { activeRunTaskId: _prevTaskId, ...restCurrent } = current;
							const nextState: HudsonLiveViewState = {
								...restCurrent,
								rev: current.rev + 1,
								streaming,
								activeToolCount: projector.activeToolCount,
								partialText: projector.partialText,
								partialThinking: projector.partialThinking,
								...(streaming ? { activeRunTaskId: taskId } : {}),
								...(lastOutcome ? { lastOutcome } : {}),
							};
							yield* liveView.publishState(nextState);
						});
					};

					let currentItems: readonly ExternalInboxItem[] = setup.readyItems;
					let appliedHandoff = false;
					let turns = 0;
					const runState: {
						outcome: ExternalRunOutcome;
						detail: string | undefined;
						lastAssistantEntryId: number | undefined;
					} = {
						outcome: "model_error",
						detail: undefined,
						lastAssistantEntryId: undefined,
					};

					for (;;) {
						if (turnAbort.signal.aborted) {
							runState.outcome = "aborted";
							break;
						}
						const promptBody = currentItems
							.map((item) => item.content ?? "")
							.filter((text) => text.length > 0)
							.join("\n\n");
						const hasHuman = setup.humanVerified || currentItems.some((item) => item.humanVerified);
						const mission = hasHuman
							? undefined
							: (currentItems.find((item) => item.mission)?.mission ?? setup.mission);
						if (
							mission
								? config.missionCurrent && !(yield* config.missionCurrent(mission))
								: setup.autonomy === "interactive_only" && !hasHuman
						) {
							runState.outcome = "faulted";
							runState.detail = mission
								? "This assignment has ended."
								: "Refused non-human turn on interactive_only harness";
							break;
						}

						const attachments = yield* materializeAttachments(currentItems);
						const memoryPrefix = config.memoryPrefixForConversation
							? yield* config.memoryPrefixForConversation(conversationId)
							: undefined;
						const promptText = formatTurnPromptText({
							prompt: promptBody,
							attachments,
							...(memoryPrefix ? { memoryPrefix } : {}),
							...(!appliedHandoff && handoffPrefix ? { handoffPrefix } : {}),
						});
						const images = attachments
							.filter(
								(att): att is Extract<TurnPromptAttachment, { readonly kind: "image" }> =>
									att.kind === "image",
							)
							.map((img) => ({ mediaType: img.mimeType, dataBase64: img.dataBase64 }));

						projector.beginRound();
						turns += 1;

						let pendingThinking = "";
						let pendingText = "";
						let lastFlushAt = nowMs();
						let quietTimerFiber: Fiber.Fiber<void, never> | undefined;
						const flushLock = yield* Semaphore.make(1);

						const cancelQuietTimer = Effect.gen(function* () {
							if (quietTimerFiber) {
								const fiber = quietTimerFiber;
								quietTimerFiber = undefined;
								yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
							}
						});

						const flushPendingDeltas = (fromTimer = false): Effect.Effect<void> =>
							flushLock.withPermits(1)(
								Effect.gen(function* () {
									if (!fromTimer) {
										yield* cancelQuietTimer;
									}
									if (!pendingThinking && !pendingText) return;
									const thinkingChunk = pendingThinking;
									const textChunk = pendingText;
									pendingThinking = "";
									pendingText = "";
									lastFlushAt = nowMs();
									if (thinkingChunk) projector.applyStreamingDelta("thinking", thinkingChunk);
									if (textChunk) projector.applyStreamingDelta("text", textChunk);
									yield* publishLivePartial(true);
								}),
							);

						const commitInlineHandoffDelivered = (): Effect.Effect<void, RunnerError> =>
							Effect.gen(function* () {
								if (!handoffPrefix || sessionDocState.handoff?.state !== "pending") return;
								const deliveredHandoff = yield* transitionHandoffState(
									sessionDocState.handoff,
									"inline",
								).pipe(Effect.orElseSucceed(() => sessionDocState.handoff));
								sessionDocState = {
									...sessionDocState,
									...(deliveredHandoff ? { handoff: deliveredHandoff } : {}),
								};
								const handoffOp = yield* config.journal
									.read((tx) =>
										buildUpsertDocumentOp(
											tx,
											conversationId,
											HARNESS_SESSION_DOC_KIND,
											"latest",
											"initial",
											sessionDocState,
										),
									)
									.pipe(Effect.mapError(mapJournalError("Failed preparing inline handoff commit")));
								yield* config.journal
									.commitBatch([handoffOp], () => undefined)
									.pipe(Effect.mapError(mapJournalError("Failed committing inline handoff")));
							});

						let sweptStartupSteers = false;
						const turnStream = session.runTurn({
							promptText,
							...(images.length > 0 ? { images } : {}),
							...(hasHuman ? { humanToken: `ht_turn_${hexEncode(randomBytes(6))}` } : {}),
							...(mission ? { mission } : {}),
							signal: turnAbort.signal,
						});

						const streamExit = yield* Effect.exit(
							Stream.runForEach(turnStream, (event) =>
								Effect.gen(function* () {
									if (!appliedHandoff && event._tag !== "SessionBound" && event._tag !== "Error") {
										appliedHandoff = true;
										yield* commitInlineHandoffDelivered();
									}
									if (
										!sweptStartupSteers &&
										event._tag !== "TurnCompleted" &&
										event._tag !== "Error"
									) {
										sweptStartupSteers = true;
										turnActive = true;
										yield* drainMidTurnSteers().pipe(Effect.ignore);
									}

									if (event._tag === "TextDelta" || event._tag === "ThinkingDelta") {
										if (event._tag === "TextDelta") pendingText += event.delta;
										else pendingThinking += event.delta;
										const buffered = pendingText.length + pendingThinking.length;
										const elapsed = nowMs() - lastFlushAt;
										if (buffered >= LIVE_PARTIAL_FLUSH_CHARS || elapsed >= LIVE_PARTIAL_FLUSH_MS) {
											yield* flushPendingDeltas();
										} else if (!quietTimerFiber) {
											quietTimerFiber = yield* Effect.forkDetach(
												Effect.sleep(Duration.millis(LIVE_PARTIAL_FLUSH_MS)).pipe(
													Effect.andThen(
														Effect.sync(() => {
															quietTimerFiber = undefined;
														}),
													),
													Effect.andThen(flushPendingDeltas(true)),
													Effect.asVoid,
												),
											);
										}
										return;
									}

									yield* flushPendingDeltas();

									if (event._tag === "SessionBound") {
										sessionDocState = {
											...sessionDocState,
											nativeSessionId: event.nativeSessionId,
											...(event.version ? { cliVersion: event.version } : {}),
										};
										const op = yield* config.journal
											.read((tx) =>
												buildUpsertDocumentOp(
													tx,
													conversationId,
													HARNESS_SESSION_DOC_KIND,
													"latest",
													"initial",
													sessionDocState,
												),
											)
											.pipe(Effect.mapError(mapJournalError("Failed preparing session bound doc")));
										yield* config.journal
											.commitBatch([op], () => undefined)
											.pipe(Effect.mapError(mapJournalError("Failed committing session bound")));
									} else if (event._tag === "ToolStart") {
										projector.applyToolStart(event);
										yield* publishLivePartial(true);
									} else if (event._tag === "ToolUpdate") {
										yield* publishLivePartial(true);
									} else if (event._tag === "ToolEnd") {
										if (event.parentCallId) {
											projector.applyNestedToolEnd(
												event.parentCallId,
												event.callId,
												event.output,
												event.isError,
											);
											yield* publishLivePartial(true);
											return;
										}
										const assistantMsg = projector.buildAssistantMessage("toolUse");
										const toolResult = yield* projector.buildToolResult(event);
										const ops: JournalOp[] = [];
										if (assistantMsg) {
											ops.push({
												_tag: "AppendEntry",
												conversationId,
												kind: "assistant",
												byTaskId: taskId,
												createdMs: assistantMsg.timestamp,
												payloadJson: JSON.stringify({
													model: [assistantMsg],
													harness: harnessKind,
													modelId: assistantMsg.model,
													stopReason: "toolUse",
												}),
												searchText: projector.partialText,
											});
										}
										ops.push({
											_tag: "AppendEntry",
											conversationId,
											kind: "tool_result",
											byTaskId: taskId,
											createdMs: toolResult.timestamp,
											payloadJson: JSON.stringify({
												model: [toolResult],
												toolCallId: toolResult.toolCallId,
												toolName: toolResult.toolName,
												originTool: toolResult.originTool,
												isError: toolResult.isError,
											}),
										});
										const committed = yield* config.journal
											.commitBatch(ops, (applied) => {
												if (assistantMsg && applied.outcomes[0]?._tag === "AppendEntry") {
													return applied.outcomes[0].entryId;
												}
												return undefined;
											})
											.pipe(Effect.mapError(mapJournalError("Failed committing tool round")));
										if (committed._tag === "Committed" && committed.value !== undefined) {
											runState.lastAssistantEntryId = committed.value;
										}
										projector.beginRound();
										yield* publishLivePartial(true);
									} else if (event._tag === "PlanUpdate") {
										const todosDoc = {
											version: 1,
											plan: event.items.map((item) => ({
												id: item.id,
												step: item.title,
												status: item.status,
											})),
											updatedAt: projector.nextTimestamp(),
										};
										const op = yield* config.journal
											.read((tx) =>
												buildUpsertDocumentOp(
													tx,
													conversationId,
													TODOS_DOC_KIND,
													"latest",
													"initial",
													todosDoc,
												),
											)
											.pipe(Effect.mapError(mapJournalError("Failed preparing todos update")));
										yield* config.journal
											.commitBatch([op], () => undefined)
											.pipe(Effect.mapError(mapJournalError("Failed committing todos update")));
									} else if (event._tag === "Usage") {
										const deltaUsage = projector.applyUsage(event);
										const usageOp = yield* config.journal
											.read((tx) => {
												const existing = readConversationDoc<{
													readonly models?: Record<
														string,
														{
															readonly input: number;
															readonly output: number;
															readonly cacheRead: number;
															readonly cacheWrite: number;
															readonly totalTokens: number;
														}
													>;
												}>(tx, conversationId, USAGE_DOC_KIND, { models: {} });
												const models = { ...(existing.models ?? {}) };
												const prev = models[deltaUsage.key] ?? {
													input: 0,
													output: 0,
													cacheRead: 0,
													cacheWrite: 0,
													totalTokens: 0,
												};
												const input = prev.input + deltaUsage.input;
												const output = prev.output + deltaUsage.output;
												const cacheRead = prev.cacheRead + deltaUsage.cacheRead;
												const cacheWrite = prev.cacheWrite + deltaUsage.cacheWrite;
												models[deltaUsage.key] = {
													input,
													output,
													cacheRead,
													cacheWrite,
													totalTokens: input + output + cacheRead + cacheWrite,
												};
												return buildUpsertDocumentOp(
													tx,
													conversationId,
													USAGE_DOC_KIND,
													"latest",
													"initial",
													{ models },
												);
											})
											.pipe(Effect.mapError(mapJournalError("Failed preparing usage update")));
										usageAttempts += 1;
										yield* config.journal
											.commitBatch(
												[
													usageOp,
													{
														_tag: "RecordUsageAttempt",
														conversationId,
														taskId,
														attempt: usageAttempts,
														settlementKey: `external:${taskId}:${usageAttempts}`,
														providerId: EXTERNAL_USAGE_PROVIDERS[harnessKind],
														modelId: setup.harnessDoc.model ?? harnessKind,
														outcome: "completed",
														inputTokens: event.usage.inputTokens ?? null,
														outputTokens: event.usage.outputTokens ?? null,
														cachedTokens: event.usage.cachedTokens ?? null,
														reasoningTokens: event.usage.reasoningTokens ?? null,
													},
												],
												() => undefined,
											)
											.pipe(Effect.mapError(mapJournalError("Failed committing usage update")));
									} else if (event._tag === "Error") {
										sessionDocState = {
											...sessionDocState,
											lastError: mapFaultToStoredHarnessError(event.fault, nowMs()),
										};
										const op = yield* config.journal
											.read((tx) =>
												buildUpsertDocumentOp(
													tx,
													conversationId,
													HARNESS_SESSION_DOC_KIND,
													"latest",
													"initial",
													sessionDocState,
												),
											)
											.pipe(Effect.mapError(mapJournalError("Failed preparing session error")));
										yield* config.journal
											.commitBatch([op], () => undefined)
											.pipe(Effect.mapError(mapJournalError("Failed committing session error")));
									} else if (event._tag === "TurnCompleted") {
										turnActive = false;
										runState.outcome = event.outcome;
										runState.detail = event.detail;
										const stopReason =
											event.outcome === "answered"
												? "stop"
												: event.outcome === "interrupted"
													? "aborted"
													: "error";
										const assistantMsg = projector.buildAssistantMessage(stopReason);
										const ops: JournalOp[] = [];
										if (assistantMsg) {
											ops.push({
												_tag: "AppendEntry",
												conversationId,
												kind: "assistant",
												byTaskId: taskId,
												createdMs: assistantMsg.timestamp,
												payloadJson: JSON.stringify({
													model: [assistantMsg],
													harness: harnessKind,
													modelId: assistantMsg.model,
													stopReason,
												}),
												searchText: projector.partialText,
											});
										}
										if (event.nativeSessionId) {
											sessionDocState = {
												...sessionDocState,
												nativeSessionId: event.nativeSessionId,
											};
											const sessionOp = yield* config.journal
												.read((tx) =>
													buildUpsertDocumentOp(
														tx,
														conversationId,
														HARNESS_SESSION_DOC_KIND,
														"latest",
														"initial",
														sessionDocState,
													),
												)
												.pipe(
													Effect.mapError(mapJournalError("Failed preparing session complete doc")),
												);
											ops.push(sessionOp);
										}
										if (ops.length > 0) {
											const committed = yield* config.journal
												.commitBatch(ops, (applied) => {
													if (assistantMsg && applied.outcomes[0]?._tag === "AppendEntry") {
														return applied.outcomes[0].entryId;
													}
													return undefined;
												})
												.pipe(
													Effect.mapError(mapJournalError("Failed committing turn completion")),
												);
											if (committed._tag === "Committed" && committed.value !== undefined) {
												runState.lastAssistantEntryId = committed.value;
											}
										}
										projector.clearRound();
										yield* publishLivePartial(false, outcomeToRunOutcomeKind(runState.outcome));
									}
								}),
							).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										turnActive = false;
									}).pipe(Effect.andThen(flushPendingDeltas())),
								),
							),
						);

						if (!Exit.isSuccess(streamExit)) {
							const reason = streamExit.cause.reasons[0];
							const rawErr =
								reason && "error" in reason
									? reason.error
									: reason && "defect" in reason
										? reason.defect
										: undefined;
							if (turnAbort.signal.aborted) {
								runState.outcome = "aborted";
								runState.detail = "Interrupted by owner";
							} else {
								runState.outcome = "model_error";
								runState.detail =
									rawErr instanceof Error ? rawErr.message : String(rawErr ?? "Stream error");
							}
							const partialAssistant = projector.buildAssistantMessage(
								runState.outcome === "aborted" ? "aborted" : "error",
							);
							if (partialAssistant) {
								yield* config.journal
									.commitBatch(
										[
											{
												_tag: "AppendEntry",
												conversationId,
												kind: "assistant",
												byTaskId: taskId,
												createdMs: partialAssistant.timestamp,
												payloadJson: JSON.stringify({
													model: [partialAssistant],
													harness: harnessKind,
													modelId: partialAssistant.model,
													stopReason: partialAssistant.stopReason,
												}),
												searchText: projector.partialText,
											},
										],
										() => undefined,
									)
									.pipe(Effect.ignore);
								projector.clearRound();
							}
							yield* publishLivePartial(false, outcomeToRunOutcomeKind(runState.outcome));
							break;
						}

						if (runState.outcome !== "answered" || turnAbort.signal.aborted) break;

						const followUps = yield* steerLock.withPermits(1)(
							withInboxLock(
								conversationId,
								Effect.gen(function* () {
									const inboxSnapshot = yield* config.journal
										.read((tx) => {
											const inbox = readConversationDoc<ExternalInboxDocState>(
												tx,
												conversationId,
												EXTERNAL_INBOX_DOC_KIND,
												{ items: [] },
											);
											const openSubs = listOpenSubmissions(tx, conversationId);
											const ready: ExternalInboxItem[] = [];
											const seenIds = new Set<number>();
											for (const item of inbox.items) {
												if (deliveredSteerIds.has(item.submissionId)) continue;
												const sub = getSubmissionById(tx, item.submissionId);
												if (sub && (sub.status === "queued" || sub.status === "placed")) {
													ready.push(item);
													seenIds.add(item.submissionId);
												}
											}
											for (const sub of openSubs) {
												if (sub.status !== "queued") continue;
												if (deliveredSteerIds.has(sub.id) || seenIds.has(sub.id)) continue;
												ready.push(reconstructInboxItemFromSubmission(sub));
												seenIds.add(sub.id);
											}
											const consumedSet = new Set(ready.map((item) => item.submissionId));
											const remainingInbox: ExternalInboxDocState = {
												items: inbox.items.filter((item) => !consumedSet.has(item.submissionId)),
											};
											return {
												ready,
												updateInboxOp:
													ready.length > 0
														? buildUpsertDocumentOp(
																tx,
																conversationId,
																EXTERNAL_INBOX_DOC_KIND,
																"latest",
																"initial",
																remainingInbox,
															)
														: undefined,
											};
										})
										.pipe(Effect.mapError(mapJournalError("Failed reading follow-up inbox")));

									if (inboxSnapshot.ready.length === 0) {
										const currentHandle = activeHandles.get(conversationId);
										if (currentHandle && currentHandle.taskId === taskId) {
											activeHandles.delete(conversationId);
										}
										yield* endExternalRun(
											config.journal,
											conversationId,
											taskId,
											runState.outcome,
											{
												turns,
												...(runState.lastAssistantEntryId !== undefined
													? { answerEntryId: runState.lastAssistantEntryId }
													: {}),
												...(runState.detail ? { detail: runState.detail } : {}),
												...(config.emitRunEndEntry !== undefined
													? { emitRunEndEntry: config.emitRunEndEntry }
													: {}),
											},
										);
										runEnded = true;
										return [] as readonly ExternalInboxItem[];
									}

									const now = nowMs();
									const followOps: JournalOp[] = inboxSnapshot.updateInboxOp
										? [inboxSnapshot.updateInboxOp]
										: [];
									for (const item of inboxSnapshot.ready) {
										if (item.entryId === undefined) {
											followOps.push({
												_tag: "AppendEntry",
												conversationId,
												kind: "user",
												createdMs: now,
												payloadJson: JSON.stringify({
													requestId: item.requestId,
													model: [{ role: "user", content: item.content ?? "", timestamp: now }],
													delivery: "follow_up",
												}),
												searchText: item.content ?? "",
											});
										}
										followOps.push({
											_tag: "SettleSubmissions",
											submissionIds: [item.submissionId],
											status: "placed",
										});
									}
									yield* config.journal
										.commitBatch(followOps, () => undefined)
										.pipe(Effect.mapError(mapJournalError("Failed placing follow-up items")));
									return inboxSnapshot.ready;
								}),
							),
						);

						if (followUps.length === 0) break;
						currentItems = followUps;
					}

					if (!runEnded) {
						yield* withInboxLock(
							conversationId,
							Effect.gen(function* () {
								const currentHandle = activeHandles.get(conversationId);
								if (currentHandle && currentHandle.taskId === taskId) {
									activeHandles.delete(conversationId);
								}
								yield* endExternalRun(config.journal, conversationId, taskId, runState.outcome, {
									turns,
									...(runState.lastAssistantEntryId !== undefined
										? { answerEntryId: runState.lastAssistantEntryId }
										: {}),
									...(runState.detail ? { detail: runState.detail } : {}),
									...(config.emitRunEndEntry !== undefined
										? { emitRunEndEntry: config.emitRunEndEntry }
										: {}),
								});
								runEnded = true;
							}),
						);
					}

					return {
						taskId,
						outcome: runState.outcome,
						turns,
						...(runState.lastAssistantEntryId !== undefined
							? { answerEntryId: runState.lastAssistantEntryId }
							: {}),
						...(runState.detail ? { detail: runState.detail } : {}),
					};
				}),
			);

		const interrupt: ExternalHarnessRuntimeService["interrupt"] = (conversationId, options) =>
			Effect.gen(function* () {
				const active = activeHandles.get(conversationId);
				if (!active) {
					return { interrupted: false };
				}
				// invariant(N3): drain-on-interrupt notifies driver interruptTurn and transitions task to drain before aborting.
				yield* config.journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: active.taskId,
								status: "running",
								phase: "drain",
								abortRequested: true,
								updatedMs: nowMs(),
							},
						],
						() => undefined,
					)
					.pipe(Effect.ignore);
				yield* active.session.interruptTurn().pipe(Effect.ignore);
				active.abortController.abort(new Error("Interrupted by owner"));
				if (options?.queuePolicy === "withdraw") {
					yield* withInboxLock(
						conversationId,
						endExternalRun(config.journal, conversationId, active.taskId, "aborted", {
							detail: "Interrupted by owner",
							forceWithdrawAll: true,
							...(config.emitRunEndEntry !== undefined
								? { emitRunEndEntry: config.emitRunEndEntry }
								: {}),
						}),
					).pipe(Effect.ignore);
				}
				return { interrupted: true };
			});

		const recover = (): Effect.Effect<number, RunnerError> =>
			recoverExternalRuns(config.journal, {
				...(config.emitRunEndEntry !== undefined
					? { emitRunEndEntry: config.emitRunEndEntry }
					: {}),
				...(config.bootId ? { expectedBootId: config.bootId } : { expectedBootId: config.hostId }),
				...(config.processProbe ? { probe: config.processProbe } : {}),
				hasActiveHandle: (convId, tId) => {
					const found = activeHandles.get(convId);
					if (!found) return false;
					return tId === undefined ? true : found.taskId === tId;
				},
			});

		return {
			deliver,
			dispatchPendingReview,
			dismissPendingReview,
			lookupReviewStatus,
			runExternalTask,
			interrupt,
			recover,
			activeHandle: (conversationId) => activeHandles.get(conversationId),
		};
	});
}

export function makeExternalHarnessRuntimeLayer(
	config: ExternalHarnessRuntimeConfig,
): Layer.Layer<ExternalHarnessRuntime> {
	return Layer.effect(ExternalHarnessRuntime, makeExternalHarnessRuntime(config));
}
