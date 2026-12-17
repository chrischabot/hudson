import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { PersistenceError } from "./errors.ts";
import {
	type AccountScopeKey,
	type ActiveTxLease,
	ActiveTxStoresRef,
	ClientPersistence,
	type ClientPersistenceService,
	hasActiveTxLease,
	type LeaseFence,
	type LeaseToken,
	type OutboxRecordStatus,
	type PendingWipeRecord,
	QUERY_CACHE_MAX_AGE_MS,
	type StoredAttentionRecord,
	type StoredDraftRecord,
	type StoredOutboxRecord,
	type StoredQueryCacheRecord,
	type StoredQueueActionRecord,
	type StoredUiReceiptRecord,
	scopePartition,
} from "./persistence.ts";

export const HUDSON_USER_IDB_NAME = "hudson-user";
export const HUDSON_USER_IDB_VERSION = 4;

interface IndexedDbClientPersistenceOptions {
	readonly dbName?: string;
	readonly indexedDB?: IDBFactory;
}

const SCOPED_STORES = [
	"ui_receipts",
	"drafts",
	"departures",
	"attention",
	"queue_actions",
	"query_cache",
] as const;

const PLAIN_STORES = ["prefs", "leases", "erased_scopes", "meta"] as const;

type StoreName = "outbox" | (typeof SCOPED_STORES)[number] | (typeof PLAIN_STORES)[number];

const VALID_OUTBOX_STATUSES = new Set<OutboxRecordStatus>([
	"queued",
	"sending",
	"uncertain",
	"applied",
	"failed",
	"rejected",
	"conflict",
]);

interface IdbOutboxRow extends StoredOutboxRecord {
	readonly key: string;
	readonly opSeq: number;
	readonly insertOrder: number;
}

interface IdbDraftRow extends StoredDraftRecord {
	readonly key: string;
}

interface IdbQueueActionRow extends StoredQueueActionRecord {
	readonly key: string;
}

interface IdbUiReceiptRow extends StoredUiReceiptRecord {
	readonly key: string;
}

interface IdbPrefsRow {
	readonly key: string;
	readonly accountId: string;
	readonly principalId: string;
	readonly rawJson: string;
	readonly updatedAt: number;
}

interface IdbQueryCacheRow extends StoredQueryCacheRecord {
	readonly key: string;
}

interface IdbAttentionRow extends StoredAttentionRecord {
	readonly key: string;
}

interface IdbDepartureWitnessRow {
	readonly key: string;
	readonly accountId: string;
	readonly principalId: string;
	readonly witnessKey: string;
	readonly rawHash: string;
	readonly recordedAt: number;
}

interface IdbLeaseRow {
	readonly key: string;
	readonly lockName: string;
	readonly ownerId: string;
	readonly electionGeneration: number;
	readonly expiresAt: number;
}

interface IdbPendingWipeRow extends PendingWipeRecord {
	readonly key: string;
}

interface IdbMetaRow {
	readonly key: string;
	readonly value: number;
}

const META_MIN_READER_VERSION = "min_reader_version";
const META_INSERT_SEQ = "insert_seq";
const META_OP_SEQ_PREFIX = "op_seq:";

const TOMBSTONE = Symbol("hudson_idb_tombstone");
type OverlayEntry = typeof TOMBSTONE | unknown;
type TxOverlay = Map<StoreName, Map<string, OverlayEntry>>;

function makeScopedKey(scope: AccountScopeKey, ...parts: readonly string[]): string {
	return [scope.accountId, scope.principalId, ...parts].join("\u001f");
}

function resolveBackfilledThreadKey(
	threadKey: unknown,
	threadId: string | null,
	localId: string | null,
	requestId: string,
): string {
	if (typeof threadKey === "string" && threadKey.length > 0) return threadKey;
	if (threadId !== null && threadId.length > 0) return threadId;
	if (localId !== null && localId.length > 0) return `local:${localId}`;
	return `synthetic:${requestId}`;
}

function stripOutboxRow(row: IdbOutboxRow): StoredOutboxRecord {
	return {
		...(row.receiptTargetKey !== undefined ? { receiptTargetKey: row.receiptTargetKey } : {}),
		accountId: row.accountId,
		principalId: row.principalId,
		requestId: row.requestId,
		seq: row.seq,
		hostId: row.hostId,
		threadKey: row.threadKey,
		threadId: row.threadId,
		localId: row.localId,
		lane: row.lane,
		operationKind: row.operationKind,
		payloadJson: row.payloadJson,
		status: row.status,
		revision: row.revision,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		noDeliveryCount: row.noDeliveryCount,
		errorMessage: row.errorMessage,
		receiptJson: row.receiptJson,
		createdThreadId: row.createdThreadId,
		mailboxEligible: row.mailboxEligible,
	};
}

function stripDraftRow(row: IdbDraftRow): StoredDraftRecord {
	return {
		accountId: row.accountId,
		principalId: row.principalId,
		threadKey: row.threadKey,
		text: row.text,
		revision: row.revision,
		departureGeneration: row.departureGeneration,
		attachmentsJson: row.attachmentsJson,
		reviewCommentsJson: row.reviewCommentsJson,
		conflictSignature: row.conflictSignature,
		updatedAt: row.updatedAt,
	};
}

function stripQueueActionRow(row: IdbQueueActionRow): StoredQueueActionRecord {
	return {
		accountId: row.accountId,
		principalId: row.principalId,
		actionId: row.actionId,
		hostId: row.hostId,
		threadKey: row.threadKey,
		submissionId: row.submissionId,
		kind: row.kind,
		phase: row.phase,
		payloadJson: row.payloadJson,
		updatedAt: row.updatedAt,
	};
}

function stripUiReceiptRow(row: IdbUiReceiptRow): StoredUiReceiptRecord {
	return {
		accountId: row.accountId,
		principalId: row.principalId,
		operationKind: row.operationKind,
		targetKey: row.targetKey,
		requestId: row.requestId,
		status: row.status,
		revision: row.revision,
		createdId: row.createdId,
		detailJson: row.detailJson,
		updatedAt: row.updatedAt,
	};
}

function stripAttentionRow(row: IdbAttentionRow): StoredAttentionRecord {
	return {
		accountId: row.accountId,
		principalId: row.principalId,
		itemId: row.itemId,
		until: row.until,
		updatedAt: row.updatedAt,
		cleared: row.cleared,
		synced: row.synced,
		pendingRequestId: row.pendingRequestId,
	};
}

function stripPendingWipeRow(row: IdbPendingWipeRow): PendingWipeRecord {
	return {
		accountId: row.accountId,
		principalId: row.principalId,
		startedAt: row.startedAt,
		reason: row.reason,
		completedAt: row.completedAt,
	};
}

