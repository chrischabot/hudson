import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import type { ThreadSummary, TranscriptRow } from "@hudson/shared/conversation";
import { sha256Hex } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import {
	type AttachmentCandidate,
	type AttentionItemRecord,
	acceptsPublication,
	buildDirectoryList,
	buildRowsFullHistory,
	buildRowsWindowed,
	type CarrierCandidate,
	ClientError,
	ClientPersistence,
	type ClientPersistenceService,
	ConversationTranscript,
	canStartThread,
	changeOwnerSchedule,
	chunkedSha256Hex,
	classifyAttachment,
	clientFeaturesForCarrier,
	computeDraftConflictSignature,
	createApplicationUndo,
	createChiefAccountStore,
	createComposerQueueActions,
	createComposerService,
	createDepartureJournal,
	createDevicePrefsService,
	createDirectoryPager,
	createDirectoryService,
	createDurableOutbox,
	createFencedHistoryLoader,
	createHostLink,
	createHostLinkRegistry,
	createHostQueries,
	createHubConnection,
	createIndexedDbClientPersistence,
	createInteractionAnswerService,
	createInteractionStore,
	createLinkAccountLatch,
	createListMotion,
	createLosslessChannel,
	createMemoryChunkStore,
	createMemoryStagingPort,
	createNotificationRouter,
	createPersonalAttention,
	createProjectStore,
	createSelectionController,
	createSspSessionPool,
	createThreadLeaseManager,
	createThreadReplicaRegistry,
	createVisitSender,
	createVolatileClientPersistence,
	DRAFT_CONFLICT_MESSAGE,
	effectiveNotificationPolicy,
	findProjectHome,
	type HostRecord,
	HUDSON_USER_IDB_NAME,
	HUDSON_USER_IDB_VERSION,
	IndexedDbClientPersistenceLayer,
	LinkRefusalError,
	listOwnerSchedules,
	MoveBridgeError,
	makeSspSession,
	makeSyntheticThreadKey,
	movePin,
	type NotificationDevicePolicy,
	type NotificationPresentation,
	notificationAnswerPressId,
	type OpenCarrierPort,
	OutboxConflictError,
	OversizedTailChunker,
	observeThreadHeader,
	openOwnerMoveBridge,
	PersistenceError,
	ProjectGapError,
	ProjectionError,
	pinOrderKeyBetween,
	projectContextUsage,
	projectQueue,
	projectThreadMigration,
	QueryError,
	type ReviewComment,
	raceCarrierCandidates,
	resolveStatus,
	reviewMessage,
	rowName,
	SspCutoverError,
	type SspWireAdapter,
	sandboxStartRoute,
	settleSchedulePage,
	snoozeUntil,
	sortAndGroupNeedsYou,
	spreadPinOrderKeys,
	startSandboxThroughKeeper,
	type TranscriptEntry,
	TransportError,
	TwoSidedDepIndex,
	toUIMessages,
	UploadError,
	uploadAttachment,
} from "../src/index.ts";

interface FakeIdbIndexDef {
	readonly name: string;
	readonly keyPath: string | readonly string[];
	readonly unique: boolean;
}

interface FakeIdbStoreData {
	readonly name: string;
	readonly keyPath: string | readonly string[] | null;
	readonly records: Map<string, { readonly rawKey: IDBValidKey; readonly value: unknown }>;
	readonly indexes: Map<string, FakeIdbIndexDef>;
}

interface FakeIdbDatabaseData {
	readonly name: string;
	version: number;
	readonly stores: Map<string, FakeIdbStoreData>;
	readonly openConnections: Set<FakeIdbConnection>;
}

interface FakeIdbConnection {
	closed: boolean;
	onversionchange: ((ev: Event) => void) | null;
	close: () => void;
}

function makeFakeDomStringList(names: () => readonly string[]): DOMStringList {
	const list = {
		get length() {
			return names().length;
		},
		item: (index: number) => names()[index] ?? null,
		contains: (value: string) => names().includes(value),
		[Symbol.iterator]: function* () {
			for (const name of names()) yield name;
		},
	};
	return list as unknown as DOMStringList;
}

function encodeFakeKey(key: IDBValidKey): string {
	if (typeof key === "string") return `s:${key}`;
	if (typeof key === "number") return `n:${key}`;
	if (key instanceof Date) return `d:${key.getTime()}`;
	if (Array.isArray(key)) return `a:[${key.map((k) => encodeFakeKey(k)).join(",")}]`;
	return `b:${String(key)}`;
}

function compareFakeKeys(a: IDBValidKey, b: IDBValidKey): number {
	const rank = (k: IDBValidKey): number => {
		if (typeof k === "number") return 0;
		if (k instanceof Date) return 1;
		if (typeof k === "string") return 2;
		if (Array.isArray(k)) return 4;
		return 3;
	};
	const ra = rank(a);
	const rb = rank(b);
	if (ra !== rb) return ra - rb;
	if (typeof a === "number" && typeof b === "number") return a - b;
	if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
	if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
	if (Array.isArray(a) && Array.isArray(b)) {
		const len = Math.min(a.length, b.length);
		for (let i = 0; i < len; i += 1) {
			const ka = a[i];
			const kb = b[i];
			if (ka === undefined || kb === undefined) break;
			const c = compareFakeKeys(ka, kb);
			if (c !== 0) return c;
		}
		return a.length - b.length;
	}
	return 0;
}

function extractKeyByPath(
	value: unknown,
	keyPath: string | readonly string[],
): IDBValidKey | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const rec = value as Record<string, unknown>;
	if (typeof keyPath === "string") {
		const v = rec[keyPath];
		if (typeof v === "string" || typeof v === "number" || v instanceof Date) return v;
		return undefined;
	}
	const parts: IDBValidKey[] = [];
	for (const seg of keyPath) {
		const v = rec[seg];
		if (typeof v === "string" || typeof v === "number" || v instanceof Date) {
			parts.push(v);
		} else {
			return undefined;
		}
	}
	return parts;
}

function cloneStoreMap(stores: Map<string, FakeIdbStoreData>): Map<string, FakeIdbStoreData> {
	const copy = new Map<string, FakeIdbStoreData>();
	for (const [name, store] of stores) {
		const recCopy = new Map<string, { readonly rawKey: IDBValidKey; readonly value: unknown }>();
		for (const [k, entry] of store.records) {
			recCopy.set(k, {
				rawKey: structuredClone(entry.rawKey),
				value: structuredClone(entry.value),
			});
		}
		copy.set(name, {
			name: store.name,
			keyPath: store.keyPath,
			records: recCopy,
			indexes: new Map(store.indexes),
		});
	}
	return copy;
}

function createFakeIndexedDbFactory(): IDBFactory {
	const dbs = new Map<string, FakeIdbDatabaseData>();

	const makeRequest = <T>(): {
		readonly req: IDBRequest<T>;
		resolve: (value: T) => void;
		reject: (err: DOMException) => void;
	} => {
		const state: {
			result: T | undefined;
			error: DOMException | null;
			readyState: IDBRequestReadyState;
			onsuccess: ((ev: Event) => void) | null;
			onerror: ((ev: Event) => void) | null;
		} = {
			result: undefined,
			error: null,
			readyState: "pending",
			onsuccess: null,
			onerror: null,
		};
		const req = {
			get result() {
				return state.result as T;
			},
			get error() {
				return state.error;
			},
			get readyState() {
				return state.readyState;
			},
			get onsuccess() {
				return state.onsuccess;
			},
			set onsuccess(fn: ((ev: Event) => void) | null) {
				state.onsuccess = fn;
			},
			get onerror() {
				return state.onerror;
			},
			set onerror(fn: ((ev: Event) => void) | null) {
				state.onerror = fn;
			},
		} as unknown as IDBRequest<T>;
		return {
			req,
			resolve: (value) => {
				state.result = value;
				state.readyState = "done";
				state.onsuccess?.(new Event("success"));
			},
			reject: (err) => {
				state.error = err;
				state.readyState = "done";
				state.onerror?.(new Event("error"));
			},
		};
	};

	const makeTransaction = (
		dbData: FakeIdbDatabaseData,
		storeNames: readonly string[],
		mode: IDBTransactionMode,
		onDone?: () => void,
	): { readonly tx: IDBTransaction; finishWhenIdle: () => void } => {
		const snapshot = mode === "readonly" ? null : cloneStoreMap(dbData.stores);
		const preVersion = dbData.version;
		let active = true;
		let aborted = false;
		let completed = false;
		let pendingTasks = 0;
		let idleScheduled = false;
		let txError: DOMException | null = null;
		let oncomplete: ((ev: Event) => void) | null = null;
		let onerror: ((ev: Event) => void) | null = null;
		let onabort: ((ev: Event) => void) | null = null;

		const restoreSnapshot = (): void => {
			if (snapshot === null) return;
			dbData.stores.clear();
			for (const [k, v] of snapshot) {
				dbData.stores.set(k, v);
			}
			if (mode === "versionchange") {
				dbData.version = preVersion;
			}
		};

		const maybeComplete = (): void => {
			if (aborted || completed || pendingTasks > 0 || idleScheduled) return;
			idleScheduled = true;
			queueMicrotask(() => {
				idleScheduled = false;
				if (aborted || completed || pendingTasks > 0) return;
				active = false;
				completed = true;
				oncomplete?.(new Event("complete"));
				onDone?.();
			});
		};

		const scheduleTask = (fn: () => void): void => {
			if (!active || aborted || completed) {
				throw new DOMException("Transaction is inactive", "TransactionInactiveError");
			}
			pendingTasks += 1;
			queueMicrotask(() => {
				pendingTasks -= 1;
				if (aborted || completed) return;
				active = true;
				fn();
				maybeComplete();
			});
		};

		const doAbort = (err?: DOMException): void => {
			if (aborted || completed) return;
			aborted = true;
			active = false;
			txError = err ?? new DOMException("Transaction aborted", "AbortError");
			restoreSnapshot();
			queueMicrotask(() => {
				onabort?.(new Event("abort"));
				onDone?.();
			});
		};

		const makeStoreProxy = (storeName: string): IDBObjectStore => {
			if (mode !== "versionchange" && !storeNames.includes(storeName)) {
				throw new DOMException(`Object store ${storeName} not in transaction`, "NotFoundError");
			}
			const getStoreData = (): FakeIdbStoreData => {
				const s = dbData.stores.get(storeName);
				if (!s) throw new DOMException(`Object store ${storeName} not found`, "NotFoundError");
				return s;
			};
			const storeProxy = {
				get name() {
					return storeName;
				},
				get keyPath() {
					return getStoreData().keyPath;
				},
				get indexNames() {
					return makeFakeDomStringList(() => Array.from(getStoreData().indexes.keys()));
				},
				createIndex: (
					indexName: string,
					keyPath: string | readonly string[],
					opts?: IDBIndexParameters,
				) => {
					if (mode !== "versionchange") {
						throw new DOMException("createIndex requires versionchange", "InvalidStateError");
					}
					getStoreData().indexes.set(indexName, {
						name: indexName,
						keyPath,
						unique: opts?.unique ?? false,
					});
					return storeProxy.index(indexName);
				},
				index: (indexName: string) => {
					const idxDef = getStoreData().indexes.get(indexName);
					if (!idxDef) {
						throw new DOMException(`Index ${indexName} not found`, "NotFoundError");
					}
					return {
						name: idxDef.name,
						keyPath: idxDef.keyPath,
						getAll: (query?: IDBValidKey | IDBKeyRange | null) => {
							const { req, resolve, reject } = makeRequest<unknown[]>();
							scheduleTask(() => {
								try {
									const s = getStoreData();
									const indexed: { readonly idxKey: IDBValidKey; readonly value: unknown }[] = [];
									for (const entry of s.records.values()) {
										const k = extractKeyByPath(entry.value, idxDef.keyPath);
										if (k === undefined) continue;
										indexed.push({ idxKey: k, value: entry.value });
									}
									indexed.sort((a, b) => compareFakeKeys(a.idxKey, b.idxKey));
									const matched = indexed
										.filter(({ idxKey }) => {
											if (query === undefined || query === null) return true;
											if (typeof query === "object" && "lower" in query && "upper" in query) {
												const r = query as IDBKeyRange;
												if (r.lower !== undefined) {
													const cmp = compareFakeKeys(idxKey, r.lower as IDBValidKey);
													if (r.lowerOpen ? cmp <= 0 : cmp < 0) return false;
												}
												if (r.upper !== undefined) {
													const cmp = compareFakeKeys(idxKey, r.upper as IDBValidKey);
													if (r.upperOpen ? cmp >= 0 : cmp > 0) return false;
												}
												return true;
											}
											return compareFakeKeys(idxKey, query as IDBValidKey) === 0;
										})
										.map((x) => structuredClone(x.value));
									resolve(matched);
								} catch (e) {
									const domErr =
										e instanceof DOMException ? e : new DOMException(String(e), "DataError");
									reject(domErr);
									txError = domErr;
									onerror?.(new Event("error"));
									doAbort(domErr);
								}
							});
							return req;
						},
					} as unknown as IDBIndex;
				},
				get: (key: IDBValidKey) => {
					const { req, resolve } = makeRequest<unknown>();
					scheduleTask(() => {
						const entry = getStoreData().records.get(encodeFakeKey(key));
						resolve(entry !== undefined ? structuredClone(entry.value) : undefined);
					});
					return req;
				},
				getAll: () => {
					const { req, resolve } = makeRequest<unknown[]>();
					scheduleTask(() => {
						const out: unknown[] = [];
						for (const entry of getStoreData().records.values()) {
							out.push(structuredClone(entry.value));
						}
						resolve(out);
					});
					return req;
				},
				put: (value: unknown, explicitKey?: IDBValidKey) => {
					if (mode === "readonly") {
						throw new DOMException("Cannot write in readonly transaction", "ReadOnlyError");
					}
					const { req, resolve, reject } = makeRequest<IDBValidKey>();
					scheduleTask(() => {
						const s = getStoreData();
						const rawKey = s.keyPath !== null ? extractKeyByPath(value, s.keyPath) : explicitKey;
						if (rawKey === undefined) {
							const domErr = new DOMException("Missing key for object store", "DataError");
							reject(domErr);
							txError = domErr;
							onerror?.(new Event("error"));
							doAbort(domErr);
							return;
						}
						s.records.set(encodeFakeKey(rawKey), {
							rawKey: structuredClone(rawKey),
							value: structuredClone(value),
						});
						resolve(structuredClone(rawKey));
					});
					return req;
				},
				add: (value: unknown, explicitKey?: IDBValidKey) => {
					if (mode === "readonly") {
						throw new DOMException("Cannot write in readonly transaction", "ReadOnlyError");
					}
					const { req, resolve, reject } = makeRequest<IDBValidKey>();
					scheduleTask(() => {
						const s = getStoreData();
						const rawKey = s.keyPath !== null ? extractKeyByPath(value, s.keyPath) : explicitKey;
						if (rawKey === undefined) {
							const domErr = new DOMException("Missing key for object store", "DataError");
							reject(domErr);
							txError = domErr;
							onerror?.(new Event("error"));
							doAbort(domErr);
							return;
						}
						const enc = encodeFakeKey(rawKey);
						if (s.records.has(enc)) {
							const domErr = new DOMException("Key already exists", "ConstraintError");
							reject(domErr);
							txError = domErr;
							onerror?.(new Event("error"));
							doAbort(domErr);
							return;
						}
						s.records.set(enc, {
							rawKey: structuredClone(rawKey),
							value: structuredClone(value),
						});
						resolve(structuredClone(rawKey));
					});
					return req;
				},
				delete: (key: IDBValidKey) => {
					if (mode === "readonly") {
						throw new DOMException("Cannot delete in readonly transaction", "ReadOnlyError");
					}
					const { req, resolve } = makeRequest<undefined>();
					scheduleTask(() => {
						getStoreData().records.delete(encodeFakeKey(key));
						resolve(undefined);
					});
					return req;
				},
				openCursor: () => {
					const { req, resolve } = makeRequest<IDBCursorWithValue | null>();
					let entries: { readonly rawKey: IDBValidKey; readonly value: unknown }[] | null = null;
					let idx = 0;
					const stepCursor = (): void => {
						if (entries === null) {
							entries = Array.from(getStoreData().records.values());
						}
						const item = entries[idx];
						if (item === undefined) {
							resolve(null);
							return;
						}
						const cursor = {
							key: structuredClone(item.rawKey),
							primaryKey: structuredClone(item.rawKey),
							value: structuredClone(item.value),
							continue: () => {
								idx += 1;
								scheduleTask(stepCursor);
							},
						} as unknown as IDBCursorWithValue;
						resolve(cursor);
					};
					scheduleTask(stepCursor);
					return req;
				},
			};
			return storeProxy as unknown as IDBObjectStore;
		};

		const tx = {
			mode,
			get error() {
				return txError;
			},
			get oncomplete() {
				return oncomplete;
			},
			set oncomplete(fn: ((ev: Event) => void) | null) {
				oncomplete = fn;
			},
			get onerror() {
				return onerror;
			},
			set onerror(fn: ((ev: Event) => void) | null) {
				onerror = fn;
			},
			get onabort() {
				return onabort;
			},
			set onabort(fn: ((ev: Event) => void) | null) {
				onabort = fn;
			},
			objectStore: (name: string) => makeStoreProxy(name),
			abort: () => doAbort(),
		} as unknown as IDBTransaction;

		return { tx, finishWhenIdle: maybeComplete };
	};

	const makeDbConnection = (
		dbData: FakeIdbDatabaseData,
		getActiveUpgradeTx?: () => IDBTransaction | null,
	): IDBDatabase => {
		const conn: FakeIdbConnection = {
			closed: false,
			onversionchange: null,
			close: () => {
				conn.closed = true;
				dbData.openConnections.delete(conn);
			},
		};
		dbData.openConnections.add(conn);
		const dbProxy = {
			get name() {
				return dbData.name;
			},
			get version() {
				return dbData.version;
			},
			get objectStoreNames() {
				return makeFakeDomStringList(() => Array.from(dbData.stores.keys()));
			},
			get onversionchange() {
				return conn.onversionchange;
			},
			set onversionchange(fn: ((ev: Event) => void) | null) {
				conn.onversionchange = fn;
			},
			createObjectStore: (name: string, options?: IDBObjectStoreParameters) => {
				if (dbData.stores.has(name)) {
					throw new DOMException(`Object store ${name} already exists`, "ConstraintError");
				}
				const kp = options?.keyPath ?? null;
				const storeData: FakeIdbStoreData = {
					name,
					keyPath: typeof kp === "string" || Array.isArray(kp) ? kp : null,
					records: new Map(),
					indexes: new Map(),
				};
				dbData.stores.set(name, storeData);
				const activeTx = getActiveUpgradeTx?.() ?? null;
				if (activeTx !== null) {
					return activeTx.objectStore(name);
				}
				const tempTx = makeTransaction(dbData, [name], "versionchange");
				return tempTx.tx.objectStore(name);
			},
			deleteObjectStore: (name: string) => {
				if (!dbData.stores.has(name)) {
					throw new DOMException(`Object store ${name} does not exist`, "NotFoundError");
				}
				dbData.stores.delete(name);
			},
			transaction: (names: string | Iterable<string>, mode: IDBTransactionMode = "readonly") => {
				if (conn.closed) {
					throw new DOMException("Database connection is closing", "InvalidStateError");
				}
				const list = typeof names === "string" ? [names] : Array.from(names);
				const { tx, finishWhenIdle } = makeTransaction(dbData, list, mode);
				queueMicrotask(finishWhenIdle);
				return tx;
			},
			close: () => {
				conn.close();
			},
		};
		return dbProxy as unknown as IDBDatabase;
	};

	const factory = {
		open: (name: string, requestedVersion?: number) => {
			let result: IDBDatabase | undefined;
			let error: DOMException | null = null;
			let transaction: IDBTransaction | null = null;
			let onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null = null;
			let onblocked: ((ev: Event) => void) | null = null;
			let onsuccess: ((ev: Event) => void) | null = null;
			let onerror: ((ev: Event) => void) | null = null;

			const openReq = {
				get result() {
					return result as IDBDatabase;
				},
				get error() {
					return error;
				},
				get transaction() {
					return transaction;
				},
				get onupgradeneeded() {
					return onupgradeneeded;
				},
				set onupgradeneeded(fn: ((ev: IDBVersionChangeEvent) => void) | null) {
					onupgradeneeded = fn;
				},
				get onblocked() {
					return onblocked;
				},
				set onblocked(fn: ((ev: Event) => void) | null) {
					onblocked = fn;
				},
				get onsuccess() {
					return onsuccess;
				},
				set onsuccess(fn: ((ev: Event) => void) | null) {
					onsuccess = fn;
				},
				get onerror() {
					return onerror;
				},
				set onerror(fn: ((ev: Event) => void) | null) {
					onerror = fn;
				},
			} as unknown as IDBOpenDBRequest;

			queueMicrotask(() => {
				let dbData = dbs.get(name);
				if (!dbData) {
					dbData = { name, version: 0, stores: new Map(), openConnections: new Set() };
					dbs.set(name, dbData);
				}
				const targetVersion = requestedVersion ?? (dbData.version === 0 ? 1 : dbData.version);
				if (dbData.version > targetVersion) {
					error = new DOMException(
						`Requested version ${targetVersion} is less than existing version ${dbData.version}`,
						"VersionError",
					);
					onerror?.(new Event("error"));
					return;
				}
				if (targetVersion > dbData.version) {
					for (const existingConn of Array.from(dbData.openConnections)) {
						existingConn.onversionchange?.(new Event("versionchange"));
					}
					if (dbData.openConnections.size > 0) {
						onblocked?.(new Event("blocked"));
						return;
					}
					const oldVersion = dbData.version;
					dbData.version = targetVersion;
					const conn = makeDbConnection(dbData, () => transaction);
					result = conn;
					let aborted = false;
					const { tx, finishWhenIdle } = makeTransaction(
						dbData,
						Array.from(dbData.stores.keys()),
						"versionchange",
						() => {
							transaction = null;
							if (aborted) {
								conn.close();
								error = tx.error ?? new DOMException("Upgrade aborted", "AbortError");
								onerror?.(new Event("error"));
								return;
							}
							onsuccess?.(new Event("success"));
						},
					);
					tx.onabort = () => {
						aborted = true;
					};
					transaction = tx;
					const upgradeEv = {
						oldVersion,
						newVersion: targetVersion,
					} as unknown as IDBVersionChangeEvent;
					onupgradeneeded?.(upgradeEv);
					finishWhenIdle();
					return;
				}
				result = makeDbConnection(dbData);
				onsuccess?.(new Event("success"));
			});

			return openReq;
		},
		deleteDatabase: (name: string) => {
			const { req, resolve } = makeRequest<undefined>();
			queueMicrotask(() => {
				const dbData = dbs.get(name);
				if (dbData) {
					for (const conn of Array.from(dbData.openConnections)) {
						conn.onversionchange?.(new Event("versionchange"));
					}
					dbs.delete(name);
				}
				resolve(undefined);
			});
			return req as unknown as IDBOpenDBRequest;
		},
	};
	return factory as unknown as IDBFactory;
}

