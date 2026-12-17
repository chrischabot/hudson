import { canonicalJson } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { PersistenceError } from "./errors.ts";

export const CURRENT_SCHEMA_VERSION = 1;

export interface AccountScopeKey {
	readonly accountId: string;
	readonly principalId: string;
}

export function scopePartition(scope: AccountScopeKey): string {
	return `${scope.accountId}::${scope.principalId}`;
}

export function makeSyntheticThreadKey(
	threadId: string | null | undefined,
	localId?: string | null | undefined,
): string {
	if (threadId && threadId.length > 0) return `thr:${threadId}`;
	if (localId && localId.length > 0) return `loc:${localId}`;
	return "__global__";
}

export type OutboxRecordStatus =
	| "queued"
	| "sending"
	| "uncertain"
	| "applied"
	| "failed"
	| "rejected"
	| "conflict";

export interface StoredOutboxRecord {
	readonly receiptTargetKey?: string;
	readonly accountId: string;
	readonly principalId: string;
	readonly requestId: string;
	readonly seq: number;
	readonly hostId: string;
	readonly threadKey: string;
	readonly threadId: string | null;
	readonly localId: string | null;
	readonly lane: "thread" | "visit";
	readonly operationKind: string;
	readonly payloadJson: string;
	readonly status: OutboxRecordStatus;
	readonly revision: number;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly noDeliveryCount: number;
	readonly errorMessage: string | null;
	readonly receiptJson: string | null;
	readonly createdThreadId: string | null;
	readonly mailboxEligible: boolean;
}

export interface StoredDraftRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly threadKey: string;
	readonly text: string;
	readonly revision: number;
	readonly departureGeneration: number;
	readonly attachmentsJson: string;
	readonly reviewCommentsJson: string;
	readonly conflictSignature: string;
	readonly updatedAt: number;
}

export interface StoredQueueActionRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly actionId: string;
	readonly hostId: string;
	readonly threadKey: string;
	readonly submissionId: string;
	readonly kind: "edit" | "send_now" | "withdraw";
	readonly phase: "pending" | "withdrawn" | "applied" | "failed";
	readonly payloadJson: string;
	readonly updatedAt: number;
}

export interface StoredUiReceiptRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly operationKind: string;
	readonly targetKey: string;
	readonly requestId: string;
	readonly status: OutboxRecordStatus;
	readonly revision: number;
	readonly createdId: string | null;
	readonly detailJson: string | null;
	readonly updatedAt: number;
}

export interface StoredQueryCacheRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly cacheKey: string;
	readonly valueJson: string;
	readonly savedAt: number;
}

export interface StoredAttentionRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly itemId: string;
	readonly until: number | null;
	readonly updatedAt: number;
	readonly cleared: boolean;
	readonly synced: boolean;
	readonly pendingRequestId: string | null;
}

export interface PendingWipeRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly startedAt: number;
	readonly reason: string;
	readonly completedAt: number | null;
}

export interface LeaseToken {
	readonly lockName: string;
	readonly ownerId: string;
	readonly electionGeneration: number;
	readonly expiresAt: number;
}

export interface LeaseFence {
	readonly lockName: string;
	readonly ownerId: string;
	readonly electionGeneration: number;
}

interface DepartureJournalEntry {
	readonly version: 1;
	readonly store: "drafts" | "prefs" | "outbox";
	readonly accountId: string;
	readonly principalId: string;
	readonly key: string;
	readonly generation: number;
	readonly rawBytes: string;
	readonly stagedAt: number;
}

export interface DepartureStagingPort {
	readonly get: (slotKey: string) => string | undefined;
	readonly set: (slotKey: string, value: string) => void;
	readonly delete: (slotKey: string) => void;
	readonly keys: () => readonly string[];
}

export function createMemoryStagingPort(): DepartureStagingPort {
	const map = new Map<string, string>();
	return {
		get: (slotKey) => map.get(slotKey),
		set: (slotKey, value) => {
			map.set(slotKey, value);
		},
		delete: (slotKey) => {
			map.delete(slotKey);
		},
		keys: () => Array.from(map.keys()),
	};
}