function mapIdbError(cause: unknown, store?: string): PersistenceError {
	if (cause instanceof PersistenceError) return cause;
	const name =
		typeof cause === "object" && cause !== null && "name" in cause && typeof cause.name === "string"
			? cause.name
			: "";
	const message =
		cause instanceof Error
			? cause.message
			: typeof cause === "object" &&
					cause !== null &&
					"message" in cause &&
					typeof cause.message === "string"
				? cause.message
				: String(cause);
	if (name === "VersionError") {
		return new PersistenceError({
			code: "unsupported_version",
			message,
			...(store !== undefined ? { store } : {}),
		});
	}
	if (name === "QuotaExceededError") {
		return new PersistenceError({
			code: "quota_exceeded",
			message,
			...(store !== undefined ? { store } : {}),
		});
	}
	if (name === "DataError" || name === "ConstraintError") {
		return new PersistenceError({
			code: "corrupt_record",
			message,
			...(store !== undefined ? { store } : {}),
		});
	}
	return new PersistenceError({
		code: "io_failed",
		message,
		...(store !== undefined ? { store } : {}),
	});
}

// @guard:client-dom-global
function getGlobalIndexedDb(): IDBFactory | undefined {
	if (typeof globalThis === "undefined" || !("indexedDB" in globalThis)) {
		return undefined;
	}
	return (globalThis as { readonly indexedDB?: IDBFactory }).indexedDB;
}

function ensureOutboxIndexes(store: IDBObjectStore): void {
	if (!store.indexNames.contains("by_scope_order")) {
		store.createIndex("by_scope_order", ["accountId", "principalId", "opSeq", "insertOrder"], {
			unique: false,
		});
	}
	if (!store.indexNames.contains("by_scope_thread")) {
		store.createIndex(
			"by_scope_thread",
			["accountId", "principalId", "hostId", "threadKey", "opSeq", "insertOrder"],
			{ unique: false },
		);
	}
}

function normalizeLegacyOutboxRow(
	rawKey: IDBValidKey,
	rawValue: unknown,
	assignedInsertOrder: number,
	rowIndex: number,
): IdbOutboxRow {
	const rec =
		typeof rawValue === "object" && rawValue !== null
			? (rawValue as Record<string, unknown>)
			: ({} as Record<string, unknown>);
	const accountId =
		typeof rec.accountId === "string" && rec.accountId.length > 0 ? rec.accountId : "default";
	const principalId =
		typeof rec.principalId === "string" && rec.principalId.length > 0 ? rec.principalId : "default";
	const requestId =
		typeof rec.requestId === "string" && rec.requestId.length > 0
			? rec.requestId
			: typeof rec.id === "string" && rec.id.length > 0
				? rec.id
				: String(rawKey);
	const threadId =
		typeof rec.threadId === "string" && rec.threadId.length > 0 ? rec.threadId : null;
	const localId = typeof rec.localId === "string" && rec.localId.length > 0 ? rec.localId : null;
	const threadKey = resolveBackfilledThreadKey(rec.threadKey, threadId, localId, requestId);
	const opSeq =
		typeof rec.opSeq === "number" && Number.isFinite(rec.opSeq)
			? rec.opSeq
			: typeof rec.seq === "number" && Number.isFinite(rec.seq)
				? rec.seq
				: typeof rec.order === "number" && Number.isFinite(rec.order)
					? rec.order
					: rowIndex;
	const hostId = typeof rec.hostId === "string" ? rec.hostId : "";
	const lane: "thread" | "visit" = rec.lane === "visit" ? "visit" : "thread";
	const operationKind =
		typeof rec.operationKind === "string" && rec.operationKind.length > 0
			? rec.operationKind
			: typeof rec.kind === "string" && rec.kind.length > 0
				? rec.kind
				: "mutation";
	const payloadJson =
		typeof rec.payloadJson === "string"
			? rec.payloadJson
			: JSON.stringify(rec.payload !== undefined ? rec.payload : {});
	const status: OutboxRecordStatus =
		typeof rec.status === "string" && VALID_OUTBOX_STATUSES.has(rec.status as OutboxRecordStatus)
			? (rec.status as OutboxRecordStatus)
			: "queued";
	const revision =
		typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 1;
	const createdAt =
		typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
	const updatedAt =
		typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt;
	const noDeliveryCount =
		typeof rec.noDeliveryCount === "number" && Number.isFinite(rec.noDeliveryCount)
			? rec.noDeliveryCount
			: 0;
	const errorMessage = typeof rec.errorMessage === "string" ? rec.errorMessage : null;
	const receiptJson = typeof rec.receiptJson === "string" ? rec.receiptJson : null;
	const createdThreadId = typeof rec.createdThreadId === "string" ? rec.createdThreadId : null;
	const mailboxEligible = typeof rec.mailboxEligible === "boolean" ? rec.mailboxEligible : false;

	return {
		key: makeScopedKey({ accountId, principalId }, requestId),
		accountId,
		principalId,
		requestId,
		seq: opSeq,
		opSeq,
		insertOrder: assignedInsertOrder,
		hostId,
		threadKey,
		threadId,
		localId,
		lane,
		operationKind,
		payloadJson,
		status,
		revision,
		createdAt,
		updatedAt,
		noDeliveryCount,
		errorMessage,
		receiptJson,
		createdThreadId,
		mailboxEligible,
	};
}

