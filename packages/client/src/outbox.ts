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
	type StoredOutboxRecord,
	type StoredUiReceiptRecord,
	scopePartition,
} from "./persistence.ts";
import type { LinkAccountLatch } from "./transport.ts";

export const MAILBOX_MAX_PER_HOST = 64;
export const NO_DELIVERY_DRAFT_RESTORE_THRESHOLD = 6;
export const OUTBOX_FILES = ["outbox.json", "outbox-2.json", "outbox-3.json"] as const;
export const OUTBOX_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const UNDO_STACK_MAX_ENTRIES = 20;
const headKeyOf = (rec: StoredOutboxRecord) =>
	rec.operationKind === "interaction.answer"
		? `decision:${rec.threadKey}:${rec.requestId}`
		: `${rec.lane === "visit" ? "visit" : "thread"}:${rec.hostId}:${rec.threadKey}`;
const reasonJsonOf = (reason?: string) => (reason ? JSON.stringify({ reason }) : null);
const parseJson = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
};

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
	return (
		req.operationKind === "interaction.answer" ||
		req.operationKind === "thread.interrupt" ||
		(req.operationKind === "thread.message" && !req.hasAttachments)
	);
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
		const mailboxCountsRef = yield* Ref.make<Map<string, Set<string>>>(new Map());
		const setMailboxSlot = (hostId: string, requestId: string, add: boolean) =>
			Ref.update(mailboxCountsRef, (m) => {
				const ids = new Set(m.get(hostId));
				if (add ? ids.has(requestId) : !ids.has(requestId)) return m;
				add ? ids.add(requestId) : ids.delete(requestId);
				const next = new Map(m);
				ids.size === 0 ? next.delete(hostId) : next.set(hostId, ids);
				return next;
			});
		type ObsEntry = { readonly status: OutboxRecordStatus; readonly receiptJson: string | null };
		const observedByRequestRef = yield* SynchronizedRef.make<
			Map<string, { readonly wire?: ObsEntry; readonly channel?: ObsEntry }>
		>(new Map());

		const assertNotRevoked = Effect.gen(function* () {
			if (accountLatch && (yield* accountLatch.isRevoked())) {
				return yield* new OutboxConflictError({
					code: "account_revoked",
					message: `Account ${scope.accountId} is revoked`,
				});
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
								.filter((r) => r.requestId === rec.requestId)
								.map((r) => r.targetKey)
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
			const p = parseJson(payloadJson);
			if (typeof p === "object" && p !== null && !Array.isArray(p)) {
				const rec = p as Readonly<Record<string, unknown>>;
				const hasId = "threadId" in rec,
					hasThr = "thread" in rec && typeof rec.thread === "string";
				if (hasId || hasThr)
					return canonicalJson({
						...rec,
						...(hasId ? { threadId: createdThreadId } : {}),
						...(hasThr ? { thread: createdThreadId } : {}),
					});
			}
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
				)
					return [];
				const createdThreadId = settled.createdThreadId,
					newThreadKey = makeSyntheticThreadKey(createdThreadId);
				const liveList = [...(yield* persistence.listOutbox(scope))];
				const rowIndexByRequestId = new Map<string, number>();
				for (const [i, row] of (rows ?? []).entries())
					if (row) rowIndexByRequestId.set(row.requestId, i);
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
							if (idx !== undefined) updates.push({ index: idx, record: rekeyed });
						}
					}
				}
				return updates;
			});

		const restoreDraftBelowCurrent = (
			rec: StoredOutboxRecord,
		): Effect.Effect<boolean, PersistenceError> =>
			Effect.gen(function* () {
				const p = parseJson(rec.payloadJson) as { text?: unknown; content?: unknown } | null;
				const originalText =
					p && typeof p === "object" && !Array.isArray(p)
						? typeof p.text === "string" && p.text.length > 0
							? p.text
							: Array.isArray(p.content)
								? p.content
										.flatMap((part) => {
											const r = part as { type?: unknown; text?: unknown } | null;
											return r?.type === "text" && typeof r.text === "string" ? [r.text] : [];
										})
										.join("\n")
								: ""
						: "";
				if (!originalText) return false;
				const now = yield* Clock.currentTimeMillis;
				const current = yield* persistence.getDraft(scope, rec.threadKey);
				const combinedText = current?.text ? `${current.text}\n\n${originalText}` : originalText;
				const baseRev = current?.revision ?? 0;
				const nextRev = baseRev + 1;
				const attachmentsJson = current?.attachmentsJson ?? "[]";
				const maybeAtt = parseJson(attachmentsJson);
				const parsedAttachments = Array.isArray(maybeAtt) ? maybeAtt : [];
				return yield* persistence.putDraft(
					{
						accountId: scope.accountId,
						principalId: scope.principalId,
						threadKey: rec.threadKey,
						text: combinedText,
						revision: nextRev,
						departureGeneration: current?.departureGeneration ?? 0,
						attachmentsJson,
						reviewCommentsJson: current?.reviewCommentsJson ?? "[]",
						updatedAt: now,
						conflictSignature: sha256Hex(
							canonicalJson({ rev: nextRev, text: combinedText, attachments: parsedAttachments }),
						),
					},
					baseRev,
				);
			});

		const casAndReceipt = (
			rec: StoredOutboxRecord,
			status: OutboxRecordStatus,
			patch: Parameters<ClientPersistenceService["casOutbox"]>[3],
			detailJson: string | null,
			fence?: LeaseFence,
		) =>
			Effect.gen(function* () {
				const updated = yield* persistence.casOutbox(
					scope,
					rec.requestId,
					rec.revision,
					{ status, ...patch },
					fence,
				);
				if (updated) yield* updateUiReceipt(updated, status, updated.createdThreadId, detailJson);
				return updated;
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
					const base = {
						accountId: scope.accountId,
						principalId: scope.principalId,
						operationKind: req.operationKind,
						requestId: req.requestId,
						status: "queued" as const,
						revision: 1,
					};
					const record = yield* persistence.putOutbox(
						{
							...base,
							hostId: req.hostId,
							threadKey,
							receiptTargetKey: req.targetKey,
							threadId: req.threadId,
							localId: req.localId ?? null,
							lane: req.lane ?? (req.operationKind === "thread.visit" ? "visit" : "thread"),
							payloadJson,
							createdAt: now,
							updatedAt: now,
							noDeliveryCount: 0,
							errorMessage: null,
							receiptJson: null,
							createdThreadId: null,
							mailboxEligible: isMailboxEligible(req),
						},
						req.clearDraftIfRevision,
						{ ...base, targetKey: req.targetKey, createdId: null, detailJson: null },
					);
					if (
						req.replaceUnsentAnswer &&
						req.operationKind === "interaction.answer" &&
						record.payloadJson !== payloadJson &&
						record.status === "queued" &&
						record.noDeliveryCount === 0
					) {
						return (
							(yield* persistence.casOutbox(scope, req.requestId, record.revision, {
								payloadJson,
							})) ??
							(yield* persistence.getOutbox(scope, req.requestId)) ??
							record
						);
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
					if (!token)
						return { dispatched: 0, applied: 0, uncertain: 0, blockedByHead: 0, restoredDrafts: 0 };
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
							let dispatched = 0,
								applied = 0,
								uncertain = 0,
								blockedByHead = 0,
								restoredDrafts = 0;
							const settle = (
								record: StoredOutboxRecord,
								outcome: OutboxSettlement,
								headKey: string,
							) =>
								Effect.gen(function* () {
									const updates = yield* persistence.withTransaction(
										Effect.gen(function* () {
											if (outcome.kind === "rejected") {
												const rejected = yield* casAndReceipt(
													record,
													"rejected",
													{ errorMessage: outcome.reason },
													JSON.stringify({ reason: outcome.reason }),
													fence,
												);
												return rejected ? [] : null;
											}
											const receiptJson =
												outcome.receipt !== undefined ? JSON.stringify(outcome.receipt) : null;
											const settled = yield* casAndReceipt(
												record,
												"applied",
												{
													receiptJson,
													...(outcome.createdThreadId !== undefined
														? { createdThreadId: outcome.createdThreadId }
														: {}),
												},
												receiptJson,
												fence,
											);
											return settled ? yield* rekeyDependentOutboxRows(settled, all, fence) : null;
										}),
									);
									if (updates === null) return;
									yield* setMailboxSlot(record.hostId, record.requestId, false);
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
								const headKey = headKeyOf(rec);

								if (rec.status === "rejected") {
									if (rec.operationKind.startsWith("thread.")) rejectedHeads.add(headKey);
									continue;
								}
								if (rejectedHeads.has(headKey) || activeHeads.has(headKey)) {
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
									yield* casAndReceipt(
										claimed,
										"conflict",
										{ errorMessage: outcome.reason },
										reasonJsonOf(outcome.reason),
										fence,
									);
								} else {
									const nextNoDelivery = outcome.connectedNoDelivery
										? claimed.noDeliveryCount + 1
										: claimed.noDeliveryCount;
									const reasonJson = reasonJsonOf(outcome.reason);
									if (nextNoDelivery >= NO_DELIVERY_DRAFT_RESTORE_THRESHOLD) {
										const casAbortedSentinel = { _tag: "OutboxCasMissed" } as const;
										// invariant(BP05-2.2): restore draft and transition outbox row to terminal failed atomically in one transaction so retries never double-append
										const txOutcome = yield* persistence
											.withTransaction(
												Effect.gen(function* () {
													const restored = yield* restoreDraftBelowCurrent(claimed);
													const settled = yield* casAndReceipt(
														claimed,
														"failed",
														{
															noDeliveryCount: nextNoDelivery,
															errorMessage: outcome.reason ?? null,
														},
														reasonJson,
														fence,
													);
													if (!settled) return yield* Effect.fail(casAbortedSentinel);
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
											const curCount =
												(yield* Ref.get(mailboxCountsRef)).get(claimed.hostId)?.size ?? 0;
											if (curCount < MAILBOX_MAX_PER_HOST) {
												yield* assertNotRevoked;
												const stored = yield* wire.putMailbox(
													claimed.hostId,
													claimed.requestId,
													claimed.payloadJson,
													claimed.operationKind,
												);
												if (stored) yield* setMailboxSlot(claimed.hostId, claimed.requestId, true);
											}
										}
										yield* casAndReceipt(
											claimed,
											"uncertain",
											{ noDeliveryCount: nextNoDelivery, errorMessage: outcome.reason ?? null },
											reasonJson,
											fence,
										);
										uncertain += 1;
									}
								}
							}

							return { dispatched, applied, uncertain, blockedByHead, restoredDrafts };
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
						const nextMap = new Map(map);
						nextMap.set(
							evidence.requestId,
							evidence.source === "wire"
								? { ...prev, wire: { status: evidence.status, receiptJson } }
								: { ...prev, channel: { status: evidence.status, receiptJson } },
						);
						const resultRecord = yield* persistence.withTransaction(
							Effect.gen(function* () {
								const rec = yield* persistence.getOutbox(scope, evidence.requestId);
								if (!rec || rec.status === "applied") return rec;
								const updated = yield* casAndReceipt(
									rec,
									evidence.status,
									{
										receiptJson: receiptJson ?? rec.receiptJson,
										errorMessage: evidence.reason ?? rec.errorMessage,
										...(evidence.createdThreadId !== undefined
											? { createdThreadId: evidence.createdThreadId }
											: {}),
									},
									receiptJson ?? rec.receiptJson,
								);
								if (updated?.status === "applied") yield* rekeyDependentOutboxRows(updated);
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
					if (record?.status !== "queued") return { cancelled: false, record: record ?? null };
					const claimed = yield* casAndReceipt(
						record,
						"rejected",
						{ errorMessage: "cancelled" },
						JSON.stringify({ reason: "cancelled" }),
					);
					if (!claimed)
						return {
							cancelled: false,
							record: (yield* persistence.getOutbox(scope, requestId)) ?? null,
						};
					yield* persistence.deleteOutbox(scope, requestId);
					yield* setMailboxSlot(claimed.hostId, claimed.requestId, false);
					return { cancelled: true, record };
				}),
			editQueued: (requestId, payload) =>
				Effect.gen(function* () {
					yield* assertNotRevoked;
					const record = yield* persistence.getOutbox(scope, requestId);
					if (record?.status !== "queued") return { updated: false, record: record ?? null };
					const updated = yield* persistence.casOutbox(scope, requestId, record.revision, {
						payloadJson: canonicalJson(payload ?? null),
					});
					return updated
						? { updated: true, record: updated }
						: { updated: false, record: (yield* persistence.getOutbox(scope, requestId)) ?? null };
				}),
			mailboxCount: (hostId) =>
				Ref.get(mailboxCountsRef).pipe(Effect.map((m) => m.get(hostId)?.size ?? 0)),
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

export function createInteractionAnswerService(
	outbox: DurableOutboxService,
	secretPort: DirectSecretPort,
) {
	return {
		answerPress: (params: {
			readonly hostId: string;
			readonly threadId: string;
			readonly interactionId: string;
			readonly actionId: string;
			readonly resolution: Readonly<Record<string, unknown>>;
		}): Effect.Effect<StoredOutboxRecord, OutboxConflictError | PersistenceError> =>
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
		submitSecretDirect: (params: {
			readonly hostId: string;
			readonly threadId: string;
			readonly interactionId: string;
			readonly secretBytes: Uint8Array;
		}): Effect.Effect<
			{ readonly credentialHandle: string; readonly outboxRecord: StoredOutboxRecord },
			OutboxConflictError | PersistenceError
		> =>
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

export function createApplicationUndo() {
	return SynchronizedRef.make<UndoableAction[]>([]).pipe(
		Effect.map((stackRef) => ({
			push: (action: UndoableAction) =>
				SynchronizedRef.update(stackRef, (stack) => {
					const next = [...stack, action];
					return next.length > UNDO_STACK_MAX_ENTRIES
						? next.slice(next.length - UNDO_STACK_MAX_ENTRIES)
						: next;
				}),
			undoLatest: (): Effect.Effect<UndoableAction | null, OutboxConflictError> =>
				SynchronizedRef.modifyEffect(stackRef, (stack) =>
					Effect.gen(function* () {
						if (stack.length === 0) return [null, stack] as const;
						const top = stack[stack.length - 1] as UndoableAction;
						yield* top.undo();
						return [top, stack.slice(0, -1)] as const;
					}),
				),
			size: () => SynchronizedRef.get(stackRef).pipe(Effect.map((s) => s.length)),
			clear: () => SynchronizedRef.set(stackRef, []),
		})),
	);
}

export interface ThreeFileOutboxEntry {
	readonly requestId: string;
	readonly hostId: string;
	readonly threadKey: string;
	readonly delivery: "steer" | "afterTurn";
	readonly attachmentBytes?: number | undefined;
	readonly payload: unknown;
	readonly createdAtMs: number;
	readonly requestOrder?: readonly string[] | undefined;
}

interface OutboxFileStorePort {
	readonly readText: (fileName: string) => Effect.Effect<string | null, PersistenceError>;
	readonly writeAtomicText: (
		fileName: string,
		content: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly moveAside: (
		fileName: string,
		targetName: string,
	) => Effect.Effect<void, PersistenceError>;
}

const isThreeFileEntry = (v: unknown): v is ThreeFileOutboxEntry => {
	const r =
		typeof v === "object" && v !== null && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: null;
	return (
		!!r &&
		typeof r.requestId === "string" &&
		typeof r.hostId === "string" &&
		typeof r.threadKey === "string" &&
		(r.delivery === "steer" || r.delivery === "afterTurn") &&
		typeof r.createdAtMs === "number"
	);
};

function partitionThreeFileOutbox(entries: readonly ThreeFileOutboxEntry[]) {
	const held = new Set<string>();
	const plain: ThreeFileOutboxEntry[] = [];
	const attachments: ThreeFileOutboxEntry[] = [];
	const afterTurn: ThreeFileOutboxEntry[] = [];
	const quarantinedOverflow: ThreeFileOutboxEntry[] = [];
	for (const entry of entries) {
		const bytes = entry.attachmentBytes ?? 0;
		if (bytes > OUTBOX_MAX_ATTACHMENT_BYTES) quarantinedOverflow.push(entry);
		else if (entry.delivery === "afterTurn" || held.has(entry.threadKey)) {
			held.add(entry.threadKey);
			afterTurn.push(
				afterTurn.length === 0
					? { ...entry, requestOrder: entries.map((e) => e.requestId) }
					: entry,
			);
		} else (bytes > 0 ? attachments : plain).push(entry);
	}
	return { plain, attachments, afterTurn, quarantinedOverflow };
}

export function createThreeFileOutboxPersistence(port: OutboxFileStorePort) {
	return {
		loadAll: () =>
			Effect.gen(function* () {
				const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const entries: ThreeFileOutboxEntry[] = [];
				const quarantinedFiles: string[] = [];
				let order: readonly string[] | undefined;
				for (const fileName of OUTBOX_FILES) {
					const raw = yield* port.readText(fileName);
					if (!raw?.trim()) continue;
					try {
						const parsed: unknown = JSON.parse(raw);
						if (!Array.isArray(parsed)) throw 0;
						for (const item of parsed) {
							if (!isThreeFileEntry(item)) throw 0;
							if (fileName === "outbox-3.json" && !order && Array.isArray(item.requestOrder))
								order = item.requestOrder;
							entries.push(item);
						}
					} catch {
						const backup = `${fileName}.unreadable-${nowSec}`;
						yield* port.moveAside(fileName, backup);
						quarantinedFiles.push(backup);
					}
				}
				const rank = order?.length ? new Map(order.map((id, i) => [id, i])) : null;
				const pos = (id: string) => rank?.get(id) ?? Number.MAX_SAFE_INTEGER;
				entries.sort(
					(a, b) => pos(a.requestId) - pos(b.requestId) || a.createdAtMs - b.createdAtMs,
				);
				return { entries, quarantinedFiles };
			}),
		saveAll: (entries: readonly ThreeFileOutboxEntry[]) =>
			Effect.gen(function* () {
				const parts = partitionThreeFileOutbox(entries);
				for (const [name, list] of [
					[OUTBOX_FILES[0], parts.plain],
					[OUTBOX_FILES[1], parts.attachments],
					[OUTBOX_FILES[2], parts.afterTurn],
				] as const)
					yield* port.writeAtomicText(name, JSON.stringify(list));
				return parts;
			}),
	};
}
