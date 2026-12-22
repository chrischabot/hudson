import { Database, constants as sqliteConstants } from "bun:sqlite";
import { closeSync, constants, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SqlError, SqlExecutor, SqlTransaction, SqlValue } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	BusyBeforeBeginError,
	CommitOutcomeUnknownError,
	FenceSupersededError,
	LockHeldError,
	PragmaMismatchError,
	PrivatePathError,
	StoreError,
} from "./errors.ts";
import { assertPrivateDirectorySync, openPrivateFileSync, readFileIdentitySync } from "./fs.ts";
import { acquireServiceLeaseSync, type SyncFileLockHandle } from "./lock.ts";
import type {
	CheckpointResult,
	DatabaseProfile,
	DurabilityProfile,
	SqliteLockHistograms,
} from "./wal-checkpointer.ts";
import * as wc from "./wal-checkpointer.ts";

export type { CheckpointResult, DatabaseProfile, DurabilityProfile, SqliteLockHistograms };
export const { applyAndVerifyPragmas } = wc;

const SQLITE_BUSY_RETRY_DELAYS_MS: readonly number[] = [100, 200];
const SQLITE_PRAGMA_BUSY_RETRY_DELAYS_MS: readonly number[] = [15, 25, 40, 60, 80, 120, 160, 200];

const openWriterPaths = new Set<string>();
const openWriterInodes = new Set<string>();

export const StoreLockHeld = Context.Reference<boolean>("@hudson/store/Sqlite/StoreLockHeld", {
	defaultValue: () => false,
});

const HeldReaders = Context.Reference<ReadonlySet<symbol>>("@hudson/store/Sqlite/HeldReaders", {
	defaultValue: () => new Set<symbol>(),
});

interface SqliteMetrics {
	readonly commits: number;
	readonly busyRetries: number;
	readonly totalCommitMs: number;
	readonly maxCommitMs: number;
}

export interface SqliteSyncTx {
	readonly exec: (sql: string) => void;
	readonly run: (sql: string, ...bindings: readonly SqlValue[]) => { readonly changes: number };
	readonly get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T | undefined;
	readonly all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T[];
}

export interface SqliteReadSyncTx {
	readonly get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T | undefined;
	readonly all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T[];
}

export type FenceCheckFn = (tx: SqliteReadSyncTx) => void;

interface OpenSqliteOptions {
	readonly create?: boolean;
	readonly checkFence?: FenceCheckFn;
}

type WriteSyncFn = <A>(
	fn: (tx: SqliteSyncTx) => A,
	options?: { readonly checkFence?: FenceCheckFn; readonly skipDefaultFence?: boolean },
) => Effect.Effect<
	A,
	StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
>;

