export function createMemoryIndexedDb() {
	interface TestIdbIndexDef {
		readonly name: string;
		readonly keyPath: string | readonly string[];
	}
	interface TestIdbStoreData {
		readonly name: string;
		readonly keyPath: string | readonly string[] | null;
		readonly records: Map<string, { readonly rawKey: IDBValidKey; readonly value: unknown }>;
		readonly indexes: Map<string, TestIdbIndexDef>;
	}
	interface TestIdbDatabaseData {
		readonly name: string;
		version: number;
		readonly stores: Map<string, TestIdbStoreData>;
		readonly openConnections: Set<{ closed: boolean; close: () => void }>;
	}

	const encodeKey = (key: IDBValidKey): string =>
		Array.isArray(key)
			? `a:[${key.map((k) => encodeKey(k)).join(",")}]`
			: `${typeof key}:${String(key)}`;

	const extractKey = (
		value: unknown,
		keyPath: string | readonly string[],
	): IDBValidKey | undefined => {
		if (typeof value !== "object" || value === null) return undefined;
		const rec = value as Readonly<Record<string, unknown>>;
		if (typeof keyPath === "string") {
			const v = rec[keyPath];
			return typeof v === "string" || typeof v === "number" ? v : undefined;
		}
		const parts: IDBValidKey[] = [];
		for (const seg of keyPath) {
			const v = rec[seg];
			if (typeof v !== "string" && typeof v !== "number") return undefined;
			parts.push(v);
		}
		return parts;
	};

	const makeDomStringList = (names: () => readonly string[]): DOMStringList =>
		({
			get length() {
				return names().length;
			},
			item: (index: number) => names()[index] ?? null,
			contains: (value: string) => names().includes(value),
			[Symbol.iterator]: function* () {
				for (const name of names()) yield name;
			},
		}) as unknown as DOMStringList;

	const openedDbNames: string[] = [];
	const dbs = new Map<string, TestIdbDatabaseData>();

	const makeReq = <T>() => {
		let result: T | undefined;
		let error: DOMException | null = null;
		let onsuccess: ((ev: Event) => void) | null = null;
		let onerror: ((ev: Event) => void) | null = null;
		const req = {
			get result() {
				return result as T;
			},
			get error() {
				return error;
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
		} as unknown as IDBRequest<T>;
		return {
			req,
			resolve: (value: T) => {
				result = value;
				onsuccess?.(new Event("success"));
			},
			reject: (err: DOMException) => {
				error = err;
				onerror?.(new Event("error"));
			},
		};
	};

	const makeTx = (
		dbData: TestIdbDatabaseData,
		storeNames: readonly string[],
		mode: IDBTransactionMode,
		onDone?: () => void,
	) => {
		let pending = 0;
		let completed = false;
		let aborted = false;
		let idleScheduled = false;
		let oncomplete: ((ev: Event) => void) | null = null;
		let onerror: ((ev: Event) => void) | null = null;
		let onabort: ((ev: Event) => void) | null = null;

		const maybeComplete = () => {
			if (completed || aborted || pending > 0 || idleScheduled) return;
			idleScheduled = true;
			queueMicrotask(() => {
				idleScheduled = false;
				if (completed || aborted || pending > 0) return;
				completed = true;
				oncomplete?.(new Event("complete"));
				onDone?.();
			});
		};

		const schedule = (fn: () => void) => {
			pending += 1;
			queueMicrotask(() => {
				pending -= 1;
				if (completed || aborted) return;
				fn();
				maybeComplete();
			});
		};

		const makeStoreProxy = (storeName: string): IDBObjectStore => {
			if (mode !== "versionchange" && !storeNames.includes(storeName)) {
				throw new DOMException(`Store ${storeName} not in tx`, "NotFoundError");
			}
			const getStore = () => {
				const s = dbData.stores.get(storeName);
				if (!s) throw new DOMException(`Missing store ${storeName}`, "NotFoundError");
				return s;
			};
			const proxy = {
				get name() {
					return storeName;
				},
				get indexNames() {
					return makeDomStringList(() => Array.from(getStore().indexes.keys()));
				},
				createIndex: (indexName: string, keyPath: string | readonly string[]) => {
					getStore().indexes.set(indexName, { name: indexName, keyPath });
					return proxy.index(indexName);
				},
				index: (indexName: string) => ({
					name: indexName,
					getAll: () => {
						const { req, resolve } = makeReq<unknown[]>();
						schedule(() => {
							resolve(Array.from(getStore().records.values(), (e) => structuredClone(e.value)));
						});
						return req;
					},
				}),
				get: (key: IDBValidKey) => {
					const { req, resolve } = makeReq<unknown>();
					schedule(() => {
						const hit = getStore().records.get(encodeKey(key));
						resolve(hit !== undefined ? structuredClone(hit.value) : undefined);
					});
					return req;
				},
				getAll: () => {
					const { req, resolve } = makeReq<unknown[]>();
					schedule(() => {
						resolve(Array.from(getStore().records.values(), (e) => structuredClone(e.value)));
					});
					return req;
				},
				put: (value: unknown, explicitKey?: IDBValidKey) => {
					const { req, resolve, reject } = makeReq<IDBValidKey>();
					schedule(() => {
						const s = getStore();
						const rawKey = s.keyPath !== null ? extractKey(value, s.keyPath) : explicitKey;
						if (rawKey === undefined) {
							reject(new DOMException("Missing key", "DataError"));
							return;
						}
						s.records.set(encodeKey(rawKey), {
							rawKey: structuredClone(rawKey),
							value: structuredClone(value),
						});
						resolve(structuredClone(rawKey));
					});
					return req;
				},
				delete: (key: IDBValidKey) => {
					const { req, resolve } = makeReq<undefined>();
					schedule(() => {
						getStore().records.delete(encodeKey(key));
						resolve(undefined);
					});
					return req;
				},
			};
			return proxy as unknown as IDBObjectStore;
		};

		const tx = {
			mode,
			error: null,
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
			abort: () => {
				if (aborted || completed) return;
				aborted = true;
				queueMicrotask(() => {
					onabort?.(new Event("abort"));
					onDone?.();
				});
			},
		} as unknown as IDBTransaction;
		return { tx, finishWhenIdle: maybeComplete };
	};

	const makeDbConn = (
		dbData: TestIdbDatabaseData,
		getUpgradeTx?: () => IDBTransaction | null,
	): IDBDatabase => {
		const conn = {
			closed: false,
			close: () => {
				conn.closed = true;
				dbData.openConnections.delete(conn);
			},
		};
		dbData.openConnections.add(conn);
		return {
			get name() {
				return dbData.name;
			},
			get version() {
				return dbData.version;
			},
			get objectStoreNames() {
				return makeDomStringList(() => Array.from(dbData.stores.keys()));
			},
			createObjectStore: (name: string, opts?: IDBObjectStoreParameters) => {
				const kp = opts?.keyPath ?? null;
				dbData.stores.set(name, {
					name,
					keyPath: typeof kp === "string" || Array.isArray(kp) ? kp : null,
					records: new Map(),
					indexes: new Map(),
				});
				const activeTx = getUpgradeTx?.() ?? null;
				return activeTx !== null
					? activeTx.objectStore(name)
					: makeTx(dbData, [name], "versionchange").tx.objectStore(name);
			},
			transaction: (names: string | Iterable<string>, mode: IDBTransactionMode = "readonly") => {
				const list = typeof names === "string" ? [names] : Array.from(names);
				const { tx, finishWhenIdle } = makeTx(dbData, list, mode);
				queueMicrotask(finishWhenIdle);
				return tx;
			},
			close: () => {
				conn.close();
			},
		} as unknown as IDBDatabase;
	};

	const factory = {
		open: (name: string, requestedVersion?: number) => {
			openedDbNames.push(name);
			let result: IDBDatabase | undefined;
			let transaction: IDBTransaction | null = null;
			let onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null = null;
			let onsuccess: ((ev: Event) => void) | null = null;
			let onerror: ((ev: Event) => void) | null = null;
			let onblocked: ((ev: Event) => void) | null = null;
			const openReq = {
				get result() {
					return result as IDBDatabase;
				},
				error: null,
				get transaction() {
					return transaction;
				},
				get onupgradeneeded() {
					return onupgradeneeded;
				},
				set onupgradeneeded(fn: ((ev: IDBVersionChangeEvent) => void) | null) {
					onupgradeneeded = fn;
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
				get onblocked() {
					return onblocked;
				},
				set onblocked(fn: ((ev: Event) => void) | null) {
					onblocked = fn;
				},
			} as unknown as IDBOpenDBRequest;

			queueMicrotask(() => {
				let dbData = dbs.get(name);
				if (!dbData) {
					dbData = { name, version: 0, stores: new Map(), openConnections: new Set() };
					dbs.set(name, dbData);
				}
				const targetVersion = requestedVersion ?? (dbData.version === 0 ? 1 : dbData.version);
				if (targetVersion > dbData.version) {
					const oldVersion = dbData.version;
					dbData.version = targetVersion;
					result = makeDbConn(dbData, () => transaction);
					const { tx, finishWhenIdle } = makeTx(
						dbData,
						Array.from(dbData.stores.keys()),
						"versionchange",
						() => {
							transaction = null;
							onsuccess?.(new Event("success"));
						},
					);
					transaction = tx;
					onupgradeneeded?.({
						oldVersion,
						newVersion: targetVersion,
					} as unknown as IDBVersionChangeEvent);
					finishWhenIdle();
					return;
				}
				result = makeDbConn(dbData);
				onsuccess?.(new Event("success"));
			});
			return openReq;
		},
	} as unknown as IDBFactory;

	return { factory, openedDbNames, dbs };
}