export const QUERY_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ClientPersistenceService {
	readonly mode: "sqlite" | "indexeddb" | "volatile";
	readonly withTransaction: <A, E>(
		eff: Effect.Effect<A, E>,
	) => Effect.Effect<A, E | PersistenceError>;
	readonly isErased: (scope: AccountScopeKey) => Effect.Effect<boolean, PersistenceError>;
	readonly acquireLease: (
		lockName: string,
		ownerId: string,
		ttlMs: number,
	) => Effect.Effect<LeaseToken | null, PersistenceError>;
	readonly renewLease: (
		token: LeaseToken,
		ttlMs: number,
	) => Effect.Effect<LeaseToken | null, PersistenceError>;
	readonly releaseLease: (token: LeaseToken) => Effect.Effect<void, PersistenceError>;
	readonly verifyLease: (fence: LeaseFence) => Effect.Effect<boolean, PersistenceError>;
	readonly putOutbox: (
		record: Omit<StoredOutboxRecord, "seq">,
		clearDraftIfRevision?: { readonly threadKey: string; readonly revision: number },
		uiReceipt?: Omit<StoredUiReceiptRecord, "updatedAt">,
	) => Effect.Effect<StoredOutboxRecord, PersistenceError>;
	readonly getOutbox: (
		scope: AccountScopeKey,
		requestId: string,
	) => Effect.Effect<StoredOutboxRecord | null, PersistenceError>;
	readonly listOutbox: (
		scope: AccountScopeKey,
	) => Effect.Effect<readonly StoredOutboxRecord[], PersistenceError>;
	readonly casOutbox: (
		scope: AccountScopeKey,
		requestId: string,
		expectedRevision: number,
		patch: Partial<
			Pick<
				StoredOutboxRecord,
				| "status"
				| "threadKey"
				| "threadId"
				| "payloadJson"
				| "noDeliveryCount"
				| "errorMessage"
				| "receiptJson"
				| "createdThreadId"
				| "updatedAt"
			>
		>,
		fence?: LeaseFence,
	) => Effect.Effect<StoredOutboxRecord | null, PersistenceError>;
	readonly deleteOutbox: (
		scope: AccountScopeKey,
		requestId: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly putDraft: (
		record: StoredDraftRecord,
		expectedBaseRevision?: number,
		expectedBaseSignature?: string,
	) => Effect.Effect<boolean, PersistenceError>;
	readonly getDraft: (
		scope: AccountScopeKey,
		threadKey: string,
	) => Effect.Effect<StoredDraftRecord | null, PersistenceError>;
	readonly listDrafts: (
		scope: AccountScopeKey,
	) => Effect.Effect<readonly StoredDraftRecord[], PersistenceError>;
	readonly deleteDraft: (
		scope: AccountScopeKey,
		threadKey: string,
		expectedRevision?: number,
	) => Effect.Effect<boolean, PersistenceError>;
	readonly putQueueAction: (
		record: StoredQueueActionRecord,
	) => Effect.Effect<void, PersistenceError>;
	readonly listQueueActions: (
		scope: AccountScopeKey,
		threadKey?: string,
	) => Effect.Effect<readonly StoredQueueActionRecord[], PersistenceError>;
	readonly deleteQueueAction: (
		scope: AccountScopeKey,
		actionId: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly putUiReceipt: (record: StoredUiReceiptRecord) => Effect.Effect<void, PersistenceError>;
	readonly getUiReceipt: (
		scope: AccountScopeKey,
		operationKind: string,
		targetKey: string,
		requestId: string,
	) => Effect.Effect<StoredUiReceiptRecord | null, PersistenceError>;
	readonly listUiReceipts: (
		scope: AccountScopeKey,
		operationKind?: string,
		targetKey?: string,
	) => Effect.Effect<readonly StoredUiReceiptRecord[], PersistenceError>;
	readonly getPrefsRaw: (scope: AccountScopeKey) => Effect.Effect<string | null, PersistenceError>;
	readonly putPrefsRaw: (
		scope: AccountScopeKey,
		rawJson: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly saveQuery: (
		scope: AccountScopeKey,
		cacheKey: string,
		value: unknown,
	) => Effect.Effect<void, PersistenceError>;
	readonly readQuery: <T = unknown>(
		scope: AccountScopeKey,
		cacheKey: string,
	) => Effect.Effect<T | null, PersistenceError>;
	readonly putAttention: (record: StoredAttentionRecord) => Effect.Effect<void, PersistenceError>;
	readonly listAttention: (
		scope: AccountScopeKey,
	) => Effect.Effect<readonly StoredAttentionRecord[], PersistenceError>;
	readonly deleteAttention: (
		scope: AccountScopeKey,
		itemId: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly recordWitness: (
		scope: AccountScopeKey,
		witnessKey: string,
		rawHash: string,
	) => Effect.Effect<void, PersistenceError>;
	readonly getWitness: (
		scope: AccountScopeKey,
		witnessKey: string,
	) => Effect.Effect<string | null, PersistenceError>;
	readonly beginDeviceErase: (
		scope: AccountScopeKey,
		reason: string,
	) => Effect.Effect<PendingWipeRecord, PersistenceError>;
	readonly getPendingWipe: (
		scope: AccountScopeKey,
	) => Effect.Effect<PendingWipeRecord | null, PersistenceError>;
	readonly finishDeviceErase: (scope: AccountScopeKey) => Effect.Effect<boolean, PersistenceError>;
	readonly collectUnsentWork: (scope: AccountScopeKey) => Effect.Effect<
		{
			readonly outbox: readonly StoredOutboxRecord[];
			readonly drafts: readonly StoredDraftRecord[];
		},
		PersistenceError
	>;
}

export interface ActiveTxLease {
	readonly storeToken: symbol;
	active: boolean;
}

export const ActiveTxStoresRef = Context.Reference<readonly ActiveTxLease[]>(
	"@hudson/client/ActiveTxStores",
	{
		defaultValue: () => [],
	},
);

export function hasActiveTxLease(leases: readonly ActiveTxLease[], storeToken: symbol): boolean {
	for (const lease of leases) {
		if (lease.storeToken === storeToken && lease.active) return true;
	}
	return false;
}

export class ClientPersistence extends Context.Service<
	ClientPersistence,
	ClientPersistenceService
>()("@hudson/client/ClientPersistence") {}

interface VolatileLeaseSlot {
	readonly lockName: string;
	readonly ownerId: string | null;
	readonly electionGeneration: number;
	readonly expiresAt: number;
}

interface VolatileState {
	readonly leases: Map<string, VolatileLeaseSlot>;
	readonly outboxSeq: Map<string, number>;
	readonly outbox: Map<string, StoredOutboxRecord>;
	readonly drafts: Map<string, StoredDraftRecord>;
	readonly queueActions: Map<string, StoredQueueActionRecord>;
	readonly uiReceipts: Map<string, StoredUiReceiptRecord>;
	readonly prefs: Map<string, string>;
	readonly queryCache: Map<string, StoredQueryCacheRecord>;
	readonly attention: Map<string, StoredAttentionRecord>;
	readonly witnesses: Map<string, string>;
	readonly pendingWipes: Map<string, PendingWipeRecord>;
}

function cloneVolatileState(state: VolatileState): VolatileState {
	return {
		leases: new Map(state.leases),
		outboxSeq: new Map(state.outboxSeq),
		outbox: new Map(state.outbox),
		drafts: new Map(state.drafts),
		queueActions: new Map(state.queueActions),
		uiReceipts: new Map(state.uiReceipts),
		prefs: new Map(state.prefs),
		queryCache: new Map(state.queryCache),
		attention: new Map(state.attention),
		witnesses: new Map(state.witnesses),
		pendingWipes: new Map(state.pendingWipes),
	};
}

function makeScopedKey(scope: AccountScopeKey, ...parts: readonly string[]): string {
	return [scope.accountId, scope.principalId, ...parts].join("\u001f");
}

export function createVolatileClientPersistence(): Effect.Effect<ClientPersistenceService> {
	return SynchronizedRef.make<VolatileState>({
		leases: new Map(),
		outboxSeq: new Map(),
		outbox: new Map(),
		drafts: new Map(),
		queueActions: new Map(),
		uiReceipts: new Map(),
		prefs: new Map(),
		queryCache: new Map(),
		attention: new Map(),
		witnesses: new Map(),
		pendingWipes: new Map(),
	}).pipe(
		Effect.map((stateRef) => {
			const txSem = Semaphore.makeUnsafe(1);
			const storeToken = Symbol("volatile_persistence_tx");

			const withStorePermit = <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E> =>
				Effect.gen(function* () {
					const active = yield* ActiveTxStoresRef;
					return hasActiveTxLease(active, storeToken)
						? yield* eff
						: yield* txSem.withPermits(1)(eff);
				});

			const withState = <A>(
				fn: (state: VolatileState, now: number) => Effect.Effect<A, PersistenceError>,
			): Effect.Effect<A, PersistenceError> =>
				withStorePermit(
					SynchronizedRef.modifyEffect(stateRef, (state) =>
						Clock.currentTimeMillis.pipe(
							Effect.flatMap((now) => fn(state, now)),
							Effect.map((result) => [result, state] as const),
						),
					),
				);

			const ensureNotErased = (
				state: VolatileState,
				scope: AccountScopeKey,
			): Effect.Effect<void, PersistenceError> => {
				if (state.pendingWipes.has(scopePartition(scope))) {
					return Effect.fail(
						new PersistenceError({
							code: "erased",
							message: `Account ${scope.accountId} has been erased or has a pending wipe`,
							store: "pending_wipe",
						}),
					);
				}
				return Effect.void;
			};

			const checkLease = (state: VolatileState, fence: LeaseFence, now: number): boolean => {
				if (fence.ownerId === "") return false;
				const current = state.leases.get(fence.lockName);
				return (
					current !== undefined &&
					current.ownerId !== null &&
					current.ownerId !== "" &&
					current.ownerId === fence.ownerId &&
					current.electionGeneration === fence.electionGeneration &&
					current.expiresAt > now
				);
			};

			const service: ClientPersistenceService = {
				mode: "volatile",
				withTransaction: <A, E>(eff: Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						const active = yield* ActiveTxStoresRef;
						// invariant(BP05-2.2): serialize external operations against active transaction via store semaphore while re-entrant transaction calls bypass via live-checked ActiveTxLease
						const runTx = Effect.uninterruptibleMask((restore) =>
							Effect.gen(function* () {
								const snapshot = cloneVolatileState(yield* SynchronizedRef.get(stateRef));
								const lease: ActiveTxLease = { storeToken, active: true };
								const nextActive = [...active, lease];
								const exit = yield* Effect.exit(
									restore(Effect.provideService(eff, ActiveTxStoresRef, nextActive)).pipe(
										Effect.ensuring(
											Effect.sync(() => {
												lease.active = false;
											}),
										),
									),
								);
								lease.active = false;
								if (Exit.isSuccess(exit)) {
									return exit.value;
								}
								yield* SynchronizedRef.set(stateRef, snapshot);
								return yield* exit;
							}),
						);
						return hasActiveTxLease(active, storeToken)
							? yield* runTx
							: yield* txSem.withPermits(1)(runTx);
					}),
				isErased: (scope) =>
					withState((state) => Effect.succeed(state.pendingWipes.has(scopePartition(scope)))),
				acquireLease: (lockName, ownerId, ttlMs) =>
					withState((state, now) => {
						const existing = state.leases.get(lockName);
						if (
							existing &&
							existing.ownerId !== null &&
							existing.ownerId !== "" &&
							existing.expiresAt > now &&
							existing.ownerId !== ownerId
						) {
							return Effect.succeed(null);
						}
						const token: LeaseToken = {
							lockName,
							ownerId,
							electionGeneration: (existing?.electionGeneration ?? 0) + 1,
							expiresAt: now + ttlMs,
						};
						state.leases.set(lockName, token);
						return Effect.succeed(token);
					}),
				renewLease: (token, ttlMs) =>
					withState((state, now) => {
						if (token.ownerId === "") return Effect.succeed(null);
						const existing = state.leases.get(token.lockName);
						if (
							!existing ||
							existing.ownerId === null ||
							existing.ownerId === "" ||
							existing.ownerId !== token.ownerId ||
							existing.electionGeneration !== token.electionGeneration
						) {
							return Effect.succeed(null);
						}
						const next: LeaseToken = { ...token, expiresAt: now + ttlMs };
						state.leases.set(token.lockName, next);
						return Effect.succeed(next);
					}),
				releaseLease: (token) =>
					withState((state) => {
						const existing = state.leases.get(token.lockName);
						if (
							existing &&
							existing.ownerId === token.ownerId &&
							existing.electionGeneration === token.electionGeneration
						) {
							// invariant(BP05-2.2): retain lease slot with cleared holder so electionGeneration remains strictly monotonic across release/reacquire
							state.leases.set(token.lockName, {
								lockName: existing.lockName,
								ownerId: "",
								electionGeneration: existing.electionGeneration,
								expiresAt: 0,
							});
						}
						return Effect.void;
					}),
				verifyLease: (fence) =>
					withState((state, now) => Effect.succeed(checkLease(state, fence, now))),
				putOutbox: (record, clearDraftIfRevision, uiReceipt) =>
					withState((state, now) =>
						Effect.gen(function* () {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							yield* ensureNotErased(state, scope);
							const key = makeScopedKey(scope, record.requestId);
							const existing = state.outbox.get(key);
							if (existing) return existing;
							const part = scopePartition(scope);
							const seq = (state.outboxSeq.get(part) ?? 0) + 1;
							state.outboxSeq.set(part, seq);
							const stored: StoredOutboxRecord = { ...record, seq };
							state.outbox.set(key, stored);
							if (clearDraftIfRevision !== undefined) {
								const draftKey = makeScopedKey(scope, clearDraftIfRevision.threadKey);
								const draft = state.drafts.get(draftKey);
								if (draft && draft.revision === clearDraftIfRevision.revision) {
									state.drafts.delete(draftKey);
								}
							}
							if (uiReceipt !== undefined) {
								const receiptKey = makeScopedKey(
									scope,
									uiReceipt.operationKind,
									uiReceipt.targetKey,
									uiReceipt.requestId,
								);
								state.uiReceipts.set(receiptKey, { ...uiReceipt, updatedAt: now });
							}
							return stored;
						}),
					),
				getOutbox: (scope, requestId) =>
					withState((state) =>
						Effect.succeed(state.outbox.get(makeScopedKey(scope, requestId)) ?? null),
					),
				listOutbox: (scope) =>
					withState((state) => {
						const out: StoredOutboxRecord[] = [];
						for (const row of state.outbox.values()) {
							if (row.accountId === scope.accountId && row.principalId === scope.principalId) {
								out.push(row);
							}
						}
						out.sort((a, b) => a.seq - b.seq);
						return Effect.succeed(out);
					}),
				casOutbox: (scope, requestId, expectedRevision, patch, fence) =>
					withState((state, now) =>
						Effect.gen(function* () {
							yield* ensureNotErased(state, scope);
							if (fence !== undefined && !checkLease(state, fence, now)) {
								return yield* Effect.fail(
									new PersistenceError({
										code: "lease_lost",
										message: `Lease fence failed for ${fence.lockName}`,
										store: "outbox",
									}),
								);
							}
							const key = makeScopedKey(scope, requestId);
							const existing = state.outbox.get(key);
							if (!existing || existing.revision !== expectedRevision) return null;
							const next: StoredOutboxRecord = {
								...existing,
								status: patch.status ?? existing.status,
								threadKey: patch.threadKey ?? existing.threadKey,
								threadId: patch.threadId !== undefined ? patch.threadId : existing.threadId,
								payloadJson: patch.payloadJson ?? existing.payloadJson,
								noDeliveryCount: patch.noDeliveryCount ?? existing.noDeliveryCount,
								errorMessage:
									patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
								receiptJson:
									patch.receiptJson !== undefined ? patch.receiptJson : existing.receiptJson,
								createdThreadId:
									patch.createdThreadId !== undefined
										? patch.createdThreadId
										: existing.createdThreadId,
								updatedAt: patch.updatedAt ?? now,
								revision: expectedRevision + 1,
							};
							state.outbox.set(key, next);
							return next;
						}),
					),
				deleteOutbox: (scope, requestId) =>
					withState((state) => {
						state.outbox.delete(makeScopedKey(scope, requestId));
						return Effect.void;
					}),
				putDraft: (record, expectedBaseRevision, expectedBaseSignature) =>
					withState((state) =>
						Effect.gen(function* () {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							yield* ensureNotErased(state, scope);
							const key = makeScopedKey(scope, record.threadKey);
							const existing = state.drafts.get(key);
							const currentRev = existing?.revision ?? 0;
							const requiredBase = expectedBaseRevision ?? record.revision - 1;
							if (currentRev !== requiredBase) return false;
							if (
								existing !== undefined &&
								expectedBaseSignature !== undefined &&
								existing.conflictSignature !== expectedBaseSignature
							) {
								return false;
							}
							const committedRevision = currentRev + 1;
							const stored: StoredDraftRecord =
								record.revision === committedRevision
									? record
									: { ...record, revision: committedRevision };
							state.drafts.set(key, stored);
							return true;
						}),
					),
				getDraft: (scope, threadKey) =>
					withState((state) =>
						Effect.succeed(state.drafts.get(makeScopedKey(scope, threadKey)) ?? null),
					),
				listDrafts: (scope) =>
					withState((state) => {
						const out: StoredDraftRecord[] = [];
						for (const row of state.drafts.values()) {
							if (row.accountId === scope.accountId && row.principalId === scope.principalId) {
								out.push(row);
							}
						}
						out.sort((a, b) => b.updatedAt - a.updatedAt || a.threadKey.localeCompare(b.threadKey));
						return Effect.succeed(out);
					}),
				deleteDraft: (scope, threadKey, expectedRevision) =>
					withState((state) => {
						const key = makeScopedKey(scope, threadKey);
						const existing = state.drafts.get(key);
						if (!existing) return Effect.succeed(false);
						if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
							return Effect.succeed(false);
						}
						state.drafts.delete(key);
						return Effect.succeed(true);
					}),
				putQueueAction: (record) =>
					withState((state) =>
						Effect.gen(function* () {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							yield* ensureNotErased(state, scope);
							state.queueActions.set(makeScopedKey(scope, record.actionId), record);
						}),
					),
				listQueueActions: (scope, threadKey) =>
					withState((state) => {
						const out: StoredQueueActionRecord[] = [];
						for (const row of state.queueActions.values()) {
							if (
								row.accountId === scope.accountId &&
								row.principalId === scope.principalId &&
								(threadKey === undefined || row.threadKey === threadKey)
							) {
								out.push(row);
							}
						}
						out.sort((a, b) => a.updatedAt - b.updatedAt);
						return Effect.succeed(out);
					}),
				deleteQueueAction: (scope, actionId) =>
					withState((state) => {
						state.queueActions.delete(makeScopedKey(scope, actionId));
						return Effect.void;
					}),
				putUiReceipt: (record) =>
					withState((state) =>
						Effect.gen(function* () {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							yield* ensureNotErased(state, scope);
							const key = makeScopedKey(
								scope,
								record.operationKind,
								record.targetKey,
								record.requestId,
							);
							state.uiReceipts.set(key, record);
						}),
					),
				getUiReceipt: (scope, operationKind, targetKey, requestId) =>
					withState((state) =>
						Effect.succeed(
							state.uiReceipts.get(makeScopedKey(scope, operationKind, targetKey, requestId)) ??
								null,
						),
					),
				listUiReceipts: (scope, operationKind, targetKey) =>
					withState((state) => {
						const out: StoredUiReceiptRecord[] = [];
						for (const row of state.uiReceipts.values()) {
							if (
								row.accountId === scope.accountId &&
								row.principalId === scope.principalId &&
								(operationKind === undefined || row.operationKind === operationKind) &&
								(targetKey === undefined || row.targetKey === targetKey)
							) {
								out.push(row);
							}
						}
						out.sort((a, b) => b.updatedAt - a.updatedAt);
						return Effect.succeed(out);
					}),
				getPrefsRaw: (scope) =>
					withState((state) => Effect.succeed(state.prefs.get(scopePartition(scope)) ?? null)),
				putPrefsRaw: (scope, rawJson) =>
					withState((state) =>
						Effect.gen(function* () {
							yield* ensureNotErased(state, scope);
							state.prefs.set(scopePartition(scope), rawJson);
						}),
					),
				saveQuery: (scope, cacheKey, value) =>
					withState((state, now) =>
						Effect.gen(function* () {
							yield* ensureNotErased(state, scope);
							state.queryCache.set(makeScopedKey(scope, cacheKey), {
								accountId: scope.accountId,
								principalId: scope.principalId,
								cacheKey,
								valueJson: JSON.stringify(value),
								savedAt: now,
							});
						}),
					),
				readQuery: <T = unknown>(scope: AccountScopeKey, cacheKey: string) =>
					withState((state, now) => {
						const key = makeScopedKey(scope, cacheKey);
						const row = state.queryCache.get(key);
						if (!row) return Effect.succeed(null);
						if (row.savedAt > now || now - row.savedAt > QUERY_CACHE_MAX_AGE_MS) {
							state.queryCache.delete(key);
							return Effect.succeed(null);
						}
						return Effect.succeed(JSON.parse(row.valueJson) as T);
					}),
				putAttention: (record) =>
					withState((state) =>
						Effect.gen(function* () {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							yield* ensureNotErased(state, scope);
							state.attention.set(makeScopedKey(scope, record.itemId), record);
						}),
					),
				listAttention: (scope) =>
					withState((state) => {
						const out: StoredAttentionRecord[] = [];
						for (const row of state.attention.values()) {
							if (row.accountId === scope.accountId && row.principalId === scope.principalId) {
								out.push(row);
							}
						}
						out.sort((a, b) => a.updatedAt - b.updatedAt || a.itemId.localeCompare(b.itemId));
						return Effect.succeed(out);
					}),
				deleteAttention: (scope, itemId) =>
					withState((state) => {
						state.attention.delete(makeScopedKey(scope, itemId));
						return Effect.void;
					}),
				recordWitness: (scope, witnessKey, rawHash) =>
					withState((state) =>
						Effect.gen(function* () {
							yield* ensureNotErased(state, scope);
							state.witnesses.set(makeScopedKey(scope, witnessKey), rawHash);
						}),
					),
				getWitness: (scope, witnessKey) =>
					withState((state) =>
						Effect.succeed(state.witnesses.get(makeScopedKey(scope, witnessKey)) ?? null),
					),
				beginDeviceErase: (scope, reason) =>
					withState((state, now) => {
						const record: PendingWipeRecord = {
							accountId: scope.accountId,
							principalId: scope.principalId,
							startedAt: now,
							reason,
							completedAt: null,
						};
						state.pendingWipes.set(scopePartition(scope), record);
						return Effect.succeed(record);
					}),
				getPendingWipe: (scope) =>
					withState((state) =>
						Effect.succeed(state.pendingWipes.get(scopePartition(scope)) ?? null),
					),
				finishDeviceErase: (scope) =>
					withState((state, now) => {
						const part = scopePartition(scope);
						const pending = state.pendingWipes.get(part);
						if (!pending) return Effect.succeed(false);
						const matchScope = (row: AccountScopeKey) =>
							row.accountId === scope.accountId && row.principalId === scope.principalId;
						for (const [k, v] of state.outbox) if (matchScope(v)) state.outbox.delete(k);
						for (const [k, v] of state.drafts) if (matchScope(v)) state.drafts.delete(k);
						for (const [k, v] of state.queueActions)
							if (matchScope(v)) state.queueActions.delete(k);
						for (const [k, v] of state.uiReceipts) if (matchScope(v)) state.uiReceipts.delete(k);
						state.prefs.delete(part);
						for (const [k, v] of state.queryCache) if (matchScope(v)) state.queryCache.delete(k);
						for (const [k, v] of state.attention) if (matchScope(v)) state.attention.delete(k);
						const prefix = `${scope.accountId}\u001f${scope.principalId}\u001f`;
						for (const k of state.witnesses.keys()) {
							if (k.startsWith(prefix)) state.witnesses.delete(k);
						}
						state.pendingWipes.set(part, { ...pending, completedAt: now });
						return Effect.succeed(true);
					}),
				collectUnsentWork: (scope) =>
					withState((state) => {
						const outbox: StoredOutboxRecord[] = [];
						for (const row of state.outbox.values()) {
							if (
								row.accountId === scope.accountId &&
								row.principalId === scope.principalId &&
								row.status !== "applied"
							) {
								outbox.push(row);
							}
						}
						outbox.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
						const drafts: StoredDraftRecord[] = [];
						for (const row of state.drafts.values()) {
							if (row.accountId === scope.accountId && row.principalId === scope.principalId) {
								drafts.push(row);
							}
						}
						drafts.sort(
							(a, b) => b.updatedAt - a.updatedAt || a.threadKey.localeCompare(b.threadKey),
						);
						return Effect.succeed({ outbox, drafts });
					}),
			};
			return service;
		}),
	);
}

const VALID_DEPARTURE_STORES = new Set<DepartureJournalEntry["store"]>([
	"drafts",
	"prefs",
	"outbox",
]);

const DEPARTURE_SLOT_PREFIX = "hudson:departure:v1:";

interface DepartureReplayReport {
	readonly replayed: number;
	readonly skippedErased: number;
	readonly skippedMutated: number;
	readonly skippedWitnessed: number;
}

export interface DepartureJournalService {
	readonly stageSync: (
		entry: Omit<DepartureJournalEntry, "version">,
	) =>
		| { readonly ok: true; readonly slotKey: string }
		| { readonly ok: false; readonly reason: string };
	readonly replay: (
		scope: AccountScopeKey,
		ownerId: string,
		applyEntry: (entry: DepartureJournalEntry) => Effect.Effect<void, PersistenceError>,
	) => Effect.Effect<DepartureReplayReport, PersistenceError>;
}

export function createDepartureJournal(
	staging: DepartureStagingPort,
	persistence: ClientPersistenceService,
): DepartureJournalService {
	const slotKeyFor = (
		scope: AccountScopeKey,
		store: DepartureJournalEntry["store"],
		key: string,
	): string => `${DEPARTURE_SLOT_PREFIX}${scope.accountId}:${scope.principalId}:${store}:${key}`;

	return {
		stageSync: (entry) => {
			if (!VALID_DEPARTURE_STORES.has(entry.store)) {
				return { ok: false, reason: "invalid_store" };
			}
			if (!Number.isSafeInteger(entry.generation) || entry.generation < 0) {
				return { ok: false, reason: "invalid_generation" };
			}
			if (
				entry.accountId.length === 0 ||
				entry.principalId.length === 0 ||
				entry.key.length === 0
			) {
				return { ok: false, reason: "invalid_identity" };
			}
			const full: DepartureJournalEntry = { version: 1, ...entry };
			const slotKey = slotKeyFor(
				{ accountId: entry.accountId, principalId: entry.principalId },
				entry.store,
				entry.key,
			);
			// invariant(BP05-2.2): stage synchronously on visibilitychange/pagehide without awaiting async storage
			staging.set(slotKey, canonicalJson(full));
			return { ok: true, slotKey };
		},
		replay: (scope, ownerId, applyEntry) =>
			Effect.gen(function* () {
				const lockName = `hudson:departure:${scopePartition(scope)}`;
				const token = yield* persistence.acquireLease(lockName, ownerId, 30_000);
				if (!token) {
					return { replayed: 0, skippedErased: 0, skippedMutated: 0, skippedWitnessed: 0 };
				}
				return yield* Effect.ensuring(
					Effect.gen(function* () {
						const erased = yield* persistence.isErased(scope);
						let replayed = 0;
						let skippedErased = 0;
						let skippedMutated = 0;
						let skippedWitnessed = 0;
						const prefix = `${DEPARTURE_SLOT_PREFIX}${scope.accountId}:${scope.principalId}:`;
						for (const slotKey of staging.keys()) {
							if (!slotKey.startsWith(prefix)) continue;
							const initialRaw = staging.get(slotKey);
							if (initialRaw === undefined) continue;
							if (erased) {
								staging.delete(slotKey);
								skippedErased += 1;
								continue;
							}
							let parsed: DepartureJournalEntry;
							try {
								parsed = JSON.parse(initialRaw) as DepartureJournalEntry;
							} catch {
								staging.delete(slotKey);
								continue;
							}
							if (
								parsed.version !== 1 ||
								!VALID_DEPARTURE_STORES.has(parsed.store) ||
								parsed.accountId !== scope.accountId ||
								parsed.principalId !== scope.principalId
							) {
								staging.delete(slotKey);
								continue;
							}
							const witnessKey = `${parsed.store}:${parsed.key}:${parsed.generation}`;
							// invariant(BP05-2.2): apply entry and write witness atomically in one transaction before clearing staging slot only if bytes unchanged
							const txOutcome = yield* persistence.withTransaction(
								Effect.gen(function* () {
									const existingWitness = yield* persistence.getWitness(scope, witnessKey);
									if (existingWitness === initialRaw) {
										return "witnessed" as const;
									}
									yield* applyEntry(parsed);
									yield* persistence.recordWitness(scope, witnessKey, initialRaw);
									return "applied" as const;
								}),
							);
							if (txOutcome === "witnessed") {
								if (staging.get(slotKey) === initialRaw) {
									staging.delete(slotKey);
								}
								skippedWitnessed += 1;
								continue;
							}
							if (staging.get(slotKey) === initialRaw) {
								staging.delete(slotKey);
								replayed += 1;
							} else {
								skippedMutated += 1;
							}
						}
						return { replayed, skippedErased, skippedMutated, skippedWitnessed };
					}),
					persistence.releaseLease(token).pipe(Effect.ignore),
				);
			}),
	};
}

type SnoozePreset = "1h" | "evening" | "tomorrow" | "next_week";

export function snoozeUntil(nowMs: number, preset: SnoozePreset): number {
	if (preset === "1h") return nowMs + 60 * 60_000;
	const date = new Date(nowMs);
	if (preset === "evening") {
		if (date.getHours() * 60 + date.getMinutes() >= 17 * 60 + 30) {
			date.setDate(date.getDate() + 1);
		}
		date.setHours(18, 0, 0, 0);
		return date.getTime();
	}
	if (preset === "tomorrow") {
		date.setDate(date.getDate() + 1);
		date.setHours(8, 0, 0, 0);
		return date.getTime();
	}
	const daysUntilMonday = (8 - date.getDay()) % 7 || 7;
	date.setDate(date.getDate() + daysUntilMonday);
	date.setHours(8, 0, 0, 0);
	return date.getTime();
}

interface PersonalAttentionService {
	readonly hidden: SubscriptionRef.SubscriptionRef<ReadonlySet<string>>;
	readonly defer: (
		itemId: string,
		action: "snooze" | "dismiss",
		preset?: SnoozePreset,
	) => Effect.Effect<StoredAttentionRecord, PersistenceError>;
	readonly clear: (itemId: string) => Effect.Effect<void, PersistenceError>;
	readonly refresh: () => Effect.Effect<ReadonlySet<string>, PersistenceError>;
}

export function createPersonalAttention(
	scope: AccountScopeKey,
	persistence: ClientPersistenceService,
): Effect.Effect<PersonalAttentionService, PersistenceError, Scope.Scope> {
	return Effect.gen(function* () {
		const hidden = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
		const timerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const runScope = yield* Effect.scope;

		const cancelTimer = Effect.gen(function* () {
			const current = yield* Ref.getAndSet(timerFiberRef, null);
			if (current) {
				yield* Fiber.interrupt(current);
			}
		});

		const refresh = (): Effect.Effect<ReadonlySet<string>, PersistenceError> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const rows = yield* persistence.listAttention(scope);
				const active = new Set<string>();
				let nextExpiry = Number.POSITIVE_INFINITY;
				for (const row of rows) {
					if (row.cleared) continue;
					if (row.until !== null && row.until <= now) {
						yield* persistence.deleteAttention(scope, row.itemId);
						continue;
					}
					active.add(row.itemId);
					if (row.until !== null && row.until < nextExpiry) {
						nextExpiry = row.until;
					}
				}
				yield* SubscriptionRef.set(hidden, active);
				yield* cancelTimer;
				if (Number.isFinite(nextExpiry)) {
					const delayMs = Math.max(0, nextExpiry - now);
					const fiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(delayMs)).pipe(
							Effect.flatMap(() => Ref.set(timerFiberRef, null)),
							Effect.flatMap(() => refresh().pipe(Effect.ignore)),
						),
						runScope,
					);
					yield* Ref.set(timerFiberRef, fiber);
				}
				return active;
			});

		yield* Effect.addFinalizer(() => cancelTimer);
		yield* refresh();

		const service: PersonalAttentionService = {
			hidden,
			refresh,
			defer: (itemId, action, preset = "1h") =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const existing = (yield* persistence.listAttention(scope)).find(
						(row) => row.itemId === itemId,
					);
					const updatedAt = Math.max(now, (existing?.updatedAt ?? 0) + 1);
					const until = action === "snooze" ? snoozeUntil(now, preset) : null;
					const record: StoredAttentionRecord = {
						accountId: scope.accountId,
						principalId: scope.principalId,
						itemId,
						until,
						updatedAt,
						cleared: false,
						synced: false,
						pendingRequestId: `${itemId}:${updatedAt}`,
					};
					yield* persistence.putAttention(record);
					yield* refresh();
					return record;
				}),
			clear: (itemId) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const existing = (yield* persistence.listAttention(scope)).find(
						(row) => row.itemId === itemId,
					);
					const updatedAt = Math.max(now, (existing?.updatedAt ?? 0) + 1);
					yield* persistence.putAttention({
						accountId: scope.accountId,
						principalId: scope.principalId,
						itemId,
						until: null,
						updatedAt,
						cleared: true,
						synced: false,
						pendingRequestId: `${itemId}:${updatedAt}`,
					});
					yield* refresh();
				}),
		};
		return service;
	});
}