export interface SqliteConnection {
	readonly path: string;
	readonly profile: DatabaseProfile;
	readonly rawDatabase: Database;
	readonly readQueryOnly: <A>(fn: (tx: SqliteReadSyncTx) => A) => Effect.Effect<A, StoreError>;
	readonly writeImmediate: WriteSyncFn;
	readonly withDurableCommit: WriteSyncFn;
	readonly checkpoint: (
		mode: "PASSIVE" | "TRUNCATE",
		options?: { readonly restartLog?: boolean; readonly checkFence?: FenceCheckFn },
	) => Effect.Effect<CheckpointResult, StoreError | FenceSupersededError>;
	readonly checkpointBeforeEffect: (options?: {
		readonly checkFence?: FenceCheckFn;
		readonly restartLog?: boolean;
	}) => Effect.Effect<
		CheckpointResult | undefined,
		StoreError | BusyBeforeBeginError | FenceSupersededError
	>;
	readonly close: Effect.Effect<void, StoreError>;
	readonly discard: Effect.Effect<void>;
	readonly isClosed: () => boolean;
	readonly abortActiveOperations: () => void;
	readonly lockHistograms: () => SqliteLockHistograms;
	readonly metrics: () => SqliteMetrics;
	readonly _internalRunEffectTx: <A, E, R>(
		mode: "read" | "write" | "write_durable",
		run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | SqlError, R>;
}

const toStoreError = (error: unknown, fallbackMessage: string, code?: string): StoreError =>
	error instanceof StoreError
		? error
		: new StoreError({
				message: error instanceof Error ? `${fallbackMessage}: ${error.message}` : fallbackMessage,
				...(code !== undefined ? { code } : {}),
				cause: error,
			});

type OpenFailure = StoreError | PragmaMismatchError | PrivatePathError | LockHeldError;
const toOpenFailure = (path: string, error: unknown): OpenFailure =>
	error instanceof PragmaMismatchError ||
	error instanceof PrivatePathError ||
	error instanceof LockHeldError ||
	error instanceof StoreError
		? error
		: toStoreError(error, `Failed to open SQLite database ${path}`, "open_failed");
const alreadyOpenError = (canonicalFile: string) =>
	new StoreError({
		code: "already_open",
		message: `SQLite database is already open in this process: ${canonicalFile}`,
	});
const assertNotOpenInProcess = (canonicalFile: string, inodeKey: string | undefined): void => {
	if (
		openWriterPaths.has(canonicalFile) ||
		(inodeKey !== undefined && openWriterInodes.has(inodeKey))
	)
		throw alreadyOpenError(canonicalFile);
};
const tryCatch = <A, E>(tryFn: () => A, catchFn: (e: unknown) => E) =>
	Effect.try({ try: tryFn, catch: catchFn });

function openHandle(path: string, profile: DatabaseProfile, create: boolean) {
	let lease: SyncFileLockHandle | undefined;
	let db: Database | undefined;
	let regFile: string | undefined;
	let regInode: string | undefined;
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const parentIdentity = yield* tryCatch(
			() => assertPrivateDirectorySync(dirname(path)),
			(e) => toOpenFailure(path, e),
		);
		const canonicalFile = join(parentIdentity.canonicalPath, basename(path));
		const companionPaths = ["", "-wal", "-shm", "-journal"].map((s) => `${canonicalFile}${s}`);
		const inodeKeyOf = (p: string): string | undefined => {
			const id = readFileIdentitySync(p);
			return id ? `${id.dev}:${id.ino}` : undefined;
		};
		const { existedBefore, bootState, inodeKey, openedDb } = yield* tryCatch(
			() => {
				if (profile === "service") lease = acquireServiceLeaseSync(canonicalFile, "shared");
				const beforeInode = inodeKeyOf(canonicalFile);
				assertNotOpenInProcess(canonicalFile, beforeInode);
				const existed = new Set(
					companionPaths.filter((c) => lstatSync(c, { throwIfNoEntry: false }) !== undefined),
				);
				for (const c of existed) wc.assertPrivateDbFileIfPresent(c, false);
				let expectedInode = beforeInode;
				if (create && !existed.has(canonicalFile)) {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): atomically pre-create new SQLite database files at mode 0600 via O_CREAT|O_EXCL before opening in SQLite so the file is never exposed as 0644; treat EEXIST as a concurrent opener race and never unlink the file on later failure.
					try {
						closeSync(
							openPrivateFileSync(
								canonicalFile,
								constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
							),
						);
					} catch (err) {
						if (
							!(err instanceof PrivatePathError) ||
							err.code !== "io" ||
							!wc.isErrnoCode(err.cause, "EEXIST")
						)
							throw err;
						existed.add(canonicalFile);
						wc.assertPrivateDbFileIfPresent(canonicalFile, false);
					}
					expectedInode = inodeKeyOf(canonicalFile);
					assertNotOpenInProcess(canonicalFile, expectedInode);
				}
				const boot = profile !== "rollback" ? wc.prepareWalBootStateSync(canonicalFile) : undefined;
				db = new Database(canonicalFile, { strict: true, readwrite: true, create: false });
				wc.assertPrivateDbFileIfPresent(canonicalFile, false);
				const ino = inodeKeyOf(canonicalFile);
				if (!ino || (expectedInode !== undefined && expectedInode !== ino))
					throw new PrivatePathError({
						path: canonicalFile,
						code: "inode_changed",
						message: `SQLite file inode changed during open: ${canonicalFile}`,
					});
				assertNotOpenInProcess(canonicalFile, ino);
				openWriterPaths.add(canonicalFile);
				openWriterInodes.add(ino);
				regFile = canonicalFile;
				regInode = ino;
				return { existedBefore: existed, bootState: boot, inodeKey: ino, openedDb: db };
			},
			(error) => toOpenFailure(path, error),
		);

