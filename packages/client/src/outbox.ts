import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { OutboxConflictError, PersistenceError } from "./errors.ts";
import {
	type AccountScopeKey,
	type ClientPersistenceService,
	type LeaseFence,
	makeSyntheticThreadKey,
	type OutboxRecordStatus,
	type StoredDraftRecord,
	type StoredOutboxRecord,
	type StoredUiReceiptRecord,
	scopePartition,
} from "./persistence.ts";
import type { LinkAccountLatch } from "./transport.ts";

export const MAILBOX_MAX_PER_HOST = 64;
export const NO_DELIVERY_DRAFT_RESTORE_THRESHOLD = 6;
const UNDO_STACK_MAX_ENTRIES = 20;

export type OutboxOperationKind =
	| "thread.create"
	| "thread.message"
	| "thread.interrupt"
	| "thread.visit"
	| "interaction.answer"
	| "queue.action"
	| "mutation";

export type OutboxSendOutcome =
	| { readonly kind: "applied"; readonly receipt?: unknown; readonly createdThreadId?: string }
	| { readonly kind: "rejected"; readonly reason: string }
	| { readonly kind: "unknown"; readonly connectedNoDelivery?: boolean; readonly reason?: string }
	| { readonly kind: "conflict"; readonly reason: string };

export type OutboxReconcileOutcome =
	| { readonly kind: "applied"; readonly receipt?: unknown; readonly createdThreadId?: string }
	| { readonly kind: "rejected"; readonly reason: string }
	| { readonly kind: "absent" }
	| { readonly kind: "unknown" };

type OutboxSettlement = Extract<OutboxSendOutcome, { readonly kind: "applied" | "rejected" }>;

export interface OutboxWirePort {
	readonly onSettled?: (requestId: string, outcome: OutboxSettlement) => Effect.Effect<void>;
	readonly accepts?: (record: StoredOutboxRecord) => boolean;
	readonly send: (record: StoredOutboxRecord) => Effect.Effect<OutboxSendOutcome>;
	readonly reconcile: (record: StoredOutboxRecord) => Effect.Effect<OutboxReconcileOutcome>;
	readonly putMailbox?: (
		hostId: string,
		requestId: string,
		payloadJson: string,
		operationKind: string,
	) => Effect.Effect<boolean>;
}

interface EnqueueOutboxRequest {
	readonly requestId: string;
	readonly hostId: string;
	readonly threadId: string | null;
	readonly localId?: string | null;
	readonly lane?: "thread" | "visit";
	readonly operationKind: OutboxOperationKind;
	readonly targetKey: string;
	readonly payload: unknown;
	readonly hasAttachments?: boolean;
	readonly replaceUnsentAnswer?: boolean;
	readonly clearDraftIfRevision?: { readonly threadKey: string; readonly revision: number };
}

export function isMailboxEligible(req: {
	readonly operationKind: string;
	readonly hasAttachments?: boolean;
}): boolean {
	if (req.operationKind === "interaction.answer" || req.operationKind === "thread.interrupt") {
		return true;
	}
	if (req.operationKind === "thread.message" && !req.hasAttachments) {
		return true;
	}
	return false;
}

export interface DurableOutboxService {
	readonly enqueue: (
		req: EnqueueOutboxRequest,
	) => Effect.Effect<StoredOutboxRecord, OutboxConflictError | PersistenceError>;
	readonly dispatchOnce: (
		ownerId: string,
		wire: OutboxWirePort,
		options?: { readonly leaseTtlMs?: number; readonly allowMailboxFallback?: boolean },
	) => Effect.Effect<
		{
			readonly dispatched: number;
			readonly applied: number;
			readonly uncertain: number;
			readonly blockedByHead: number;
			readonly restoredDrafts: number;
		},
		OutboxConflictError | PersistenceError
	>;
	readonly observeReceipt: (evidence: {
		readonly requestId: string;
		readonly source: "wire" | "channel";
		readonly status: "applied" | "rejected" | "failed";
		readonly createdThreadId?: string;
		readonly receipt?: unknown;
		readonly reason?: string;
	}) => Effect.Effect<StoredOutboxRecord | null, PersistenceError>;
	readonly latestUiReceipt: (
		operationKind: string,
		targetKey: string,
	) => Effect.Effect<StoredUiReceiptRecord | null, PersistenceError>;
	readonly getUiReceipt: (
		operationKind: string,
		targetKey: string,
		requestId: string,
	) => Effect.Effect<StoredUiReceiptRecord | null, PersistenceError>;
	readonly listPending: () => Effect.Effect<readonly StoredOutboxRecord[], PersistenceError>;
	readonly cancel: (
		requestId: string,
	) => Effect.Effect<
		{ readonly cancelled: boolean; readonly record: StoredOutboxRecord | null },
		OutboxConflictError | PersistenceError
	>;
	readonly editQueued: (
		requestId: string,
		payload: unknown,
	) => Effect.Effect<
		{ readonly updated: boolean; readonly record: StoredOutboxRecord | null },
		OutboxConflictError | PersistenceError
	>;
	readonly mailboxCount: (hostId: string) => Effect.Effect<number>;
}