function makeThread(
	overrides: Partial<ThreadSummary> & { readonly threadId: string; readonly hostId: string },
): ThreadSummary {
	return {
		threadId: overrides.threadId,
		hostId: overrides.hostId,
		rev: overrides.rev ?? 1,
		title: overrides.title ?? "Thread",
		titleSource: overrides.titleSource ?? "user",
		kind: overrides.kind ?? "thread",
		workKind: overrides.workKind ?? "coding",
		access: overrides.access ?? { level: "workspace", additions: [] },
		lifecycle: overrides.lifecycle ?? "live",
		placement: overrides.placement ?? { state: "here", arbiter: "settled", epoch: 1 },
		residency: overrides.residency ?? "loaded",
		activity: overrides.activity ?? { kind: "idle" },
		attention: overrides.attention ?? {
			approvals: 0,
			questions: 0,
			planReviews: 0,
			secrets: 0,
			decisions: 0,
			oldestPendingAt: null,
			nextInteractionId: null,
		},
		container: overrides.container ?? { kind: "ordinary" },
		createdAt: overrides.createdAt ?? 1_000,
		lastInputAt: overrides.lastInputAt ?? null,
		lastActivityAt: overrides.lastActivityAt ?? 1_000,
		latestRun: overrides.latestRun ?? null,
		lastVisitedAt: overrides.lastVisitedAt ?? 0,
		queued: overrides.queued ?? 0,
		activeConversation: overrides.activeConversation ?? "conv_1",
		head: overrides.head ?? 1,
		pinnedAt: overrides.pinnedAt ?? null,
		pinOrderKey: overrides.pinOrderKey ?? null,
		snoozedUntil: overrides.snoozedUntil ?? null,
		settledAt: overrides.settledAt ?? null,
		...(overrides.workspace !== undefined ? { workspace: overrides.workspace } : {}),
	};
}