		// invariant(01-effect-v4-core-layers-protocol-store §Store): apply and read-back verify every PRAGMA before publishing handle, retrying bounded transient SQLITE_BUSY contention during concurrent WAL initialization without ever unlinking the database file.
		const pragmaStartNs = clock.monotonicTimeNanosUnsafe();
		for (let attempt = 0; ; attempt++) {
			try {
				wc.applyAndVerifyPragmas(openedDb, profile, bootState?.recoveryKind);
				break;
			} catch (pragmaErr) {
				const retryDelay = SQLITE_PRAGMA_BUSY_RETRY_DELAYS_MS[attempt];
				if (
					retryDelay === undefined ||
					Number(clock.monotonicTimeNanosUnsafe() - pragmaStartNs) / 1_000_000 >=
						wc.SQLITE_BUSY_TIMEOUT_MS ||
					!wc.isRetryablePragmaBusyError(pragmaErr)
				)
					return yield* Effect.fail(toOpenFailure(path, pragmaErr));
				yield* clock.sleep(Duration.millis(retryDelay));
			}
		}

		yield* tryCatch(
			() => {
				for (const c of companionPaths)
					wc.assertPrivateDbFileIfPresent(c, c !== canonicalFile && !existedBefore.has(c));
				if (bootState)
					wc.writeWalBootStateSync(
						bootState.sidecarPath,
						bootState.currentBootId,
						"open",
						parentIdentity.canonicalPath,
					);
			},
			(error) => toOpenFailure(path, error),
		);
		return {
			db: openedDb,
			canonicalFile,
			parentDir: parentIdentity.canonicalPath,
			inodeKey,
			lease,
			bootState,
		};
	}).pipe(
		Effect.onError(() =>
			Effect.sync(() => {
				try {
					db?.close();
				} catch {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): close failed database handle so no writable handle escapes.
				}
				if (regFile !== undefined) openWriterPaths.delete(regFile);
				if (regInode !== undefined) openWriterInodes.delete(regInode);
				lease?.release();
			}),
		),
	);
}

interface ReaderSlot {
	readonly db: Database;
	readonly cache: wc.StatementCache;
}