function upgradeHudsonUserSchema(
	db: IDBDatabase,
	tx: IDBTransaction,
	onUpgradeError: (error: PersistenceError) => void,
): void {
	for (const name of SCOPED_STORES) {
		const store = db.objectStoreNames.contains(name)
			? tx.objectStore(name)
			: db.createObjectStore(name, { keyPath: "key" });
		if (!store.indexNames.contains("by_scope")) {
			store.createIndex("by_scope", ["accountId", "principalId"], { unique: false });
		}
	}
	for (const name of PLAIN_STORES) {
		if (!db.objectStoreNames.contains(name)) {
			db.createObjectStore(name, { keyPath: "key" });
		}
	}

	const metaStore = tx.objectStore("meta");
	const seedMinReader = (): void => {
		const req = metaStore.get(META_MIN_READER_VERSION);
		req.onsuccess = () => {
			if (req.result === undefined) {
				metaStore.put({
					key: META_MIN_READER_VERSION,
					value: HUDSON_USER_IDB_VERSION,
				} satisfies IdbMetaRow);
			}
		};
		req.onerror = () => {
			onUpgradeError(mapIdbError(req.error ?? "Failed to read meta during upgrade", "meta"));
		};
	};

	if (!db.objectStoreNames.contains("outbox")) {
		const outboxStore = db.createObjectStore("outbox", { keyPath: "key" });
		ensureOutboxIndexes(outboxStore);
		metaStore.put({ key: META_INSERT_SEQ, value: 0 } satisfies IdbMetaRow);
		seedMinReader();
		return;
	}

	// invariant(BP05-2.2/R5-P0-2): v3->v4 upgrade backfills non-null threadKey and monotonic insertOrder inside the single versionchange transaction so compound indexes never drop queued thread-create rows
	const existingOutbox = tx.objectStore("outbox");
	const collected: { readonly rawKey: IDBValidKey; readonly value: unknown }[] = [];
	const cursorReq = existingOutbox.openCursor();
	cursorReq.onerror = () => {
		onUpgradeError(
			mapIdbError(cursorReq.error ?? "Failed to scan legacy outbox during upgrade", "outbox"),
		);
	};
	cursorReq.onsuccess = () => {
		try {
			const cursor = cursorReq.result;
			if (cursor !== null) {
				collected.push({ rawKey: cursor.key, value: cursor.value });
				cursor.continue();
				return;
			}

			let maxExistingInsertOrder = 0;
			for (const entry of collected) {
				if (typeof entry.value === "object" && entry.value !== null) {
					const rawOrder = (entry.value as Record<string, unknown>).insertOrder;
					if (typeof rawOrder === "number" && Number.isFinite(rawOrder)) {
						maxExistingInsertOrder = Math.max(maxExistingInsertOrder, rawOrder);
					}
				}
			}

			let nextInsertOrder = maxExistingInsertOrder;
			const migrated: { readonly rawKey: IDBValidKey; readonly row: IdbOutboxRow }[] = [];
			const scopeMaxOpSeq = new Map<string, number>();

			for (let idx = 0; idx < collected.length; idx += 1) {
				const entry = collected[idx];
				if (!entry) continue;
				const rawOrder =
					typeof entry.value === "object" && entry.value !== null
						? (entry.value as Record<string, unknown>).insertOrder
						: undefined;
				const assignedInsertOrder =
					typeof rawOrder === "number" && Number.isFinite(rawOrder) ? rawOrder : ++nextInsertOrder;
				const row = normalizeLegacyOutboxRow(
					entry.rawKey,
					entry.value,
					assignedInsertOrder,
					idx + 1,
				);
				migrated.push({ rawKey: entry.rawKey, row });
				const part = scopePartition({ accountId: row.accountId, principalId: row.principalId });
				scopeMaxOpSeq.set(part, Math.max(scopeMaxOpSeq.get(part) ?? 0, row.opSeq));
			}

			if (existingOutbox.keyPath !== "key") {
				db.deleteObjectStore("outbox");
				const upgradedOutbox = db.createObjectStore("outbox", { keyPath: "key" });
				ensureOutboxIndexes(upgradedOutbox);
				for (const item of migrated) {
					upgradedOutbox.put(item.row);
				}
			} else {
				for (const item of migrated) {
					if (item.rawKey !== item.row.key) {
						existingOutbox.delete(item.rawKey);
					}
					existingOutbox.put(item.row);
				}
				ensureOutboxIndexes(existingOutbox);
			}

			metaStore.put({ key: META_INSERT_SEQ, value: nextInsertOrder } satisfies IdbMetaRow);
			for (const [part, maxOpSeq] of scopeMaxOpSeq) {
				metaStore.put({
					key: `${META_OP_SEQ_PREFIX}${part}`,
					value: maxOpSeq,
				} satisfies IdbMetaRow);
			}
			seedMinReader();
		} catch (cause) {
			onUpgradeError(mapIdbError(cause, "outbox"));
		}
	};
}

function openHudsonUserDb(
	factory: IDBFactory,
	dbName: string,
): Effect.Effect<IDBDatabase, PersistenceError> {
	return Effect.callback<IDBDatabase, PersistenceError>((resume) => {
		let settled = false;
		let upgradeError: PersistenceError | null = null;

		const settleOk = (db: IDBDatabase): void => {
			if (settled) {
				db.close();
				return;
			}
			settled = true;
			resume(Effect.succeed(db));
		};

		const settleErr = (error: PersistenceError): void => {
			if (settled) return;
			settled = true;
			resume(Effect.fail(error));
		};

		let openReq: IDBOpenDBRequest;
		try {
			openReq = factory.open(dbName, HUDSON_USER_IDB_VERSION);
		} catch (cause) {
			settleErr(mapIdbError(cause, dbName));
			return;
		}

		openReq.onblocked = () => {
			settleErr(
				new PersistenceError({
					code: "busy",
					message: `IndexedDB "${dbName}" upgrade to v${HUDSON_USER_IDB_VERSION} is blocked by another open connection`,
					store: dbName,
				}),
			);
		};

		openReq.onupgradeneeded = () => {
			const tx = openReq.transaction;
			if (tx === null) {
				upgradeError = new PersistenceError({
					code: "schema_mismatch",
					message: `IndexedDB "${dbName}" upgrade transaction is missing`,
					store: dbName,
				});
				return;
			}
			try {
				upgradeHudsonUserSchema(openReq.result, tx, (err) => {
					if (upgradeError === null) upgradeError = err;
					try {
						tx.abort();
					} catch {}
				});
			} catch (cause) {
				upgradeError = mapIdbError(cause, dbName);
				try {
					tx.abort();
				} catch {}
			}
		};

		openReq.onerror = () => {
			settleErr(upgradeError ?? mapIdbError(openReq.error ?? "IndexedDB open failed", dbName));
		};

		openReq.onsuccess = () => {
			const db = openReq.result;
			if (settled) {
				db.close();
				return;
			}
			db.onversionchange = () => {
				db.close();
			};
			settleOk(db);
		};

		return Effect.sync(() => {
			settled = true;
		});
	});
}

type StoreOp<A> =
	| { readonly _tag: "succeed"; readonly value: A }
	| { readonly _tag: "fail"; readonly error: PersistenceError }
	| {
			readonly _tag: "get";
			readonly store: StoreName;
			readonly key: string;
			readonly next: (value: unknown) => StoreOp<A>;
	  }
	| {
			readonly _tag: "getAll";
			readonly store: StoreName;
			readonly scope?: AccountScopeKey;
			readonly next: (rows: readonly unknown[]) => StoreOp<A>;
	  }
	| {
			readonly _tag: "put";
			readonly store: StoreName;
			readonly key: string;
			readonly value: unknown;
			readonly next: () => StoreOp<A>;
	  }
	| {
			readonly _tag: "delete";
			readonly store: StoreName;
			readonly key: string;
			readonly next: () => StoreOp<A>;
	  };

function opSucceed<A>(value: A): StoreOp<A> {
	return { _tag: "succeed", value };
}

function opFail<A>(error: PersistenceError): StoreOp<A> {
	return { _tag: "fail", error };
}

function opGet<T, A>(
	store: StoreName,
	key: string,
	next: (value: T | undefined) => StoreOp<A>,
): StoreOp<A> {
	return { _tag: "get", store, key, next: (value) => next(value as T | undefined) };
}

function opGetAll<T, A>(
	store: StoreName,
	scope: AccountScopeKey | undefined,
	next: (rows: readonly T[]) => StoreOp<A>,
): StoreOp<A> {
	return {
		_tag: "getAll",
		store,
		...(scope !== undefined ? { scope } : {}),
		next: (rows) => next(rows as readonly T[]),
	};
}

function opPut<A>(
	store: StoreName,
	key: string,
	value: unknown,
	next: () => StoreOp<A>,
): StoreOp<A> {
	return { _tag: "put", store, key, value, next };
}

function opDelete<A>(store: StoreName, key: string, next: () => StoreOp<A>): StoreOp<A> {
	return { _tag: "delete", store, key, next };
}

function opDeleteMany<A>(
	store: StoreName,
	keys: readonly string[],
	index: number,
	next: () => StoreOp<A>,
): StoreOp<A> {
	const key = keys[index];
	if (key === undefined) return next();
	return opDelete(store, key, () => opDeleteMany(store, keys, index + 1, next));
}