export class DurableOutbox extends Context.Service<DurableOutbox, DurableOutboxService>()(
	"@hudson/client/DurableOutbox",
) {}

export function createDurableOutbox(
	scope: AccountScopeKey,
	persistence: ClientPersistenceService,
	accountLatch?: LinkAccountLatch,
): Effect.Effect<DurableOutboxService> {
	return Effect.gen(function* () {
		const mailboxCountsRef = yield* Ref.make<Map<string, number>>(new Map());
		const observedByRequestRef = yield* SynchronizedRef.make<
			Map<
				string,
				{
					readonly wire?: {
						readonly status: OutboxRecordStatus;
						readonly receiptJson: string | null;
					};
					readonly channel?: {
						readonly status: OutboxRecordStatus;
						readonly receiptJson: string | null;
					};
				}
			>
		>(new Map());

		const assertNotRevoked = Effect.gen(function* () {
			if (accountLatch && (yield* accountLatch.isRevoked())) {
				return yield* Effect.fail(
					new OutboxConflictError({
						code: "account_revoked",
						message: `Account ${scope.accountId} is revoked`,
					}),
				);
			}
		});

		const updateUiReceipt = (
			rec: StoredOutboxRecord,
			status: OutboxRecordStatus,
			createdId: string | null,
			detailJson: string | null,
		): Effect.Effect<void, PersistenceError> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const previousTargets =
					rec.receiptTargetKey === undefined
						? (yield* persistence.listUiReceipts(scope, rec.operationKind))
								.filter((receipt) => receipt.requestId === rec.requestId)
								.map((receipt) => receipt.targetKey)
						: [rec.receiptTargetKey];
				for (const targetKey of previousTargets.length > 0 ? previousTargets : [rec.threadKey]) {
					yield* persistence.putUiReceipt({
						accountId: rec.accountId,
						principalId: rec.principalId,
						operationKind: rec.operationKind,
						targetKey,
						requestId: rec.requestId,
						status,
						revision: rec.revision,
						createdId,
						detailJson,
						updatedAt: now,
					});
				}
			});

		const rekeyPayloadThreadId = (payloadJson: string, createdThreadId: string): string => {
			try {
				const parsed = JSON.parse(payloadJson) as unknown;
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					const rec = parsed as Readonly<Record<string, unknown>>;
					const hasThreadId = "threadId" in rec;
					const hasThread = "thread" in rec && typeof rec.thread === "string";
					if (hasThreadId || hasThread) {
						return canonicalJson({
							...rec,
							...(hasThreadId ? { threadId: createdThreadId } : {}),
							...(hasThread ? { thread: createdThreadId } : {}),
						});
					}
				}
			} catch {}
			return payloadJson;
		};

		const rekeyDependentOutboxRows = (
			settled: StoredOutboxRecord,
			rows?: readonly StoredOutboxRecord[],
			fence?: LeaseFence,
		): Effect.Effect<
			readonly { readonly index: number; readonly record: StoredOutboxRecord }[],
			PersistenceError
		> =>
			Effect.gen(function* () {
				if (
					settled.operationKind !== "thread.create" ||
					settled.createdThreadId === null ||
					(settled.localId === null && !settled.threadKey.startsWith("loc:"))
				) {
					return [];
				}
				const createdThreadId = settled.createdThreadId;
				const newThreadKey = makeSyntheticThreadKey(createdThreadId);
				const liveList = [...(yield* persistence.listOutbox(scope))];
				const rowIndexByRequestId = new Map<string, number>();
				if (rows !== undefined) {
					for (let i = 0; i < rows.length; i++) {
						const row = rows[i];
						if (row) rowIndexByRequestId.set(row.requestId, i);
					}
				}
				const updates: { readonly index: number; readonly record: StoredOutboxRecord }[] = [];
				for (const dep of liveList) {
					if (
						dep.requestId !== settled.requestId &&
						dep.threadId === null &&
						(dep.threadKey === settled.threadKey ||
							(settled.localId !== null && dep.localId === settled.localId))
					) {
						const nextPayloadJson = rekeyPayloadThreadId(dep.payloadJson, createdThreadId);
						const rekeyed = yield* persistence.casOutbox(
							scope,
							dep.requestId,
							dep.revision,
							{
								threadId: createdThreadId,
								threadKey: newThreadKey,
								...(nextPayloadJson !== dep.payloadJson ? { payloadJson: nextPayloadJson } : {}),
							},
							fence,
						);
						if (rekeyed) {
							const idx = rowIndexByRequestId.get(dep.requestId);
							if (idx !== undefined) {
								updates.push({ index: idx, record: rekeyed });
							}
						}
					}
				}
				return updates;
			});

		const restoreDraftBelowCurrent = (
			rec: StoredOutboxRecord,
		): Effect.Effect<boolean, PersistenceError> =>
			Effect.gen(function* () {
				let originalText = "";
				try {
					const parsed = JSON.parse(rec.payloadJson) as {
						readonly text?: unknown;
						readonly content?: unknown;
					};
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						if (typeof parsed.text === "string" && parsed.text.length > 0) {
							originalText = parsed.text;
						} else if (Array.isArray(parsed.content)) {
							originalText = parsed.content
								.flatMap((part) => {
									if (
										typeof part === "object" &&
										part !== null &&
										(part as { readonly type?: unknown }).type === "text" &&
										typeof (part as { readonly text?: unknown }).text === "string"
									) {
										return [(part as { readonly text: string }).text];
									}
									return [];
								})
								.join("\n");
						}
					}
				} catch {
					return false;
				}
				if (originalText.length === 0) return false;
				const now = yield* Clock.currentTimeMillis;
				const current = yield* persistence.getDraft(scope, rec.threadKey);
				const combinedText =
					current && current.text.length > 0 ? `${current.text}\n\n${originalText}` : originalText;
				const baseRev = current?.revision ?? 0;
				const nextRev = baseRev + 1;
				const attachmentsJson = current?.attachmentsJson ?? "[]";
				let parsedAttachments: readonly unknown[] = [];
				try {
					const maybe = JSON.parse(attachmentsJson) as unknown;
					if (Array.isArray(maybe)) parsedAttachments = maybe;
				} catch {}
				const restored: StoredDraftRecord = {
					accountId: scope.accountId,
					principalId: scope.principalId,
					threadKey: rec.threadKey,
					text: combinedText,
					revision: nextRev,
					departureGeneration: current?.departureGeneration ?? 0,
					attachmentsJson,
					reviewCommentsJson: current?.reviewCommentsJson ?? "[]",
					conflictSignature: sha256Hex(
						canonicalJson({
							rev: nextRev,
							text: combinedText,
							attachments: parsedAttachments,
						}),
					),
					updatedAt: now,
				};
				return yield* persistence.putDraft(restored, baseRev);
			});

		const service: DurableOutboxService = {
			enqueue: (req) =>
				Effect.gen(function* () {
					yield* assertNotRevoked;
					if (
						persistence.mode === "volatile" &&
						req.operationKind === "interaction.answer" &&
						req.payload &&
						typeof req.payload === "object" &&
						"decision" in req.payload
					)
						return yield* new PersistenceError({
							code: "io_failed",
							message: "Your answer was not saved. Durable device storage is unavailable.",
						});
					const now = yield* Clock.currentTimeMillis;
					const threadKey = makeSyntheticThreadKey(req.threadId, req.localId);
					const payloadJson = canonicalJson(req.payload ?? null);
					const record = yield* persistence.putOutbox(
						{
							accountId: scope.accountId,
							principalId: scope.principalId,
							requestId: req.requestId,
							hostId: req.hostId,
							threadKey,
							receiptTargetKey: req.targetKey,
							threadId: req.threadId,
							localId: req.localId ?? null,
							lane: req.lane ?? (req.operationKind === "thread.visit" ? "visit" : "thread"),
							operationKind: req.operationKind,
							payloadJson,
							status: "queued",
							revision: 1,
							createdAt: now,
							updatedAt: now,
							noDeliveryCount: 0,
							errorMessage: null,
							receiptJson: null,
							createdThreadId: null,
							mailboxEligible: isMailboxEligible(req),
						},
						req.clearDraftIfRevision,
						{
							accountId: scope.accountId,
							principalId: scope.principalId,
							operationKind: req.operationKind,
							targetKey: req.targetKey,
							requestId: req.requestId,
							status: "queued",
							revision: 1,
							createdId: null,
							detailJson: null,
						},
					);
					if (
						req.replaceUnsentAnswer &&
						req.operationKind === "interaction.answer" &&
						record.payloadJson !== payloadJson &&
						record.status === "queued" &&
						record.noDeliveryCount === 0
					) {
						const updated = yield* persistence.casOutbox(scope, req.requestId, record.revision, {
							payloadJson,
						});
						if (updated) return updated;
						return (yield* persistence.getOutbox(scope, req.requestId)) ?? record;
					}
					return record;
				}),
			dispatchOnce: (ownerId, wire, options) =>
				Effect.gen(function* () {
					yield* assertNotRevoked;
					const lockName = `hudson:outbox:${scopePartition(scope)}`;
					const token = yield* persistence.acquireLease(
						lockName,
						ownerId,
						options?.leaseTtlMs ?? 30_000,
					);
					if (!token) {
						return {
							dispatched: 0,
							applied: 0,
							uncertain: 0,
							blockedByHead: 0,
							restoredDrafts: 0,
						};
					}
					const fence: LeaseFence = {
						lockName: token.lockName,
						ownerId: token.ownerId,
						electionGeneration: token.electionGeneration,
					};

					return yield* Effect.ensuring(
						Effect.gen(function* () {
							const all = [...(yield* persistence.listOutbox(scope))];
							const activeHeads = new Set<string>();
							const rejectedHeads = new Set<string>();
							let dispatched = 0;
							let applied = 0;
							let uncertain = 0;
							let blockedByHead = 0;
							let restoredDrafts = 0;
							const settle = (
								record: StoredOutboxRecord,
								outcome: OutboxSettlement,
								headKey: string,
							) =>
								Effect.gen(function* () {
									const updates = yield* persistence.withTransaction(
										Effect.gen(function* () {
											if (outcome.kind === "rejected") {
												const rejected = yield* persistence.casOutbox(
													scope,
													record.requestId,
													record.revision,
													{ status: "rejected", errorMessage: outcome.reason },
													fence,
												);
												if (!rejected) return null;
												yield* updateUiReceipt(
													rejected,
													"rejected",
													null,
													JSON.stringify({ reason: outcome.reason }),
												);
												return [];
											}
											const settled = yield* persistence.casOutbox(
												scope,
												record.requestId,
												record.revision,
												{
													status: "applied",
													receiptJson:
														outcome.receipt !== undefined ? JSON.stringify(outcome.receipt) : null,
													...(outcome.createdThreadId !== undefined
														? { createdThreadId: outcome.createdThreadId }
														: {}),
												},
												fence,
											);
											if (!settled) return null;
											yield* updateUiReceipt(
												settled,
												"applied",
												settled.createdThreadId,
												settled.receiptJson,
											);
											return yield* rekeyDependentOutboxRows(settled, all, fence);
										}),
									);
									if (updates === null) return;
									for (const item of updates) all[item.index] = item.record;
									if (outcome.kind === "applied") applied += 1;
									else rejectedHeads.add(headKey);
									if (wire.onSettled) yield* wire.onSettled(record.requestId, outcome);
								});

							for (let idx = 0; idx < all.length; idx++) {
								const rec = all[idx];
								if (
									!rec ||
									(wire.accepts && !wire.accepts(rec)) ||
									rec.status === "applied" ||
									rec.status === "failed" ||
									rec.status === "conflict"
								) {
									continue;
								}
								const headKey =
									rec.operationKind === "interaction.answer"
										? `decision:${rec.threadKey}:${rec.requestId}`
										: rec.lane === "visit"
											? `visit:${rec.hostId}:${rec.threadKey}`
											: `thread:${rec.hostId}:${rec.threadKey}`;

								if (rec.status === "rejected") {
									if (rec.operationKind.startsWith("thread.")) rejectedHeads.add(headKey);
									continue;
								}
								if (rejectedHeads.has(headKey)) {
									blockedByHead += 1;
									continue;
								}
								if (activeHeads.has(headKey)) {
									blockedByHead += 1;
									continue;
								}
								activeHeads.add(headKey);

								if (rec.status === "uncertain" || rec.status === "sending") {
									yield* assertNotRevoked;
									const reconciled = yield* wire.reconcile(rec);
									if (reconciled.kind === "applied" || reconciled.kind === "rejected") {
										yield* settle(rec, reconciled, headKey);
										continue;
									}
									if (reconciled.kind === "unknown") {
										uncertain += 1;
										continue;
									}
								}

								yield* assertNotRevoked;
								// invariant(BP05-2.2): CAS claim -> record uncertainty BEFORE wire send so crash recovers under identical requestId
								const claimed = yield* persistence.casOutbox(
									scope,
									rec.requestId,
									rec.revision,
									{ status: "uncertain" },
									fence,
								);
								if (!claimed) continue;

								yield* assertNotRevoked;
								dispatched += 1;
								const outcome = yield* wire.send(claimed);
								if (outcome.kind === "applied" || outcome.kind === "rejected") {
									yield* settle(claimed, outcome, headKey);
								} else if (outcome.kind === "conflict") {
									const settled = yield* persistence.casOutbox(
										scope,
										claimed.requestId,
										claimed.revision,
										{ status: "conflict", errorMessage: outcome.reason },
										fence,
									);
									if (settled) {
										yield* updateUiReceipt(
											settled,
											"conflict",
											null,
											JSON.stringify({ reason: outcome.reason }),
										);
									}
								} else {
									const nextNoDelivery = outcome.connectedNoDelivery
										? claimed.noDeliveryCount + 1
										: claimed.noDeliveryCount;
									if (nextNoDelivery >= NO_DELIVERY_DRAFT_RESTORE_THRESHOLD) {
										const finalStatus: OutboxRecordStatus = "failed";
										const casAbortedSentinel = { _tag: "OutboxCasMissed" } as const;
										// invariant(BP05-2.2): restore draft and transition outbox row to terminal failed atomically in one transaction so retries never double-append
										const txOutcome = yield* persistence
											.withTransaction(
												Effect.gen(function* () {
													const restored = yield* restoreDraftBelowCurrent(claimed);
													const settled = yield* persistence.casOutbox(
														scope,
														claimed.requestId,
														claimed.revision,
														{
															status: finalStatus,
															noDeliveryCount: nextNoDelivery,
															errorMessage: outcome.reason ?? null,
														},
														fence,
													);
													if (!settled) {
														return yield* Effect.fail(casAbortedSentinel);
													}
													yield* updateUiReceipt(
														settled,
														finalStatus,
														null,
														outcome.reason ? JSON.stringify({ reason: outcome.reason }) : null,
													);
													return { restored };
												}),
											)
											.pipe(
												Effect.catchTag("OutboxCasMissed", () =>
													Effect.succeed({ restored: false }),
												),
											);
										if (txOutcome.restored) restoredDrafts += 1;
										uncertain += 1;
									} else {
										if (
											options?.allowMailboxFallback &&
											wire.putMailbox &&
											claimed.mailboxEligible
										) {
											const curCount = (yield* Ref.get(mailboxCountsRef)).get(claimed.hostId) ?? 0;
											if (curCount < MAILBOX_MAX_PER_HOST) {
												yield* assertNotRevoked;
												const stored = yield* wire.putMailbox(
													claimed.hostId,
													claimed.requestId,
													claimed.payloadJson,
													claimed.operationKind,
												);
												if (stored) {
													yield* Ref.update(mailboxCountsRef, (m) => {
														const next = new Map(m);
														next.set(claimed.hostId, curCount + 1);
														return next;
													});
												}
											}
										}
										const settled = yield* persistence.casOutbox(
											scope,
											claimed.requestId,
											claimed.revision,
											{
												status: "uncertain",
												noDeliveryCount: nextNoDelivery,
												errorMessage: outcome.reason ?? null,
											},
											fence,
										);
										if (settled) {
											yield* updateUiReceipt(
												settled,
												"uncertain",
												null,
												outcome.reason ? JSON.stringify({ reason: outcome.reason }) : null,
											);
										}
										uncertain += 1;
									}
								}
							}

							return {
								dispatched,
								applied,
								uncertain,
								blockedByHead,
								restoredDrafts,
							};
						}),
						persistence.releaseLease(token).pipe(Effect.ignore),
					);
				}),
			observeReceipt: (evidence) =>
				SynchronizedRef.modifyEffect(observedByRequestRef, (map) =>
					Effect.gen(function* () {
						const prev = map.get(evidence.requestId) ?? {};
						const receiptJson =
							evidence.receipt !== undefined ? JSON.stringify(evidence.receipt) : null;
						const nextEntry =
							evidence.source === "wire"
								? { ...prev, wire: { status: evidence.status, receiptJson } }
								: { ...prev, channel: { status: evidence.status, receiptJson } };
						const nextMap = new Map(map);
						nextMap.set(evidence.requestId, nextEntry);

						const resultRecord = yield* persistence.withTransaction(
							Effect.gen(function* () {
								const rec = yield* persistence.getOutbox(scope, evidence.requestId);
								if (!rec || rec.status === "applied") {
									return rec;
								}
								const updated = yield* persistence.casOutbox(scope, rec.requestId, rec.revision, {
									status: evidence.status,
									receiptJson: receiptJson ?? rec.receiptJson,
									errorMessage: evidence.reason ?? rec.errorMessage,
									...(evidence.createdThreadId !== undefined
										? { createdThreadId: evidence.createdThreadId }
										: {}),
								});
								if (updated) {
									yield* updateUiReceipt(
										updated,
										updated.status,
										updated.createdThreadId,
										updated.receiptJson,
									);
									if (updated.status === "applied") {
										yield* rekeyDependentOutboxRows(updated);
									}
								}
								return updated ?? rec;
							}),
						);
						return [resultRecord, nextMap] as const;
					}),
				),
			latestUiReceipt: (kind, target) =>
				persistence.listUiReceipts(scope, kind, target).pipe(Effect.map((rows) => rows[0] ?? null)),
			getUiReceipt: (operationKind, targetKey, requestId) =>
				persistence.getUiReceipt(scope, operationKind, targetKey, requestId),
			listPending: () =>
				persistence
					.listOutbox(scope)
					.pipe(Effect.map((rows) => rows.filter((r) => r.status !== "applied"))),
			cancel: (requestId) =>
				Effect.gen(function* () {
					yield* assertNotRevoked;
					const record = yield* persistence.getOutbox(scope, requestId);
					if (record?.status !== "queued") {
						return { cancelled: false, record: record ?? null };
					}
					const claimed = yield* persistence.casOutbox(scope, requestId, record.revision, {
						status: "rejected",
						errorMessage: "cancelled",
					});
					if (!claimed) {
						return {
							cancelled: false,
							record: (yield* persistence.getOutbox(scope, requestId)) ?? null,
						};
					}
					yield* persistence.deleteOutbox(scope, requestId);
					yield* updateUiReceipt(
						claimed,
						"rejected",
						null,
						JSON.stringify({ reason: "cancelled" }),
					);
					return { cancelled: true, record };
				}),
			editQueued: (requestId, payload) =>
				Effect.gen(function* () {
					yield* assertNotRevoked;
					const record = yield* persistence.getOutbox(scope, requestId);
					if (record?.status !== "queued") {
						return { updated: false, record: record ?? null };
					}
					const payloadJson = canonicalJson(payload ?? null);
					const updated = yield* persistence.casOutbox(scope, requestId, record.revision, {
						payloadJson,
					});
					if (!updated) {
						return {
							updated: false,
							record: (yield* persistence.getOutbox(scope, requestId)) ?? null,
						};
					}
					return { updated: true, record: updated };
				}),
			mailboxCount: (hostId) =>
				Ref.get(mailboxCountsRef).pipe(Effect.map((m) => m.get(hostId) ?? 0)),
		};
		return service;
	});
}