describe("@hudson/client Ring 5 Wave 5A invariants", () => {
	describe("1. Transport race coordinator, HubConnection & SspSessionPool", () => {
		it("enforces 500ms direct head start, immediate terminal refusal preemption, and late-carrier close", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const started: string[] = [];
						const closed: string[] = [];
						const abortedCarriers: string[] = [];
						const directGate = yield* Deferred.make<void>();
						const hubGate = yield* Deferred.make<void>();

						const candidates: readonly CarrierCandidate[] = [
							{ carrier: "lan", address: "10.0.0.2:9000", hostId: "host_1" },
							{ carrier: "hub", address: "hub://host_1", hostId: "host_1" },
						];

						const dial = (candidate: CarrierCandidate, signal: AbortSignal) =>
							Effect.gen(function* () {
								started.push(candidate.carrier);
								signal.addEventListener("abort", () => {
									abortedCarriers.push(candidate.carrier);
								});
								if (candidate.carrier === "lan") {
									yield* Deferred.await(directGate);
								} else {
									yield* Deferred.await(hubGate);
								}
								const port: OpenCarrierPort = {
									id: `port:${candidate.carrier}`,
									carrier: candidate.carrier,
									address: candidate.address,
									hostId: candidate.hostId,
									close: () =>
										Effect.sync(() => {
											closed.push(candidate.carrier);
										}),
								};
								return port;
							});

						const raceFiber = yield* Effect.forkScoped(
							raceCarrierCandidates({
								candidates,
								dial,
								hubUplinkLive: true,
								hostHubOnline: true,
							}),
						);

						yield* Effect.yieldNow;
						yield* TestClock.adjust(Duration.millis(250));
						expect(started).toEqual(["lan"]);

						yield* TestClock.adjust(Duration.millis(250));
						expect(started).toEqual(["lan", "hub"]);

						yield* Deferred.succeed(hubGate, undefined);
						const wonPort = yield* Fiber.join(raceFiber);
						expect(wonPort.carrier).toBe("hub");
						expect(abortedCarriers).toContain("lan");

						const closedLosers: string[] = [];
						const openedCarriers: string[] = [];
						const openGate = yield* Deferred.make<void>();
						const bothFiber = yield* Effect.forkScoped(
							raceCarrierCandidates({
								candidates: [
									{ carrier: "lan", address: "10.0.0.3:9000", hostId: "host_1" },
									{ carrier: "hub", address: "hub://host_1", hostId: "host_1" },
								],
								hubUplinkLive: true,
								hostHubOnline: true,
								directHeadStartMs: 0,
								dial: (candidate) =>
									Deferred.await(openGate).pipe(
										Effect.map(() => {
											openedCarriers.push(candidate.carrier);
											return {
												id: `port_${candidate.carrier}`,
												carrier: candidate.carrier,
												address: candidate.address,
												hostId: candidate.hostId,
												close: () =>
													Effect.sync(() => {
														closedLosers.push(`port_${candidate.carrier}`);
													}),
											};
										}),
									),
							}),
						);
						yield* Effect.yieldNow;
						yield* Deferred.succeed(openGate, undefined);
						const bothOpenWin = yield* Fiber.join(bothFiber);
						expect(["port_lan", "port_hub"]).toContain(bothOpenWin.id);
						if (openedCarriers.length === 2) {
							const expectedLoser = bothOpenWin.id === "port_lan" ? "port_hub" : "port_lan";
							expect(closedLosers).toEqual([expectedLoser]);
						}

						const refusalAborted: string[] = [];
						const refusalExit = yield* Effect.exit(
							raceCarrierCandidates({
								candidates: [
									{ carrier: "ssh", address: "host_1:22", hostId: "host_1" },
									{ carrier: "hub", address: "hub://host_1", hostId: "host_1" },
								],
								hubUplinkLive: true,
								hostHubOnline: true,
								directHeadStartMs: 0,
								dial: (candidate, signal) => {
									if (candidate.carrier === "ssh") {
										return Effect.fail(
											new LinkRefusalError({
												reason: "ssh_host_key_changed",
												message: "SSH host key changed",
												terminal: true,
												hostId: "host_1",
												carrier: "ssh",
											}),
										);
									}
									return Effect.never.pipe(
										Effect.onInterrupt(() =>
											Effect.sync(() => {
												if (signal.aborted) refusalAborted.push("hub");
											}),
										),
									);
								},
							}),
						);
						const refusalErr = Option.getOrUndefined(Exit.findErrorOption(refusalExit));
						expect(refusalErr).toBeInstanceOf(LinkRefusalError);
						expect((refusalErr as LinkRefusalError).reason).toBe("ssh_host_key_changed");
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("performs zero-drop SspSessionPool cutover, rejects UPDATE before resume, dedups reads, never cancels mutations, and enforces lossless byte caps", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					expect(clientFeaturesForCarrier("ssh")).not.toContain("zstd");
					expect(clientFeaturesForCarrier("unix")).toContain("zstd");

					const pool = yield* createSspSessionPool();
					const closedAdapters: string[] = [];
					const callCounts = { read: 0, readAborted: 0, mutate: 0 };
					const readGate = yield* Deferred.make<string>();

					const makeAdapter = (id: string, carrier: "unix" | "hub"): SspWireAdapter => ({
						id,
						carrier,
						hello: (_bytes, features) => Effect.succeed({ features, maxCalls: 64 }),
						subscribe: () => Effect.void,
						unsubscribe: () => Effect.void,
						call: (method, _params, opts) => {
							if (opts.mutation) {
								callCounts.mutate += 1;
								return Effect.succeed({ ok: true, requestId: opts.requestId });
							}
							callCounts.read += 1;
							opts.signal?.addEventListener("abort", () => {
								callCounts.readAborted += 1;
							});
							return Deferred.await(readGate).pipe(Effect.map((v) => ({ method, value: v })));
						},
						ack: () => Effect.void,
						close: () =>
							Effect.sync(() => {
								closedAdapters.push(id);
							}),
					});

					const a1 = makeAdapter("adapter_1", "hub");
					yield* pool.attachInitial(a1);
					expect(yield* pool.supportsFreshHead()).toBe(true);

					const sub1 = yield* pool.subscribe<number[]>({
						topic: "thread/t1",
						initial: [],
						sparse: true,
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") return frame.state as number[];
							if (frame.kind === "UPDATE") return [...prev, frame.delta as number];
							return prev;
						},
					});
					const sub2 = yield* pool.subscribe<number[]>({
						topic: "thread/t2",
						initial: [],
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") return frame.state as number[];
							if (frame.kind === "UPDATE") return [...prev, frame.delta as number];
							return prev;
						},
					});

					yield* pool.deliverActiveFrame({ kind: "SNAP", sid: sub1.sid, seq: 1, state: [1] });
					yield* pool.deliverActiveFrame({ kind: "SNAP", sid: sub2.sid, seq: 1, state: [10] });

					const badCandidate = makeAdapter("bad_cand", "unix");
					const badCutover = yield* pool.beginCutover(badCandidate);
					yield* pool.deliverActiveFrame({ kind: "UPDATE", sid: sub1.sid, seq: 2, delta: 2 });
					expect(yield* SubscriptionRef.get(sub1.snapshotRef)).toEqual([1]);

					const badExit = yield* Effect.exit(
						badCutover.deliverCandidateFrame({ kind: "UPDATE", sid: sub1.sid, seq: 1, delta: 99 }),
					);
					const badErr = Option.getOrUndefined(Exit.findErrorOption(badExit));
					expect(badErr).toBeInstanceOf(SspCutoverError);
					expect((badErr as SspCutoverError).code).toBe("update_before_resume");
					expect(yield* pool.activeAdapterId()).toBe("adapter_1");
					expect(yield* SubscriptionRef.get(sub1.snapshotRef)).toEqual([1, 2]);
					expect(closedAdapters).toContain("bad_cand");

					const goodCandidate = makeAdapter("good_cand", "unix");
					const goodCutover = yield* pool.beginCutover(goodCandidate);
					yield* goodCutover.deliverCandidateFrame({
						kind: "SNAP",
						sid: sub1.sid,
						seq: 1,
						state: [1, 2, 3],
					});
					expect(yield* pool.activeAdapterId()).toBe("adapter_1");
					yield* goodCutover.deliverCandidateFrame({
						kind: "SNAP",
						sid: sub2.sid,
						seq: 1,
						state: [10, 20],
					});
					yield* goodCutover.awaitCutover();
					expect(yield* pool.activeAdapterId()).toBe("good_cand");
					expect(closedAdapters).toContain("adapter_1");
					expect(yield* SubscriptionRef.get(sub1.snapshotRef)).toEqual([1, 2, 3]);
					expect(yield* SubscriptionRef.get(sub2.snapshotRef)).toEqual([10, 20]);

					const r1 = yield* Effect.forkDetach(pool.read("host.info", { a: 1 }));
					const r2 = yield* Effect.forkDetach(pool.read("host.info", { a: 1 }));
					yield* Effect.yieldNow;
					expect(callCounts.read).toBe(1);
					yield* Fiber.interrupt(r1);
					expect(callCounts.readAborted).toBe(0);
					yield* Deferred.succeed(readGate, "ok");
					expect(yield* Fiber.join(r2)).toEqual({ method: "host.info", value: "ok" });

					const mut = yield* pool.mutate("thread.send", { text: "hi" }, "req_fixed_1");
					expect(mut).toEqual({ ok: true, requestId: "req_fixed_1" });

					const bounded = yield* createLosslessChannel<string>(10);
					expect(yield* bounded.offer("a", 6)).toBe(true);
					expect(yield* bounded.offer("b", 6)).toBe(false);
					expect(yield* bounded.overflowed()).toBe(true);
					const first = yield* bounded.take();
					expect(first.payload).toBe("a");
					expect(first.seq).toBe(1);
					yield* bounded.resetAfterCatchup();
					expect(yield* bounded.overflowed()).toBe(false);
				}),
			);
		});

		it("fans out revocation latch to HostLink and HubConnection, enforces Hub Noise DATA gate, and honors 3s thread header grace", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const registry = yield* createHostLinkRegistry("acct_rev");
						const closedPorts: string[] = [];
						const link = yield* registry.getOrCreate("host_1", (c) =>
							Effect.succeed({
								id: "p1",
								carrier: c.carrier,
								address: c.address,
								hostId: c.hostId,
								close: () =>
									Effect.sync(() => {
										closedPorts.push("p1");
									}),
								ping: (nonce) => Effect.succeed(nonce),
							}),
						);
						yield* link.connect([{ carrier: "unix", address: "/tmp/h.sock", hostId: "host_1" }]);
						const probe = yield* link.probeLiveness("local", "nonce_1");
						expect(probe.alive).toBe(true);

						const header = yield* observeThreadHeader(
							yield* SubscriptionRef.get(link.status),
							link.status,
						);
						yield* header.pushState({
							state: "reconnecting",
							attempt: 1,
							delayMs: 500,
							cleanClose: false,
						});
						yield* TestClock.adjust(Duration.millis(2_999));
						expect(yield* SubscriptionRef.get(header.display)).toBe("live");
						yield* TestClock.adjust(Duration.millis(1));
						expect(yield* SubscriptionRef.get(header.display)).toBe("reconnecting");

						const hub = yield* createHubConnection("acct_rev", registry.accountLatch);
						const sentFrames: Uint8Array[] = [];
						yield* hub.connect(
							{
								sendBinary: (bytes) =>
									Effect.sync(() => {
										sentFrames.push(bytes);
									}),
								handshakeHello: () =>
									Effect.succeed({
										accountId: "acct_rev",
										nonce: "n1",
										features: ["rtc"],
									}),
								authenticate: () => Effect.succeed({ ready: true, features: ["rtc"] }),
								close: () => Effect.void,
							},
							(nonce) => Effect.succeed(`sig:${nonce}`),
						);
						expect(yield* SubscriptionRef.get(hub.state)).toBe("live");
						const route = yield* hub.openRoute("host_1", new Uint8Array([1]));
						yield* route.sendData(new Uint8Array([2]));
						expect(sentFrames.length).toBe(1);
						const flushed = yield* route.markNoiseAuthenticated();
						expect(flushed.length).toBe(1);
						expect(sentFrames.length).toBe(2);

						yield* registry.revokeAccount();
						yield* TestClock.adjust(Duration.millis(25));
						expect((yield* SubscriptionRef.get(link.status)).state).toBe("revoked");
						expect(yield* SubscriptionRef.get(hub.state)).toBe("signed-out");
						expect(closedPorts).toContain("p1");
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});
	});

	describe("2. Directory, List, Motion, Needs You, VisitSender & M3.34 rowName", () => {
		it("enforces BP05 Suite 1 client slice: epoch acceptance, keeper-loss supersession, 2s remote reveal, full-snapshot repair, host fencing, motion guards, and M3.34 rowName", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const dir = yield* createDirectoryService();
						const hostA: HostRecord = {
							hostId: "host_a",
							rev: 1,
							name: "Mac Studio",
							kind: "mac",
							version: "1.0.0",
							hubOnline: true,
							lastSeenAt: 1_000,
						};
						const hostContainer: HostRecord = {
							hostId: "host_c",
							rev: 1,
							name: "Devbox",
							kind: "container",
							version: "1.0.0",
							hubOnline: true,
							lastSeenAt: 1_000,
							container: { parentHostId: "host_a", state: "running" },
						};
						const hostRevoked: HostRecord = {
							hostId: "host_r",
							rev: 1,
							name: "Old Laptop",
							kind: "linux",
							version: "1.0.0",
							hubOnline: false,
							lastSeenAt: 1_000,
						};

						const t1 = makeThread({
							threadId: "thr_1",
							hostId: "host_a",
							rev: 5,
							title: "Build client",
							placement: { state: "here", arbiter: "settled", epoch: 2 },
							activity: {
								kind: "running",
								since: 5_000,
								flags: {
									streaming: true,
									tool: false,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							},
						});
						const t2 = makeThread({
							threadId: "thr_2",
							hostId: "host_a",
							rev: 1,
							title: "Pinned review",
							pinnedAt: 100,
							pinOrderKey: "m",
							workspace: { label: "other", path: "/other" },
						});
						const tRevoked = makeThread({
							threadId: "thr_r",
							hostId: "host_r",
							rev: 1,
							title: "Revoked thread",
						});

						yield* dir.applyPatch({
							seq: 1,
							hosts: [hostContainer, hostA, hostRevoked],
							threads: [t1, t2, tRevoked],
							published: [
								{
									id: "sb_1",
									kind: "sandbox",
									hostId: "host_a",
									epoch: 1,
									rev: 4,
									record: { phase: "lost" },
								},
							],
						});

						expect(
							acceptsPublication(
								{
									id: "sb_1",
									kind: "sandbox",
									hostId: "host_a",
									epoch: 1,
									rev: 4,
									record: { phase: "lost" },
								},
								{
									id: "sb_1",
									kind: "sandbox",
									hostId: "host_a",
									epoch: 1,
									rev: 4,
									record: { phase: "lost" },
									keeperLoss: true,
								},
							),
						).toBe(true);

						yield* dir.applyPatch({
							seq: 2,
							threads: [
								makeThread({
									threadId: "thr_1",
									hostId: "host_a",
									rev: 99,
									title: "Stale epoch must be ignored",
									placement: { state: "here", arbiter: "settled", epoch: 1 },
								}),
							],
							published: [
								{
									id: "sb_1",
									kind: "sandbox",
									hostId: "host_a",
									epoch: 1,
									rev: 4,
									record: { phase: "lost" },
									keeperLoss: true,
								},
							],
						});

						const afterStale = yield* SubscriptionRef.get(dir.snapshot);
						expect(afterStale.threads.get("thr_1")?.title).toBe("Build client");
						expect(afterStale.published.get("sandbox:host_a:sb_1")?.keeperLoss).toBe(true);

						yield* dir.applyPatch({
							seq: 3,
							source: "remote",
							threads: [
								makeThread({
									threadId: "thr_remote",
									hostId: "host_a",
									rev: 1,
									title: "Remote staged thread",
								}),
							],
						});
						expect((yield* SubscriptionRef.get(dir.snapshot)).threads.has("thr_remote")).toBe(
							false,
						);
						yield* TestClock.adjust(Duration.millis(2_000));
						expect((yield* SubscriptionRef.get(dir.snapshot)).threads.has("thr_remote")).toBe(true);

						yield* dir.fenceRevokedHost("host_r");
						const afterFence = yield* SubscriptionRef.get(dir.snapshot);
						expect(afterFence.hosts.has("host_r")).toBe(false);
						expect(afterFence.threads.has("thr_r")).toBe(false);

						yield* dir.markHostStale("host_a");
						yield* dir.applyPatch({
							seq: 4,
							full: true,
							hostId: "host_a",
							threads: [t1, t2],
						});
						const afterFull = yield* SubscriptionRef.get(dir.snapshot);
						expect(afterFull.threads.has("thr_remote")).toBe(false);
						expect(afterFull.staleHosts.has("host_a")).toBe(false);
						expect(afterFull.freshness.get("host_a")).toBe("live");
						expect(afterFull.more.get("host_a")).toBe(false);

						const built = buildDirectoryList(afterFull, {
							order: "host",
							workspace: "/repo",
							archived: false,
							reachByHost: new Map([
								["host_a", "reachable"],
								["host_c", "reachable"],
							]),
							nowMs: 10_000,
						});
						expect(built.model.pinned).toEqual(["thr_2"]);
						expect(built.model.groups.map((g) => g.hostId)).toEqual(["host_a", "host_c"]);

						const statusCases: readonly {
							readonly thread: ThreadSummary;
							readonly reach: "reachable" | "paused" | "unreachable";
							readonly expectedStatus: ReturnType<typeof resolveStatus>["status"];
							readonly expectedName: string;
						}[] = [
							{
								thread: makeThread({
									threadId: "m1",
									hostId: "host_a",
									title: "Deploy prod",
									attention: {
										approvals: 1,
										questions: 0,
										planReviews: 0,
										secrets: 0,
										decisions: 0,
										oldestPendingAt: 2_000,
										nextInteractionId: "int_1",
									},
								}),
								reach: "unreachable",
								expectedStatus: "input",
								expectedName: "Deploy prod, Confirm, Mac Studio",
							},
							{
								thread: makeThread({
									threadId: "m2",
									hostId: "host_a",
									title: "Fallback title",
									kind: "staff",
									container: {
										kind: "project",
										projectId: "proj_1",
										member: "staff",
										roleTitle: "Release Engineer",
									},
									activity: {
										kind: "running",
										since: 1_000,
										flags: {
											streaming: true,
											tool: false,
											compacting: false,
											retrying: false,
											needsUser: false,
										},
									},
								}),
								reach: "reachable",
								expectedStatus: "running",
								expectedName: "Release Engineer, Working, Mac Studio, Hudson",
							},
							{
								thread: makeThread({
									threadId: "m3",
									hostId: "host_a",
									title: "Morning brief",
									container: { kind: "chief", errand: false },
									latestRun: {
										requestedAt: 1_000,
										startedAt: 1_100,
										completedAt: 2_000,
										outcome: "answered",
									},
									lastVisitedAt: 1_500,
								}),
								reach: "reachable",
								expectedStatus: "done",
								expectedName: "Morning brief, Done, Mac Studio, Chief",
							},
						];
						for (const c of statusCases) {
							const st = resolveStatus(c.thread, c.reach, 5_000);
							expect(st.status).toBe(c.expectedStatus);
							expect(rowName(c.thread, st, "Mac Studio", "Hudson")).toBe(c.expectedName);
						}

						const motion = yield* createListMotion();
						const tRun = makeThread({
							threadId: "mo_1",
							hostId: "host_a",
							activity: {
								kind: "running",
								since: 1_000,
								flags: {
									streaming: true,
									tool: false,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							},
							lastActivityAt: 5_000,
						});
						const tIdle = makeThread({
							threadId: "mo_2",
							hostId: "host_a",
							lastActivityAt: 9_000,
						});
						const m1 = {
							pinned: [],
							groups: [
								{
									id: "activity",
									kind: "activity" as const,
									hostId: null,
									label: "Activity",
									rows: ["mo_1", "mo_2"],
									hiddenProjectThreads: 0,
									mark: { status: "running" as const, inputCount: 0 },
									hasMore: false,
								},
							],
						};
						yield* motion.apply(m1, (id) =>
							id === "mo_1"
								? { thread: tRun, status: resolveStatus(tRun, "reachable", 10_000) }
								: { thread: tIdle, status: resolveStatus(tIdle, "reachable", 10_000) },
						);
						const tDone = makeThread({
							threadId: "mo_1",
							hostId: "host_a",
							lastActivityAt: 5_000,
							latestRun: {
								requestedAt: 1_000,
								startedAt: 1_000,
								completedAt: 10_000,
								outcome: "answered",
							},
						});
						const firstGroup = m1.groups[0];
						if (!firstGroup) throw new Error("expected first group");
						const m2 = {
							...m1,
							groups: [{ ...firstGroup, rows: ["mo_2", "mo_1"] }],
						};
						yield* motion.apply(m2, (id) =>
							id === "mo_1"
								? { thread: tDone, status: resolveStatus(tDone, "reachable", 10_000) }
								: { thread: tIdle, status: resolveStatus(tIdle, "reachable", 10_000) },
						);
						expect((yield* SubscriptionRef.get(motion.snapshot)).groups[0]?.rows).toEqual([
							"mo_1",
							"mo_2",
						]);
						yield* TestClock.adjust(Duration.millis(2_000));
						expect((yield* SubscriptionRef.get(motion.snapshot)).groups[0]?.rows).toEqual([
							"mo_2",
							"mo_1",
						]);
						expect(yield* motion.canOpen("mo_1")).toBe(false);
						yield* TestClock.adjust(Duration.millis(500));
						expect(yield* motion.canOpen("mo_1")).toBe(true);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("validates DirectoryPager, Needs You grouping/sorting, VisitSender throttling, and pinOrderKey properties", async () => {
			fc.assert(
				fc.property(fc.integer({ min: 1, max: 40 }), (count) => {
					const keys = spreadPinOrderKeys(count);
					expect(keys.length).toBe(count);
					for (let i = 1; i < keys.length; i++) {
						const prev = keys[i - 1] ?? "";
						const curr = keys[i] ?? "";
						expect(prev < curr).toBe(true);
						const mid = pinOrderKeyBetween(prev, curr);
						expect(mid).not.toBeNull();
						if (mid !== null) {
							expect(prev < mid && mid < curr).toBe(true);
						}
					}
				}),
			);

			const moved = movePin(["a", "b", "c"], "c", "b", (id) =>
				id === "a" ? "d" : id === "b" ? "m" : "t",
			);
			const newC = moved.get("c");
			expect(newC).toBeDefined();
			if (newC !== undefined) {
				expect("d" < newC && newC < "m").toBe(true);
			}

			await Effect.runPromise(
				Effect.gen(function* () {
					const pager = yield* createDirectoryPager();
					const fifty = Array.from({ length: 50 }, (_, i) =>
						makeThread({ threadId: `thr_${i}`, hostId: "host_1" }),
					);
					const p1 = yield* pager.loadNext("host_1", () =>
						Effect.succeed({
							hostId: "host_1",
							threads: fifty,
							before: { sortMinute: 100, threadId: "thr_49" },
						}),
					);
					expect(p1.hasMore).toBe(true);

					const unchangedExit = yield* Effect.exit(
						pager.loadNext("host_1", () =>
							Effect.succeed({
								hostId: "host_1",
								threads: [],
								before: { sortMinute: 100, threadId: "thr_49" },
							}),
						),
					);
					expect(Option.getOrUndefined(Exit.findErrorOption(unchangedExit))).toBeInstanceOf(
						ClientError,
					);

					const foreignExit = yield* Effect.exit(
						pager.loadNext("host_1", () =>
							Effect.succeed({
								hostId: "host_2",
								threads: [],
								before: null,
							}),
						),
					);
					expect(Option.getOrUndefined(Exit.findErrorOption(foreignExit))).toBeInstanceOf(
						ClientError,
					);

					const attentionItems: readonly AttentionItemRecord[] = [
						{
							itemId: "i_other",
							rev: 1,
							kind: "question",
							threadId: "t1",
							hostId: "host_1",
							projectId: null,
							title: "Other",
							createdAt: 10,
							deadline: null,
							urgency: "normal",
							state: "open",
						},
						{
							itemId: "i_unknown",
							rev: 1,
							kind: "question",
							threadId: "t2",
							hostId: "host_1",
							projectId: "proj_unknown",
							title: "Unknown project",
							createdAt: 10,
							deadline: 200,
							urgency: "normal",
							state: "open",
						},
						{
							itemId: "i_p1_late",
							rev: 1,
							kind: "approval",
							threadId: "t3",
							hostId: "host_1",
							projectId: "proj_1",
							title: "Late",
							createdAt: 5,
							deadline: 500,
							urgency: "urgent",
							state: "open",
						},
						{
							itemId: "i_p1_soon",
							rev: 1,
							kind: "approval",
							threadId: "t4",
							hostId: "host_1",
							projectId: "proj_1",
							title: "Soon",
							createdAt: 20,
							deadline: 100,
							urgency: "urgent",
							state: "open",
						},
						{
							itemId: "i_chief",
							rev: 1,
							kind: "decision",
							threadId: "t0",
							hostId: "host_1",
							projectId: null,
							title: "Chief",
							createdAt: 1,
							deadline: null,
							urgency: "normal",
							state: "open",
							isChief: true,
						},
					];
					const projects = new Map([
						[
							"proj_1",
							{
								projectId: "proj_1",
								rev: 1,
								homeHostId: "host_1",
								name: "Alpha",
								order: "a",
								managerThreadId: "tm",
								status: "on_track",
								updatedAt: 1,
							},
						],
					]);
					const grouped = sortAndGroupNeedsYou(attentionItems, projects);
					expect(grouped.map((g) => g.kind)).toEqual([
						"chief",
						"project",
						"unknown_project",
						"other",
					]);
					expect(grouped[1]?.items.map((i) => i.itemId)).toEqual(["i_p1_soon", "i_p1_late"]);

					const persistence = yield* createVolatileClientPersistence();
					const visits = yield* createVisitSender(
						{ accountId: "acct_1", principalId: "p_1" },
						persistence,
					);
					yield* visits.setVisibility(true, false);
					expect((yield* visits.recordVisit("host_1", "thr_1", "completed")).accepted).toBe(false);
					const unread = yield* visits.recordVisit("host_1", "thr_1", "mark_unread");
					expect(unread).toEqual({ accepted: true, optimisticVisitedAt: 0 });
					yield* visits.setVisibility(true, true);
					expect((yield* visits.recordVisit("host_1", "thr_2", "streaming")).accepted).toBe(true);
					expect((yield* visits.recordVisit("host_1", "thr_2", "streaming")).accepted).toBe(false);
					yield* TestClock.adjust(Duration.millis(10_000));
					expect((yield* visits.recordVisit("host_1", "thr_2", "streaming")).accepted).toBe(true);
					const sent: string[] = [];
					const count = yield* visits.drain("win_1", (req) =>
						Effect.sync(() => {
							sent.push(`${req.threadId}:${req.visitedAt}`);
						}),
					);
					expect(count).toBe(2);
				}).pipe(Effect.provide(TestClock.layer())),
			);
		});
	});

	describe("3. TwoSidedDepIndex differential oracle, FencedHistoryLoader, LogicalSelection & OversizedTailChunker", () => {
		it("proves 100% equivalence of buildRowsWindowed vs buildRowsFullHistory at every cut including differing right-side tool_result & hudson.run_end beyond hi", async () => {
			const day1 = Date.UTC(2026, 10, 1, 10, 0, 0);
			const day2 = Date.UTC(2026, 10, 2, 10, 0, 0);
			const sharedPrefix: readonly TranscriptEntry[] = [
				{ entryId: 1, kind: "user", createdAt: day1, text: "Run checks" },
				{
					entryId: 2,
					kind: "tool_call",
					createdAt: day1 + 1_000,
					callId: "call_1",
					toolName: "shell",
					input: { cmd: "bun test" },
					openerEntryId: 1,
				},
				{
					entryId: 3,
					kind: "assistant",
					createdAt: day1 + 2_000,
					text: "Working on tests...",
					streaming: true,
					openerEntryId: 1,
				},
				{
					entryId: 4,
					kind: "update_plan",
					createdAt: day1 + 3_000,
					planRevision: 1,
					title: "Plan",
					summary: "v1",
				},
				{ entryId: 5, kind: "user", createdAt: day2, text: "Follow up" },
			];

			const historyA: readonly TranscriptEntry[] = [
				...sharedPrefix,
				{
					entryId: 6,
					kind: "tool_result",
					createdAt: day2 + 1_000,
					callId: "call_1",
					ok: true,
					summary: "All green",
					output: "ok",
				},
				{
					entryId: 7,
					kind: "hudson.run_end",
					createdAt: day2 + 2_000,
					openerEntryId: 1,
					outcome: "answered",
					filesChanged: 2,
				},
				{
					entryId: 8,
					kind: "update_plan",
					createdAt: day2 + 3_000,
					planRevision: 2,
					title: "Plan",
					summary: "v2",
				},
			];

			const historyB: readonly TranscriptEntry[] = [
				...sharedPrefix,
				{
					entryId: 6,
					kind: "tool_result",
					createdAt: day2 + 1_000,
					callId: "call_1",
					ok: false,
					summary: "Failed exit 1",
					output: "err",
				},
				{
					entryId: 7,
					kind: "hudson.run_end",
					createdAt: day2 + 2_000,
					openerEntryId: 1,
					outcome: "failed",
					filesChanged: 7,
				},
			];

			const lastVisitedAt = day1 + 1_500;
			const compareHistory = (history: readonly TranscriptEntry[]) => {
				const fullRows = buildRowsFullHistory(history, { lastVisitedAt });
				const index = new TwoSidedDepIndex({ conversationId: "conv_1", historyGeneration: 1 });
				index.ingest(history);
				for (let lo = 1; lo <= history.length; lo++) {
					for (let hi = lo; hi <= history.length; hi++) {
						const slice = history.filter((e) => e.entryId >= lo && e.entryId <= hi);
						const dep = index.summarizeWindow(lo, hi, lastVisitedAt);
						const windowedRows = buildRowsWindowed(slice, dep, { lastVisitedAt });
						const expectedInRange = fullRows.filter((row) => {
							if ("entryId" in row && row.entryId !== undefined) {
								return row.entryId >= lo && row.entryId <= hi;
							}
							const match = slice.some((e) => e.createdAt === row.at);
							return match;
						});
						expect(windowedRows).toEqual(expectedInRange);
					}
				}
			};

			compareHistory(historyA);
			compareHistory(historyB);

			const idxA = new TwoSidedDepIndex({ conversationId: "conv_1", historyGeneration: 1 });
			idxA.ingest(historyA);
			const idxB = new TwoSidedDepIndex({ conversationId: "conv_1", historyGeneration: 1 });
			idxB.ingest(historyB);
			const sliceSame = sharedPrefix.slice(0, 4);
			const winA = buildRowsWindowed(sliceSame, idxA.summarizeWindow(1, 4, lastVisitedAt), {
				lastVisitedAt,
			});
			const winB = buildRowsWindowed(sliceSame, idxB.summarizeWindow(1, 4, lastVisitedAt), {
				lastVisitedAt,
			});
			expect(winA).not.toEqual(winB);

			const transcript = new ConversationTranscript("conv_1", 1);
			transcript.merge([
				{ entryId: 1, kind: "user", createdAt: day1, text: "Start" },
				{
					entryId: 10,
					kind: "tool_result",
					createdAt: day1 + 5_000,
					callId: "c_lost",
					ok: true,
					summary: "Done",
					output: "ok",
				},
			]);
			transcript.markHole(2, 9, true);
			const holeIndex = new TwoSidedDepIndex({ conversationId: "conv_1", historyGeneration: 1 });
			holeIndex.setHoles(transcript.snapshot().holes);
			holeIndex.ingest(transcript.allEntries());
			const afterHoleDep = holeIndex.summarizeWindow(10, 10);
			expect(afterHoleDep.left.activeOpenerKey).toBeNull();
			expect(afterHoleDep.left.crossedHole).toBe(true);
			const orphanRows = buildRowsWindowed(
				transcript.allEntries().filter((e) => e.entryId === 10),
				afterHoleDep,
			);
			expect(orphanRows.some((r) => r.kind === "notice" && r.key.startsWith("orphan:"))).toBe(true);
		});

		it("enforces FencedHistoryLoader, LogicalSelection cross-eviction copy with offline hole notice, and >2 MiB OversizedTailChunker", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const store = Array.from({ length: 10 }, (_, i) => ({
						entryId: i + 1,
						kind: "user" as const,
						createdAt: 1_000 + i * 100,
						text: `Entry ${i + 1}`,
					}));
					const requests: { direction: string; exclusiveEntryId: number }[] = [];
					const loader = yield* createFencedHistoryLoader(
						{
							sourceHostId: "host_1",
							placementEpoch: 1,
							conversationId: "conv_1",
							historyGeneration: 1,
						},
						(req) => {
							requests.push({
								direction: req.direction,
								exclusiveEntryId: req.exclusiveEntryId,
							});
							const matched = store.filter((e) =>
								req.direction === "before"
									? e.entryId < req.exclusiveEntryId
									: e.entryId > req.exclusiveEntryId,
							);
							return Effect.succeed({
								fence: req.fence,
								entries: matched.slice(-req.limit),
								hasMore: matched.length > req.limit,
							});
						},
					);

					const page = yield* loader.loadBeforeInclusive(5, 3);
					expect(requests[0]).toEqual({ direction: "before", exclusiveEntryId: 6 });
					expect(page.map((e) => e.entryId)).toEqual([3, 4, 5]);

					const rewoundFence = yield* loader.onRewind(4);
					expect(rewoundFence.historyGeneration).toBe(2);
					expect((yield* loader.cachedEntries()).map((e) => e.entryId)).toEqual([3, 4]);

					const staleLoader = yield* createFencedHistoryLoader(
						{
							sourceHostId: "host_1",
							placementEpoch: 1,
							conversationId: "conv_1",
							historyGeneration: 1,
						},
						(req) =>
							Effect.succeed({
								fence: { ...req.fence, historyGeneration: 99 },
								entries: [],
								hasMore: false,
							}),
					);
					const staleExit = yield* Effect.exit(staleLoader.loadBeforeInclusive(5, 2));
					expect(Option.getOrUndefined(Exit.findErrorOption(staleExit))).toBeInstanceOf(
						ProjectionError,
					);

					const sel = yield* createSelectionController();
					yield* sel.setSelection({
						anchor: { entryId: 1, utf16Offset: 2 },
						focus: { entryId: 1, utf16Offset: 5 },
						direction: "forward",
						historyGeneration: 2,
					});
					const dragged = yield* sel.extendDrag(
						{ entryId: 5, utf16Offset: 4 },
						300,
						5 * 1024 * 1024,
					);
					expect(dragged.hostTakeoverActive).toBe(true);
					expect(dragged.extraPinnedRows).toBe(240);

					const copied = yield* sel.copySelection((startId, endId) =>
						Effect.succeed({
							entries: [
								{ entryId: startId, text: "01hello" },
								{ entryId: endId, text: "world!" },
							],
							holes: [{ afterEntryId: 2, beforeEntryId: 4, offline: true }],
						}),
					);
					expect(copied.text).toBe("hello\nworl");
					expect(copied.partialCopy).toBe(true);
					expect(copied.missingHoles.length).toBe(1);

					yield* sel.invalidateGeneration(3);
					expect((yield* SubscriptionRef.get(sel.state)).selection).toBeNull();
				}),
			);

			const spill = createMemoryChunkStore();
			const chunker = new OversizedTailChunker({ entryId: 42, spill });
			const block = "x".repeat(50_000);
			for (let i = 0; i < 48; i++) {
				chunker.append(block);
			}
			chunker.flush();
			const coords = chunker.coordinates();
			expect(coords.length).toBeGreaterThan(100);
			expect(coords.some((c) => c.spilled)).toBe(true);
			expect(chunker.residentBytes()).toBeLessThan(256 * 1024);
			expect(chunker.readFullText().length).toBe(48 * 50_000);
		});
	});

	describe("4. DurableOutbox & ClientPersistence (SQLite STRICT, IndexedDB & Volatile parity)", () => {
		const runParitySuite = (backend: "sqlite" | "volatile" | "indexeddb") => {
			it(`verifies full outbox, lease takeover, 2-account isolation, 6 no-delivery draft restore, direct secret exception, DepartureJournal witness, wipe & PersonalAttention on ${backend}`, async () => {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();

							const scopeA = { accountId: "acct_a", principalId: "p_a" };
							const scopeB = { accountId: "acct_b", principalId: "p_b" };
							const outboxA = yield* createDurableOutbox(scopeA, persistence);
							const outboxB = yield* createDurableOutbox(scopeB, persistence);

							const createRec = yield* outboxA.enqueue({
								requestId: "req_shared_id",
								hostId: "host_1",
								threadId: null,
								localId: "loc_new_1",
								operationKind: "thread.create",
								targetKey: makeSyntheticThreadKey(null, "loc_new_1"),
								payload: { text: "Create thread" },
							});
							expect(createRec.threadKey).toBe("loc:loc_new_1");
							expect(createRec.seq).toBe(1);

							const dupRec = yield* outboxA.enqueue({
								requestId: "req_shared_id",
								hostId: "host_1",
								threadId: null,
								localId: "loc_new_1",
								operationKind: "thread.create",
								targetKey: makeSyntheticThreadKey(null, "loc_new_1"),
								payload: { text: "Create thread" },
							});
							expect(dupRec.seq).toBe(1);

							const bRec = yield* outboxB.enqueue({
								requestId: "req_shared_id",
								hostId: "host_1",
								threadId: null,
								localId: "loc_new_1",
								operationKind: "thread.create",
								targetKey: makeSyntheticThreadKey(null, "loc_new_1"),
								payload: { text: "Account B independent" },
							});
							expect(bRec.accountId).toBe("acct_b");
							expect(bRec.seq).toBe(1);

							const followRec = yield* outboxA.enqueue({
								requestId: "req_follow_1",
								hostId: "host_1",
								threadId: null,
								localId: "loc_new_1",
								operationKind: "thread.message",
								targetKey: "thread.submit:loc_new_1",
								payload: { text: "Second message" },
							});
							expect(followRec.seq).toBe(2);

							const visitRec = yield* outboxA.enqueue({
								requestId: "req_visit_1",
								hostId: "host_1",
								threadId: null,
								localId: "loc_new_1",
								lane: "visit",
								operationKind: "thread.visit",
								targetKey: makeSyntheticThreadKey(null, "loc_new_1"),
								payload: { visitedAt: 123 },
							});
							expect(visitRec.lane).toBe("visit");

							const step1 = yield* outboxA.dispatchOnce("win_1", {
								send: (rec) =>
									rec.operationKind === "thread.create"
										? Effect.succeed({ kind: "applied", createdThreadId: "thr_created_1" })
										: Effect.succeed({ kind: "applied" }),
								reconcile: () => Effect.succeed({ kind: "absent" }),
							});
							expect(step1.applied).toBe(3);
							const deliveredFollow = yield* outboxA.getUiReceipt(
								"thread.message",
								"thread.submit:loc_new_1",
								followRec.requestId,
							);
							expect(deliveredFollow?.status).toBe("applied");
							expect(
								(yield* persistence.listUiReceipts(scopeA, "thread.message")).filter(
									(receipt) => receipt.requestId === followRec.requestId,
								),
							).toHaveLength(1);
							expect(
								(yield* outboxA.dispatchOnce("win_1", {
									send: () => Effect.die("Already delivered"),
									reconcile: () => Effect.succeed({ kind: "absent" }),
								})).dispatched,
							).toBe(0);
							const updatedFollow = yield* persistence.getOutbox(scopeA, "req_follow_1");
							expect(updatedFollow?.threadId).toBe("thr_created_1");
							expect(updatedFollow?.threadKey).toBe("thr:thr_created_1");

							yield* outboxA.enqueue({
								requestId: "req_rej_head",
								hostId: "host_1",
								threadId: "thr_blocked",
								operationKind: "thread.message",
								targetKey: "thr:thr_blocked",
								payload: { text: "bad head" },
							});
							yield* outboxA.enqueue({
								requestId: "req_rej_tail",
								hostId: "host_1",
								threadId: "thr_blocked",
								operationKind: "thread.message",
								targetKey: "thr:thr_blocked",
								payload: { text: "blocked tail" },
							});
							const rejStep = yield* outboxA.dispatchOnce("win_1", {
								send: () => Effect.succeed({ kind: "rejected", reason: "refused" }),
								reconcile: () => Effect.succeed({ kind: "absent" }),
							});
							expect(rejStep.blockedByHead).toBe(1);
							const uiReceipt = yield* outboxA.getUiReceipt(
								"thread.create",
								"loc:loc_new_1",
								"req_shared_id",
							);
							expect(uiReceipt?.status).toBe("applied");
							expect(uiReceipt?.createdId).toBe("thr_created_1");

							const lease1 = yield* persistence.acquireLease("hudson:outbox:test", "win_1", 1_000);
							expect(lease1).not.toBeNull();
							yield* TestClock.adjust(Duration.millis(1_500));
							const lease2 = yield* persistence.acquireLease("hudson:outbox:test", "win_2", 1_000);
							expect(lease2).not.toBeNull();
							if (!lease1 || !lease2 || !updatedFollow) {
								throw new Error("expected leases and follow-up record");
							}
							expect(lease2.electionGeneration).toBeGreaterThan(lease1.electionGeneration);
							const staleWriteExit = yield* Effect.exit(
								persistence.casOutbox(
									scopeA,
									"req_follow_1",
									updatedFollow.revision,
									{ status: "applied" },
									{
										lockName: lease1.lockName,
										ownerId: lease1.ownerId,
										electionGeneration: lease1.electionGeneration,
									},
								),
							);
							expect(Option.getOrUndefined(Exit.findErrorOption(staleWriteExit))).toBeInstanceOf(
								PersistenceError,
							);
							yield* persistence.releaseLease(lease2);

							yield* persistence.putDraft({
								accountId: scopeA.accountId,
								principalId: scopeA.principalId,
								threadKey: "thr:thr_fail",
								text: "Current typing",
								revision: 1,
								departureGeneration: 0,
								attachmentsJson: "[]",
								reviewCommentsJson: "[]",
								conflictSignature: "sig_1",
								updatedAt: 100,
							});
							yield* outboxA.enqueue({
								requestId: "req_6_nodeliv",
								hostId: "host_1",
								threadId: "thr_fail",
								operationKind: "thread.message",
								targetKey: "thr:thr_fail",
								payload: { text: "Failed payload text" },
							});
							for (let attempt = 0; attempt < 6; attempt++) {
								yield* outboxA.dispatchOnce("win_1", {
									send: () =>
										Effect.succeed({
											kind: "unknown",
											connectedNoDelivery: true,
											reason: "no_delivery",
										}),
									reconcile: () => Effect.succeed({ kind: "absent" }),
								});
							}
							const restoredDraft = yield* persistence.getDraft(scopeA, "thr:thr_fail");
							expect(restoredDraft?.text).toBe("Current typing\n\nFailed payload text");

							yield* outboxA.enqueue({
								requestId: "req_conv",
								hostId: "host_1",
								threadId: "thr_conv",
								operationKind: "thread.message",
								targetKey: "thr:thr_conv",
								payload: { text: "converge" },
							});
							yield* outboxA.observeReceipt({
								requestId: "req_conv",
								source: "channel",
								status: "applied",
								receipt: { via: "channel" },
							});
							yield* outboxA.observeReceipt({
								requestId: "req_conv",
								source: "wire",
								status: "applied",
								receipt: { via: "wire" },
							});
							expect((yield* persistence.getOutbox(scopeA, "req_conv"))?.status).toBe("applied");

							const answerSvc = createInteractionAnswerService(outboxA, {
								putSecretDirect: () =>
									Effect.fail(
										new OutboxConflictError({
											code: "secret_reentry_required",
											message: "disconnected",
										}),
									),
							});
							const secretExit = yield* Effect.exit(
								answerSvc.submitSecretDirect({
									hostId: "host_1",
									threadId: "thr_sec",
									interactionId: "int_sec",
									secretBytes: new TextEncoder().encode("super-secret-value"),
								}),
							);
							const secretErr = Option.getOrUndefined(Exit.findErrorOption(secretExit));
							expect(secretErr).toBeInstanceOf(OutboxConflictError);
							expect((secretErr as OutboxConflictError).code).toBe("secret_reentry_required");
							const allOutboxAfterSecret = yield* persistence.listOutbox(scopeA);
							expect(
								allOutboxAfterSecret.some((r) => r.payloadJson.includes("super-secret-value")),
							).toBe(false);

							const undo = yield* createApplicationUndo();
							const undone: number[] = [];
							for (let i = 1; i <= 25; i++) {
								yield* undo.push({
									id: `u_${i}`,
									label: `Action ${i}`,
									undo: () =>
										Effect.sync(() => {
											undone.push(i);
										}),
								});
							}
							expect(yield* undo.size()).toBe(20);
							const top = yield* undo.undoLatest();
							expect(top?.id).toBe("u_25");
							expect(undone).toEqual([25]);

							const staging = createMemoryStagingPort();
							const journal = createDepartureJournal(staging, persistence);
							const staged = journal.stageSync({
								store: "drafts",
								accountId: scopeA.accountId,
								principalId: scopeA.principalId,
								key: "thr:thr_dep",
								generation: 1,
								rawBytes: JSON.stringify({ text: "staged draft" }),
								stagedAt: 1_000,
							});
							expect(staged.ok).toBe(true);
							const appliedKeys: string[] = [];
							const replay1 = yield* journal.replay(scopeA, "win_1", (entry) =>
								Effect.sync(() => {
									appliedKeys.push(entry.key);
								}),
							);
							expect(replay1.replayed).toBe(1);
							expect(appliedKeys).toEqual(["thr:thr_dep"]);

							const t1729 = new Date(2026, 10, 5, 17, 29, 0, 0).getTime();
							const t1730 = new Date(2026, 10, 5, 17, 30, 0, 0).getTime();
							expect(new Date(snoozeUntil(t1729, "evening")).getDate()).toBe(5);
							expect(new Date(snoozeUntil(t1729, "evening")).getHours()).toBe(18);
							expect(new Date(snoozeUntil(t1730, "evening")).getDate()).toBe(6);
							expect(new Date(snoozeUntil(t1730, "evening")).getHours()).toBe(18);

							const pa = yield* createPersonalAttention(scopeA, persistence);
							const now0 = yield* Clock.currentTimeMillis;
							const rec = yield* pa.defer("att_1", "snooze", "1h");
							expect(rec.until).toBe(now0 + 3_600_000);
							expect((yield* SubscriptionRef.get(pa.hidden)).has("att_1")).toBe(true);
							yield* TestClock.adjust(Duration.millis(3_600_000));
							expect((yield* SubscriptionRef.get(pa.hidden)).has("att_1")).toBe(false);

							yield* persistence.beginDeviceErase(scopeA, "revoked");
							const lateWriteExit = yield* Effect.exit(persistence.putPrefsRaw(scopeA, "{}"));
							expect(Option.getOrUndefined(Exit.findErrorOption(lateWriteExit))).toBeInstanceOf(
								PersistenceError,
							);
							expect(yield* persistence.finishDeviceErase(scopeA)).toBe(true);
							expect((yield* persistence.listOutbox(scopeA)).length).toBe(0);
							expect((yield* persistence.listOutbox(scopeB)).length).toBe(1);
						}),
					).pipe(Effect.provide(TestClock.layer())),
				);
			});
		};

		runParitySuite("sqlite");
		runParitySuite("volatile");
		runParitySuite("indexeddb");
	});

	describe("5. HostQueries, DevicePrefsService, NotificationRouter, Project/Move/Keeper, ThreadLease & Composer/Upload", () => {
		it("enforces HostQueries lifecycle, DevicePrefsService rebasing + 200-thread cap, and NotificationRouter dedup/toast/policy", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const persistence = yield* createVolatileClientPersistence();
						const scope = { accountId: "acct_q", principalId: "p_q" };
						let rpcCount = 0;
						let abortedCount = 0;
						const gate = yield* Deferred.make<unknown>();

						const queries = yield* createHostQueries((hostId, method, _params, signal) => {
							rpcCount += 1;
							signal.addEventListener("abort", () => {
								abortedCount += 1;
							});
							if (method === "slow.op") {
								return Deferred.await(gate).pipe(
									Effect.mapError(
										() => new QueryError({ code: "aborted", message: "aborted", hostId, method }),
									),
								);
							}
							return Effect.succeed({ ok: true, rpcCount });
						}, persistence);

						const detachedExit = yield* Effect.exit(queries.fetch("host_1", "host.info", {}));
						expect(Option.getOrUndefined(Exit.findErrorOption(detachedExit))).toBeInstanceOf(
							QueryError,
						);

						yield* queries.attachHost("host_1");
						const r1 = yield* queries.fetch<{ ok: boolean; rpcCount: number }>(
							"host_1",
							"host.info",
							{ a: 1 },
						);
						const r2 = yield* queries.fetch<{ ok: boolean; rpcCount: number }>(
							"host_1",
							"host.info",
							{ a: 1 },
						);
						expect(r1.rpcCount).toBe(1);
						expect(r2.rpcCount).toBe(1);

						const slowFiber = yield* Effect.forkScoped(queries.fetch("host_1", "slow.op", {}));
						yield* Effect.yieldNow;
						yield* queries.detachHost("host_1");
						expect(abortedCount).toBe(1);
						expect((yield* queries.getEntry("host_1", "host.info", { a: 1 }))?.invalidated).toBe(
							true,
						);
						yield* Fiber.interrupt(slowFiber);

						yield* queries.saveQuery(scope, "usage:1", { total: 42 });
						expect(yield* queries.readQuery(scope, "usage:1")).toEqual({ total: 42 });
						yield* TestClock.adjust(Duration.hours(25));
						expect(yield* queries.readQuery(scope, "usage:1")).toBeNull();

						yield* persistence.putPrefsRaw(
							scope,
							JSON.stringify({
								v: 0,
								darkMode: true,
								notifications: { perKind: { limit: "always" } },
							}),
						);
						const prefsSvc = yield* createDevicePrefsService(scope, persistence);
						expect((yield* SubscriptionRef.get(prefsSvc.prefs)).theme).toBe("dark");

						const manyThreads: Record<string, { open: boolean; tab: string }> = {};
						for (let i = 0; i < 215; i++) {
							manyThreads[`thr_${i}`] = { open: true, tab: "files" };
						}
						yield* prefsSvc.update({
							inspector: { byThread: manyThreads },
							notifications: { perKind: { finished: "never" } },
						});
						const externalStored = JSON.parse(
							(yield* persistence.getPrefsRaw(scope)) ?? "{}",
						) as Record<string, unknown>;
						yield* persistence.putPrefsRaw(
							scope,
							JSON.stringify({ ...externalStored, theme: "light" }),
						);
						yield* TestClock.adjust(Duration.millis(250));
						const finalPrefs = yield* SubscriptionRef.get(prefsSvc.prefs);
						expect(finalPrefs.theme).toBe("light");
						expect(finalPrefs.notifications.perKind.finished).toBe("never");
						expect(Object.keys(finalPrefs.inspector.byThread).length).toBe(200);

						const shownToasts: NotificationPresentation[] = [];
						const shownOs: {
							readonly notice: NotificationPresentation;
							readonly replace?: string;
						}[] = [];
						const withdrawnOs: string[] = [];
						const badges: number[] = [];
						const basePolicy: NotificationDevicePolicy = {
							deviceKind: "desktop",
							appFocused: true,
							focusedThreadId: "thr_focused",
							enabled: true,
							sound: true,
							perKind: {},
						};
						expect(
							effectiveNotificationPolicy("finished", { ...basePolicy, deviceKind: "phone" }),
						).toBe("never");

						const router = yield* createNotificationRouter({
							policyFor: () => basePolicy,
							showToast: (n) =>
								Effect.sync(() => {
									shownToasts.push(n);
								}),
							withdrawToast: () => Effect.void,
							showSystem: (n, replaceTag) =>
								Effect.sync(() => {
									shownOs.push({
										notice: n,
										...(replaceTag !== undefined ? { replace: replaceTag } : {}),
									});
								}),
							withdrawSystem: (tag) =>
								Effect.sync(() => {
									withdrawnOs.push(tag);
								}),
							setBadge: (c) =>
								Effect.sync(() => {
									badges.push(c);
								}),
						});

						yield* router.hostSnapshot([
							{ id: "hist_1", kind: "finished", title: "Old", body: "Old", createdAt: 1 },
						]);
						expect(shownToasts.length).toBe(0);
						yield* router.receive("hub", {
							id: "hist_1",
							kind: "finished",
							title: "Old",
							body: "Old",
							createdAt: 1,
						});
						expect(shownToasts.length).toBe(0);

						yield* router.receive("host", {
							id: "n_focused",
							kind: "finished",
							title: "Focused",
							body: "Suppressed",
							threadId: "thr_focused",
							createdAt: 10,
						});
						expect(shownToasts.length).toBe(0);

						yield* router.receive("host", {
							id: "n_1",
							kind: "needs_you",
							title: "Approve",
							body: "Click",
							createdAt: 10,
						});
						yield* router.receive("host", {
							id: "n_2",
							kind: "finished",
							title: "Done 2",
							body: "Body",
							createdAt: 11,
						});
						yield* router.receive("host", {
							id: "n_3",
							kind: "finished",
							title: "Done 3",
							body: "Queued",
							createdAt: 12,
						});
						expect((yield* router.visibleToasts()).length).toBe(2);
						expect((yield* router.queuedToasts()).length).toBe(1);

						yield* router.pauseToasts(true);
						yield* TestClock.adjust(Duration.millis(10_000));
						expect((yield* router.visibleToasts()).length).toBe(2);
						yield* router.pauseToasts(false);
						yield* TestClock.adjust(Duration.millis(6_000));
						expect((yield* router.visibleToasts()).some((t) => t.id === "n_1")).toBe(true);
						expect((yield* router.visibleToasts()).some((t) => t.id === "n_3")).toBe(true);

						yield* router.updateBadgeCount(3);
						yield* router.updateBadgeCount(3);
						yield* router.updateBadgeCount(2);
						expect(badges).toEqual([3, 2]);

						const pressA = yield* notificationAnswerPressId("n_1", "approve");
						const pressB = yield* notificationAnswerPressId("n_1", "approve");
						expect(pressA).toBe(pressB);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("enforces ProjectStore, ChiefAccountStore, findProjectHome, MoveBridge, KeeperStart, ThreadLeaseManager, ComposerService & AttachmentUploader", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const proj = yield* createProjectStore("proj_1", "cur_1", (_pid, rev) =>
							Effect.succeed({
								charterRevision: rev,
								goal: `Goal ${rev}`,
								instructions: "Do well",
							}),
						);
						yield* proj.applyEvent({
							projectId: "proj_1",
							cursor: "cur_1",
							seq: 1,
							charterRevision: 1,
							kind: "charter",
							payload: {},
						});
						yield* Effect.yieldNow;
						expect((yield* SubscriptionRef.get(proj.snapshot)).charter?.goal).toBe("Goal 1");
						expect(yield* proj.charterFetchCount()).toBe(1);

						const gapExit = yield* Effect.exit(
							proj.applyEvent({
								projectId: "proj_1",
								cursor: "cur_1",
								seq: 3,
								charterRevision: 1,
								kind: "gap",
								payload: {},
							}),
						);
						expect(Option.getOrUndefined(Exit.findErrorOption(gapExit))).toBeInstanceOf(
							ProjectGapError,
						);
						expect((yield* SubscriptionRef.get(proj.snapshot)).stale).toBe(true);

						const chief = yield* createChiefAccountStore("acct_1", "host_home");
						expect(
							(yield* chief.ingest({
								accountId: "acct_1",
								homeHostId: "host_home",
								seq: 5,
								channel: "chief",
								payload: {},
							})).accepted,
						).toBe(true);
						expect(
							(yield* chief.ingest({
								accountId: "acct_1",
								homeHostId: "host_home",
								seq: 3,
								channel: "chief",
								payload: {},
							})).accepted,
						).toBe(false);

						const foundHome = yield* findProjectHome(["h1", "h2"], "proj_1", (hostId) =>
							hostId === "h2"
								? Effect.succeed(true)
								: Effect.sleep(Duration.seconds(5)).pipe(Effect.as(false)),
						);
						expect(foundHome).toBe("h2");

						const schedules = yield* listOwnerSchedules(
							{
								call: () =>
									Effect.succeed([
										{
											id: "s1",
											scopeKind: "thread",
											targetId: "t1",
											title: "Wake",
											nextRunAt: 500,
											enabled: true,
										},
									]),
							},
							"thread",
							"t1",
						);
						expect(settleSchedulePage(schedules, 600)[0]?.nextRunAt).toBeNull();
						const changeReceipt = yield* changeOwnerSchedule(
							{ call: () => Effect.succeed({ status: "applied" }) },
							"project",
							"s1",
							"pause",
							null,
							"req_s1",
						);
						expect(changeReceipt.status).toBe("applied");

						const mig = projectThreadMigration("mig_1", [
							{ stage: "planned", at: 1, fromHostId: "h1", toHostId: "h2" },
							{ stage: "activating", at: 2, fromHostId: "h1", toHostId: "h2" },
							{ stage: "cancelled", at: 3, fromHostId: "h1", toHostId: "h2" },
						]);
						expect(mig.cancelled).toBe(true);
						expect(mig.handoverCount).toBe(1);

						const blobData = new TextEncoder().encode("hello move bridge payload");
						const blobSha = yield* sha256Hex(blobData);
						const targetWritten = new Uint8Array(blobData.byteLength);
						const moveRes = yield* openOwnerMoveBridge({
							migrationId: "mig_1",
							nonce: "nonce_move",
							source: {
								hostId: "h1",
								carrier: "unix",
								sendPacket: () => Effect.void,
								readBlobRange: (_id, offset, len) =>
									Effect.succeed(blobData.subarray(offset, offset + len)),
								writeBlobRange: () => Effect.void,
							},
							target: {
								hostId: "h2",
								carrier: "ssh",
								sendPacket: () => Effect.void,
								readBlobRange: () => Effect.succeed(new Uint8Array()),
								writeBlobRange: (_id, offset, chunk) =>
									Effect.sync(() => {
										targetWritten.set(chunk, offset);
									}),
							},
							manifest: [{ blobId: "b1", sha256: blobSha, size: blobData.byteLength }],
							chunkBytes: 8,
						});
						expect(moveRes.packetsSent).toEqual(["plan", "parts", "verify", "activate", "forward"]);
						expect(moveRes.verifiedBlobs).toBe(1);

						expect(
							sandboxStartRoute({
								surface: "phone",
								hasLocalComputerHost: true,
								provider: "docker",
							}),
						).toBe("keeper_remote");
						const keeperRes = yield* startSandboxThroughKeeper(
							{
								hasProviderKey: () => Effect.succeed(true),
								providerAvailable: () => Effect.succeed(true),
								signDelegation: () => Effect.succeed("signed"),
								enrollSealed: () => Effect.succeed({ hostId: "host_sb_1" }),
								verifyJoin: () => Effect.succeed(true),
							},
							{ keeperUrl: "https://keeper.example.com/v1", provider: "fly" },
						);
						expect(keeperRes.kind).toBe("enrolled");
						expect(
							canStartThread({
								reach: "reachable",
								slots: { limit: 2, inUse: 2 },
								hasConnectedInference: true,
							}).allowed,
						).toBe(false);

						const cacheEvents: string[] = [];
						const leases = yield* createThreadLeaseManager(
							{ shell: "desktop", metered: false, direct: true },
							{
								saveBeforeEvict: (id) =>
									Effect.sync(() => {
										cacheEvents.push(`evict:${id}`);
									}),
								loadOnRead: (id) =>
									Effect.sync(() => {
										cacheEvents.push(`read:${id}`);
									}),
							},
						);
						for (let i = 1; i <= 38; i++) {
							yield* leases.acquire("host_1", `t_${i}`, "pane_1", "focused");
							yield* leases.release(`t_${i}`, "pane_1");
						}
						expect(cacheEvents.some((e) => e.startsWith("evict:"))).toBe(true);
						yield* leases.setPolicy({ metered: true });
						const meteredEntry = yield* leases.acquire("host_1", "t_m", "pane_1", "focused");
						expect(meteredEntry.delivery).toBe("metered");

						let subTries = 0;
						const replicaReg = yield* createThreadReplicaRegistry({
							subscribeTopic: (topic) => {
								if (topic.includes("/conversation/")) {
									subTries += 1;
									if (subTries < 3) {
										return Effect.fail(
											new ClientError({ code: "runner_down", message: "restarting" }),
										);
									}
								}
								return Effect.void;
							},
							unsubscribeTopic: () => Effect.void,
						});
						const openFiber = yield* Effect.forkScoped(replicaReg.open("thr_1", "conv_1"));
						yield* TestClock.adjust(Duration.millis(500));
						const replica = yield* Fiber.join(openFiber);
						expect(replica.connected).toBe(true);
						expect(replica.retryAttempts).toBe(2);

						expect(projectContextUsage({ contextTokens: 90, contextWindow: 100 })?.nearLimit).toBe(
							true,
						);

						const iStore = yield* createInteractionStore("thr_1");
						expect(
							yield* iStore.upsert({
								id: "int_1",
								threadId: "thr_1",
								kind: "elicitation",
								status: "open",
								revision: 1,
								audience: "owner",
								canAnswer: true,
								wait: true,
								urgency: "blocking",
								createdAt: 100,
								title: "API secret",
								payloadDigest: "d1",
							}),
						).toBe(true);
						expect((yield* iStore.openForThread())[0]?.credentialWait).toBe(true);

						const mergedQueue = projectQueue(
							[
								{
									requestId: "r1",
									mode: "steer",
									text: "server",
									attachments: [],
									author: { kind: "owner", deviceId: "d1" },
									status: "queued",
									at: 10,
								},
							],
							[
								{
									requestId: "r1",
									mode: "steer",
									text: "dup",
									attachments: [],
									author: { kind: "owner", deviceId: "d1" },
									status: "pending",
									at: 10,
								},
								{
									requestId: "r2",
									mode: "followUp",
									text: "local",
									attachments: [],
									author: { kind: "owner", deviceId: "d1" },
									status: "pending",
									at: 20,
								},
							],
						);
						expect(mergedQueue.map((q) => q.requestId)).toEqual(["r1", "r2"]);

						const uiMsgs = toUIMessages(
							buildRowsFullHistory([
								{ entryId: 1, kind: "user", createdAt: 1_000, text: "Hi" },
								{ entryId: 2, kind: "reset", createdAt: 2_000, reason: "Reset" },
								{ entryId: 3, kind: "assistant", createdAt: 3_000, text: "Hello" },
							]),
						);
						expect(uiMsgs.map((m) => m.role)).toEqual(["user", "assistant"]);

						const comments: readonly ReviewComment[] = [
							{
								id: "c1",
								bindingId: "b1",
								baseSha: "aaa",
								headSha: "bbb",
								patchHash: "ppp",
								scope: "working",
								path: "src/a.ts",
								currentPath: "src/a.ts",
								side: "additions",
								startLine: 1,
								endLine: 1,
								rangeLabel: "1-1",
								excerpt: "const s = ```code```;",
								text: "Check ticks",
							},
						];
						const formatted = yield* reviewMessage("Please fix", comments, () =>
							Effect.succeed("const s = ```code```;\n"),
						);
						expect(formatted).toContain("````\nconst s = ```code```;\n````");

						const imgClass = classifyAttachment(
							{ name: "photo.png", sizeBytes: 1_000, mediaType: "image/png" },
							{ count: 0, imageCount: 0, totalImageBytes: 0 },
						);
						expect(imgClass.accepted).toBe(true);
						expect(imgClass.forcesWhenBusy).toBe("followUp");

						const persistence = yield* createVolatileClientPersistence();
						const scope = { accountId: "acct_c", principalId: "p_c" };
						const outbox = yield* createDurableOutbox(scope, persistence);
						const composer = yield* createComposerService({
							scope,
							threadKey: "thr:thr_1",
							persistence,
							outbox,
						});
						yield* composer.setText("Draft hello");
						yield* TestClock.adjust(Duration.millis(300));
						expect((yield* persistence.getDraft(scope, "thr:thr_1"))?.text).toBe("Draft hello");

						const conflictExit = yield* Effect.exit(
							composer.submit({
								requestId: "req_bad_sig",
								hostId: "host_1",
								threadId: "thr_1",
								expectedConflictSignature: "stale_sig",
							}),
						);
						const conflictErr = Option.getOrUndefined(Exit.findErrorOption(conflictExit));
						expect(conflictErr?.message).toBe(DRAFT_CONFLICT_MESSAGE);

						yield* composer.submit({
							requestId: "req_good_send",
							hostId: "host_1",
							threadId: "thr_1",
						});
						expect(yield* persistence.getDraft(scope, "thr:thr_1")).toBeNull();

						const steps: string[] = [];
						const qActions = createComposerQueueActions(scope, persistence, {
							withdraw: (_h, subId) =>
								Effect.sync(() => {
									steps.push(`withdraw:${subId}`);
								}),
							apply: (_h, kind, subId) =>
								Effect.sync(() => {
									steps.push(`apply:${kind}:${subId}`);
								}),
						});
						yield* qActions.runAction({
							actionId: "qa_1",
							hostId: "host_1",
							threadKey: "thr:thr_1",
							submissionId: "sub_1",
							kind: "edit",
							payload: { text: "edited" },
						});
						expect(steps).toEqual(["withdraw:sub_1", "apply:edit:sub_1"]);

						let gen1Failed = false;
						const upRes = yield* uploadAttachment({
							hostId: "host_1",
							threadKey: "thr:thr_1",
							attachmentId: "att_1",
							bytes: new TextEncoder().encode("upload payload bytes"),
							partBytes: 8,
							transport: {
								probe: () => Effect.succeed({ offset: 0, complete: false }),
								writeRange: ({ offset, chunk, generation }) => {
									if (generation === 1 && !gen1Failed) {
										gen1Failed = true;
										return Effect.succeed({ acceptedOffset: offset, hashMismatch: true });
									}
									return Effect.succeed({ acceptedOffset: offset + chunk.byteLength });
								},
							},
						});
						expect(upRes.restarted).toBe(true);
						expect(upRes.generation).toBe(2);

						const evictedExit = yield* Effect.exit(
							uploadAttachment({
								hostId: "host_1",
								threadKey: "thr:thr_1",
								attachmentId: "att_gone",
								bytes: null,
								transport: {
									probe: () => Effect.succeed({ offset: 0, complete: false }),
									writeRange: () => Effect.succeed({ acceptedOffset: 0 }),
								},
							}),
						);
						expect(Option.getOrUndefined(Exit.findErrorOption(evictedExit))).toBeInstanceOf(
							UploadError,
						);

						const dummyAttachment: AttachmentCandidate = { name: "a.txt", sizeBytes: 12 };
						expect(
							classifyAttachment(dummyAttachment, { count: 0, imageCount: 0, totalImageBytes: 0 })
								.mediaType,
						).toBe("application/octet-stream");
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});
	});

	describe("6. Client review P0 / P1 / P2 regression invariants", () => {
		it("P0-1: openOwnerMoveBridge rejects early EOF and overflow before hashing or emitting activate/forward", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const eofPackets: string[] = [];
					const zeroPadded = new Uint8Array([1, 2, 3, 4, 0, 0, 0, 0]);
					const zeroPaddedSha = yield* sha256Hex(zeroPadded);
					let eofReads = 0;
					const eofExit = yield* Effect.exit(
						openOwnerMoveBridge({
							migrationId: "mig_eof",
							nonce: "n_eof",
							source: {
								hostId: "h1",
								carrier: "unix",
								sendPacket: (p) =>
									Effect.sync(() => {
										eofPackets.push(p.kind);
									}),
								readBlobRange: () => {
									eofReads += 1;
									return Effect.succeed(
										eofReads === 1 ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array(0),
									);
								},
								writeBlobRange: () => Effect.void,
							},
							target: {
								hostId: "h2",
								carrier: "ssh",
								sendPacket: (p) =>
									Effect.sync(() => {
										eofPackets.push(p.kind);
									}),
								readBlobRange: () => Effect.succeed(new Uint8Array(0)),
								writeBlobRange: () => Effect.void,
							},
							manifest: [{ blobId: "b_eof", sha256: zeroPaddedSha, size: 8 }],
							chunkBytes: 4,
						}),
					);
					const eofErr = Option.getOrUndefined(Exit.findErrorOption(eofExit));
					expect(eofErr).toBeInstanceOf(MoveBridgeError);
					expect((eofErr as MoveBridgeError).code).toBe("manifest_mismatch");
					expect(eofPackets).toEqual(["plan"]);

					const overflowPackets: string[] = [];
					const targetWrites: number[] = [];
					const fourBytesSha = yield* sha256Hex(new Uint8Array([1, 2, 3, 4]));
					const overflowExit = yield* Effect.exit(
						openOwnerMoveBridge({
							migrationId: "mig_ovf",
							nonce: "n_ovf",
							source: {
								hostId: "h1",
								carrier: "unix",
								sendPacket: (p) =>
									Effect.sync(() => {
										overflowPackets.push(p.kind);
									}),
								readBlobRange: () => Effect.succeed(new Uint8Array([1, 2, 3, 4, 5, 6])),
								writeBlobRange: () => Effect.void,
							},
							target: {
								hostId: "h2",
								carrier: "ssh",
								sendPacket: (p) =>
									Effect.sync(() => {
										overflowPackets.push(p.kind);
									}),
								readBlobRange: () => Effect.succeed(new Uint8Array(0)),
								writeBlobRange: (_id, _offset, chunk) =>
									Effect.sync(() => {
										targetWrites.push(chunk.byteLength);
									}),
							},
							manifest: [{ blobId: "b_ovf", sha256: fourBytesSha, size: 4 }],
							chunkBytes: 4,
						}),
					);
					const ovfErr = Option.getOrUndefined(Exit.findErrorOption(overflowExit));
					expect(ovfErr).toBeInstanceOf(MoveBridgeError);
					expect((ovfErr as MoveBridgeError).code).toBe("manifest_mismatch");
					expect(overflowPackets).toEqual(["plan"]);
					expect(targetWrites).toEqual([]);
				}),
			);
		});

		it("P0-2: rechecks revocation before every outbox wire/mailbox send and before Hub live publish", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const latch = yield* createLinkAccountLatch("acct_p02");
						const persistence = yield* createVolatileClientPersistence();
						const scope = { accountId: "acct_p02", principalId: "p_1" };
						const outbox = yield* createDurableOutbox(scope, persistence, latch);

						yield* outbox.enqueue({
							requestId: "req_p02_1",
							hostId: "host_1",
							threadId: "thr_1",
							operationKind: "thread.message",
							targetKey: "thr:thr_1",
							payload: { text: "first" },
						});
						yield* outbox.enqueue({
							requestId: "req_p02_2",
							hostId: "host_1",
							threadId: "thr_2",
							operationKind: "thread.message",
							targetKey: "thr:thr_2",
							payload: { text: "second" },
						});

						const sentRequests: string[] = [];
						const mailboxPuts: string[] = [];
						const dispatchExit = yield* Effect.exit(
							outbox.dispatchOnce(
								"win_1",
								{
									send: (rec) =>
										Effect.gen(function* () {
											sentRequests.push(rec.requestId);
											yield* latch.revoke();
											return { kind: "unknown" as const };
										}),
									reconcile: () => Effect.succeed({ kind: "absent" }),
									putMailbox: (_h, reqId) =>
										Effect.sync(() => {
											mailboxPuts.push(reqId);
											return true;
										}),
								},
								{ allowMailboxFallback: true },
							),
						);
						const dispatchErr = Option.getOrUndefined(Exit.findErrorOption(dispatchExit));
						expect(dispatchErr).toBeInstanceOf(OutboxConflictError);
						expect((dispatchErr as OutboxConflictError).code).toBe("account_revoked");
						expect(sentRequests).toEqual(["req_p02_1"]);
						expect(mailboxPuts).toEqual([]);

						const hubLatch = yield* createLinkAccountLatch("acct_hub_rev");
						const hub = yield* createHubConnection("acct_hub_rev", hubLatch);
						const authGate = yield* Deferred.make<void>();
						let portClosed = false;
						const observedStates: string[] = [];
						const stateWatcher = yield* Effect.forkScoped(
							Effect.gen(function* () {
								for (let i = 0; i < 10; i++) {
									observedStates.push(yield* SubscriptionRef.get(hub.state));
									yield* Effect.yieldNow;
								}
							}),
						);
						const connectFiber = yield* Effect.forkScoped(
							hub.connect(
								{
									sendBinary: () => Effect.void,
									handshakeHello: () =>
										Effect.succeed({
											accountId: "acct_hub_rev",
											nonce: "n_rev",
											features: ["rtc"],
										}),
									authenticate: () =>
										Deferred.await(authGate).pipe(
											Effect.as({ ready: true as const, features: ["rtc"] }),
										),
									close: () =>
										Effect.sync(() => {
											portClosed = true;
										}),
								},
								(n) => Effect.succeed(`sig:${n}`),
							),
						);
						yield* Effect.yieldNow;
						yield* hubLatch.revoke();
						yield* Deferred.succeed(authGate, undefined);
						const connectExit = yield* Fiber.await(connectFiber);
						yield* Fiber.interrupt(stateWatcher);
						const connectErr = Option.getOrUndefined(Exit.findErrorOption(connectExit));
						expect(connectErr).toBeInstanceOf(LinkRefusalError);
						expect((connectErr as LinkRefusalError).reason).toBe("revoked");
						expect(portClosed).toBe(true);
						expect(yield* SubscriptionRef.get(hub.state)).toBe("signed-out");
						expect(observedStates).not.toContain("live");
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("P1-1: @hudson/client index.ts bundles cleanly for target browser with zero bun:sqlite imports", async () => {
			const entry = resolve(import.meta.dir, "../src/index.ts");
			const result = await Bun.build({
				target: "browser",
				entrypoints: [entry],
			});
			expect(result.success).toBe(true);
			expect(result.logs.filter((l) => l.level === "error")).toEqual([]);
			expect(result.outputs.length).toBeGreaterThan(0);
			const firstOutput = result.outputs[0];
			expect(firstOutput).toBeDefined();
			const bundledText = firstOutput ? await firstOutput.text() : "";
			expect(bundledText).not.toContain("bun:sqlite");
		});

		it("P1-2: SspSessionPool rolls back atomically when a staged candidate fold throws without hanging awaitCutover or leaking adapters", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const pool = yield* createSspSessionPool();
					const closed: string[] = [];
					const makeAdapter = (id: string, carrier: "unix" | "hub"): SspWireAdapter => ({
						id,
						carrier,
						hello: (_b, features) => Effect.succeed({ features, maxCalls: 8 }),
						subscribe: () => Effect.void,
						unsubscribe: () => Effect.void,
						call: () => Effect.succeed({}),
						ack: () => Effect.void,
						close: () =>
							Effect.sync(() => {
								closed.push(id);
							}),
					});

					const oldAdapter = makeAdapter("old_route", "hub");
					yield* pool.attachInitial(oldAdapter);

					const sub1 = yield* pool.subscribe<number[]>({
						topic: "thread/s1",
						initial: [],
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") return frame.state as number[];
							if (frame.kind === "UPDATE") return [...prev, frame.delta as number];
							return prev;
						},
					});
					const sub2 = yield* pool.subscribe<number[]>({
						topic: "thread/s2",
						initial: [],
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") {
								const list = frame.state as number[];
								if (list.includes(-1)) throw new Error("boom in staged fold");
								return list;
							}
							if (frame.kind === "UPDATE") return [...prev, frame.delta as number];
							return prev;
						},
					});

					yield* pool.deliverActiveFrame({ kind: "SNAP", sid: sub1.sid, seq: 1, state: [1] });
					yield* pool.deliverActiveFrame({ kind: "SNAP", sid: sub2.sid, seq: 1, state: [10] });

					const badCand = makeAdapter("bad_fold_cand", "unix");
					const cutover = yield* pool.beginCutover(badCand);
					yield* pool.deliverActiveFrame({ kind: "UPDATE", sid: sub1.sid, seq: 2, delta: 2 });

					yield* cutover.deliverCandidateFrame({
						kind: "SNAP",
						sid: sub1.sid,
						seq: 1,
						state: [999],
					});
					const deliverExit = yield* Effect.exit(
						cutover.deliverCandidateFrame({
							kind: "SNAP",
							sid: sub2.sid,
							seq: 1,
							state: [-1],
						}),
					);
					const deliverErr = Option.getOrUndefined(Exit.findErrorOption(deliverExit));
					expect(deliverErr).toBeInstanceOf(SspCutoverError);
					expect((deliverErr as SspCutoverError).code).toBe("sink_error");

					const awaitExit = yield* Effect.exit(cutover.awaitCutover());
					const awaitErr = Option.getOrUndefined(Exit.findErrorOption(awaitExit));
					expect(awaitErr).toBeInstanceOf(SspCutoverError);
					expect((awaitErr as SspCutoverError).code).toBe("sink_error");

					expect(yield* pool.activeAdapterId()).toBe("old_route");
					expect(closed).toEqual(["bad_fold_cand"]);
					expect(yield* SubscriptionRef.get(sub1.snapshotRef)).toEqual([1, 2]);
					expect(yield* SubscriptionRef.get(sub2.snapshotRef)).toEqual([10]);
				}),
			);
		});

		it("P1-3: closes late native dial after Hub win, rejects already-aborted dedup reads immediately, and bounds concurrent calls to negotiated maxCalls", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let resolveLateLan!: (port: OpenCarrierPort) => void;
						const lateLanPromise = new Promise<OpenCarrierPort>((r) => {
							resolveLateLan = r;
						});
						const closedIds: string[] = [];

						const winner = yield* raceCarrierCandidates({
							candidates: [
								{ carrier: "lan", address: "10.0.0.9:9000", hostId: "host_late" },
								{ carrier: "hub", address: "hub://host_late", hostId: "host_late" },
							],
							hubUplinkLive: true,
							hostHubOnline: true,
							directHeadStartMs: 0,
							dial: (candidate) => {
								if (candidate.carrier === "lan") {
									return Effect.promise(() => lateLanPromise);
								}
								return Effect.succeed({
									id: "hub_winner",
									carrier: "hub",
									address: candidate.address,
									hostId: candidate.hostId,
									close: () =>
										Effect.sync(() => {
											closedIds.push("hub_winner");
										}),
								});
							},
						});
						expect(winner.id).toBe("hub_winner");

						resolveLateLan({
							id: "lan_late_loser",
							carrier: "lan",
							address: "10.0.0.9:9000",
							hostId: "host_late",
							close: () =>
								Effect.sync(() => {
									closedIds.push("lan_late_loser");
								}),
						});
						yield* Effect.promise(() => Promise.resolve());
						yield* Effect.yieldNow;
						expect(closedIds).toEqual(["lan_late_loser"]);

						const pool = yield* createSspSessionPool();
						let activeWireCalls = 0;
						let maxObservedWireCalls = 0;
						let totalWireCalls = 0;
						const gates: Deferred.Deferred<string>[] = [];

						const limitedAdapter: SspWireAdapter = {
							id: "limited_2",
							carrier: "unix",
							hello: (_b, features) => Effect.succeed({ features, maxCalls: 2 }),
							subscribe: () => Effect.void,
							unsubscribe: () => Effect.void,
							call: (method) =>
								Effect.gen(function* () {
									totalWireCalls += 1;
									activeWireCalls += 1;
									maxObservedWireCalls = Math.max(maxObservedWireCalls, activeWireCalls);
									const gate = yield* Deferred.make<string>();
									gates.push(gate);
									return yield* Effect.ensuring(
										Deferred.await(gate).pipe(Effect.map((v) => `${method}:${v}`)),
										Effect.sync(() => {
											activeWireCalls -= 1;
										}),
									);
								}),
							ack: () => Effect.void,
							close: () => Effect.void,
						};
						yield* pool.attachInitial(limitedAdapter);

						const preAborted = new AbortController();
						preAborted.abort(new Error("pre-aborted-dedup"));
						const abortedExit = yield* Effect.exit(
							pool.read("host.info", { k: 0 }, { signal: preAborted.signal, deduplicate: true }),
						);
						const abortedErr = Option.getOrUndefined(Exit.findErrorOption(abortedExit));
						expect(abortedErr).toBeInstanceOf(TransportError);
						expect((abortedErr as TransportError).code).toBe("aborted");
						expect((abortedErr as TransportError).message).toBe("pre-aborted-dedup");
						expect(totalWireCalls).toBe(0);

						const fibers = [];
						for (let i = 1; i <= 5; i++) {
							fibers.push(yield* Effect.forkScoped(pool.read(`op.${i}`, { i })));
						}
						yield* Effect.yieldNow;
						yield* Effect.yieldNow;
						expect(activeWireCalls).toBe(2);
						expect(maxObservedWireCalls).toBe(2);
						expect(gates.length).toBe(2);

						for (let resolved = 0; resolved < 5; resolved++) {
							while (gates.length <= resolved) {
								yield* Effect.yieldNow;
							}
							const g = gates[resolved];
							if (g) yield* Deferred.succeed(g, `ok_${resolved + 1}`);
							yield* Effect.yieldNow;
							yield* Effect.yieldNow;
							expect(maxObservedWireCalls).toBeLessThanOrEqual(2);
						}

						const results = [];
						for (const f of fibers) {
							results.push(yield* Fiber.join(f));
						}
						expect(results.length).toBe(5);
						expect(maxObservedWireCalls).toBe(2);
						expect(totalWireCalls).toBe(5);
					}),
				),
			);
		});

		it("P1-4 & P1-5: proves 100% oracle parity for inherited openers and boundary offline holes, scoped spill keys, generation-fenced copy, and bounded TwoSidedDepIndex", async () => {
			const t0 = Date.UTC(2026, 10, 10, 9, 0, 0);
			const prefix5: readonly TranscriptEntry[] = [
				{ entryId: 1, kind: "user", createdAt: t0, text: "Check build" },
				{
					entryId: 2,
					kind: "tool_call",
					createdAt: t0 + 100,
					callId: "c_inh",
					toolName: "shell",
					input: { cmd: "bun test" },
				},
				{
					entryId: 3,
					kind: "assistant",
					createdAt: t0 + 200,
					text: "Running checks...",
					streaming: true,
				},
			];
			const hist5A: readonly TranscriptEntry[] = [
				...prefix5,
				{
					entryId: 4,
					kind: "tool_result",
					createdAt: t0 + 300,
					callId: "c_inh",
					ok: true,
					summary: "passed",
					output: "ok",
				},
				{
					entryId: 5,
					kind: "hudson.run_end",
					createdAt: t0 + 400,
					openerEntryId: 1,
					outcome: "answered",
					filesChanged: 1,
				},
			];
			const hist5B: readonly TranscriptEntry[] = [
				...prefix5,
				{
					entryId: 4,
					kind: "tool_result",
					createdAt: t0 + 300,
					callId: "c_inh",
					ok: false,
					summary: "failed",
					output: "err",
				},
				{
					entryId: 5,
					kind: "hudson.run_end",
					createdAt: t0 + 400,
					openerEntryId: 1,
					outcome: "failed",
					filesChanged: 3,
				},
			];

			for (const hist of [hist5A, hist5B]) {
				const full = buildRowsFullHistory(hist);
				const idx = new TwoSidedDepIndex({ conversationId: "conv_inh", historyGeneration: 1 });
				idx.ingest(hist);
				for (let lo = 1; lo <= 5; lo++) {
					for (let hi = lo; hi <= 5; hi++) {
						const slice = hist.filter((e) => e.entryId >= lo && e.entryId <= hi);
						const dep = idx.summarizeWindow(lo, hi);
						const win = buildRowsWindowed(slice, dep);
						const expected = full.filter((row) =>
							"entryId" in row && row.entryId !== undefined
								? row.entryId >= lo && row.entryId <= hi
								: slice.some((e) => e.createdAt === row.at),
						);
						expect(win).toEqual(expected);
					}
				}
				const cut3 = buildRowsWindowed(
					hist.filter((e) => e.entryId === 3),
					idx.summarizeWindow(3, 3),
				);
				expect(cut3.length).toBe(1);
				expect(cut3[0]?.kind).toBe("response");
				if (cut3[0]?.kind === "response") {
					expect(cut3[0].streaming).toBe(false);
					expect(cut3[0].final).toBe(true);
				}
			}

			const holeHist: readonly TranscriptEntry[] = [
				{ entryId: 1, kind: "user", createdAt: t0, text: "Before hole" },
				{ entryId: 2, kind: "assistant", createdAt: t0 + 100, text: "Reply 1" },
				{ entryId: 10, kind: "assistant", createdAt: t0 + 500, text: "After hole" },
				{ entryId: 11, kind: "assistant", createdAt: t0 + 600, text: "After hole 2" },
			];
			const holes = [{ afterEntryId: 3, beforeEntryId: 9, offline: true }] as const;
			const fullHoleRows = buildRowsFullHistory(holeHist, { holes });
			const holeIdx = new TwoSidedDepIndex({ conversationId: "conv_hole", historyGeneration: 1 });
			holeIdx.setHoles(holes);
			holeIdx.ingest(holeHist);
			const holeCuts: readonly (readonly [number, number])[] = [
				[1, 1],
				[1, 2],
				[1, 10],
				[2, 10],
				[10, 10],
				[10, 11],
				[11, 11],
			];
			for (const [lo, hi] of holeCuts) {
				const slice = holeHist.filter((e) => e.entryId >= lo && e.entryId <= hi);
				const dep = holeIdx.summarizeWindow(lo, hi);
				const win = buildRowsWindowed(slice, dep, { holes });
				const expected = fullHoleRows.filter((row) =>
					"entryId" in row && row.entryId !== undefined
						? row.entryId >= lo && row.entryId <= hi
						: slice.some((e) => e.createdAt === row.at),
				);
				expect(win).toEqual(expected);
			}
			const cutAfterHole = buildRowsWindowed(
				holeHist.filter((e) => e.entryId === 10),
				holeIdx.summarizeWindow(10, 10),
				{ holes },
			);
			expect(cutAfterHole[0]?.kind).toBe("gap");

			const sharedSpill = createMemoryChunkStore();
			const tailA = new OversizedTailChunker({
				conversationId: "conv_a",
				historyGeneration: 1,
				entryId: 42,
				spill: sharedSpill,
				maxChunkChars: 16,
				maxResidentChunks: 1,
			});
			const tailB = new OversizedTailChunker({
				conversationId: "conv_b",
				historyGeneration: 1,
				entryId: 42,
				spill: sharedSpill,
				maxChunkChars: 16,
				maxResidentChunks: 1,
			});
			const tailAGen2 = new OversizedTailChunker({
				conversationId: "conv_a",
				historyGeneration: 2,
				entryId: 42,
				spill: sharedSpill,
				maxChunkChars: 16,
				maxResidentChunks: 1,
			});
			tailA.append("A".repeat(80));
			tailA.flush();
			tailB.append("B".repeat(80));
			tailB.flush();
			tailAGen2.append("C".repeat(80));
			tailAGen2.flush();
			expect(tailA.readFullText()).toBe("A".repeat(80));
			expect(tailB.readFullText()).toBe("B".repeat(80));
			expect(tailAGen2.readFullText()).toBe("C".repeat(80));

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sel = yield* createSelectionController();
						yield* sel.setSelection({
							anchor: { entryId: 1, utf16Offset: 0 },
							focus: { entryId: 2, utf16Offset: 5 },
							direction: "forward",
							historyGeneration: 1,
						});
						const readGate = yield* Deferred.make<void>();
						const copyFiber = yield* Effect.forkScoped(
							sel.copySelection(() =>
								Deferred.await(readGate).pipe(
									Effect.as({
										entries: [
											{ entryId: 1, text: "stale old branch" },
											{ entryId: 2, text: "stale second" },
										],
										holes: [],
									}),
								),
							),
						);
						yield* Effect.yieldNow;
						yield* sel.invalidateGeneration(2);
						yield* Deferred.succeed(readGate, undefined);
						const copyExit = yield* Fiber.await(copyFiber);
						const copyErr = Option.getOrUndefined(Exit.findErrorOption(copyExit));
						expect(copyErr).toBeInstanceOf(ProjectionError);
						expect((copyErr as ProjectionError).code).toBe("generation_mismatch");
					}),
				),
			);

			const boundedIdx = new TwoSidedDepIndex({
				conversationId: "conv_bounded",
				historyGeneration: 1,
				maxResidentKeys: 8,
			});
			const manyEntries: TranscriptEntry[] = Array.from({ length: 25 }, (_, i) => ({
				entryId: i + 1,
				kind: i % 2 === 0 ? "user" : "assistant",
				createdAt: t0 + i * 1_000,
				text: `body_${i}_${"z".repeat(1_000)}`,
			}));
			boundedIdx.ingest(manyEntries);
			expect(boundedIdx.residentMetaCount).toBe(8);
		});

		it("P1-6, P1-7, P1-8, P1-9: outbox uncertain create rekey + 6th terminal state, strict draft CAS & hash conflict, monotonic leases, atomic DepartureJournal & SQLite unsupported_version", async () => {
			for (const backend of ["sqlite", "volatile", "indexeddb"] as const) {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();
							const scope = { accountId: `acct_${backend}`, principalId: "p_1" };
							const outbox = yield* createDurableOutbox(scope, persistence);

							const createRec = yield* outbox.enqueue({
								requestId: "req_unc_create",
								hostId: "host_1",
								threadId: null,
								localId: "loc_unc_1",
								operationKind: "thread.create",
								targetKey: "loc:loc_unc_1",
								payload: { text: "create" },
							});
							yield* outbox.enqueue({
								requestId: "req_unc_dep",
								hostId: "host_1",
								threadId: null,
								localId: "loc_unc_1",
								operationKind: "thread.message",
								targetKey: "loc:loc_unc_1",
								payload: { threadId: null, text: "dependent msg" },
							});
							yield* persistence.casOutbox(scope, createRec.requestId, createRec.revision, {
								status: "uncertain",
							});

							const wireDispatched: {
								readonly reqId: string;
								readonly threadId: string | null;
								readonly payloadJson: string;
							}[] = [];
							const recStep = yield* outbox.dispatchOnce("win_1", {
								reconcile: (rec) =>
									rec.requestId === "req_unc_create"
										? Effect.succeed({ kind: "applied", createdThreadId: "thr_from_reconcile" })
										: Effect.succeed({ kind: "absent" }),
								send: (rec) =>
									Effect.sync(() => {
										wireDispatched.push({
											reqId: rec.requestId,
											threadId: rec.threadId,
											payloadJson: rec.payloadJson,
										});
										return { kind: "applied" as const };
									}),
							});
							expect(recStep.applied).toBe(2);
							expect(wireDispatched.length).toBe(1);
							const firstDispatched = wireDispatched[0];
							expect(firstDispatched?.reqId).toBe("req_unc_dep");
							expect(firstDispatched?.threadId).toBe("thr_from_reconcile");
							expect(JSON.parse(firstDispatched?.payloadJson ?? "{}")).toEqual({
								threadId: "thr_from_reconcile",
								text: "dependent msg",
							});

							yield* outbox.enqueue({
								requestId: "req_term_6",
								hostId: "host_1",
								threadId: "thr_term",
								operationKind: "thread.message",
								targetKey: "thr:thr_term",
								payload: { text: "Restore once only" },
							});
							let wireSendAttempts = 0;
							for (let attempt = 0; attempt < 7; attempt++) {
								yield* outbox.dispatchOnce("win_1", {
									send: () =>
										Effect.sync(() => {
											wireSendAttempts += 1;
											return {
												kind: "unknown" as const,
												connectedNoDelivery: true,
												reason: "no_delivery",
											};
										}),
									reconcile: () => Effect.succeed({ kind: "absent" }),
								});
							}
							expect(wireSendAttempts).toBe(6);
							expect((yield* persistence.getOutbox(scope, "req_term_6"))?.status).toBe("failed");
							expect((yield* persistence.getDraft(scope, "thr:thr_term"))?.text).toBe(
								"Restore once only",
							);

							const wrote1 = yield* persistence.putDraft({
								accountId: scope.accountId,
								principalId: scope.principalId,
								threadKey: "thr:cas_draft",
								text: "aaaa",
								revision: 1,
								departureGeneration: 0,
								attachmentsJson: "[]",
								reviewCommentsJson: "[]",
								conflictSignature: computeDraftConflictSignature({
									revision: 1,
									text: "aaaa",
									attachments: [],
								}),
								updatedAt: 100,
							});
							expect(wrote1).toBe(true);
							const wroteDupRev1 = yield* persistence.putDraft({
								accountId: scope.accountId,
								principalId: scope.principalId,
								threadKey: "thr:cas_draft",
								text: "bbbb",
								revision: 1,
								departureGeneration: 0,
								attachmentsJson: "[]",
								reviewCommentsJson: "[]",
								conflictSignature: computeDraftConflictSignature({
									revision: 1,
									text: "bbbb",
									attachments: [],
								}),
								updatedAt: 101,
							});
							expect(wroteDupRev1).toBe(false);
							expect((yield* persistence.getDraft(scope, "thr:cas_draft"))?.text).toBe("aaaa");

							const win1Composer = yield* createComposerService({
								scope,
								threadKey: "thr:cross_win",
								persistence,
								outbox,
							});
							const win2Composer = yield* createComposerService({
								scope,
								threadKey: "thr:cross_win",
								persistence,
								outbox,
							});
							const d1 = yield* win1Composer.setText("aaaa");
							const d2 = yield* win2Composer.setText("bbbb");
							expect(d1.conflictSignature).toMatch(/^[0-9a-f]{64}$/u);
							expect(d1.conflictSignature).not.toBe(d2.conflictSignature);
							expect(yield* win2Composer.flushDraft()).toBe(true);
							const win1SubmitExit = yield* Effect.exit(
								win1Composer.submit({
									requestId: "req_win1_conflict",
									hostId: "host_1",
									threadId: "cross_win",
								}),
							);
							const win1SubmitErr = Option.getOrUndefined(Exit.findErrorOption(win1SubmitExit));
							expect(win1SubmitErr?.message).toBe(DRAFT_CONFLICT_MESSAGE);
							expect((yield* persistence.getDraft(scope, "thr:cross_win"))?.text).toBe("bbbb");

							const l1 = yield* persistence.acquireLease("hudson:mono", "win_same", 10_000);
							expect(l1?.electionGeneration).toBe(1);
							if (!l1) throw new Error("expected lease 1");
							yield* persistence.releaseLease(l1);
							const l2 = yield* persistence.acquireLease("hudson:mono", "win_same", 10_000);
							expect(l2?.electionGeneration).toBe(2);
							if (!l2) throw new Error("expected lease 2");
							expect(
								yield* persistence.verifyLease({
									lockName: l1.lockName,
									ownerId: l1.ownerId,
									electionGeneration: l1.electionGeneration,
								}),
							).toBe(false);
							expect(
								yield* persistence.verifyLease({
									lockName: l2.lockName,
									ownerId: l2.ownerId,
									electionGeneration: l2.electionGeneration,
								}),
							).toBe(true);
							yield* persistence.releaseLease(l2);

							const staging = createMemoryStagingPort();
							const journal = createDepartureJournal(staging, persistence);
							journal.stageSync({
								store: "prefs",
								accountId: scope.accountId,
								principalId: scope.principalId,
								key: "prefs_atomic",
								generation: 1,
								rawBytes: JSON.stringify({ theme: "dark" }),
								stagedAt: 500,
							});
							const failedReplayExit = yield* Effect.exit(
								journal.replay(scope, "win_dep", (entry) =>
									Effect.gen(function* () {
										yield* persistence.putPrefsRaw(scope, entry.rawBytes);
										return yield* Effect.fail(
											new PersistenceError({
												code: "io_failed",
												message: "simulated crash before witness",
												store: "prefs",
											}),
										);
									}),
								),
							);
							expect(Exit.isFailure(failedReplayExit)).toBe(true);
							expect(yield* persistence.getPrefsRaw(scope)).toBeNull();
							expect(yield* persistence.getWitness(scope, "prefs:prefs_atomic:1")).toBeNull();

							const goodReplay = yield* journal.replay(scope, "win_dep", (entry) =>
								persistence.putPrefsRaw(scope, entry.rawBytes),
							);
							expect(goodReplay.replayed).toBe(1);
							expect(yield* persistence.getPrefsRaw(scope)).toBe(JSON.stringify({ theme: "dark" }));
							expect(yield* persistence.getWitness(scope, "prefs:prefs_atomic:1")).not.toBeNull();
						}),
					).pipe(Effect.provide(TestClock.layer())),
				);
			}

			const futurePath = join(tmpdir(), `hudson-client-future-${crypto.randomUUID()}.sqlite`);
			const metaPath = join(tmpdir(), `hudson-client-meta-${crypto.randomUUID()}.sqlite`);
			try {
				const rawFuture = new Database(futurePath, { create: true });
				rawFuture.run("PRAGMA user_version = 999;");
				rawFuture.close(false);

				const futureExit = await Effect.runPromise(
					Effect.scoped(Effect.exit(createSqliteClientPersistence(futurePath))),
				);
				const futureErr = Option.getOrUndefined(Exit.findErrorOption(futureExit));
				expect(futureErr).toBeInstanceOf(PersistenceError);
				expect((futureErr as PersistenceError).code).toBe("unsupported_version");

				const rawMeta = new Database(metaPath, { create: true });
				rawMeta.run("PRAGMA user_version = 1;");
				rawMeta.run("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;");
				rawMeta.run("INSERT INTO schema_meta (key, value) VALUES ('min_reader_version', '999');");
				rawMeta.close(false);

				const metaExit = await Effect.runPromise(
					Effect.scoped(Effect.exit(createSqliteClientPersistence(metaPath))),
				);
				const metaErr = Option.getOrUndefined(Exit.findErrorOption(metaExit));
				expect(metaErr).toBeInstanceOf(PersistenceError);
				expect((metaErr as PersistenceError).code).toBe("unsupported_version");
			} finally {
				for (const f of [
					futurePath,
					`${futurePath}-wal`,
					`${futurePath}-shm`,
					metaPath,
					`${metaPath}-wal`,
					`${metaPath}-shm`,
				]) {
					try {
						unlinkSync(f);
					} catch {}
				}
			}
		});

		it("P1-10: computes true full-file SHA-256 above 4 MiB and emits distinct per-effect requestIds for probe and writeRange", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const big = new Uint8Array(4 * 1024 * 1024 + 1);
					for (let i = 0; i < big.byteLength; i += 4_099) {
						big[i] = (i * 31) & 0xff;
					}
					big[big.byteLength - 1] = 0x7f;
					const streamedDigest = yield* chunkedSha256Hex(big);
					const directDigest = yield* sha256Hex(big);
					expect(streamedDigest).toBe(directDigest);

					const probeIds: string[] = [];
					const rangeIds: string[] = [];
					let failedOnce = false;
					const res = yield* uploadAttachment({
						hostId: "host_1",
						threadKey: "thr:att",
						attachmentId: "att_distinct",
						bytes: new TextEncoder().encode("0123456789abcdef"),
						partBytes: 8,
						transport: {
							probe: ({ requestId }) => {
								probeIds.push(requestId);
								return Effect.succeed({ offset: 0, complete: false });
							},
							writeRange: ({ requestId, offset, chunk, generation }) => {
								rangeIds.push(requestId);
								if (generation === 1 && offset === 8 && !failedOnce) {
									failedOnce = true;
									return Effect.succeed({ acceptedOffset: offset, hashMismatch: true });
								}
								return Effect.succeed({ acceptedOffset: offset + chunk.byteLength });
							},
						},
					});
					expect(probeIds).toEqual([`${res.requestId}:probe:gen1`, `${res.requestId}:probe:gen2`]);
					expect(rangeIds).toEqual([
						`${res.requestId}:range:gen1:0:8`,
						`${res.requestId}:range:gen1:8:8`,
						`${res.requestId}:range:gen2:0:8`,
						`${res.requestId}:range:gen2:8:8`,
					]);
					expect(new Set([...probeIds, ...rangeIds]).size).toBe(6);
				}),
			);
		});

		it("P1-11, P1-12, P1-13: full-snapshot purges staged reveals, late query & charter completions preserve stale state, and hidden eviction restores focused holders", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const dir = yield* createDirectoryService();
						yield* dir.applyPatch({
							seq: 1,
							source: "remote",
							threads: [makeThread({ threadId: "thr_staged_ghost", hostId: "host_a", rev: 1 })],
						});
						yield* dir.applyPatch({
							seq: 2,
							full: true,
							hostId: "host_a",
							threads: [makeThread({ threadId: "thr_real", hostId: "host_a", rev: 1 })],
						});
						yield* TestClock.adjust(Duration.millis(2_500));
						yield* dir.flushPendingReveals();
						const snap = yield* SubscriptionRef.get(dir.snapshot);
						expect(snap.threads.has("thr_real")).toBe(true);
						expect(snap.threads.has("thr_staged_ghost")).toBe(false);

						const lateGate = yield* Deferred.make<{ readonly v: number }>();
						let useGate = false;
						const queries = yield* createHostQueries((_hostId, method) => {
							if (method === "late.op" && useGate) {
								return Deferred.await(lateGate);
							}
							return Effect.succeed({ v: 1 });
						});
						yield* queries.attachHost("host_q");
						expect(yield* queries.fetch("host_q", "late.op", {})).toEqual({ v: 1 });
						useGate = true;
						const lateFiber = yield* Effect.forkScoped(
							queries.fetch("host_q", "late.op", {}, { force: true }),
						);
						yield* Effect.yieldNow;
						yield* queries.detachHost("host_q");
						yield* Deferred.succeed(lateGate, { v: 999 });
						const lateExit = yield* Fiber.await(lateFiber);
						const lateErr = Option.getOrUndefined(Exit.findErrorOption(lateExit));
						expect(lateErr).toBeInstanceOf(QueryError);
						expect((lateErr as QueryError).code).toBe("detached");
						const qEntry = yield* queries.getEntry<{ readonly v: number }>("host_q", "late.op", {});
						expect(qEntry?.invalidated).toBe(true);
						expect(qEntry?.staleAt).not.toBeNull();
						expect(qEntry?.data).toEqual({ v: 1 });

						const charterGate = yield* Deferred.make<void>();
						const proj = yield* createProjectStore("proj_stale", "cur_s", (_pid, rev) =>
							Deferred.await(charterGate).pipe(
								Effect.as({
									charterRevision: rev,
									goal: `Goal ${rev}`,
									instructions: "Late charter",
								}),
							),
						);
						yield* proj.applyEvent({
							projectId: "proj_stale",
							cursor: "cur_s",
							seq: 1,
							charterRevision: 1,
							kind: "charter",
							payload: {},
						});
						yield* Effect.yieldNow;
						const projGapExit = yield* Effect.exit(
							proj.applyEvent({
								projectId: "proj_stale",
								cursor: "cur_s",
								seq: 3,
								charterRevision: 1,
								kind: "gap",
								payload: {},
							}),
						);
						expect(Option.getOrUndefined(Exit.findErrorOption(projGapExit))).toBeInstanceOf(
							ProjectGapError,
						);
						yield* Deferred.succeed(charterGate, undefined);
						yield* Effect.yieldNow;
						const projSnap = yield* SubscriptionRef.get(proj.snapshot);
						expect(projSnap.stale).toBe(true);
						expect(projSnap.charter).toBeNull();

						for (const shell of ["web", "mobile"] as const) {
							const mgr = yield* createThreadLeaseManager({
								shell,
								metered: false,
								direct: false,
							});
							yield* mgr.acquire("host_1", "thr_focused_evict", "pane_main", "focused");
							expect(yield* mgr.hubNeededThreads()).toEqual(["thr_focused_evict"]);
							yield* mgr.setVisibility(false);
							yield* TestClock.adjust(Duration.millis(31_000));
							expect((yield* SubscriptionRef.get(mgr.leases)).has("thr_focused_evict")).toBe(false);
							expect(yield* mgr.hubNeededThreads()).toEqual([]);

							yield* mgr.setVisibility(true);
							const restored = (yield* SubscriptionRef.get(mgr.leases)).get("thr_focused_evict");
							expect(restored?.tier).toBe("focused");
							expect(restored?.hubNeeded).toBe(true);
							expect(yield* mgr.hubNeededThreads()).toEqual(["thr_focused_evict"]);
						}
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("P2-1 & P2-2: counts only settled rows in DirectoryPager heuristic, enforces visible on VisitSender open, and preserves full metadata in toUIMessages", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const pager = yield* createDirectoryPager();
					const fiftyRunning = Array.from({ length: 50 }, (_, i) =>
						makeThread({
							threadId: `run_${i}`,
							hostId: "host_p2",
							activity: {
								kind: "running",
								since: 1_000,
								flags: {
									streaming: true,
									tool: false,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							},
						}),
					);
					const runningPage = yield* pager.loadNext("host_p2", () =>
						Effect.succeed({
							hostId: "host_p2",
							threads: fiftyRunning,
							before: { sortMinute: 50, threadId: "run_49" },
						}),
					);
					expect(runningPage.hasMore).toBe(false);

					const persistence = yield* createVolatileClientPersistence();
					const visits = yield* createVisitSender(
						{ accountId: "acct_p2", principalId: "p_1" },
						persistence,
					);
					yield* visits.setVisibility(false, true);
					expect((yield* visits.recordVisit("host_1", "thr_1", "open")).accepted).toBe(false);
					expect((yield* visits.recordVisit("host_1", "thr_1", "mark_unread")).accepted).toBe(
						false,
					);
					yield* visits.setVisibility(true, false);
					expect((yield* visits.recordVisit("host_1", "thr_1", "open")).accepted).toBe(true);
				}),
			);

			const rows: readonly TranscriptRow[] = [
				{
					kind: "day-divider",
					key: "day:2026-11-01",
					turn: null,
					at: 100,
					dayKey: "2026-11-01",
					label: "2026-11-01",
				},
				{
					kind: "user",
					key: "user:1",
					turn: "user:1",
					entryId: 1,
					at: 200,
					author: { kind: "owner", deviceId: "dev_1" },
					text: "Search docs",
					attachments: [],
					status: "placed",
					delivery: "start",
					anchor: true,
				},
				{
					kind: "response",
					key: "resp:2",
					turn: "user:1",
					entryId: 2,
					at: 300,
					streaming: false,
					model: "gpt-5",
					usage: { input: 100, output: 50 },
					final: true,
					blocks: [{ kind: "text", key: "txt:2", markdown: "Here you go.", state: "done" }],
					footer: {
						copyText: "Here you go.",
						sources: [
							{
								id: "src_1",
								url: "https://example.com/doc",
								title: "Spec Doc",
								host: "example.com",
							},
						],
						files: [],
						canRetry: true,
						canFork: true,
						canRewind: true,
					},
					suggestedReplies: ["Continue", "Show diff"],
					suggestedRepliesPrompt: "Next step?",
					stop: { kind: "length", text: "Token limit reached", canContinue: true },
				},
				{
					kind: "unread-marker",
					key: "unread:2",
					turn: null,
					entryId: 2,
					at: 300,
					unreadCount: 1,
				},
			];
			const uiMsgs = toUIMessages(rows);
			expect(uiMsgs.length).toBe(2);
			expect(uiMsgs[0]?.metadata).toEqual({
				turn: "user:1",
				at: 200,
				kind: "user",
				entryId: 1,
				author: { kind: "owner", deviceId: "dev_1" },
				status: "placed",
			});
			expect(uiMsgs[1]?.metadata).toEqual({
				turn: "user:1",
				at: 300,
				kind: "response",
				entryId: 2,
				model: "gpt-5",
				usage: { input: 100, output: 50 },
			});
			expect(uiMsgs[1]?.parts).toEqual([
				{ type: "text", text: "Here you go.", state: "done" },
				{
					type: "source-url",
					sourceId: "src_1",
					url: "https://example.com/doc",
					title: "Spec Doc",
				},
				{
					type: "data-hudson-suggested-replies",
					data: { options: ["Continue", "Show diff"], prompt: "Next step?" },
				},
				{
					type: "data-hudson-stop",
					data: { kind: "length", text: "Token limit reached", canContinue: true },
				},
			]);
		});
	});

	describe("7. Client final 9 edge-case regression invariants", () => {
		it("P0-2: closes replacement port and transitions to revoked if revocation fires while HostLink.connect awaits previousPort.close()", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const latch = yield* createLinkAccountLatch("acct_p02_race");
						const closedPorts: string[] = [];
						const closeStarted = yield* Deferred.make<void>();
						const closeRelease = yield* Deferred.make<void>();
						let dialSeq = 0;

						const link = yield* createHostLink({
							hostId: "host_race",
							accountLatch: latch,
							directHeadStartMs: 0,
							dial: (candidate) =>
								Effect.sync(() => {
									dialSeq += 1;
									const id = `port_${dialSeq}`;
									return {
										id,
										carrier: candidate.carrier,
										address: candidate.address,
										hostId: candidate.hostId,
										close: () =>
											id === "port_1"
												? Deferred.succeed(closeStarted, undefined).pipe(
														Effect.andThen(Deferred.await(closeRelease)),
														Effect.andThen(
															Effect.sync(() => {
																closedPorts.push(id);
															}),
														),
													)
												: Effect.sync(() => {
														closedPorts.push(id);
													}),
									} satisfies OpenCarrierPort;
								}),
						});

						const cand: readonly CarrierCandidate[] = [
							{ carrier: "lan", address: "10.0.0.10:9000", hostId: "host_race" },
						];
						const p1 = yield* link.connect(cand);
						expect(p1.id).toBe("port_1");

						const reconnectFiber = yield* Effect.forkScoped(link.connect(cand));
						yield* Deferred.await(closeStarted);
						yield* latch.revoke();
						yield* TestClock.adjust(Duration.millis(25));
						yield* Deferred.succeed(closeRelease, undefined);

						const reconnectExit = yield* Fiber.await(reconnectFiber);
						const err = Option.getOrUndefined(Exit.findErrorOption(reconnectExit));
						expect(err).toBeInstanceOf(LinkRefusalError);
						expect((err as LinkRefusalError).reason).toBe("revoked");
						expect((err as LinkRefusalError).terminal).toBe(true);
						expect(closedPorts).toContain("port_1");
						expect(closedPorts).toContain("port_2");
						expect(yield* link.currentPort()).toBeNull();
						expect(yield* SubscriptionRef.get(link.status)).toEqual({
							state: "revoked",
							accountId: "acct_p02_race",
						});
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("P1-2: isolates staged candidate fold mutations from active snapshot and rolls back cleanly when onStale throws", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const pool = yield* createSspSessionPool();
					const closed: string[] = [];
					const makeAdapter = (id: string, carrier: "unix" | "hub"): SspWireAdapter => ({
						id,
						carrier,
						hello: (_b, features) => Effect.succeed({ features, maxCalls: 4 }),
						subscribe: () => Effect.void,
						unsubscribe: () => Effect.void,
						call: () => Effect.succeed({}),
						ack: () => Effect.void,
						close: () =>
							Effect.sync(() => {
								closed.push(id);
							}),
					});

					const oldAdapter = makeAdapter("old_p12", "hub");
					yield* pool.attachInitial(oldAdapter);

					let throwOnStale = false;
					const subMut = yield* pool.subscribe<{ items: string[] }>({
						topic: "thread/mut",
						initial: { items: [] },
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") {
								const next = frame.state as { items: string[]; poison?: boolean };
								if (next.poison) {
									prev.items.push("CORRUPTED_BY_FAILED_FOLD");
									throw new Error("mutating fold exploded");
								}
								return { items: [...next.items] };
							}
							if (frame.kind === "UPDATE") {
								return { items: [...prev.items, frame.delta as string] };
							}
							return prev;
						},
					});
					const subStale = yield* pool.subscribe<number[]>({
						topic: "thread/stale",
						initial: [],
						onStale: () => {
							if (throwOnStale) throw new Error("onStale handler crashed");
						},
						fold: (prev, frame) => {
							if (frame.kind === "SNAP") return [...(frame.state as number[])];
							if (frame.kind === "UPDATE") return [...prev, frame.delta as number];
							return prev;
						},
					});

					yield* pool.deliverActiveFrame({
						kind: "SNAP",
						sid: subMut.sid,
						seq: 1,
						state: { items: ["a"] },
					});
					yield* pool.deliverActiveFrame({ kind: "SNAP", sid: subStale.sid, seq: 1, state: [1] });

					const mutCand = makeAdapter("mut_fail_cand", "unix");
					const mutCut = yield* pool.beginCutover(mutCand);
					yield* pool.deliverActiveFrame({
						kind: "UPDATE",
						sid: subMut.sid,
						seq: 2,
						delta: "b",
					});
					yield* mutCut.deliverCandidateFrame({
						kind: "SNAP",
						sid: subStale.sid,
						seq: 1,
						state: [9],
					});
					const mutExit = yield* Effect.exit(
						mutCut.deliverCandidateFrame({
							kind: "SNAP",
							sid: subMut.sid,
							seq: 1,
							state: { items: ["bad"], poison: true },
						}),
					);
					expect(Option.getOrUndefined(Exit.findErrorOption(mutExit))).toBeInstanceOf(
						SspCutoverError,
					);
					const mutAwaitExit = yield* Effect.exit(mutCut.awaitCutover());
					expect(Option.getOrUndefined(Exit.findErrorOption(mutAwaitExit))).toBeInstanceOf(
						SspCutoverError,
					);
					expect(yield* pool.activeAdapterId()).toBe("old_p12");
					expect(closed).toEqual(["mut_fail_cand"]);
					expect(yield* SubscriptionRef.get(subMut.snapshotRef)).toEqual({ items: ["a", "b"] });

					throwOnStale = true;
					const staleCand = makeAdapter("stale_throw_cand", "unix");
					const staleCut = yield* pool.beginCutover(staleCand);
					yield* pool.deliverActiveFrame({
						kind: "UPDATE",
						sid: subMut.sid,
						seq: 3,
						delta: "c",
					});
					yield* staleCut.deliverCandidateFrame({
						kind: "SNAP",
						sid: subMut.sid,
						seq: 1,
						state: { items: ["candidate_only"] },
					});
					const staleExit = yield* Effect.exit(
						staleCut.deliverCandidateFrame({
							kind: "SNAP",
							sid: subStale.sid,
							seq: 1,
							state: [42],
							stale: true,
						}),
					);
					const staleErr = Option.getOrUndefined(Exit.findErrorOption(staleExit));
					expect(staleErr).toBeInstanceOf(SspCutoverError);
					expect((staleErr as SspCutoverError).code).toBe("sink_error");

					const staleAwaitExit = yield* Effect.exit(staleCut.awaitCutover());
					const staleAwaitErr = Option.getOrUndefined(Exit.findErrorOption(staleAwaitExit));
					expect(staleAwaitErr).toBeInstanceOf(SspCutoverError);
					expect((staleAwaitErr as SspCutoverError).code).toBe("sink_error");
					expect(yield* pool.activeAdapterId()).toBe("old_p12");
					expect(closed).toEqual(["mut_fail_cand", "stale_throw_cand"]);
					expect(yield* SubscriptionRef.get(subMut.snapshotRef)).toEqual({
						items: ["a", "b", "c"],
					});
					expect(yield* SubscriptionRef.get(subStale.snapshotRef)).toEqual([1]);
				}),
			);
		});

		it("P1-3: routes queued reads and mutations waiting for a CallLimiter slot to the new live adapter after cutover", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const pool = yield* createSspSessionPool();
						const call1Started = yield* Deferred.make<void>();
						const call1Gate = yield* Deferred.make<string>();
						const oldCalls: string[] = [];
						const newCalls: string[] = [];
						let oldClosed = false;

						const oldAdapter: SspWireAdapter = {
							id: "old_max1",
							carrier: "hub",
							hello: (_b, features) => Effect.succeed({ features, maxCalls: 1 }),
							subscribe: () => Effect.void,
							unsubscribe: () => Effect.void,
							call: (method) => {
								oldCalls.push(method);
								if (oldClosed) {
									return Effect.fail(
										new TransportError({
											code: "closed",
											message: `Invoked closed old adapter for ${method}`,
											retryable: false,
										}),
									);
								}
								return Deferred.succeed(call1Started, undefined).pipe(
									Effect.andThen(Deferred.await(call1Gate)),
								);
							},
							ack: () => Effect.void,
							close: () =>
								Effect.sync(() => {
									oldClosed = true;
								}),
						};
						const newAdapter: SspWireAdapter = {
							id: "new_max1",
							carrier: "unix",
							hello: (_b, features) => Effect.succeed({ features, maxCalls: 1 }),
							subscribe: () => Effect.void,
							unsubscribe: () => Effect.void,
							call: (method, _params, opts) =>
								Effect.sync(() => {
									newCalls.push(method);
									return { route: "new", method, requestId: opts?.requestId ?? null };
								}),
							ack: () => Effect.void,
							close: () => Effect.void,
						};

						yield* pool.attachInitial(oldAdapter);
						const sub = yield* pool.subscribe<number>({
							topic: "thread/q",
							initial: 0,
							fold: (_p, f) => (f.kind === "SNAP" ? (f.state as number) : 1),
						});
						yield* pool.deliverActiveFrame({ kind: "SNAP", sid: sub.sid, seq: 1, state: 1 });

						const f1 = yield* Effect.forkScoped(
							pool.read("op.first", { i: 1 }, { deduplicate: false }),
						);
						yield* Deferred.await(call1Started);

						const fQueuedRead = yield* Effect.forkScoped(pool.read("op.queued_read", { i: 2 }));
						const fQueuedNoDedup = yield* Effect.forkScoped(
							pool.read("op.queued_nodedup", { i: 3 }, { deduplicate: false }),
						);
						const fQueuedMut = yield* Effect.forkScoped(
							pool.mutate("op.queued_mut", { i: 4 }, "req_queued_mut"),
						);
						yield* Effect.yieldNow;
						yield* Effect.yieldNow;
						expect(oldCalls).toEqual(["op.first"]);
						expect(newCalls).toEqual([]);

						const cut = yield* pool.beginCutover(newAdapter);
						yield* cut.deliverCandidateFrame({ kind: "SNAP", sid: sub.sid, seq: 1, state: 2 });
						yield* cut.awaitCutover();
						expect(yield* pool.activeAdapterId()).toBe("new_max1");
						expect(oldClosed).toBe(true);

						yield* Deferred.succeed(call1Gate, "first_done");
						expect(yield* Fiber.join(f1)).toBe("first_done");
						expect(yield* Fiber.join(fQueuedRead)).toEqual({
							route: "new",
							method: "op.queued_read",
							requestId: null,
						});
						expect(yield* Fiber.join(fQueuedNoDedup)).toEqual({
							route: "new",
							method: "op.queued_nodedup",
							requestId: null,
						});
						expect(yield* Fiber.join(fQueuedMut)).toEqual({
							route: "new",
							method: "op.queued_mut",
							requestId: "req_queued_mut",
						});
						expect(oldCalls).toEqual(["op.first"]);
						expect([...newCalls].sort()).toEqual([
							"op.queued_mut",
							"op.queued_nodedup",
							"op.queued_read",
						]);
					}),
				),
			);
		});

		it("P1-4 & P1-5: preserves windowed parity for evicted first-unread and tool_result at lo (with/without hole), and isolates default OversizedTailChunker instances", () => {
			const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
			const unreadHist: readonly TranscriptEntry[] = Array.from({ length: 12 }, (_, idx) => {
				const entryId = idx + 1;
				return entryId % 2 === 1
					? { entryId, kind: "user", createdAt: t0 + entryId * 1_000, text: `u${entryId}` }
					: { entryId, kind: "assistant", createdAt: t0 + entryId * 1_000, text: `a${entryId}` };
			});
			const lastVisitedAt = t0 + 1_500;
			const fullUnread = buildRowsFullHistory(unreadHist, { lastVisitedAt });
			const unreadIdx = new TwoSidedDepIndex({
				conversationId: "conv_evict_unread",
				historyGeneration: 1,
				maxResidentKeys: 4,
			});
			unreadIdx.ingest(unreadHist);
			expect(unreadIdx.residentMetaCount).toBe(4);
			for (let lo = 9; lo <= 12; lo++) {
				for (let hi = lo; hi <= 12; hi++) {
					const slice = unreadHist.filter((e) => e.entryId >= lo && e.entryId <= hi);
					const dep = unreadIdx.summarizeWindow(lo, hi, lastVisitedAt);
					expect(dep.left.unreadMarkerEmittedBeforeLo).toBe(true);
					const win = buildRowsWindowed(slice, dep, { lastVisitedAt });
					const expected = fullUnread.filter((row) =>
						"entryId" in row && row.entryId !== undefined
							? row.entryId >= lo && row.entryId <= hi
							: slice.some((e) => e.createdAt === row.at),
					);
					expect(win).toEqual(expected);
					expect(win.some((r) => r.kind === "unread-marker")).toBe(false);
				}
			}

			const toolHist: readonly TranscriptEntry[] = [
				{ entryId: 1, kind: "reset", createdAt: t0, reason: "fresh" },
				{
					entryId: 2,
					kind: "tool_call",
					createdAt: t0 + 100,
					callId: "c_prior",
					toolName: "shell",
					input: { cmd: "ls" },
				},
				{
					entryId: 3,
					kind: "tool_result",
					createdAt: t0 + 200,
					callId: "c_prior",
					ok: true,
					summary: "done",
					output: "ok",
				},
				{
					entryId: 4,
					kind: "tool_call",
					createdAt: t0 + 300,
					callId: "c_across_hole",
					toolName: "shell",
					input: { cmd: "pwd" },
				},
				{
					entryId: 10,
					kind: "tool_result",
					createdAt: t0 + 900,
					callId: "c_across_hole",
					ok: false,
					summary: "after hole",
					output: "err",
				},
			];
			const toolHoles = [{ afterEntryId: 5, beforeEntryId: 9, offline: true }] as const;
			const fullTool = buildRowsFullHistory(toolHist, { holes: toolHoles });
			const toolIdx = new TwoSidedDepIndex({
				conversationId: "conv_tool_lo",
				historyGeneration: 1,
			});
			toolIdx.setHoles(toolHoles);
			toolIdx.ingest(toolHist);
			const cutIds = [1, 2, 3, 4, 10] as const;
			for (let a = 0; a < cutIds.length; a++) {
				for (let b = a; b < cutIds.length; b++) {
					const lo = cutIds[a] as number;
					const hi = cutIds[b] as number;
					const slice = toolHist.filter((e) => e.entryId >= lo && e.entryId <= hi);
					const dep = toolIdx.summarizeWindow(lo, hi);
					const win = buildRowsWindowed(slice, dep, { holes: toolHoles });
					const expected = fullTool.filter((row) =>
						"entryId" in row && row.entryId !== undefined
							? row.entryId >= lo && row.entryId <= hi
							: slice.some((e) => e.createdAt === row.at),
					);
					expect(win).toEqual(expected);
				}
			}
			const cutAtToolResult = buildRowsWindowed(
				toolHist.filter((e) => e.entryId === 3),
				toolIdx.summarizeWindow(3, 3),
				{ holes: toolHoles },
			);
			expect(cutAtToolResult).toEqual([]);
			const cutAfterHole = buildRowsWindowed(
				toolHist.filter((e) => e.entryId === 10),
				toolIdx.summarizeWindow(10, 10),
				{ holes: toolHoles },
			);
			expect(cutAfterHole.some((r) => r.kind === "notice")).toBe(true);

			const evictedToolIdx = new TwoSidedDepIndex({
				conversationId: "conv_evicted_tool",
				historyGeneration: 1,
				maxResidentKeys: 2,
			});
			const evictedToolHist: readonly TranscriptEntry[] = [
				{ entryId: 1, kind: "reset", createdAt: t0, reason: "fresh" },
				{
					entryId: 2,
					kind: "tool_call",
					createdAt: t0 + 100,
					callId: "c_evicted",
					toolName: "shell",
					input: {},
				},
				{ entryId: 3, kind: "assistant", createdAt: t0 + 200, text: "mid" },
				{
					entryId: 4,
					kind: "tool_result",
					createdAt: t0 + 300,
					callId: "c_evicted",
					ok: true,
					summary: "ok",
					output: "ok",
				},
			];
			evictedToolIdx.ingest(evictedToolHist);
			const cutEvictedRes = buildRowsWindowed(
				evictedToolHist.filter((e) => e.entryId === 4),
				evictedToolIdx.summarizeWindow(4, 4),
			);
			expect(cutEvictedRes).toEqual([]);

			const sharedSpill = createMemoryChunkStore();
			const defaultA = new OversizedTailChunker({
				entryId: 99,
				spill: sharedSpill,
				maxChunkChars: 12,
				maxResidentChunks: 1,
			});
			const defaultB = new OversizedTailChunker({
				entryId: 99,
				spill: sharedSpill,
				maxChunkChars: 12,
				maxResidentChunks: 1,
			});
			const partialA = new OversizedTailChunker({
				conversationId: "conv_partial",
				entryId: 99,
				spill: sharedSpill,
				maxChunkChars: 12,
				maxResidentChunks: 1,
			});
			const partialB = new OversizedTailChunker({
				conversationId: "conv_partial",
				entryId: 99,
				spill: sharedSpill,
				maxChunkChars: 12,
				maxResidentChunks: 1,
			});
			defaultA.append("1".repeat(60));
			defaultA.flush();
			defaultB.append("2".repeat(60));
			defaultB.flush();
			partialA.append("3".repeat(60));
			partialA.flush();
			partialB.append("4".repeat(60));
			partialB.flush();
			expect(defaultA.conversationId).not.toBe(defaultB.conversationId);
			expect(defaultA.readFullText()).toBe("1".repeat(60));
			expect(defaultB.readFullText()).toBe("2".repeat(60));
			expect(partialA.readFullText()).toBe("3".repeat(60));
			expect(partialB.readFullText()).toBe("4".repeat(60));
		});

		it("P1-6: keeps thread.create applied+rekey and 6th no-delivery draft restore+failed strictly atomic under storage failures", async () => {
			for (const backend of ["sqlite", "volatile", "indexeddb"] as const) {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const base =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();
							const scope = { accountId: `acct_p16_${backend}`, principalId: "p_1" };

							let failDepRekeyOnce = false;
							let failSixthTerminalOnce = false;
							const faultingPersistence: ClientPersistenceService = {
								...base,
								casOutbox: (s, requestId, expectedRevision, patch, fence) => {
									if (failDepRekeyOnce && requestId === "req_p16_dep") {
										failDepRekeyOnce = false;
										return Effect.fail(
											new PersistenceError({
												code: "io_failed",
												message: "injected rekey failure",
												store: "outbox",
											}),
										);
									}
									if (
										failSixthTerminalOnce &&
										requestId === "req_p16_6th" &&
										patch.status === "failed"
									) {
										failSixthTerminalOnce = false;
										return Effect.fail(
											new PersistenceError({
												code: "io_failed",
												message: "injected 6th terminal cas failure",
												store: "outbox",
											}),
										);
									}
									return base.casOutbox(s, requestId, expectedRevision, patch, fence);
								},
							};

							const outbox = yield* createDurableOutbox(scope, faultingPersistence);
							yield* outbox.enqueue({
								requestId: "req_p16_create",
								hostId: "host_1",
								threadId: null,
								localId: "loc_p16",
								operationKind: "thread.create",
								targetKey: "loc:loc_p16",
								payload: { text: "create" },
							});
							yield* outbox.enqueue({
								requestId: "req_p16_dep",
								hostId: "host_1",
								threadId: null,
								localId: "loc_p16",
								operationKind: "thread.message",
								targetKey: "loc:loc_p16",
								payload: { threadId: null, text: "dep" },
							});

							failDepRekeyOnce = true;
							const createFailExit = yield* Effect.exit(
								outbox.dispatchOnce("win_1", {
									reconcile: () => Effect.succeed({ kind: "absent" }),
									send: () => Effect.succeed({ kind: "applied", createdThreadId: "thr_p16_real" }),
								}),
							);
							expect(Option.getOrUndefined(Exit.findErrorOption(createFailExit))).toBeInstanceOf(
								PersistenceError,
							);
							expect((yield* base.getOutbox(scope, "req_p16_create"))?.status).toBe("uncertain");
							expect((yield* base.getOutbox(scope, "req_p16_dep"))?.threadId).toBeNull();

							failDepRekeyOnce = true;
							const reconcileFailExit = yield* Effect.exit(
								outbox.dispatchOnce("win_1", {
									reconcile: (rec) =>
										rec.requestId === "req_p16_create"
											? Effect.succeed({ kind: "applied", createdThreadId: "thr_p16_real" })
											: Effect.succeed({ kind: "absent" }),
									send: () => Effect.succeed({ kind: "applied" }),
								}),
							);
							expect(Option.getOrUndefined(Exit.findErrorOption(reconcileFailExit))).toBeInstanceOf(
								PersistenceError,
							);
							expect((yield* base.getOutbox(scope, "req_p16_create"))?.status).toBe("uncertain");
							expect((yield* base.getOutbox(scope, "req_p16_dep"))?.threadId).toBeNull();

							const recovered = yield* outbox.dispatchOnce("win_1", {
								reconcile: (rec) =>
									rec.requestId === "req_p16_create"
										? Effect.succeed({ kind: "applied", createdThreadId: "thr_p16_real" })
										: Effect.succeed({ kind: "absent" }),
								send: () => Effect.succeed({ kind: "applied" }),
							});
							expect(recovered.applied).toBe(2);
							expect((yield* base.getOutbox(scope, "req_p16_create"))?.status).toBe("applied");
							expect((yield* base.getOutbox(scope, "req_p16_dep"))?.threadId).toBe("thr_p16_real");

							yield* base.putDraft(
								{
									accountId: scope.accountId,
									principalId: scope.principalId,
									threadKey: "thr:thr_p16_6th",
									text: "Existing",
									revision: 1,
									departureGeneration: 0,
									attachmentsJson: "[]",
									reviewCommentsJson: "[]",
									conflictSignature: computeDraftConflictSignature({
										revision: 1,
										text: "Existing",
										attachments: [],
									}),
									updatedAt: 100,
								},
								0,
							);
							yield* outbox.enqueue({
								requestId: "req_p16_6th",
								hostId: "host_1",
								threadId: "thr_p16_6th",
								operationKind: "thread.message",
								targetKey: "thr:thr_p16_6th",
								payload: { text: "RestoredPayload" },
							});
							for (let i = 0; i < 5; i++) {
								yield* outbox.dispatchOnce("win_1", {
									reconcile: () => Effect.succeed({ kind: "absent" }),
									send: () =>
										Effect.succeed({
											kind: "unknown",
											connectedNoDelivery: true,
											reason: "no_delivery",
										}),
								});
							}
							failSixthTerminalOnce = true;
							const sixthFailExit = yield* Effect.exit(
								outbox.dispatchOnce("win_1", {
									reconcile: () => Effect.succeed({ kind: "absent" }),
									send: () =>
										Effect.succeed({
											kind: "unknown",
											connectedNoDelivery: true,
											reason: "no_delivery",
										}),
								}),
							);
							expect(Option.getOrUndefined(Exit.findErrorOption(sixthFailExit))).toBeInstanceOf(
								PersistenceError,
							);
							expect((yield* base.getDraft(scope, "thr:thr_p16_6th"))?.text).toBe("Existing");
							expect((yield* base.getOutbox(scope, "req_p16_6th"))?.status).toBe("uncertain");
							expect((yield* base.getOutbox(scope, "req_p16_6th"))?.noDeliveryCount).toBe(5);

							const sixthOk = yield* outbox.dispatchOnce("win_1", {
								reconcile: () => Effect.succeed({ kind: "absent" }),
								send: () =>
									Effect.succeed({
										kind: "unknown",
										connectedNoDelivery: true,
										reason: "no_delivery",
									}),
							});
							expect(sixthOk.restoredDrafts).toBe(1);
							expect((yield* base.getOutbox(scope, "req_p16_6th"))?.status).toBe("failed");
							expect((yield* base.getDraft(scope, "thr:thr_p16_6th"))?.text).toBe(
								"Existing\n\nRestoredPayload",
							);
						}),
					),
				);
			}
		});

		it("Plan 029: restores strict { content: [{ type: 'text', text }] } drafts into empty and non-empty composer drafts on terminal failed", async () => {
			for (const backend of ["sqlite", "volatile", "indexeddb"] as const) {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();
							const scope = { accountId: `acct_029_${backend}`, principalId: "p_1" };
							const outbox = yield* createDurableOutbox(scope, persistence);

							yield* outbox.enqueue({
								requestId: "req_029_empty",
								hostId: "host_1",
								threadId: "thr_029_empty",
								operationKind: "thread.message",
								targetKey: "thr:thr_029_empty",
								payload: {
									thread: "thr_029_empty",
									content: [{ type: "text", text: "Don't lose me" }],
									attachments: [],
									whenBusy: "steer",
								},
							});

							yield* persistence.putDraft(
								{
									accountId: scope.accountId,
									principalId: scope.principalId,
									threadKey: "thr:thr_029_existing",
									text: "Existing",
									revision: 1,
									departureGeneration: 0,
									attachmentsJson: "[]",
									reviewCommentsJson: "[]",
									conflictSignature: computeDraftConflictSignature({
										revision: 1,
										text: "Existing",
										attachments: [],
									}),
									updatedAt: 100,
								},
								0,
							);
							yield* outbox.enqueue({
								requestId: "req_029_existing",
								hostId: "host_1",
								threadId: "thr_029_existing",
								operationKind: "thread.message",
								targetKey: "thr:thr_029_existing",
								payload: {
									thread: "thr_029_existing",
									content: [{ type: "text", text: "Don't lose me" }],
									attachments: [],
									whenBusy: "steer",
								},
							});

							for (let i = 0; i < 5; i++) {
								yield* outbox.dispatchOnce("win_1", {
									reconcile: () => Effect.succeed({ kind: "absent" }),
									send: () =>
										Effect.succeed({
											kind: "unknown",
											connectedNoDelivery: true,
											reason: "no_delivery",
										}),
								});
							}

							const sixth = yield* outbox.dispatchOnce("win_1", {
								reconcile: () => Effect.succeed({ kind: "absent" }),
								send: () =>
									Effect.succeed({
										kind: "unknown",
										connectedNoDelivery: true,
										reason: "no_delivery",
									}),
							});

							expect(sixth.restoredDrafts).toBe(2);
							expect((yield* persistence.getOutbox(scope, "req_029_empty"))?.status).toBe("failed");
							expect((yield* persistence.getDraft(scope, "thr:thr_029_empty"))?.text).toBe(
								"Don't lose me",
							);
							expect((yield* persistence.getOutbox(scope, "req_029_existing"))?.status).toBe(
								"failed",
							);
							expect((yield* persistence.getDraft(scope, "thr:thr_029_existing"))?.text).toBe(
								"Existing\n\nDon't lose me",
							);
						}),
					),
				);
			}
		});

		it("P1-7: separates persisted base revision from local edits so multi-edit flushes succeed while stale windows always fail CAS", async () => {
			for (const backend of ["sqlite", "volatile", "indexeddb"] as const) {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();
							const scope = { accountId: `acct_p17_${backend}`, principalId: "p_1" };
							const outbox = yield* createDurableOutbox(scope, persistence);

							const win1 = yield* createComposerService({
								scope,
								threadKey: "thr:p17_multi",
								persistence,
								outbox,
							});
							yield* win1.setText("first");
							expect(yield* win1.flushDraft()).toBe(true);
							expect((yield* persistence.getDraft(scope, "thr:p17_multi"))?.revision).toBe(1);

							yield* win1.setText("second");
							yield* win1.setText("third");
							expect(yield* win1.flushDraft()).toBe(true);
							const afterTwoEdits = yield* persistence.getDraft(scope, "thr:p17_multi");
							expect(afterTwoEdits?.revision).toBe(2);
							expect(afterTwoEdits?.text).toBe("third");

							yield* win1.setText("fourth");
							yield* win1.setText("fifth");
							yield* win1.submit({
								requestId: "req_p17_submit",
								hostId: "host_1",
								threadId: "p17_multi",
							});
							expect(yield* persistence.getDraft(scope, "thr:p17_multi")).toBeNull();

							const w1 = yield* createComposerService({
								scope,
								threadKey: "thr:p17_stale",
								persistence,
								outbox,
							});
							yield* w1.setText("base");
							expect(yield* w1.flushDraft()).toBe(true);

							const w2 = yield* createComposerService({
								scope,
								threadKey: "thr:p17_stale",
								persistence,
								outbox,
							});
							yield* w1.setText("win1_edit");
							expect(yield* w1.flushDraft()).toBe(true);
							expect((yield* persistence.getDraft(scope, "thr:p17_stale"))?.revision).toBe(2);

							yield* w2.setText("win2_edit_1");
							yield* w2.setText("win2_edit_2");
							expect(yield* w2.flushDraft()).toBe(false);
							const staleSubmitExit = yield* Effect.exit(
								w2.submit({
									requestId: "req_p17_stale",
									hostId: "host_1",
									threadId: "p17_stale",
								}),
							);
							expect(Option.getOrUndefined(Exit.findErrorOption(staleSubmitExit))?.message).toBe(
								DRAFT_CONFLICT_MESSAGE,
							);
							const preserved = yield* persistence.getDraft(scope, "thr:p17_stale");
							expect(preserved?.text).toBe("win1_edit");
							expect(preserved?.revision).toBe(2);

							const directStaleCas = yield* persistence.putDraft(
								{
									accountId: scope.accountId,
									principalId: scope.principalId,
									threadKey: "thr:p17_stale",
									text: "overwrite_attempt",
									revision: 3,
									departureGeneration: 0,
									attachmentsJson: "[]",
									reviewCommentsJson: "[]",
									conflictSignature: computeDraftConflictSignature({
										revision: 3,
										text: "overwrite_attempt",
										attachments: [],
									}),
									updatedAt: 500,
								},
								1,
							);
							expect(directStaleCas).toBe(false);
							expect((yield* persistence.getDraft(scope, "thr:p17_stale"))?.text).toBe("win1_edit");
						}),
					),
				);
			}
		});

		it("P1-8: supports releaseLease and monotonic reacquire on legacy SQLite v1 databases with leases.owner_id NOT NULL", async () => {
			const legacyPath = join(tmpdir(), `hudson-legacy-leases-${crypto.randomUUID()}.sqlite`);
			const seed = new Database(legacyPath, { create: true });
			seed.run("PRAGMA user_version = 1;");
			seed.run(
				`CREATE TABLE leases (
					lock_name TEXT PRIMARY KEY,
					owner_id TEXT NOT NULL,
					election_generation INTEGER NOT NULL,
					expires_at INTEGER NOT NULL
				) STRICT;`,
			);
			seed.close(false);

			try {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence = yield* createSqliteClientPersistence(legacyPath);
							const l1 = yield* persistence.acquireLease("hudson:legacy", "owner_a", 10_000);
							expect(l1?.electionGeneration).toBe(1);
							if (!l1) throw new Error("expected legacy lease 1");
							yield* persistence.releaseLease(l1);
							expect(
								yield* persistence.verifyLease({
									lockName: l1.lockName,
									ownerId: l1.ownerId,
									electionGeneration: l1.electionGeneration,
								}),
							).toBe(false);
							expect(
								yield* persistence.verifyLease({
									lockName: l1.lockName,
									ownerId: "",
									electionGeneration: l1.electionGeneration,
								}),
							).toBe(false);

							const l2 = yield* persistence.acquireLease("hudson:legacy", "owner_b", 10_000);
							expect(l2?.electionGeneration).toBe(2);
							if (!l2) throw new Error("expected legacy lease 2");
							expect(
								yield* persistence.verifyLease({
									lockName: l2.lockName,
									ownerId: l2.ownerId,
									electionGeneration: l2.electionGeneration,
								}),
							).toBe(true);
							yield* persistence.releaseLease(l2);
						}),
					),
				);
			} finally {
				for (const suffix of ["", "-wal", "-shm"]) {
					try {
						unlinkSync(`${legacyPath}${suffix}`);
					} catch {}
				}
			}
		});

		it("P1-9: isolates withTransaction rollback from concurrent unrelated account writes while permitting nested re-entrant calls", async () => {
			for (const backend of ["sqlite", "volatile", "indexeddb"] as const) {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const persistence =
								backend === "sqlite"
									? yield* createSqliteClientPersistence(":memory:")
									: backend === "indexeddb"
										? yield* createIndexedDbClientPersistence({
												indexedDB: createFakeIndexedDbFactory(),
											})
										: yield* createVolatileClientPersistence();
							const scopeA = { accountId: `acct_tx_a_${backend}`, principalId: "p_1" };
							const scopeB = { accountId: `acct_tx_b_${backend}`, principalId: "p_1" };
							const txEntered = yield* Deferred.make<void>();
							const txGate = yield* Deferred.make<void>();
							let concurrentWriteDone = false;

							const txFiber = yield* Effect.forkScoped(
								persistence.withTransaction(
									Effect.gen(function* () {
										yield* persistence.putPrefsRaw(
											scopeA,
											JSON.stringify({ theme: "rolled_back" }),
										);
										yield* Deferred.succeed(txEntered, undefined);
										yield* Deferred.await(txGate);
										return yield* Effect.fail(
											new PersistenceError({
												code: "io_failed",
												message: "tx rollback trigger",
												store: "prefs",
											}),
										);
									}),
								),
							);

							yield* Deferred.await(txEntered);
							const otherFiber = yield* Effect.forkScoped(
								persistence.putPrefsRaw(scopeB, JSON.stringify({ theme: "preserved" })).pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											concurrentWriteDone = true;
										}),
									),
								),
							);
							yield* Effect.yieldNow;
							yield* Effect.yieldNow;
							expect(concurrentWriteDone).toBe(false);

							yield* Deferred.succeed(txGate, undefined);
							const txExit = yield* Fiber.await(txFiber);
							expect(Option.getOrUndefined(Exit.findErrorOption(txExit))).toBeInstanceOf(
								PersistenceError,
							);
							yield* Fiber.join(otherFiber);
							expect(concurrentWriteDone).toBe(true);
							expect(yield* persistence.getPrefsRaw(scopeA)).toBeNull();
							expect(yield* persistence.getPrefsRaw(scopeB)).toBe(
								JSON.stringify({ theme: "preserved" }),
							);

							yield* persistence.withTransaction(
								Effect.gen(function* () {
									yield* persistence.putPrefsRaw(scopeA, JSON.stringify({ outer: true }));
									const innerExit = yield* Effect.exit(
										persistence.withTransaction(
											Effect.gen(function* () {
												yield* persistence.putPrefsRaw(scopeA, JSON.stringify({ inner: true }));
												return yield* Effect.fail(
													new PersistenceError({
														code: "io_failed",
														message: "inner savepoint rollback",
														store: "prefs",
													}),
												);
											}),
										),
									);
									expect(Exit.isFailure(innerExit)).toBe(true);
								}),
							);
							expect(yield* persistence.getPrefsRaw(scopeA)).toBe(JSON.stringify({ outer: true }));
						}),
					),
				);
			}
		});
	});

	describe("8. IndexedDB persistence (hudson-user v4, v3->v4 migration, reopen durability & blocked upgrade)", () => {
		it("persists outbox rows, UI receipts, drafts, prefs, attention, witnesses, queue actions, and monotonic sequences across full close and reopen", async () => {
			const idbFactory = createFakeIndexedDbFactory();
			const scopeA = { accountId: "account-A", principalId: "principal-A" };

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const p1 = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
						expect(p1.mode).toBe("indexeddb");

						const putDraftOk = yield* p1.putDraft({
							accountId: scopeA.accountId,
							principalId: scopeA.principalId,
							threadKey: "thr:reopen_1",
							text: "Unsent draft survives reload",
							revision: 1,
							departureGeneration: 2,
							attachmentsJson: '[{"id":"att_1"}]',
							reviewCommentsJson: "[]",
							conflictSignature: computeDraftConflictSignature({
								revision: 1,
								text: "Unsent draft survives reload",
								attachments: ["att_1"],
							}),
							updatedAt: 5_000,
						});
						expect(putDraftOk).toBe(true);

						const row1 = yield* p1.putOutbox(
							{
								accountId: scopeA.accountId,
								principalId: scopeA.principalId,
								requestId: "req_reopen_1",
								hostId: "host_1",
								threadKey: "thr:reopen_1",
								threadId: "reopen_1",
								localId: null,
								lane: "thread",
								operationKind: "thread.message",
								payloadJson: JSON.stringify({ text: "hello across reload" }),
								status: "queued",
								revision: 1,
								createdAt: 5_001,
								updatedAt: 5_001,
								noDeliveryCount: 0,
								errorMessage: null,
								receiptJson: null,
								createdThreadId: null,
								mailboxEligible: true,
							},
							undefined,
							{
								accountId: scopeA.accountId,
								principalId: scopeA.principalId,
								operationKind: "thread.message",
								targetKey: "thr:reopen_1",
								requestId: "req_reopen_1",
								status: "queued",
								revision: 1,
								createdId: null,
								detailJson: JSON.stringify({ source: "composer" }),
							},
						);
						expect(row1.seq).toBe(1);

						yield* p1.putPrefsRaw(scopeA, JSON.stringify({ theme: "dark", density: "compact" }));
						yield* p1.recordWitness(scopeA, "drafts:thr:reopen_1:2", "sha256_witness_1");
						yield* p1.putAttention({
							accountId: scopeA.accountId,
							principalId: scopeA.principalId,
							itemId: "att_reopen",
							until: 99_000,
							updatedAt: 5_002,
							cleared: false,
							synced: false,
							pendingRequestId: "req_att_1",
						});
						yield* p1.putQueueAction({
							accountId: scopeA.accountId,
							principalId: scopeA.principalId,
							actionId: "qa_reopen_1",
							hostId: "host_1",
							threadKey: "thr:reopen_1",
							submissionId: "sub_1",
							kind: "edit",
							phase: "pending",
							payloadJson: JSON.stringify({ text: "edited" }),
							updatedAt: 5_003,
						});
						const lease1 = yield* p1.acquireLease("hudson:reopen", "tab_1", 10_000);
						expect(lease1?.electionGeneration).toBe(1);
						if (!lease1) throw new Error("expected lease1");
						yield* p1.releaseLease(lease1);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const p2 = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
						const persistedOutbox = yield* p2.getOutbox(scopeA, "req_reopen_1");
						expect(persistedOutbox?.seq).toBe(1);
						expect(persistedOutbox?.payloadJson).toBe(
							JSON.stringify({ text: "hello across reload" }),
						);

						const persistedReceipt = yield* p2.getUiReceipt(
							scopeA,
							"thread.message",
							"thr:reopen_1",
							"req_reopen_1",
						);
						expect(persistedReceipt?.status).toBe("queued");
						expect(persistedReceipt?.detailJson).toBe(JSON.stringify({ source: "composer" }));

						const persistedDraft = yield* p2.getDraft(scopeA, "thr:reopen_1");
						expect(persistedDraft?.text).toBe("Unsent draft survives reload");
						expect(persistedDraft?.revision).toBe(1);

						expect(yield* p2.getPrefsRaw(scopeA)).toBe(
							JSON.stringify({ theme: "dark", density: "compact" }),
						);
						expect(yield* p2.getWitness(scopeA, "drafts:thr:reopen_1:2")).toBe("sha256_witness_1");
						expect((yield* p2.listAttention(scopeA)).map((a) => a.itemId)).toEqual(["att_reopen"]);
						expect(
							(yield* p2.listQueueActions(scopeA, "thr:reopen_1")).map((q) => q.actionId),
						).toEqual(["qa_reopen_1"]);

						const row2 = yield* p2.putOutbox({
							accountId: scopeA.accountId,
							principalId: scopeA.principalId,
							requestId: "req_reopen_2",
							hostId: "host_1",
							threadKey: "thr:reopen_1",
							threadId: "reopen_1",
							localId: null,
							lane: "thread",
							operationKind: "thread.message",
							payloadJson: JSON.stringify({ text: "second after reopen" }),
							status: "queued",
							revision: 1,
							createdAt: 6_000,
							updatedAt: 6_000,
							noDeliveryCount: 0,
							errorMessage: null,
							receiptJson: null,
							createdThreadId: null,
							mailboxEligible: true,
						});
						expect(row2.seq).toBe(2);
						expect((yield* p2.listOutbox(scopeA)).map((r) => r.requestId)).toEqual([
							"req_reopen_1",
							"req_reopen_2",
						]);

						const lease2 = yield* p2.acquireLease("hudson:reopen", "tab_2", 10_000);
						expect(lease2?.electionGeneration).toBe(2);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("upgrades legacy v3 hudson-user DB to v4, backfills threadKey and insertOrder without losing rows, and preserves exact (opSeq, insertOrder) ordering", async () => {
			for (const legacyKeyPath of ["requestId", "key"] as const) {
				const idbFactory = createFakeIndexedDbFactory();
				const scope = { accountId: "acct_v3", principalId: "p_v3" };

				await new Promise<void>((resolveSeed, rejectSeed) => {
					const openReq = idbFactory.open(HUDSON_USER_IDB_NAME, 3);
					openReq.onupgradeneeded = () => {
						const db = openReq.result;
						const outbox = db.createObjectStore("outbox", { keyPath: legacyKeyPath });
						outbox.createIndex("createdAt", "createdAt", { unique: false });
						const rows = [
							{
								...(legacyKeyPath === "key" ? { key: "legacy_row_1" } : {}),
								accountId: scope.accountId,
								principalId: scope.principalId,
								requestId: "req_v3_later_seq",
								opSeq: 10,
								hostId: "host_1",
								threadId: null,
								localId: "loc_create_9",
								operationKind: "thread.create",
								payloadJson: JSON.stringify({ text: "create thread" }),
								status: "uncertain",
								revision: 2,
								createdAt: 100,
								updatedAt: 101,
							},
							{
								...(legacyKeyPath === "key" ? { key: "legacy_row_2" } : {}),
								accountId: scope.accountId,
								principalId: scope.principalId,
								requestId: "req_v3_tie_first",
								opSeq: 5,
								hostId: "host_1",
								threadId: "thr_existing_5",
								localId: null,
								operationKind: "thread.message",
								payloadJson: JSON.stringify({ text: "tie 1" }),
								status: "queued",
								revision: 1,
								createdAt: 102,
								updatedAt: 102,
							},
							{
								...(legacyKeyPath === "key" ? { key: "legacy_row_3" } : {}),
								accountId: scope.accountId,
								principalId: scope.principalId,
								requestId: "req_v3_tie_second",
								opSeq: 5,
								hostId: "host_1",
								threadId: null,
								localId: null,
								operationKind: "mutation",
								payloadJson: JSON.stringify({ text: "tie 2" }),
								status: "queued",
								revision: 1,
								createdAt: 103,
								updatedAt: 103,
							},
						];
						for (const row of rows) {
							outbox.put(row);
						}
					};
					openReq.onsuccess = () => {
						openReq.result.close();
						resolveSeed();
					};
					openReq.onerror = () => {
						rejectSeed(openReq.error ?? new Error("seed v3 failed"));
					};
				});

				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const upgraded = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
							const listed = yield* upgraded.listOutbox(scope);
							expect(listed.map((r) => r.requestId)).toEqual([
								"req_v3_tie_first",
								"req_v3_tie_second",
								"req_v3_later_seq",
							]);
							expect(listed[0]?.threadKey).toBe("thr_existing_5");
							expect(listed[1]?.threadKey).toBe("synthetic:req_v3_tie_second");
							expect(listed[2]?.threadKey).toBe("local:loc_create_9");
							expect(listed[2]?.status).toBe("uncertain");

							const appended = yield* upgraded.putOutbox({
								accountId: scope.accountId,
								principalId: scope.principalId,
								requestId: "req_v4_after_upgrade",
								hostId: "host_1",
								threadKey: "thr:new_v4",
								threadId: "new_v4",
								localId: null,
								lane: "thread",
								operationKind: "thread.message",
								payloadJson: JSON.stringify({ text: "post-upgrade" }),
								status: "queued",
								revision: 1,
								createdAt: 200,
								updatedAt: 200,
								noDeliveryCount: 0,
								errorMessage: null,
								receiptJson: null,
								createdThreadId: null,
								mailboxEligible: true,
							});
							expect(appended.seq).toBe(11);
						}),
					),
				);

				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const reopened = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
							const listedAfterReopen = yield* reopened.listOutbox(scope);
							expect(listedAfterReopen.map((r) => r.requestId)).toEqual([
								"req_v3_tie_first",
								"req_v3_tie_second",
								"req_v3_later_seq",
								"req_v4_after_upgrade",
							]);
						}),
					),
				);
			}
		});

		it("enforces multi-account isolation, transaction rollback on error, resumable wipe marker across close/reopen, blocked upgrade & unsupported_version errors, and Layer wiring", async () => {
			const idbFactory = createFakeIndexedDbFactory();
			const accountA = { accountId: "account-A", principalId: "p-A" };
			const accountB = { accountId: "account-B", principalId: "p-B" };

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const p1 = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
						yield* p1.putOutbox({
							accountId: accountA.accountId,
							principalId: accountA.principalId,
							requestId: "req_iso",
							hostId: "host_1",
							threadKey: "thr:iso",
							threadId: "iso",
							localId: null,
							lane: "thread",
							operationKind: "thread.message",
							payloadJson: JSON.stringify({ owner: "A" }),
							status: "queued",
							revision: 1,
							createdAt: 10,
							updatedAt: 10,
							noDeliveryCount: 0,
							errorMessage: null,
							receiptJson: null,
							createdThreadId: null,
							mailboxEligible: true,
						});
						yield* p1.putOutbox({
							accountId: accountB.accountId,
							principalId: accountB.principalId,
							requestId: "req_iso",
							hostId: "host_1",
							threadKey: "thr:iso",
							threadId: "iso",
							localId: null,
							lane: "thread",
							operationKind: "thread.message",
							payloadJson: JSON.stringify({ owner: "B" }),
							status: "queued",
							revision: 1,
							createdAt: 11,
							updatedAt: 11,
							noDeliveryCount: 0,
							errorMessage: null,
							receiptJson: null,
							createdThreadId: null,
							mailboxEligible: true,
						});
						yield* p1.putPrefsRaw(accountB, JSON.stringify({ account: "B" }));

						const rollbackExit = yield* Effect.exit(
							p1.withTransaction(
								Effect.gen(function* () {
									yield* p1.putPrefsRaw(accountA, JSON.stringify({ rolledBack: true }));
									yield* p1.putDraft({
										accountId: accountA.accountId,
										principalId: accountA.principalId,
										threadKey: "thr:rb",
										text: "should roll back",
										revision: 1,
										departureGeneration: 0,
										attachmentsJson: "[]",
										reviewCommentsJson: "[]",
										conflictSignature: "sig_rb",
										updatedAt: 12,
									});
									return yield* Effect.fail(
										new PersistenceError({
											code: "io_failed",
											message: "forced rollback",
											store: "drafts",
										}),
									);
								}),
							),
						);
						expect(Exit.isFailure(rollbackExit)).toBe(true);
						expect(yield* p1.getPrefsRaw(accountA)).toBeNull();
						expect(yield* p1.getDraft(accountA, "thr:rb")).toBeNull();

						const wipeStarted = yield* p1.beginDeviceErase(accountA, "owner_erased");
						expect(wipeStarted.completedAt).toBeNull();
						expect(yield* p1.isErased(accountA)).toBe(true);
						expect(yield* p1.isErased(accountB)).toBe(false);

						const blockedWriteExit = yield* Effect.exit(p1.putPrefsRaw(accountA, "{}"));
						const blockedErr = Option.getOrUndefined(Exit.findErrorOption(blockedWriteExit));
						expect(blockedErr).toBeInstanceOf(PersistenceError);
						expect((blockedErr as PersistenceError).code).toBe("erased");
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const p2 = yield* createIndexedDbClientPersistence({ indexedDB: idbFactory });
						expect(yield* p2.getPrefsRaw(accountA)).toBeNull();
						expect(yield* p2.getDraft(accountA, "thr:rb")).toBeNull();

						const pending = yield* p2.getPendingWipe(accountA);
						expect(pending).not.toBeNull();
						expect(pending?.reason).toBe("owner_erased");
						expect(pending?.completedAt).toBeNull();
						expect(yield* p2.isErased(accountA)).toBe(true);

						expect(yield* p2.finishDeviceErase(accountA)).toBe(true);
						const finished = yield* p2.getPendingWipe(accountA);
						expect(finished?.completedAt).not.toBeNull();
						expect((yield* p2.listOutbox(accountA)).length).toBe(0);
						expect((yield* p2.listOutbox(accountB)).length).toBe(1);
						expect(yield* p2.getPrefsRaw(accountB)).toBe(JSON.stringify({ account: "B" }));
					}),
				),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const svc = yield* ClientPersistence;
					expect(svc.mode).toBe("indexeddb");
					expect((yield* svc.listOutbox(accountB)).length).toBe(1);
					expect(yield* svc.isErased(accountA)).toBe(true);
				}).pipe(Effect.provide(IndexedDbClientPersistenceLayer({ indexedDB: idbFactory }))),
			);

			const blockedFactory = createFakeIndexedDbFactory();
			const blockingConn = await new Promise<IDBDatabase>((resolveConn, rejectConn) => {
				const req = blockedFactory.open(HUDSON_USER_IDB_NAME, 3);
				req.onupgradeneeded = () => {
					req.result.createObjectStore("outbox", { keyPath: "requestId" });
				};
				req.onsuccess = () => {
					req.result.onversionchange = null;
					resolveConn(req.result);
				};
				req.onerror = () => rejectConn(req.error ?? new Error("open v3 failed"));
			});
			const blockedExit = await Effect.runPromise(
				Effect.scoped(Effect.exit(createIndexedDbClientPersistence({ indexedDB: blockedFactory }))),
			);
			const blockedUpgradeErr = Option.getOrUndefined(Exit.findErrorOption(blockedExit));
			expect(blockedUpgradeErr).toBeInstanceOf(PersistenceError);
			expect((blockedUpgradeErr as PersistenceError).code).toBe("busy");
			blockingConn.close();

			const futureFactory = createFakeIndexedDbFactory();
			await new Promise<void>((resolveSeed, rejectSeed) => {
				const req = futureFactory.open(HUDSON_USER_IDB_NAME, 99);
				req.onsuccess = () => {
					req.result.close();
					resolveSeed();
				};
				req.onerror = () => rejectSeed(req.error ?? new Error("open v99 failed"));
			});
			const futureExit = await Effect.runPromise(
				Effect.scoped(Effect.exit(createIndexedDbClientPersistence({ indexedDB: futureFactory }))),
			);
			const futureErr = Option.getOrUndefined(Exit.findErrorOption(futureExit));
			expect(futureErr).toBeInstanceOf(PersistenceError);
			expect((futureErr as PersistenceError).code).toBe("unsupported_version");

			const metaFutureFactory = createFakeIndexedDbFactory();
			await new Promise<void>((resolveSeed, rejectSeed) => {
				const req = metaFutureFactory.open(HUDSON_USER_IDB_NAME, HUDSON_USER_IDB_VERSION);
				req.onupgradeneeded = () => {
					const meta = req.result.createObjectStore("meta", { keyPath: "key" });
					meta.put({ key: "min_reader_version", value: 999 });
				};
				req.onsuccess = () => {
					req.result.close();
					resolveSeed();
				};
				req.onerror = () => rejectSeed(req.error ?? new Error("open meta v4 failed"));
			});
			const metaExit = await Effect.runPromise(
				Effect.scoped(
					Effect.exit(createIndexedDbClientPersistence({ indexedDB: metaFutureFactory })),
				),
			);
			const metaErr = Option.getOrUndefined(Exit.findErrorOption(metaExit));
			expect(metaErr).toBeInstanceOf(PersistenceError);
			expect((metaErr as PersistenceError).code).toBe("unsupported_version");
		});
	});

	describe("9. Bounded SspSession.mutate timeouts and AbortSignal handling", () => {
		it("bounds reconnect loops with timeoutMs and signal while preserving BP05-2.1 zero wire cancellation", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const session = yield* makeSspSession({
							hostId: "host_mutate_timeout",
							candidates: Effect.succeed([
								{
									carrier: "unix",
									address: "/tmp/nonexistent.sock",
									hostId: "host_mutate_timeout",
								},
							]),
							dial: () =>
								Effect.fail(
									new TransportError({
										code: "dial_failed",
										message: "No daemon listening",
										retryable: true,
										hostId: "host_mutate_timeout",
									}),
								),
						});

						const timedExit = yield* Effect.exit(
							session.mutate("thread.fork", { threadId: "thr_1" }, "req_timeout_1", {
								timeoutMs: 40,
							}),
						);
						const timedErr = Option.getOrUndefined(Exit.findErrorOption(timedExit));
						expect(timedErr).toBeInstanceOf(TransportError);
						expect((timedErr as TransportError).code).toBe("mutate_timeout");
						expect((timedErr as TransportError).retryable).toBe(true);

						const ac = new AbortController();
						const fiber = yield* Effect.forkScoped(
							Effect.exit(
								session.mutate("thread.fork", { threadId: "thr_1" }, "req_abort_1", {
									signal: ac.signal,
									timeoutMs: 5_000,
								}),
							),
						);
						yield* Effect.sleep(Duration.millis(20));
						ac.abort();
						const abortExit = yield* Fiber.join(fiber);
						const abortErr = Option.getOrUndefined(Exit.findErrorOption(abortExit));
						expect(abortErr).toBeInstanceOf(TransportError);
						expect((abortErr as TransportError).code).toBe("aborted");
						expect((abortErr as TransportError).retryable).toBe(true);

						const preAborted = new AbortController();
						preAborted.abort();
						const preAbortExit = yield* Effect.exit(
							session.mutate("thread.fork", { threadId: "thr_1" }, "req_abort_2", {
								signal: preAborted.signal,
							}),
						);
						const preAbortErr = Option.getOrUndefined(Exit.findErrorOption(preAbortExit));
						expect(preAbortErr).toBeInstanceOf(TransportError);
						expect((preAbortErr as TransportError).code).toBe("aborted");
					}),
				),
			);
		});
	});

	describe("8. Revocation is event driven", () => {
		it("closes every host and hub link the moment the account is revoked, with no clock advance and no idle timer wakeups", async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
					fc.boolean(),
					fc.integer({ min: 1, max: 64 }),
					async (hostsConnected, hubConnected, idleTurns) => {
						let sleeps = 0;
						const frozenMs = 1_700_000_000_000;
						const countingClock: Clock.Clock = {
							currentTimeMillisUnsafe: () => frozenMs,
							currentTimeMillis: Effect.sync(() => frozenMs),
							currentTimeNanosUnsafe: () => BigInt(frozenMs) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(frozenMs) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => BigInt(frozenMs) * 1_000_000n,
							monotonicTimeNanos: Effect.sync(() => BigInt(frozenMs) * 1_000_000n),
							sleep: () =>
								Effect.sync(() => {
									sleeps += 1;
								}),
						};
						const liveClock = Effect.runSync(Effect.service(Clock.Clock));
						await Effect.runPromise(
							Effect.scoped(
								Effect.gen(function* () {
									const registry = yield* createHostLinkRegistry("acct_revoke_prop").pipe(
										Effect.provideService(Clock.Clock, liveClock),
									);
									const closed: string[] = [];
									const links = [];
									for (const [index, connected] of hostsConnected.entries()) {
										const hostId = `host_${index}`;
										const link = yield* registry.getOrCreate(hostId, (candidate) =>
											Effect.succeed({
												id: `port_${hostId}`,
												carrier: candidate.carrier,
												address: candidate.address,
												hostId,
												close: () =>
													Effect.sync(() => {
														closed.push(`port_${hostId}`);
													}),
											} satisfies OpenCarrierPort),
										);
										if (connected) {
											yield* link
												.connect([{ carrier: "lan", address: `10.0.0.${index + 1}:9000`, hostId }])
												.pipe(Effect.provideService(Clock.Clock, liveClock));
										}
										links.push({ link, connected });
									}
									const hub = yield* createHubConnection("acct_revoke_prop", registry.accountLatch);
									if (hubConnected) {
										yield* hub
											.connect(
												{
													sendBinary: () => Effect.void,
													handshakeHello: () =>
														Effect.succeed({
															accountId: "acct_revoke_prop",
															nonce: "n1",
															features: [],
														}),
													authenticate: () => Effect.succeed({ ready: true, features: [] }),
													close: () =>
														Effect.sync(() => {
															closed.push("port_hub");
														}),
												},
												(nonce) => Effect.succeed(`sig:${nonce}`),
											)
											.pipe(Effect.provideService(Clock.Clock, liveClock));
									}
									const armedBeforeIdle = sleeps;
									for (let turn = 0; turn < idleTurns; turn++) yield* Effect.yieldNow;
									expect(sleeps).toBe(armedBeforeIdle);

									yield* registry.accountLatch.revoke();
									for (let turn = 0; turn < 4; turn++) yield* Effect.yieldNow;

									for (const { link, connected } of links) {
										expect(yield* SubscriptionRef.get(link.status)).toEqual({
											state: "revoked",
											accountId: "acct_revoke_prop",
										});
										expect(yield* link.currentPort()).toBeNull();
										if (connected) expect(closed).toContain(`port_${link.hostId}`);
									}
									expect(yield* SubscriptionRef.get(hub.state)).toBe("signed-out");
									if (hubConnected) expect(closed).toContain("port_hub");
									expect(sleeps).toBe(armedBeforeIdle);
								}),
							).pipe(Effect.provideService(Clock.Clock, countingClock)),
						);
					},
				),
				{ numRuns: 60 },
			);
		});
	});
});