export function openSqliteDatabase(
	path: string,
	profile: DatabaseProfile,
	options: OpenSqliteOptions = {},
): Effect.Effect<SqliteConnection, OpenFailure, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const semaphore = yield* Semaphore.make(1);
			const { db, canonicalFile, parentDir, inodeKey, lease, bootState } = yield* openHandle(
				path,
				profile,
				options.create ?? true,
			);
			const cache = new wc.StatementCache(db);
			if (
				profile !== "rollback" &&
				lstatSync(canonicalFile, { throwIfNoEntry: false })?.size &&
				!lstatSync(`${canonicalFile}-shm`, { throwIfNoEntry: false })
			) {
				try {
					db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get();
				} catch {}
			}
			const poolSize = profile === "rollback" ? 0 : profile === "service" ? 4 : 2;
			const readerSemaphore = poolSize > 0 ? yield* Semaphore.make(poolSize) : undefined;
			const readerSlots: ReaderSlot[] = [];
			const freeReaderSlots: ReaderSlot[] = [];
			const poolToken = Symbol(canonicalFile);
			const lockStats = wc.createLockStats();
			let closed = false;
			let aborting = false;
			let commits = 0;
			let busyRetries = 0;
			let totalCommitMs = 0;
			let maxCommitMs = 0;
			const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
				lockStats.measure("write", semaphore, clock, Effect.uninterruptible(effect));
			const closedError = () =>
				new StoreError({
					code: "database_closed",
					message: `SQLite database is closed: ${canonicalFile}`,
				});
			const ensureOpen = Effect.suspend(() =>
				closed || aborting ? Effect.fail(closedError()) : Effect.void,
			);
			const assertTxOpen = (active: boolean) => {
				if (aborting || closed) throw closedError();
				if (!active)
					throw new StoreError({
						code: "transaction_ended",
						message: "SQLite transaction handle used after transaction ended",
					});
			};
			const withTxOn = <A>(
				targetDb: Database,
				targetCache: wc.StatementCache,
				fn: (tx: SqliteSyncTx) => A,
			): A => {
				let active = true;
				const stmt = (sql: string) => {
					assertTxOpen(active);
					return targetCache.prepare(sql);
				};
				try {
					return fn({
						exec: (sql) => {
							assertTxOpen(active);
							targetDb.exec(sql);
						},
						run: (sql, ...bindings) => ({ changes: Number(stmt(sql).run(...bindings).changes) }),
						get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							(stmt(sql).get(...bindings) ?? undefined) as T | undefined,
						all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							stmt(sql).all(...bindings) as T[],
					});
				} finally {
					active = false;
				}
			};
			const rollbackQuietly = (targetDb: Database = db): unknown => {
				if (!targetDb.inTransaction) return undefined;
				try {
					targetDb.exec("ROLLBACK");
					return undefined;
				} catch (error) {
					return error;
				}
			};
			let checkpointer: wc.WalCheckpointerHandle | undefined;
			const commitSync = (): void => {
				const startNs = clock.monotonicTimeNanosUnsafe();
				try {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): never retry after COMMIT throws because SQLite may have durably committed before returning an I/O or lock error.
					db.exec("COMMIT");
				} catch (commitError) {
					const rollbackError = rollbackQuietly();
					throw new CommitOutcomeUnknownError({
						message: `SQLite COMMIT failed with ambiguous durability outcome on ${canonicalFile}`,
						cause: commitError,
						...(rollbackError !== undefined ? { rollbackError } : {}),
					});
				}
				const commitMs = Number(clock.monotonicTimeNanosUnsafe() - startNs) / 1_000_000;
				commits += 1;
				totalCommitMs += commitMs;
				maxCommitMs = Math.max(maxCommitMs, commitMs);
				checkpointer?.notifyCommit();
			};
			const beginImmediate: Effect.Effect<void, BusyBeforeBeginError | StoreError> = Effect.gen(
				function* () {
					for (let attempt = 1; ; attempt++) {
						try {
							db.exec("BEGIN IMMEDIATE");
							return;
						} catch (error) {
							if (!wc.isSqliteBusyError(error))
								return yield* toStoreError(error, "SQLite BEGIN IMMEDIATE failed", "begin_failed");
							const delayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt - 1];
							if (delayMs === undefined)
								return yield* new BusyBeforeBeginError({
									message: `SQLite remained busy before BEGIN IMMEDIATE after ${attempt} attempts`,
									attempts: attempt,
									cause: error,
								});
							busyRetries += 1;
							yield* clock.sleep(Duration.millis(delayMs));
						}
					}
				},
			);
			const runCheckpointSync = (mode: "PASSIVE" | "TRUNCATE"): CheckpointResult => {
				const row = db.query<CheckpointResult, []>(`PRAGMA wal_checkpoint(${mode})`).get();
				if (!row)
					throw new StoreError({
						code: "checkpoint_missing_result",
						message: `PRAGMA wal_checkpoint(${mode}) returned no row`,
					});
				return row;
			};
			const restartWalLogSync = (cp: CheckpointResult, fenceCheck: FenceCheckFn | undefined) => {
				if (
					profile === "service" ||
					profile === "rollback" ||
					cp.busy !== 0 ||
					cp.log <= 0 ||
					cp.checkpointed !== cp.log
				)
					return;
				try {
					db.exec("BEGIN IMMEDIATE");
				} catch (error) {
					if (wc.isSqliteBusyError(error)) return;
					throw error;
				}
				try {
					if (fenceCheck) withTxOn(db, cache, fenceCheck);
					const version =
						db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
					// external(https://sqlite.org/src/info/ff5be73dee): rewriting page 1 via PRAGMA user_version after a complete WAL checkpoint restarts the WAL header inside the checkpoint barrier so the next commit does not pay an extra header sync.
					db.exec(`PRAGMA user_version = ${version}; COMMIT`);
				} catch (error) {
					rollbackQuietly();
					throw error;
				}
			};
			if (profile !== "rollback") {
				checkpointer = yield* wc.startWalCheckpointer({
					canonicalFile,
					clock,
					isClosed: () => closed,
					runPassive: () =>
						exclusive(
							Effect.sync(() => (closed ? undefined : wc.runPassiveCheckpointLowBusySync(db))),
						),
				});
			}
			const fenceOr =
				(message: string, code: string) =>
				(error: unknown): StoreError | FenceSupersededError =>
					error instanceof FenceSupersededError ? error : toStoreError(error, message, code);
			const canUseReaderPool = (): boolean => {
				if (readerSemaphore === undefined) return false;
				const st = lstatSync(canonicalFile, { throwIfNoEntry: false });
				return Boolean(
					st && st.size > 0 && lstatSync(`${canonicalFile}-shm`, { throwIfNoEntry: false }),
				);
			};
			const borrowReaderSlot = (): ReaderSlot => {
				const free = freeReaderSlots.pop();
				if (free) return free;
				const slot = wc.openReadOnlyHandle(canonicalFile);
				readerSlots.push(slot);
				return slot;
			};

			const readScoped = <A, E, R, NE>(
				nestedErr: () => NE,
				closedErr: () => NE,
				mapErr: (e: unknown) => NE,
				runOnDb: (targetDb: Database, targetCache: wc.StatementCache) => Effect.Effect<A, E, R>,
			): Effect.Effect<A, E | NE, R> => {
				const withCtx = (
					acquire: () => {
						readonly txDb: Database;
						readonly txCache: wc.StatementCache;
						readonly release: () => void;
					},
				) =>
					Effect.acquireUseRelease(
						tryCatch(acquire, mapErr),
						({ txDb, txCache }) =>
							runOnDb(txDb, txCache).pipe(
								Effect.tap(() =>
									tryCatch(() => {
										if (txDb.inTransaction) txDb.exec("COMMIT");
									}, mapErr),
								),
							),
						({ txDb, release }) =>
							Effect.sync(() => {
								rollbackQuietly(txDb);
								release();
							}),
					);
				return Effect.gen(function* () {
					const held = yield* HeldReaders;
					if (held.has(poolToken)) return yield* Effect.fail(nestedErr());
					const nextHeld = new Set(held);
					nextHeld.add(poolToken);
					const body =
						readerSemaphore !== undefined && canUseReaderPool()
							? lockStats.measure(
									"read",
									readerSemaphore,
									clock,
									withCtx(() => {
										if (closed || aborting) throw closedError();
										const slot = borrowReaderSlot();
										try {
											slot.db.exec("BEGIN");
										} catch (e) {
											freeReaderSlots.push(slot);
											throw e;
										}
										return {
											txDb: slot.db,
											txCache: slot.cache,
											release: () => {
												freeReaderSlots.push(slot);
											},
										};
									}),
								)
							: exclusive(
									Effect.gen(function* () {
										if (closed || aborting) return yield* Effect.fail(closedErr());
										return yield* withCtx(() => {
											db.exec("PRAGMA query_only = ON");
											try {
												db.exec("BEGIN");
											} catch (e) {
												db.exec("PRAGMA query_only = OFF");
												throw e;
											}
											return {
												txDb: db,
												txCache: cache,
												release: () => {
													try {
														db.exec("PRAGMA query_only = OFF");
													} catch {}
												},
											};
										});
									}),
								);
					return yield* body.pipe(
						Effect.provideService(HeldReaders, nextHeld),
						Effect.provideService(StoreLockHeld, true),
					);
				});
			};

			const readQueryOnly = <A>(fn: (tx: SqliteReadSyncTx) => A): Effect.Effect<A, StoreError> =>
				readScoped(
					() =>
						new StoreError({
							code: "nested_reader_deadlock",
							message: `Nested readQueryOnly borrow detected on ${canonicalFile}`,
						}),
					closedError,
					(error) => toStoreError(error, "SQLite reader read failed", "read_failed"),
					(targetDb, targetCache) =>
						tryCatch(
							() => withTxOn(targetDb, targetCache, fn),
							(error) => toStoreError(error, "SQLite reader read failed", "read_failed"),
						),
				);

			const writeTxBody = <A, R = never>(
				durable: boolean,
				mapErr: (e: unknown) => unknown,
				runBody: () => Effect.Effect<A, unknown, R>,
			): Effect.Effect<A, unknown, R> => {
				const setDurable = (on: boolean) => {
					if (!durable || profile === "rollback") return;
					db.exec(`PRAGMA synchronous = ${on ? 2 : profile === "strict" ? 2 : 1}`);
					if (process.platform === "darwin" && (on || profile !== "strict"))
						db.exec(`PRAGMA fullfsync = ${on ? 1 : 0}`);
				};
				return exclusive(
					Effect.gen(function* () {
						yield* ensureOpen.pipe(Effect.mapError(mapErr));
						checkpointer?.beginWrite();
						return yield* Effect.gen(function* () {
							yield* tryCatch(
								() => setDurable(true),
								(e) =>
									mapErr(toStoreError(e, "SQLite durable commit elevation failed", "begin_failed")),
							);
							yield* beginImmediate.pipe(Effect.mapError(mapErr));
							const exit = yield* Effect.exit(runBody());
							if (Exit.isFailure(exit)) {
								rollbackQuietly();
								return yield* Effect.failCause(exit.cause);
							}
							yield* tryCatch(commitSync, (e) => mapErr(e));
							return exit.value;
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									try {
										setDurable(false);
									} catch {}
									checkpointer?.endWrite();
								}),
							),
						);
					}),
				).pipe(Effect.provideService(StoreLockHeld, true));
			};

			const runWrite = <A>(
				durable: boolean,
				fn: (tx: SqliteSyncTx) => A,
				writeOptions?: { readonly checkFence?: FenceCheckFn; readonly skipDefaultFence?: boolean },
			): Effect.Effect<
				A,
				StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
			> =>
				writeTxBody(
					durable,
					(e) => e,
					() => {
						const fenceCheck =
							writeOptions?.checkFence ??
							(writeOptions?.skipDefaultFence ? undefined : options.checkFence);
						return tryCatch(
							() =>
								withTxOn(db, cache, (tx) => {
									fenceCheck?.(tx);
									return fn(tx);
								}),
							(e) =>
								e instanceof FenceSupersededError || e instanceof StoreError
									? e
									: toStoreError(e, "SQLite transaction callback failed", "transaction_failed"),
						);
					},
				) as Effect.Effect<
					A,
					StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
				>;

			const writeImmediate: SqliteConnection["writeImmediate"] = (fn, writeOptions) =>
				runWrite(false, fn, writeOptions);
			const withDurableCommit: SqliteConnection["withDurableCommit"] = (fn, writeOptions) =>
				runWrite(true, fn, writeOptions);
			const checkpoint: SqliteConnection["checkpoint"] = (mode, cpOptions) =>
				exclusive(
					tryCatch(
						() => {
							if (closed) throw closedError();
							const result = runCheckpointSync(mode);
							if (mode === "PASSIVE" && cpOptions?.restartLog === true)
								restartWalLogSync(result, cpOptions.checkFence ?? options.checkFence);
							return result;
						},
						fenceOr(`SQLite wal_checkpoint(${mode}) failed`, "checkpoint_failed"),
					),
				).pipe(Effect.provideService(StoreLockHeld, true));

			const checkpointBeforeEffect: SqliteConnection["checkpointBeforeEffect"] = (cpOptions) =>
				exclusive(
					Effect.gen(function* () {
						yield* ensureOpen;
						if (profile !== "fast") return undefined;
						const fenceCheck = cpOptions?.checkFence ?? options.checkFence;
						if (fenceCheck) {
							yield* beginImmediate;
							yield* tryCatch(
								() => {
									try {
										withTxOn(db, cache, fenceCheck);
									} finally {
										rollbackQuietly();
									}
								},
								fenceOr("Fence check failed before effect checkpoint", "fence_failed"),
							);
						}
						return yield* tryCatch(
							() => {
								const result = runCheckpointSync("PASSIVE");
								if (result.busy !== 0 || result.log < 0 || result.log !== result.checkpointed)
									throw new StoreError({
										code: "checkpoint_incomplete",
										message: `SQLite fast-profile PASSIVE checkpoint incomplete (busy=${result.busy}, log=${result.log}, checkpointed=${result.checkpointed})`,
									});
								if (cpOptions?.restartLog === true) restartWalLogSync(result, fenceCheck);
								return result;
							},
							fenceOr("SQLite effect barrier checkpoint failed", "checkpoint_failed"),
						);
					}),
				).pipe(Effect.provideService(StoreLockHeld, true));

			const quiet = (fn: () => void): void => {
				try {
					fn();
				} catch {}
			};
			const releaseHandleSync = (): void => {
				for (const slot of readerSlots) {
					quiet(() => slot.cache.finalizeAll());
					quiet(() => slot.db.close());
				}
				readerSlots.length = 0;
				freeReaderSlots.length = 0;
				try {
					db.close();
				} finally {
					openWriterPaths.delete(canonicalFile);
					openWriterInodes.delete(inodeKey);
					lease?.release();
				}
			};

			const closeBody = Effect.uninterruptible(
				Effect.gen(function* () {
					aborting = true;
					const fence = checkpointer ? yield* checkpointer.shutdownFence() : undefined;
					yield* exclusive(
						tryCatch(
							() => {
								if (closed) return;
								cache.finalizeAll();
								db.exec("PRAGMA optimize");
								if (profile !== "rollback") {
									if (process.platform === "darwin")
										db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 0);
									let cp = runCheckpointSync("TRUNCATE");
									if (cp.busy !== 0) {
										cp = runCheckpointSync("PASSIVE");
										checkpointer?.fsyncWalSync();
										wc.fsyncFileIfExistsSync(canonicalFile);
									}
									if (
										cp.busy === 0 &&
										cp.checkpointed === cp.log &&
										bootState &&
										fence &&
										fence.activeWriters === 0 &&
										fence.commits === checkpointer?.commits()
									)
										wc.writeWalBootStateSync(
											bootState.sidecarPath,
											bootState.currentBootId,
											"clean",
											parentDir,
										);
								}
								closed = true;
								releaseHandleSync();
							},
							(error) => {
								closed = true;
								quiet(releaseHandleSync);
								return toStoreError(
									error,
									`Clean close failed for ${canonicalFile}`,
									"close_failed",
								);
							},
						),
					);
				}),
			);
			const close: Effect.Effect<void, StoreError> =
				readerSemaphore !== undefined && poolSize > 0
					? readerSemaphore.withPermits(poolSize)(closeBody)
					: closeBody;

			const discard: Effect.Effect<void> = Effect.uninterruptible(
				Effect.sync(() => {
					aborting = true;
					if (closed) return;
					closed = true;
					quiet(() => cache.finalizeAll());
					quiet(releaseHandleSync);
				}),
			);

			const _internalRunEffectTx = <A, E, R>(
				mode: "read" | "write" | "write_durable",
				run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
			): Effect.Effect<A, E | SqlError, R> => {
				const makeSqlTx = (
					targetCache: wc.StatementCache,
					activeRef: { value: boolean },
					readOnly: boolean,
				): SqlTransaction => {
					const stmt = (sql: string) => {
						if (aborting || closed) throw closedError();
						if (!activeRef.value) throw new Error("SQLite transaction has ended");
						return targetCache.prepare(sql);
					};
					return {
						run: (sql, ...bindings) =>
							tryCatch(
								() => {
									const p = stmt(sql);
									if (readOnly) throw new Error("Writes are disallowed inside readTransaction");
									p.run(...bindings);
								},
								(e) => wc.toSqlError(e, sql),
							),
						get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							tryCatch(
								() => Option.fromNullishOr(stmt(sql).get(...bindings) as T | null),
								(e) => wc.toSqlError(e, sql),
							),
						all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							tryCatch(
								() => stmt(sql).all(...bindings) as T[],
								(e) => wc.toSqlError(e, sql),
							),
					};
				};
				if (mode === "read") {
					return readScoped(
						() =>
							wc.toSqlError(
								new StoreError({
									code: "nested_reader_deadlock",
									message: `Nested readTransaction borrow detected on ${canonicalFile}`,
								}),
							),
						() => wc.toSqlError(closedError()),
						(e) => wc.toSqlError(e),
						(_targetDb, targetCache) => {
							const activeRef = { value: true };
							return run(makeSqlTx(targetCache, activeRef, true)).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										activeRef.value = false;
									}),
								),
							);
						},
					);
				}
				const activeRef = { value: true };
				return writeTxBody(
					mode === "write_durable",
					(e) => wc.toSqlError(e),
					() =>
						Effect.gen(function* () {
							if (options.checkFence)
								yield* tryCatch(
									() => withTxOn(db, cache, options.checkFence as FenceCheckFn),
									(e) => wc.toSqlError(e),
								);
							return yield* run(makeSqlTx(cache, activeRef, false));
						}),
				).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							activeRef.value = false;
						}),
					),
				) as Effect.Effect<A, E | SqlError, R>;
			};

			return {
				path: canonicalFile,
				profile,
				rawDatabase: db,
				readQueryOnly,
				writeImmediate,
				withDurableCommit,
				checkpoint,
				checkpointBeforeEffect,
				close,
				discard,
				isClosed: () => closed,
				abortActiveOperations: () => {
					aborting = true;
				},
				lockHistograms: lockStats.snapshot,
				metrics: () => ({ commits, busyRetries, totalCommitMs, maxCommitMs }),
				_internalRunEffectTx,
			};
		}),
		(conn) => conn.discard,
	);
}

export const bunSqliteToSqlExecutor = (
	connection: SqliteConnection,
	options?: { readonly durable?: boolean },
): SqlExecutor => ({
	transaction: (run) =>
		connection._internalRunEffectTx(options?.durable ? "write_durable" : "write", run),
	readTransaction: (run) => connection._internalRunEffectTx("read", run),
});

export function isDatabaseOpenInProcess(path: string): boolean {
	if (openWriterPaths.has(path)) return true;
	try {
		const id = readFileIdentitySync(path);
		return id !== undefined && openWriterInodes.has(`${id.dev}:${id.ino}`);
	} catch {
		return false;
	}
}