export interface DirectSecretPort {
	readonly putSecretDirect: (
		hostId: string,
		interactionId: string,
		secretBytes: Uint8Array,
	) => Effect.Effect<{ readonly credentialHandle: string }, OutboxConflictError>;
}

interface InteractionAnswerServiceApi {
	readonly answerPress: (params: {
		readonly hostId: string;
		readonly threadId: string;
		readonly interactionId: string;
		readonly actionId: string;
		readonly resolution: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<StoredOutboxRecord, OutboxConflictError | PersistenceError>;
	readonly submitSecretDirect: (params: {
		readonly hostId: string;
		readonly threadId: string;
		readonly interactionId: string;
		readonly secretBytes: Uint8Array;
	}) => Effect.Effect<
		{ readonly credentialHandle: string; readonly outboxRecord: StoredOutboxRecord },
		OutboxConflictError | PersistenceError
	>;
}

export function createInteractionAnswerService(
	outbox: DurableOutboxService,
	secretPort: DirectSecretPort,
): InteractionAnswerServiceApi {
	return {
		answerPress: (params) =>
			Effect.gen(function* () {
				const requestId = yield* deriveEffectKey(
					"hudson/interaction-answer/v1",
					params.hostId,
					params.threadId,
					params.interactionId,
					params.actionId,
				).pipe(Effect.orDie);
				return yield* outbox.enqueue({
					requestId,
					hostId: params.hostId,
					threadId: params.threadId,
					operationKind: "interaction.answer",
					targetKey: makeSyntheticThreadKey(params.threadId),
					payload: {
						interactionId: params.interactionId,
						actionId: params.actionId,
						resolution: params.resolution,
					},
				});
			}),
		submitSecretDirect: (params) =>
			Effect.gen(function* () {
				// invariant(BP05-3.1/B2): direct interaction.secrets.put NEVER writes raw secret bytes into hudson-user
				const handle = yield* secretPort
					.putSecretDirect(params.hostId, params.interactionId, params.secretBytes)
					.pipe(
						Effect.mapError(
							() =>
								new OutboxConflictError({
									code: "secret_reentry_required",
									message:
										"Connection interrupted before secret handoff completed. Re-enter the secret to continue.",
								}),
						),
					);
				const requestId = yield* deriveEffectKey(
					"hudson/interaction-secret-handle/v1",
					params.hostId,
					params.threadId,
					params.interactionId,
					handle.credentialHandle,
				).pipe(Effect.orDie);
				const outboxRecord = yield* outbox.enqueue({
					requestId,
					hostId: params.hostId,
					threadId: params.threadId,
					operationKind: "interaction.answer",
					targetKey: makeSyntheticThreadKey(params.threadId),
					payload: {
						interactionId: params.interactionId,
						credentialHandle: handle.credentialHandle,
					},
				});
				return { credentialHandle: handle.credentialHandle, outboxRecord };
			}),
	};
}

interface UndoableAction {
	readonly id: string;
	readonly label: string;
	readonly undo: () => Effect.Effect<void, OutboxConflictError>;
}

interface ApplicationUndoService {
	readonly push: (action: UndoableAction) => Effect.Effect<void>;
	readonly undoLatest: () => Effect.Effect<UndoableAction | null, OutboxConflictError>;
	readonly size: () => Effect.Effect<number>;
	readonly clear: () => Effect.Effect<void>;
}

export function createApplicationUndo(): Effect.Effect<ApplicationUndoService> {
	return SynchronizedRef.make<UndoableAction[]>([]).pipe(
		Effect.map((stackRef) => ({
			push: (action) =>
				SynchronizedRef.update(stackRef, (stack) => {
					const next = [...stack, action];
					return next.length > UNDO_STACK_MAX_ENTRIES
						? next.slice(next.length - UNDO_STACK_MAX_ENTRIES)
						: next;
				}),
			undoLatest: () =>
				SynchronizedRef.modifyEffect(stackRef, (stack) =>
					Effect.gen(function* () {
						if (stack.length === 0) return [null, stack] as const;
						const next = stack.slice(0, -1);
						const top = stack[stack.length - 1] as UndoableAction;
						yield* top.undo();
						return [top, next] as const;
					}),
				),
			size: () => SynchronizedRef.get(stackRef).pipe(Effect.map((s) => s.length)),
			clear: () => SynchronizedRef.set(stackRef, []),
		})),
	);
}