function matchesAccountScope(row: unknown, scope: AccountScopeKey): boolean {
	if (typeof row !== "object" || row === null) return false;
	const rec = row as { readonly accountId?: unknown; readonly principalId?: unknown };
	return rec.accountId === scope.accountId && rec.principalId === scope.principalId;
}

function issueGetAllRequest(
	objStore: IDBObjectStore,
	storeName: StoreName,
	scope: AccountScopeKey | undefined,
): IDBRequest<unknown[]> {
	if (scope !== undefined && typeof IDBKeyRange !== "undefined") {
		if (storeName === "outbox" && objStore.indexNames.contains("by_scope_order")) {
			return objStore
				.index("by_scope_order")
				.getAll(
					IDBKeyRange.bound(
						[
							scope.accountId,
							scope.principalId,
							Number.NEGATIVE_INFINITY,
							Number.NEGATIVE_INFINITY,
						],
						[
							scope.accountId,
							scope.principalId,
							Number.POSITIVE_INFINITY,
							Number.POSITIVE_INFINITY,
						],
					),
				);
		}
		if (objStore.indexNames.contains("by_scope")) {
			return objStore
				.index("by_scope")
				.getAll(IDBKeyRange.only([scope.accountId, scope.principalId]));
		}
	}
	return objStore.getAll();
}

function interpretNative<A>(
	db: IDBDatabase,
	stores: readonly StoreName[],
	mode: IDBTransactionMode,
	storeLabel: string,
	initialOp: StoreOp<A>,
): Effect.Effect<A, PersistenceError> {
	return Effect.callback<A, PersistenceError>((resume) => {
		let settled = false;
		let hasValue = false;
		let resolvedValue: A | undefined;
		let explicitError: PersistenceError | null = null;

		const finishOk = (value: A): void => {
			if (settled) return;
			settled = true;
			resume(Effect.succeed(value));
		};

		const finishErr = (error: PersistenceError): void => {
			if (settled) return;
			settled = true;
			resume(Effect.fail(error));
		};

		let tx: IDBTransaction;
		try {
			tx = db.transaction([...stores], mode);
		} catch (cause) {
			finishErr(mapIdbError(cause, storeLabel));
			return;
		}

		const abortWith = (error: PersistenceError): void => {
			if (explicitError === null) explicitError = error;
			try {
				tx.abort();
			} catch {
				finishErr(explicitError);
			}
		};

		tx.oncomplete = () => {
			if (explicitError !== null) {
				finishErr(explicitError);
				return;
			}
			if (hasValue) {
				finishOk(resolvedValue as A);
				return;
			}
			finishErr(
				new PersistenceError({
					code: "io_failed",
					message: `IndexedDB transaction completed without result (${storeLabel})`,
					store: storeLabel,
				}),
			);
		};

		tx.onerror = () => {
			finishErr(
				explicitError ?? mapIdbError(tx.error ?? "IndexedDB transaction failed", storeLabel),
			);
		};

		tx.onabort = () => {
			finishErr(
				explicitError ?? mapIdbError(tx.error ?? "IndexedDB transaction aborted", storeLabel),
			);
		};

		const step = (op: StoreOp<A>): void => {
			try {
				if (op._tag === "succeed") {
					hasValue = true;
					resolvedValue = op.value;
					return;
				}
				if (op._tag === "fail") {
					abortWith(op.error);
					return;
				}
				const objStore = tx.objectStore(op.store);
				if (op._tag === "get") {
					const req = objStore.get(op.key);
					req.onsuccess = () => {
						step(op.next(req.result));
					};
					req.onerror = () => {
						abortWith(mapIdbError(req.error ?? "IndexedDB get failed", op.store));
					};
					return;
				}
				if (op._tag === "getAll") {
					const req = issueGetAllRequest(objStore, op.store, op.scope);
					req.onsuccess = () => {
						const raw = Array.isArray(req.result) ? req.result : [];
						const scope = op.scope;
						const filtered =
							scope !== undefined ? raw.filter((row) => matchesAccountScope(row, scope)) : raw;
						step(op.next(filtered));
					};
					req.onerror = () => {
						abortWith(mapIdbError(req.error ?? "IndexedDB getAll failed", op.store));
					};
					return;
				}
				if (op._tag === "put") {
					const req = objStore.put(op.value);
					req.onsuccess = () => {
						step(op.next());
					};
					req.onerror = () => {
						abortWith(mapIdbError(req.error ?? "IndexedDB put failed", op.store));
					};
					return;
				}
				const req = objStore.delete(op.key);
				req.onsuccess = () => {
					step(op.next());
				};
				req.onerror = () => {
					abortWith(mapIdbError(req.error ?? "IndexedDB delete failed", op.store));
				};
			} catch (cause) {
				abortWith(mapIdbError(cause, storeLabel));
			}
		};

		step(initialOp);
	});
}

function cloneOverlay(overlay: TxOverlay): TxOverlay {
	const copy: TxOverlay = new Map();
	for (const [store, entries] of overlay) {
		copy.set(store, new Map(entries));
	}
	return copy;
}

function readSingleFromDb(
	db: IDBDatabase,
	store: StoreName,
	key: string,
): Effect.Effect<unknown, PersistenceError> {
	return interpretNative(
		db,
		[store],
		"readonly",
		store,
		opGet(store, key, (v) => opSucceed(v)),
	);
}

function readAllFromDb(
	db: IDBDatabase,
	store: StoreName,
	scope: AccountScopeKey | undefined,
): Effect.Effect<readonly unknown[], PersistenceError> {
	return interpretNative(
		db,
		[store],
		"readonly",
		store,
		opGetAll(store, scope, (rows) => opSucceed(rows)),
	);
}

function interpretOverlay<A>(
	db: IDBDatabase,
	overlay: TxOverlay,
	initialOp: StoreOp<A>,
): Effect.Effect<A, PersistenceError> {
	return Effect.gen(function* () {
		let current: StoreOp<A> = initialOp;
		while (true) {
			if (current._tag === "succeed") return current.value;
			if (current._tag === "fail") return yield* Effect.fail(current.error);
			if (current._tag === "get") {
				const storeMap = overlay.get(current.store);
				if (storeMap?.has(current.key)) {
					const staged = storeMap.get(current.key);
					current = current.next(staged === TOMBSTONE ? undefined : staged);
					continue;
				}
				const fromDb = yield* readSingleFromDb(db, current.store, current.key);
				current = current.next(fromDb);
				continue;
			}
			if (current._tag === "getAll") {
				const baseRows = yield* readAllFromDb(db, current.store, current.scope);
				const merged = new Map<string, unknown>();
				for (const row of baseRows) {
					if (typeof row === "object" && row !== null && "key" in row) {
						const k = (row as { readonly key: unknown }).key;
						if (typeof k === "string") {
							merged.set(k, row);
						}
					}
				}
				const storeMap = overlay.get(current.store);
				if (storeMap !== undefined) {
					for (const [k, staged] of storeMap) {
						if (staged === TOMBSTONE) {
							merged.delete(k);
						} else if (current.scope === undefined || matchesAccountScope(staged, current.scope)) {
							merged.set(k, staged);
						}
					}
				}
				current = current.next(Array.from(merged.values()));
				continue;
			}
			if (current._tag === "put") {
				let storeMap = overlay.get(current.store);
				if (storeMap === undefined) {
					storeMap = new Map();
					overlay.set(current.store, storeMap);
				}
				storeMap.set(current.key, current.value);
				current = current.next();
				continue;
			}
			let storeMap = overlay.get(current.store);
			if (storeMap === undefined) {
				storeMap = new Map();
				overlay.set(current.store, storeMap);
			}
			storeMap.set(current.key, TOMBSTONE);
			current = current.next();
		}
	});
}

function commitOverlay(db: IDBDatabase, overlay: TxOverlay): Effect.Effect<void, PersistenceError> {
	const touchedStores: StoreName[] = [];
	for (const [store, entries] of overlay) {
		if (entries.size > 0) touchedStores.push(store);
	}
	if (touchedStores.length === 0) return Effect.void;

	return Effect.callback<void, PersistenceError>((resume) => {
		let settled = false;
		let explicitError: PersistenceError | null = null;

		const finishOk = (): void => {
			if (settled) return;
			settled = true;
			resume(Effect.void);
		};

		const finishErr = (error: PersistenceError): void => {
			if (settled) return;
			settled = true;
			resume(Effect.fail(error));
		};

		let tx: IDBTransaction;
		try {
			tx = db.transaction(touchedStores, "readwrite");
		} catch (cause) {
			finishErr(mapIdbError(cause, "indexeddb"));
			return;
		}

		tx.oncomplete = () => {
			if (explicitError !== null) {
				finishErr(explicitError);
				return;
			}
			finishOk();
		};
		tx.onerror = () => {
			finishErr(explicitError ?? mapIdbError(tx.error ?? "IndexedDB commit failed", "indexeddb"));
		};
		tx.onabort = () => {
			finishErr(explicitError ?? mapIdbError(tx.error ?? "IndexedDB commit aborted", "indexeddb"));
		};

		try {
			for (const store of touchedStores) {
				const entries = overlay.get(store);
				if (!entries) continue;
				const objStore = tx.objectStore(store);
				for (const [key, staged] of entries) {
					const req = staged === TOMBSTONE ? objStore.delete(key) : objStore.put(staged);
					req.onerror = () => {
						if (explicitError === null) {
							explicitError = mapIdbError(req.error ?? "IndexedDB commit write failed", store);
						}
						try {
							tx.abort();
						} catch {}
					};
				}
			}
		} catch (cause) {
			explicitError = mapIdbError(cause, "indexeddb");
			try {
				tx.abort();
			} catch {
				finishErr(explicitError);
			}
		}
	});
}

function checkNotErasedOp<A>(scope: AccountScopeKey, next: () => StoreOp<A>): StoreOp<A> {
	return opGet<IdbPendingWipeRow, A>("erased_scopes", scopePartition(scope), (wipe) => {
		if (wipe !== undefined) {
			return opFail(
				new PersistenceError({
					code: "erased",
					message: `Account ${scope.accountId} has been erased or has a pending wipe`,
					store: "erased_scopes",
				}),
			);
		}
		return next();
	});
}

function isLeaseValid(row: IdbLeaseRow | undefined, fence: LeaseFence, now: number): boolean {
	if (fence.ownerId === "" || row === undefined) return false;
	return (
		row.ownerId !== "" &&
		row.ownerId === fence.ownerId &&
		row.electionGeneration === fence.electionGeneration &&
		row.expiresAt > now
	);
}

export function createIndexedDbClientPersistence(
	options?: IndexedDbClientPersistenceOptions,
): Effect.Effect<ClientPersistenceService, PersistenceError, Scope.Scope> {
	const dbName = options?.dbName ?? HUDSON_USER_IDB_NAME;
	const acquireDb = Effect.gen(function* () {
		const factory = options?.indexedDB ?? getGlobalIndexedDb();
		if (factory === undefined) {
			return yield* Effect.fail(
				new PersistenceError({
					code: "io_failed",
					message: "IndexedDB is unavailable in this environment",
					store: dbName,
				}),
			);
		}
		const db = yield* openHudsonUserDb(factory, dbName);
		const minReaderExit = yield* Effect.exit(
			interpretNative<IdbMetaRow | undefined>(
				db,
				["meta"],
				"readonly",
				"meta",
				opGet<IdbMetaRow, IdbMetaRow | undefined>("meta", META_MIN_READER_VERSION, (row) =>
					opSucceed(row),
				),
			),
		);
		if (Exit.isFailure(minReaderExit)) {
			db.close();
			return yield* Effect.failCause(minReaderExit.cause);
		}
		const minReaderRow = minReaderExit.value;
		if (
			minReaderRow !== undefined &&
			Number.isFinite(minReaderRow.value) &&
			minReaderRow.value > HUDSON_USER_IDB_VERSION
		) {
			db.close();
			return yield* Effect.fail(
				new PersistenceError({
					code: "unsupported_version",
					message: `IndexedDB schema min_reader_version ${minReaderRow.value} exceeds supported version ${HUDSON_USER_IDB_VERSION}`,
					store: dbName,
				}),
			);
		}
		return db;
	});

	return Effect.acquireRelease(acquireDb, (db) =>
		Effect.sync(() => {
			db.close();
		}),
	).pipe(
		Effect.map((db) => {
			const txSem = Semaphore.makeUnsafe(1);
			const storeToken = Symbol("indexeddb_persistence_tx");
			let activeOverlay: TxOverlay | null = null;

			const runOp = <A>(
				stores: readonly StoreName[],
				mode: IDBTransactionMode,
				storeLabel: string,
				buildOp: (now: number) => StoreOp<A>,
			): Effect.Effect<A, PersistenceError> =>
				Effect.gen(function* () {
					const active = yield* ActiveTxStoresRef;
					const execute = Clock.currentTimeMillis.pipe(
						Effect.flatMap((now) => {
							const op = buildOp(now);
							if (activeOverlay !== null && hasActiveTxLease(active, storeToken)) {
								return interpretOverlay(db, activeOverlay, op);
							}
							return interpretNative(db, stores, mode, storeLabel, op);
						}),
					);
					return hasActiveTxLease(active, storeToken)
						? yield* execute
						: yield* txSem.withPermits(1)(execute);
				});

			const service: ClientPersistenceService = {
				mode: "indexeddb",
				withTransaction: <A, E>(eff: Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						const active = yield* ActiveTxStoresRef;
						if (hasActiveTxLease(active, storeToken)) {
							return yield* Effect.uninterruptibleMask((restore) =>
								Effect.gen(function* () {
									const snapshot = activeOverlay !== null ? cloneOverlay(activeOverlay) : new Map();
									const exit = yield* Effect.exit(restore(eff));
									if (Exit.isSuccess(exit)) {
										return exit.value;
									}
									activeOverlay = snapshot;
									return yield* exit;
								}),
							);
						}
						// invariant(BP05-2.2): serialize external IDB operations against active transaction via per-DB semaphore, stage writes in TxOverlay across async Effect boundaries, and commit atomically in one readwrite IDBTransaction
						return yield* txSem.withPermits(1)(
							Effect.uninterruptibleMask((restore) =>
								Effect.gen(function* () {
									const overlay: TxOverlay = new Map();
									activeOverlay = overlay;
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
									const finalOverlay = activeOverlay;
									activeOverlay = null;
									if (Exit.isSuccess(exit)) {
										if (finalOverlay !== null) {
											yield* commitOverlay(db, finalOverlay);
										}
										return exit.value;
									}
									return yield* exit;
								}),
							),
						);
					}),
				isErased: (scope) =>
					runOp(["erased_scopes"], "readonly", "erased_scopes", () =>
						opGet<IdbPendingWipeRow, boolean>("erased_scopes", scopePartition(scope), (row) =>
							opSucceed(row !== undefined),
						),
					),
				acquireLease: (lockName, ownerId, ttlMs) =>
					runOp(["leases"], "readwrite", "leases", (now) =>
						opGet<IdbLeaseRow, LeaseToken | null>("leases", lockName, (existing) => {
							if (
								existing !== undefined &&
								existing.ownerId !== "" &&
								existing.expiresAt > now &&
								existing.ownerId !== ownerId
							) {
								return opSucceed(null);
							}
							const token: LeaseToken = {
								lockName,
								ownerId,
								electionGeneration: (existing?.electionGeneration ?? 0) + 1,
								expiresAt: now + ttlMs,
							};
							const nextRow: IdbLeaseRow = { key: lockName, ...token };
							return opPut("leases", lockName, nextRow, () => opSucceed(token));
						}),
					),
				renewLease: (token, ttlMs) =>
					runOp(["leases"], "readwrite", "leases", (now) => {
						if (token.ownerId === "") return opSucceed(null);
						return opGet<IdbLeaseRow, LeaseToken | null>("leases", token.lockName, (existing) => {
							if (
								existing === undefined ||
								existing.ownerId === "" ||
								existing.ownerId !== token.ownerId ||
								existing.electionGeneration !== token.electionGeneration
							) {
								return opSucceed(null);
							}
							const next: LeaseToken = { ...token, expiresAt: now + ttlMs };
							const nextRow: IdbLeaseRow = { key: token.lockName, ...next };
							return opPut("leases", token.lockName, nextRow, () => opSucceed(next));
						});
					}),
				releaseLease: (token) =>
					runOp(["leases"], "readwrite", "leases", () =>
						opGet<IdbLeaseRow, void>("leases", token.lockName, (existing) => {
							if (
								existing !== undefined &&
								existing.ownerId === token.ownerId &&
								existing.electionGeneration === token.electionGeneration
							) {
								// invariant(BP05-2.2): retain lease row with cleared holder so electionGeneration remains strictly monotonic across release/reacquire
								const cleared: IdbLeaseRow = {
									key: existing.lockName,
									lockName: existing.lockName,
									ownerId: "",
									electionGeneration: existing.electionGeneration,
									expiresAt: 0,
								};
								return opPut("leases", existing.lockName, cleared, () => opSucceed(undefined));
							}
							return opSucceed(undefined);
						}),
					),
				verifyLease: (fence) =>
					runOp(["leases"], "readonly", "leases", (now) => {
						if (fence.ownerId === "") return opSucceed(false);
						return opGet<IdbLeaseRow, boolean>("leases", fence.lockName, (existing) =>
							opSucceed(isLeaseValid(existing, fence, now)),
						);
					}),
				putOutbox: (record, clearDraftIfRevision, uiReceipt) =>
					runOp(
						["erased_scopes", "outbox", "meta", "drafts", "ui_receipts"],
						"readwrite",
						"outbox",
						(now) => {
							const scope = { accountId: record.accountId, principalId: record.principalId };
							const part = scopePartition(scope);
							const outboxKey = makeScopedKey(scope, record.requestId);
							const opSeqMetaKey = `${META_OP_SEQ_PREFIX}${part}`;
							return checkNotErasedOp(scope, () =>
								opGet<IdbOutboxRow, StoredOutboxRecord>("outbox", outboxKey, (existing) => {
									if (existing !== undefined) {
										return opSucceed(stripOutboxRow(existing));
									}
									return opGet<IdbMetaRow, StoredOutboxRecord>("meta", opSeqMetaKey, (opSeqRow) =>
										opGet<IdbMetaRow, StoredOutboxRecord>("meta", META_INSERT_SEQ, (insertRow) => {
											const opSeq = (opSeqRow?.value ?? 0) + 1;
											const insertOrder = (insertRow?.value ?? 0) + 1;
											const normalizedThreadKey = resolveBackfilledThreadKey(
												record.threadKey,
												record.threadId,
												record.localId,
												record.requestId,
											);
											const stored: IdbOutboxRow = {
												...record,
												threadKey: normalizedThreadKey,
												seq: opSeq,
												opSeq,
												insertOrder,
												key: outboxKey,
											};
											const finishReceipt = (): StoreOp<StoredOutboxRecord> => {
												if (uiReceipt === undefined) {
													return opSucceed(stripOutboxRow(stored));
												}
												const receiptKey = makeScopedKey(
													{ accountId: uiReceipt.accountId, principalId: uiReceipt.principalId },
													uiReceipt.operationKind,
													uiReceipt.targetKey,
													uiReceipt.requestId,
												);
												const receiptRow: IdbUiReceiptRow = {
													...uiReceipt,
													updatedAt: now,
													key: receiptKey,
												};
												return opPut("ui_receipts", receiptKey, receiptRow, () =>
													opSucceed(stripOutboxRow(stored)),
												);
											};
											const finishDraftClear = (): StoreOp<StoredOutboxRecord> => {
												if (clearDraftIfRevision === undefined) {
													return finishReceipt();
												}
												const draftKey = makeScopedKey(scope, clearDraftIfRevision.threadKey);
												return opGet<IdbDraftRow, StoredOutboxRecord>(
													"drafts",
													draftKey,
													(draft) => {
														if (
															draft !== undefined &&
															draft.revision === clearDraftIfRevision.revision
														) {
															return opDelete("drafts", draftKey, finishReceipt);
														}
														return finishReceipt();
													},
												);
											};
											return opPut(
												"meta",
												opSeqMetaKey,
												{ key: opSeqMetaKey, value: opSeq } satisfies IdbMetaRow,
												() =>
													opPut(
														"meta",
														META_INSERT_SEQ,
														{ key: META_INSERT_SEQ, value: insertOrder } satisfies IdbMetaRow,
														() => opPut("outbox", outboxKey, stored, finishDraftClear),
													),
											);
										}),
									);
								}),
							);
						},
					),
				getOutbox: (scope, requestId) =>
					runOp(["outbox"], "readonly", "outbox", () =>
						opGet<IdbOutboxRow, StoredOutboxRecord | null>(
							"outbox",
							makeScopedKey(scope, requestId),
							(row) => opSucceed(row !== undefined ? stripOutboxRow(row) : null),
						),
					),
				listOutbox: (scope) =>
					runOp(["outbox"], "readonly", "outbox", () =>
						opGetAll<IdbOutboxRow, readonly StoredOutboxRecord[]>("outbox", scope, (rows) => {
							const sorted = [...rows].sort(
								(a, b) => a.opSeq - b.opSeq || a.insertOrder - b.insertOrder,
							);
							return opSucceed(sorted.map(stripOutboxRow));
						}),
					),
				casOutbox: (scope, requestId, expectedRevision, patch, fence) =>
					runOp(["erased_scopes", "leases", "outbox"], "readwrite", "outbox", (now) =>
						checkNotErasedOp(scope, () => {
							const proceed = (): StoreOp<StoredOutboxRecord | null> => {
								const key = makeScopedKey(scope, requestId);
								return opGet<IdbOutboxRow, StoredOutboxRecord | null>("outbox", key, (existing) => {
									if (existing === undefined || existing.revision !== expectedRevision) {
										return opSucceed(null);
									}
									const nextRow: IdbOutboxRow = {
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
									return opPut("outbox", key, nextRow, () => opSucceed(stripOutboxRow(nextRow)));
								});
							};
							if (fence === undefined) return proceed();
							return opGet<IdbLeaseRow, StoredOutboxRecord | null>(
								"leases",
								fence.lockName,
								(leaseRow) => {
									if (!isLeaseValid(leaseRow, fence, now)) {
										return opFail(
											new PersistenceError({
												code: "lease_lost",
												message: `Lease fence failed for ${fence.lockName}`,
												store: "outbox",
											}),
										);
									}
									return proceed();
								},
							);
						}),
					),
				deleteOutbox: (scope, requestId) =>
					runOp(["outbox"], "readwrite", "outbox", () =>
						opDelete("outbox", makeScopedKey(scope, requestId), () => opSucceed(undefined)),
					),
				putDraft: (record, expectedBaseRevision, expectedBaseSignature) =>
					runOp(["erased_scopes", "drafts"], "readwrite", "drafts", () => {
						const scope = { accountId: record.accountId, principalId: record.principalId };
						const key = makeScopedKey(scope, record.threadKey);
						return checkNotErasedOp(scope, () =>
							opGet<IdbDraftRow, boolean>("drafts", key, (existing) => {
								const currentRev = existing?.revision ?? 0;
								const requiredBase = expectedBaseRevision ?? record.revision - 1;
								if (currentRev !== requiredBase) return opSucceed(false);
								if (
									existing !== undefined &&
									expectedBaseSignature !== undefined &&
									existing.conflictSignature !== expectedBaseSignature
								) {
									return opSucceed(false);
								}
								const committedRevision = currentRev + 1;
								const stored: IdbDraftRow = {
									...record,
									revision: committedRevision,
									key,
								};
								return opPut("drafts", key, stored, () => opSucceed(true));
							}),
						);
					}),
				getDraft: (scope, threadKey) =>
					runOp(["drafts"], "readonly", "drafts", () =>
						opGet<IdbDraftRow, StoredDraftRecord | null>(
							"drafts",
							makeScopedKey(scope, threadKey),
							(row) => opSucceed(row !== undefined ? stripDraftRow(row) : null),
						),
					),
				listDrafts: (scope) =>
					runOp(["drafts"], "readonly", "drafts", () =>
						opGetAll<IdbDraftRow, readonly StoredDraftRecord[]>("drafts", scope, (rows) => {
							const sorted = [...rows].sort(
								(a, b) => b.updatedAt - a.updatedAt || a.threadKey.localeCompare(b.threadKey),
							);
							return opSucceed(sorted.map(stripDraftRow));
						}),
					),
				deleteDraft: (scope, threadKey, expectedRevision) =>
					runOp(["drafts"], "readwrite", "drafts", () => {
						const key = makeScopedKey(scope, threadKey);
						return opGet<IdbDraftRow, boolean>("drafts", key, (existing) => {
							if (existing === undefined) return opSucceed(false);
							if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
								return opSucceed(false);
							}
							return opDelete("drafts", key, () => opSucceed(true));
						});
					}),
				putQueueAction: (record) =>
					runOp(["erased_scopes", "queue_actions"], "readwrite", "queue_actions", () => {
						const scope = { accountId: record.accountId, principalId: record.principalId };
						const key = makeScopedKey(scope, record.actionId);
						return checkNotErasedOp(scope, () =>
							opPut("queue_actions", key, { ...record, key } satisfies IdbQueueActionRow, () =>
								opSucceed(undefined),
							),
						);
					}),
				listQueueActions: (scope, threadKey) =>
					runOp(["queue_actions"], "readonly", "queue_actions", () =>
						opGetAll<IdbQueueActionRow, readonly StoredQueueActionRecord[]>(
							"queue_actions",
							scope,
							(rows) => {
								const filtered =
									threadKey === undefined ? rows : rows.filter((r) => r.threadKey === threadKey);
								const sorted = [...filtered].sort((a, b) => a.updatedAt - b.updatedAt);
								return opSucceed(sorted.map(stripQueueActionRow));
							},
						),
					),
				deleteQueueAction: (scope, actionId) =>
					runOp(["queue_actions"], "readwrite", "queue_actions", () =>
						opDelete("queue_actions", makeScopedKey(scope, actionId), () => opSucceed(undefined)),
					),
				putUiReceipt: (record) =>
					runOp(["erased_scopes", "ui_receipts"], "readwrite", "ui_receipts", () => {
						const scope = { accountId: record.accountId, principalId: record.principalId };
						const key = makeScopedKey(
							scope,
							record.operationKind,
							record.targetKey,
							record.requestId,
						);
						return checkNotErasedOp(scope, () =>
							opPut("ui_receipts", key, { ...record, key } satisfies IdbUiReceiptRow, () =>
								opSucceed(undefined),
							),
						);
					}),
				getUiReceipt: (scope, operationKind, targetKey, requestId) =>
					runOp(["ui_receipts"], "readonly", "ui_receipts", () =>
						opGet<IdbUiReceiptRow, StoredUiReceiptRecord | null>(
							"ui_receipts",
							makeScopedKey(scope, operationKind, targetKey, requestId),
							(row) => opSucceed(row !== undefined ? stripUiReceiptRow(row) : null),
						),
					),
				listUiReceipts: (scope, operationKind, targetKey) =>
					runOp(["ui_receipts"], "readonly", "ui_receipts", () =>
						opGetAll<IdbUiReceiptRow, readonly StoredUiReceiptRecord[]>(
							"ui_receipts",
							scope,
							(rows) => {
								const filtered = rows.filter(
									(r) =>
										(operationKind === undefined || r.operationKind === operationKind) &&
										(targetKey === undefined || r.targetKey === targetKey),
								);
								const sorted = [...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
								return opSucceed(sorted.map(stripUiReceiptRow));
							},
						),
					),
				getPrefsRaw: (scope) =>
					runOp(["prefs"], "readonly", "prefs", () =>
						opGet<IdbPrefsRow, string | null>("prefs", scopePartition(scope), (row) =>
							opSucceed(row?.rawJson ?? null),
						),
					),
				putPrefsRaw: (scope, rawJson) =>
					runOp(["erased_scopes", "prefs"], "readwrite", "prefs", (now) => {
						const key = scopePartition(scope);
						return checkNotErasedOp(scope, () =>
							opPut(
								"prefs",
								key,
								{
									key,
									accountId: scope.accountId,
									principalId: scope.principalId,
									rawJson,
									updatedAt: now,
								} satisfies IdbPrefsRow,
								() => opSucceed(undefined),
							),
						);
					}),
				saveQuery: (scope, cacheKey, value) =>
					runOp(["erased_scopes", "query_cache"], "readwrite", "query_cache", (now) => {
						const key = makeScopedKey(scope, cacheKey);
						return checkNotErasedOp(scope, () =>
							opPut(
								"query_cache",
								key,
								{
									key,
									accountId: scope.accountId,
									principalId: scope.principalId,
									cacheKey,
									valueJson: JSON.stringify(value),
									savedAt: now,
								} satisfies IdbQueryCacheRow,
								() => opSucceed(undefined),
							),
						);
					}),
				readQuery: <T = unknown>(scope: AccountScopeKey, cacheKey: string) =>
					runOp(["query_cache"], "readwrite", "query_cache", (now) => {
						const key = makeScopedKey(scope, cacheKey);
						return opGet<IdbQueryCacheRow, T | null>("query_cache", key, (row) => {
							if (row === undefined) return opSucceed(null);
							if (row.savedAt > now || now - row.savedAt > QUERY_CACHE_MAX_AGE_MS) {
								return opDelete("query_cache", key, () => opSucceed(null));
							}
							return opSucceed(JSON.parse(row.valueJson) as T);
						});
					}),
				putAttention: (record) =>
					runOp(["erased_scopes", "attention"], "readwrite", "attention", () => {
						const scope = { accountId: record.accountId, principalId: record.principalId };
						const key = makeScopedKey(scope, record.itemId);
						return checkNotErasedOp(scope, () =>
							opPut("attention", key, { ...record, key } satisfies IdbAttentionRow, () =>
								opSucceed(undefined),
							),
						);
					}),
				listAttention: (scope) =>
					runOp(["attention"], "readonly", "attention", () =>
						opGetAll<IdbAttentionRow, readonly StoredAttentionRecord[]>(
							"attention",
							scope,
							(rows) => {
								const sorted = [...rows].sort(
									(a, b) => a.updatedAt - b.updatedAt || a.itemId.localeCompare(b.itemId),
								);
								return opSucceed(sorted.map(stripAttentionRow));
							},
						),
					),
				deleteAttention: (scope, itemId) =>
					runOp(["attention"], "readwrite", "attention", () =>
						opDelete("attention", makeScopedKey(scope, itemId), () => opSucceed(undefined)),
					),
				recordWitness: (scope, witnessKey, rawHash) =>
					runOp(["erased_scopes", "departures"], "readwrite", "departures", (now) => {
						const key = makeScopedKey(scope, witnessKey);
						return checkNotErasedOp(scope, () =>
							opPut(
								"departures",
								key,
								{
									key,
									accountId: scope.accountId,
									principalId: scope.principalId,
									witnessKey,
									rawHash,
									recordedAt: now,
								} satisfies IdbDepartureWitnessRow,
								() => opSucceed(undefined),
							),
						);
					}),
				getWitness: (scope, witnessKey) =>
					runOp(["departures"], "readonly", "departures", () =>
						opGet<IdbDepartureWitnessRow, string | null>(
							"departures",
							makeScopedKey(scope, witnessKey),
							(row) => opSucceed(row?.rawHash ?? null),
						),
					),
				beginDeviceErase: (scope, reason) =>
					runOp(["erased_scopes"], "readwrite", "erased_scopes", (now) => {
						const key = scopePartition(scope);
						const record: PendingWipeRecord = {
							accountId: scope.accountId,
							principalId: scope.principalId,
							startedAt: now,
							reason,
							completedAt: null,
						};
						return opPut("erased_scopes", key, { ...record, key } satisfies IdbPendingWipeRow, () =>
							opSucceed(record),
						);
					}),
				getPendingWipe: (scope) =>
					runOp(["erased_scopes"], "readonly", "erased_scopes", () =>
						opGet<IdbPendingWipeRow, PendingWipeRecord | null>(
							"erased_scopes",
							scopePartition(scope),
							(row) => opSucceed(row !== undefined ? stripPendingWipeRow(row) : null),
						),
					),
				finishDeviceErase: (scope) =>
					runOp(
						[
							"erased_scopes",
							"outbox",
							"drafts",
							"queue_actions",
							"ui_receipts",
							"prefs",
							"query_cache",
							"attention",
							"departures",
						],
						"readwrite",
						"erased_scopes",
						(now) => {
							const part = scopePartition(scope);
							const scopedTargets: readonly StoreName[] = [
								"outbox",
								"drafts",
								"queue_actions",
								"ui_receipts",
								"query_cache",
								"attention",
								"departures",
							];
							return opGet<IdbPendingWipeRow, boolean>("erased_scopes", part, (pending) => {
								if (pending === undefined) return opSucceed(false);
								const wipeNextStore = (idx: number): StoreOp<boolean> => {
									const target = scopedTargets[idx];
									if (target === undefined) {
										return opDelete("prefs", part, () =>
											opPut(
												"erased_scopes",
												part,
												{ ...pending, completedAt: now } satisfies IdbPendingWipeRow,
												() => opSucceed(true),
											),
										);
									}
									return opGetAll<{ readonly key: string }, boolean>(target, scope, (rows) =>
										opDeleteMany(
											target,
											rows.map((r) => r.key),
											0,
											() => wipeNextStore(idx + 1),
										),
									);
								};
								return wipeNextStore(0);
							});
						},
					),
				collectUnsentWork: (scope) =>
					runOp(["outbox", "drafts"], "readonly", "outbox", () =>
						opGetAll<
							IdbOutboxRow,
							{
								readonly outbox: readonly StoredOutboxRecord[];
								readonly drafts: readonly StoredDraftRecord[];
							}
						>("outbox", scope, (outboxRows) =>
							opGetAll<
								IdbDraftRow,
								{
									readonly outbox: readonly StoredOutboxRecord[];
									readonly drafts: readonly StoredDraftRecord[];
								}
							>("drafts", scope, (draftRows) => {
								const outbox = outboxRows
									.filter((r) => r.status !== "applied")
									.sort(
										(a, b) =>
											a.createdAt - b.createdAt ||
											a.opSeq - b.opSeq ||
											a.insertOrder - b.insertOrder,
									)
									.map(stripOutboxRow);
								const drafts = [...draftRows]
									.sort(
										(a, b) => b.updatedAt - a.updatedAt || a.threadKey.localeCompare(b.threadKey),
									)
									.map(stripDraftRow);
								return opSucceed({ outbox, drafts });
							}),
						),
					),
			};

			return service;
		}),
	);
}

export const IndexedDbClientPersistenceLayer = (options?: IndexedDbClientPersistenceOptions) =>
	Layer.effect(ClientPersistence, createIndexedDbClientPersistence(options));
