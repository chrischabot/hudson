import {
	Database,
	type SQLQueryBindings,
	type Statement,
	constants as sqliteConstants,
} from "bun:sqlite";
import { chmodSync, closeSync, constants, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SqlError, type SqlExecutor, type SqlTransaction, type SqlValue } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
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
import { THREAD_APPLICATION_ID } from "./schema-v1.ts";

export type DurabilityProfile = "safe" | "fast" | "strict" | "rollback";
export type DatabaseProfile = "service" | DurabilityProfile;

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY_RETRY_DELAYS_MS: readonly number[] = [100, 200];
const SQLITE_PRAGMA_BUSY_RETRY_DELAYS_MS: readonly number[] = [15, 25, 40, 60, 80, 120, 160, 200];
const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 1_000;
const SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 16_777_216;
const STATEMENT_CACHE_MAX_SIZE = 256;

const openPaths = new Set<string>();
const openInodes = new Set<string>();

class StatementCache {
	private readonly statements = new Map<string, Statement<object, SQLQueryBindings[]>>();

	constructor(private readonly db: Database) {}

	prepare(sql: string): Statement<object, SQLQueryBindings[]> {
		const cached = this.statements.get(sql);
		if (cached) {
			this.statements.delete(sql);
			this.statements.set(sql, cached);
			return cached;
		}
		const prepared = this.db.prepare<object, SQLQueryBindings[]>(sql);
		this.statements.set(sql, prepared);
		if (this.statements.size > STATEMENT_CACHE_MAX_SIZE) {
			const [oldestSql, oldest] = this.statements.entries().next().value ?? [];
			oldest?.finalize();
			if (oldestSql !== undefined) this.statements.delete(oldestSql);
		}
		return prepared;
	}

	finalizeAll(): void {
		for (const stmt of this.statements.values()) stmt.finalize();
		this.statements.clear();
	}
}

export interface CheckpointResult {
	readonly busy: number;
	readonly log: number;
	readonly checkpointed: number;
}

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

export interface SqliteConnection {
	readonly path: string;
	readonly profile: DatabaseProfile;
	readonly rawDatabase: Database;
	readonly readQueryOnly: <A>(fn: (tx: SqliteReadSyncTx) => A) => Effect.Effect<A, StoreError>;
	readonly writeImmediate: <A>(
		fn: (tx: SqliteSyncTx) => A,
		options?: { readonly checkFence?: FenceCheckFn; readonly skipDefaultFence?: boolean },
	) => Effect.Effect<
		A,
		StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
	>;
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
	readonly metrics: () => SqliteMetrics;
	readonly _internalRunEffectTx: <A, E, R>(
		mode: "read" | "write",
		run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | SqlError, R>;
}

function isSqliteBusyError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if ("code" in error && typeof error.code === "string") {
		if (error.code === "SQLITE_BUSY" || error.code.startsWith("SQLITE_BUSY_")) return true;
	}
	return /database is locked|SQLITE_BUSY/iu.test(error.message);
}

function isErrnoCode(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === code
	);
}

function isRetryablePragmaBusyError(error: unknown): boolean {
	if (isSqliteBusyError(error)) return true;
	if (error instanceof PragmaMismatchError) {
		if (isSqliteBusyError(error.cause)) return true;
		if (error.name === "journal_mode" && error.expected === "wal" && error.actual === "delete") {
			return true;
		}
	}
	return false;
}

function verifyPragma(
	db: Database,
	name: string,
	expected: string | number,
	set?: string | number,
): void {
	let actual: unknown;
	try {
		if (set !== undefined) db.exec(`PRAGMA ${name} = ${set}`);
		actual = db.query(`PRAGMA ${name}`).values()[0]?.[0];
	} catch (error) {
		throw new PragmaMismatchError({ name, expected, actual, cause: error });
	}
	if (actual !== expected) throw new PragmaMismatchError({ name, expected, actual });
}

function setAndVerifyPragma(
	db: Database,
	name: string,
	sqlValue: string | number,
	expected: string | number = sqlValue,
): void {
	verifyPragma(db, name, expected, sqlValue);
}

function validateThreadSchemaSafety(db: Database): void {
	setAndVerifyPragma(db, "trusted_schema", 0);
	setAndVerifyPragma(db, "cell_size_check", 1);
	const objects = db
		.query<{ type: string; name: string; tbl_name: string }, []>(
			"SELECT type, name, tbl_name FROM main.sqlite_schema WHERE type IN ('trigger', 'view')",
		)
		.all();
	for (const row of objects) {
		if (row.type === "trigger") {
			throw new StoreError({
				code: "unexpected_trigger",
				message: `Thread database contains unexpected trigger "${row.name}" on "${row.tbl_name}"`,
			});
		}
		const quoted = row.name.replaceAll('"', '""');
		db.prepare(`SELECT * FROM main."${quoted}"`).finalize();
	}
}

export function applyAndVerifyPragmas(db: Database, profile: DatabaseProfile): void {
	if (profile !== "service") {
		validateThreadSchemaSafety(db);
	} else {
		setAndVerifyPragma(db, "trusted_schema", 0);
		setAndVerifyPragma(db, "cell_size_check", 1);
	}

	setAndVerifyPragma(db, "busy_timeout", SQLITE_BUSY_TIMEOUT_MS);

	if (profile !== "service") {
		const hasObjects = db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get() !== null;
		if (!hasObjects) {
			setAndVerifyPragma(db, "page_size", 4096);
			setAndVerifyPragma(db, "auto_vacuum", "INCREMENTAL", 2);
			setAndVerifyPragma(db, "application_id", THREAD_APPLICATION_ID);
		} else {
			verifyPragma(db, "page_size", 4096);
			verifyPragma(db, "auto_vacuum", 2);
			verifyPragma(db, "application_id", THREAD_APPLICATION_ID);
		}
	}

	const isRollback = profile === "rollback";
	setAndVerifyPragma(
		db,
		"journal_mode",
		isRollback ? "DELETE" : "WAL",
		isRollback ? "delete" : "wal",
	);
	setAndVerifyPragma(db, "synchronous", profile === "fast" ? 1 : isRollback ? 3 : 2);
	setAndVerifyPragma(db, "foreign_keys", 1);
	setAndVerifyPragma(db, "journal_size_limit", SQLITE_JOURNAL_SIZE_LIMIT_BYTES);

	if (process.platform === "darwin" || profile !== "service") {
		setAndVerifyPragma(db, "checkpoint_fullfsync", 1);
	}

	if (profile !== "service") {
		setAndVerifyPragma(db, "fullfsync", profile === "strict" ? 1 : 0);
		setAndVerifyPragma(db, "wal_autocheckpoint", SQLITE_WAL_AUTOCHECKPOINT_PAGES);
		setAndVerifyPragma(db, "temp_store", 2);
		setAndVerifyPragma(db, "mmap_size", 0);
	}
}

function inodeKeyOf(path: string): string | undefined {
	const identity = readFileIdentitySync(path);
	return identity ? `${identity.dev}:${identity.ino}` : undefined;
}

function assertPrivateDbFileIfPresent(path: string, allowRepairNew: boolean): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	if (stat.isSymbolicLink()) {
		throw new PrivatePathError({
			path,
			code: "symlink",
			message: `Refusing to open symbolic link SQLite file: ${path}`,
		});
	}
	if (!stat.isFile()) {
		throw new PrivatePathError({
			path,
			code: "not_regular_file",
			message: `Expected regular SQLite file at ${path}`,
		});
	}
	if (stat.uid !== process.getuid?.()) {
		throw new PrivatePathError({
			path,
			code: "bad_owner",
			message: `Unexpected owner uid ${stat.uid} on SQLite file ${path}`,
		});
	}
	const actualMode = stat.mode & 0o7777;
	if (actualMode !== 0o600) {
		if (!allowRepairNew) {
			throw new PrivatePathError({
				path,
				code: "bad_mode",
				message: `Refusing to open SQLite file ${path} with insecure mode 0${actualMode.toString(8)}; expected 0600`,
			});
		}
		chmodSync(path, 0o600);
		const verifiedMode = lstatSync(path).mode & 0o7777;
		if (verifiedMode !== 0o600) {
			throw new PrivatePathError({
				path,
				code: "bad_mode",
				message: `Newly created SQLite file ${path} has mode 0${verifiedMode.toString(8)}; expected 0600`,
			});
		}
	}
}

function toStoreError(error: unknown, fallbackMessage: string, code?: string): StoreError {
	if (error instanceof StoreError) return error;
	return new StoreError({
		message: error instanceof Error ? `${fallbackMessage}: ${error.message}` : fallbackMessage,
		...(code !== undefined ? { code } : {}),
		cause: error,
	});
}

function toSqlError(error: unknown, sql?: string): SqlError {
	if (error instanceof SqlError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const code =
		error instanceof Error && "code" in error && typeof error.code === "string"
			? error.code
			: error instanceof FenceSupersededError
				? "fence_superseded"
				: error instanceof BusyBeforeBeginError
					? "busy_before_begin"
					: error instanceof CommitOutcomeUnknownError
						? "commit_outcome_unknown"
						: undefined;
	return new SqlError({
		message,
		...(code !== undefined ? { code } : {}),
		...(sql !== undefined ? { sql } : {}),
	});
}

type OpenFailure = StoreError | PragmaMismatchError | PrivatePathError | LockHeldError;

function toOpenFailure(path: string, error: unknown): OpenFailure {
	return error instanceof PragmaMismatchError ||
		error instanceof PrivatePathError ||
		error instanceof LockHeldError ||
		error instanceof StoreError
		? error
		: toStoreError(error, `Failed to open SQLite database ${path}`, "open_failed");
}

function alreadyOpenError(canonicalFile: string): StoreError {
	return new StoreError({
		code: "already_open",
		message: `SQLite database is already open in this process: ${canonicalFile}`,
	});
}

interface OpenedHandle {
	readonly db: Database;
	readonly canonicalFile: string;
	readonly inodeKey: string;
	readonly lease: SyncFileLockHandle | undefined;
}

function openHandle(
	path: string,
	profile: DatabaseProfile,
	create: boolean,
): Effect.Effect<OpenedHandle, OpenFailure> {
	let lease: SyncFileLockHandle | undefined;
	let db: Database | undefined;
	let registeredCanonicalFile: string | undefined;
	let registeredInodeKey: string | undefined;
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const opened = yield* Effect.try({
			try: () => {
				const parentIdentity = assertPrivateDirectorySync(dirname(path));
				const canonicalFile = join(parentIdentity.canonicalPath, basename(path));
				if (profile === "service") lease = acquireServiceLeaseSync(canonicalFile, "shared");
				const beforeInode = inodeKeyOf(canonicalFile);
				if (
					openPaths.has(canonicalFile) ||
					(beforeInode !== undefined && openInodes.has(beforeInode))
				) {
					throw alreadyOpenError(canonicalFile);
				}
				const companionPaths = ["", "-wal", "-shm", "-journal"].map(
					(suffix) => `${canonicalFile}${suffix}`,
				);
				const existedBefore = new Set(
					companionPaths.filter(
						(companion) => lstatSync(companion, { throwIfNoEntry: false }) !== undefined,
					),
				);
				for (const companion of existedBefore) assertPrivateDbFileIfPresent(companion, false);
				let expectedInode = beforeInode;
				if (create && !existedBefore.has(canonicalFile)) {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): atomically pre-create new SQLite database files at mode 0600 via O_CREAT|O_EXCL before opening in SQLite so the file is never exposed as 0644; treat EEXIST as a concurrent opener race and never unlink the file on later failure.
					try {
						closeSync(
							openPrivateFileSync(
								canonicalFile,
								constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
							),
						);
					} catch (createErr) {
						if (
							!(createErr instanceof PrivatePathError) ||
							createErr.code !== "io" ||
							!isErrnoCode(createErr.cause, "EEXIST")
						) {
							throw createErr;
						}
						existedBefore.add(canonicalFile);
						assertPrivateDbFileIfPresent(canonicalFile, false);
					}
					expectedInode = inodeKeyOf(canonicalFile);
					if (expectedInode !== undefined && openInodes.has(expectedInode)) {
						throw alreadyOpenError(canonicalFile);
					}
				}
				db = new Database(canonicalFile, { strict: true, readwrite: true, create: false });
				assertPrivateDbFileIfPresent(canonicalFile, false);
				const inodeKey = inodeKeyOf(canonicalFile);
				if (!inodeKey || (expectedInode !== undefined && expectedInode !== inodeKey)) {
					throw new PrivatePathError({
						path: canonicalFile,
						code: "inode_changed",
						message: `SQLite file inode changed during open: ${canonicalFile}`,
					});
				}
				if (openPaths.has(canonicalFile) || openInodes.has(inodeKey)) {
					throw alreadyOpenError(canonicalFile);
				}
				openPaths.add(canonicalFile);
				openInodes.add(inodeKey);
				registeredCanonicalFile = canonicalFile;
				registeredInodeKey = inodeKey;
				return { db, canonicalFile, inodeKey, companionPaths, existedBefore };
			},
			catch: (error) => toOpenFailure(path, error),
		});

		// invariant(01-effect-v4-core-layers-protocol-store §Store): apply and read-back verify every PRAGMA before publishing handle, retrying bounded transient SQLITE_BUSY contention during concurrent WAL initialization without ever unlinking the database file.
		const pragmaStartNs = clock.monotonicTimeNanosUnsafe();
		for (let attempt = 0; ; attempt++) {
			try {
				applyAndVerifyPragmas(opened.db, profile);
				break;
			} catch (pragmaErr) {
				const elapsedMs = Number(clock.monotonicTimeNanosUnsafe() - pragmaStartNs) / 1_000_000;
				const retryDelay = SQLITE_PRAGMA_BUSY_RETRY_DELAYS_MS[attempt];
				if (
					retryDelay === undefined ||
					elapsedMs >= SQLITE_BUSY_TIMEOUT_MS ||
					!isRetryablePragmaBusyError(pragmaErr)
				) {
					return yield* Effect.fail(toOpenFailure(path, pragmaErr));
				}
				yield* clock.sleep(Duration.millis(retryDelay));
			}
		}

		yield* Effect.try({
			try: () => {
				for (const companion of opened.companionPaths) {
					assertPrivateDbFileIfPresent(
						companion,
						companion !== opened.canonicalFile && !opened.existedBefore.has(companion),
					);
				}
			},
			catch: (error) => toOpenFailure(path, error),
		});
		return { db: opened.db, canonicalFile: opened.canonicalFile, inodeKey: opened.inodeKey, lease };
	}).pipe(
		Effect.onError(() =>
			Effect.sync(() => {
				try {
					db?.close();
				} catch {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): close failed database handle so no writable handle escapes.
				}
				if (registeredCanonicalFile !== undefined) {
					openPaths.delete(registeredCanonicalFile);
				}
				if (registeredInodeKey !== undefined) {
					openInodes.delete(registeredInodeKey);
				}
				lease?.release();
			}),
		),
	);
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
			const { db, canonicalFile, inodeKey, lease } = yield* openHandle(
				path,
				profile,
				options.create ?? true,
			);
			const cache = new StatementCache(db);
			let closed = false;
			let commits = 0;
			let busyRetries = 0;
			let totalCommitMs = 0;
			let maxCommitMs = 0;

			const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
				semaphore.withPermit(Effect.uninterruptible(effect));

			const closedError = () =>
				new StoreError({
					code: "database_closed",
					message: `SQLite database is closed: ${canonicalFile}`,
				});
			const ensureOpen = Effect.suspend(() => (closed ? Effect.fail(closedError()) : Effect.void));

			const withTx = <A>(fn: (tx: SqliteSyncTx) => A): A => {
				let active = true;
				const guard = () => {
					if (!active) {
						throw new StoreError({
							code: "transaction_ended",
							message: "SQLite transaction handle used after transaction ended",
						});
					}
				};
				const stmt = (sql: string) => {
					guard();
					return cache.prepare(sql);
				};
				try {
					return fn({
						exec: (sql) => {
							guard();
							db.exec(sql);
						},
						run: (sql, ...bindings) => ({
							changes: Number(stmt(sql).run(...bindings).changes),
						}),
						get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							(stmt(sql).get(...bindings) ?? undefined) as T | undefined,
						all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
							stmt(sql).all(...bindings) as T[],
					});
				} finally {
					active = false;
				}
			};

			const rollbackQuietly = (): unknown => {
				if (!db.inTransaction) return undefined;
				try {
					db.exec("ROLLBACK");
					return undefined;
				} catch (error) {
					return error;
				}
			};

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
			};

			const beginImmediate: Effect.Effect<void, BusyBeforeBeginError | StoreError> = Effect.gen(
				function* () {
					for (let attempt = 1; ; attempt++) {
						try {
							db.exec("BEGIN IMMEDIATE");
							return;
						} catch (error) {
							if (!isSqliteBusyError(error)) {
								return yield* toStoreError(error, "SQLite BEGIN IMMEDIATE failed", "begin_failed");
							}
							const delayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt - 1];
							if (delayMs === undefined) {
								return yield* new BusyBeforeBeginError({
									message: `SQLite remained busy before BEGIN IMMEDIATE after ${attempt} attempts`,
									attempts: attempt,
									cause: error,
								});
							}
							busyRetries += 1;
							yield* clock.sleep(Duration.millis(delayMs));
						}
					}
				},
			);

			const runCheckpointSync = (mode: "PASSIVE" | "TRUNCATE"): CheckpointResult => {
				const row = db.query<CheckpointResult, []>(`PRAGMA wal_checkpoint(${mode})`).get();
				if (!row) {
					throw new StoreError({
						code: "checkpoint_missing_result",
						message: `PRAGMA wal_checkpoint(${mode}) returned no row`,
					});
				}
				return row;
			};

			const restartWalLogSync = (cp: CheckpointResult, fenceCheck: FenceCheckFn | undefined) => {
				if (profile === "service" || profile === "rollback") return;
				if (cp.busy !== 0 || cp.log <= 0 || cp.checkpointed !== cp.log) return;
				try {
					db.exec("BEGIN IMMEDIATE");
				} catch (error) {
					if (isSqliteBusyError(error)) return;
					throw error;
				}
				try {
					if (fenceCheck) withTx(fenceCheck);
					const version =
						db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
					// external(https://sqlite.org/src/info/ff5be73dee): rewriting page 1 via PRAGMA user_version after a complete WAL checkpoint restarts the WAL header inside the checkpoint barrier so the next commit does not pay an extra header sync.
					db.exec(`PRAGMA user_version = ${version}`);
					db.exec("COMMIT");
				} catch (error) {
					rollbackQuietly();
					throw error;
				}
			};

			const fenceOr =
				(message: string, code: string) =>
				(error: unknown): StoreError | FenceSupersededError =>
					error instanceof FenceSupersededError ? error : toStoreError(error, message, code);

			const readQueryOnly = <A>(fn: (tx: SqliteReadSyncTx) => A): Effect.Effect<A, StoreError> =>
				exclusive(
					Effect.try({
						try: () => {
							if (closed) throw closedError();
							db.exec("PRAGMA query_only = ON");
							try {
								db.exec("BEGIN");
								try {
									const value = withTx(fn);
									db.exec("COMMIT");
									return value;
								} catch (error) {
									rollbackQuietly();
									throw error;
								}
							} finally {
								db.exec("PRAGMA query_only = OFF");
							}
						},
						catch: (error) => toStoreError(error, "SQLite query_only read failed", "read_failed"),
					}),
				);

			const writeImmediate: SqliteConnection["writeImmediate"] = (fn, writeOptions) =>
				exclusive(
					Effect.gen(function* () {
						yield* ensureOpen;
						yield* beginImmediate;
						const fenceCheck =
							writeOptions?.checkFence ??
							(writeOptions?.skipDefaultFence ? undefined : options.checkFence);
						const result = yield* Effect.try({
							try: () =>
								withTx((tx) => {
									fenceCheck?.(tx);
									return fn(tx);
								}),
							catch: (error) => {
								rollbackQuietly();
								return error instanceof FenceSupersededError || error instanceof StoreError
									? error
									: toStoreError(error, "SQLite transaction callback failed", "transaction_failed");
							},
						});
						yield* Effect.try({
							try: commitSync,
							catch: (error) => error as CommitOutcomeUnknownError,
						});
						return result;
					}),
				);

			const checkpoint: SqliteConnection["checkpoint"] = (mode, cpOptions) =>
				exclusive(
					Effect.try({
						try: () => {
							if (closed) throw closedError();
							const result = runCheckpointSync(mode);
							if (mode === "PASSIVE" && cpOptions?.restartLog === true) {
								restartWalLogSync(result, cpOptions.checkFence ?? options.checkFence);
							}
							return result;
						},
						catch: fenceOr(`SQLite wal_checkpoint(${mode}) failed`, "checkpoint_failed"),
					}),
				);

			const checkpointBeforeEffect: SqliteConnection["checkpointBeforeEffect"] = (cpOptions) =>
				exclusive(
					Effect.gen(function* () {
						yield* ensureOpen;
						if (profile !== "fast") return undefined;
						const fenceCheck = cpOptions?.checkFence ?? options.checkFence;
						if (fenceCheck) {
							yield* beginImmediate;
							yield* Effect.try({
								try: () => {
									try {
										withTx(fenceCheck);
									} finally {
										rollbackQuietly();
									}
								},
								catch: fenceOr("Fence check failed before effect checkpoint", "fence_failed"),
							});
						}
						const result = yield* Effect.try({
							try: () => runCheckpointSync("PASSIVE"),
							catch: (error) =>
								toStoreError(error, "SQLite effect barrier checkpoint failed", "checkpoint_failed"),
						});
						if (result.busy !== 0 || result.log < 0 || result.log !== result.checkpointed) {
							return yield* new StoreError({
								code: "checkpoint_incomplete",
								message: `SQLite fast-profile PASSIVE checkpoint incomplete (busy=${result.busy}, log=${result.log}, checkpointed=${result.checkpointed})`,
							});
						}
						if (cpOptions?.restartLog === true) {
							yield* Effect.try({
								try: () => restartWalLogSync(result, fenceCheck),
								catch: fenceOr("SQLite fast-profile WAL restart failed", "checkpoint_failed"),
							});
						}
						return result;
					}),
				);

			const releaseHandleSync = (): void => {
				try {
					db.close();
				} finally {
					openPaths.delete(canonicalFile);
					openInodes.delete(inodeKey);
					lease?.release();
				}
			};

			const close: Effect.Effect<void, StoreError> = exclusive(
				Effect.try({
					try: () => {
						if (closed) return;
						cache.finalizeAll();
						db.exec("PRAGMA optimize");
						if (profile !== "rollback") {
							if (process.platform === "darwin") {
								db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 0);
							}
							const cp = runCheckpointSync("TRUNCATE");
							if (cp.busy !== 0) {
								throw new StoreError({
									code: "checkpoint_busy_on_close",
									message: `SQLite TRUNCATE checkpoint busy on clean close (busy=${cp.busy}, log=${cp.log}, checkpointed=${cp.checkpointed})`,
								});
							}
						}
						closed = true;
						releaseHandleSync();
					},
					catch: (error) =>
						toStoreError(error, `Clean close failed for ${canonicalFile}`, "close_failed"),
				}),
			);

			const discard: Effect.Effect<void> = Effect.uninterruptible(
				Effect.sync(() => {
					if (closed) return;
					closed = true;
					try {
						try {
							cache.finalizeAll();
						} finally {
							releaseHandleSync();
						}
					} catch {
						// invariant(01-effect-v4-core-layers-protocol-store §Store): discard finalizer must never fail; releaseHandleSync releases the inode registry and lease even when close throws.
					}
				}),
			);

			const _internalRunEffectTx = <A, E, R>(
				mode: "read" | "write",
				run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
			): Effect.Effect<A, E | SqlError, R> =>
				exclusive(
					Effect.gen(function* () {
						if (closed) {
							return yield* new SqlError({
								code: "database_closed",
								message: closedError().message,
							});
						}
						let active = true;
						const stmt = (sql: string) => {
							if (!active) throw new Error("SQLite transaction has ended");
							return cache.prepare(sql);
						};
						const sqlTx = (readOnly: boolean): SqlTransaction => ({
							run: (sql, ...bindings) =>
								Effect.try({
									try: () => {
										const prepared = stmt(sql);
										if (readOnly) throw new Error("Writes are disallowed inside readTransaction");
										prepared.run(...bindings);
									},
									catch: (error) => toSqlError(error, sql),
								}),
							get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
								Effect.try({
									try: () => Option.fromNullishOr(stmt(sql).get(...bindings) as T | null),
									catch: (error) => toSqlError(error, sql),
								}),
							all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
								Effect.try({
									try: () => stmt(sql).all(...bindings) as T[],
									catch: (error) => toSqlError(error, sql),
								}),
						});

						if (mode === "read") {
							// invariant(01-effect-v4-core-layers-protocol-store §Store): bracket PRAGMA query_only with Effect.acquireUseRelease so typed failures, defects, and interruption always restore PRAGMA query_only = OFF.
							return yield* Effect.acquireUseRelease(
								Effect.try({
									try: () => {
										db.exec("PRAGMA query_only = ON");
										try {
											db.exec("BEGIN");
										} catch (beginError) {
											db.exec("PRAGMA query_only = OFF");
											throw beginError;
										}
									},
									catch: (error) => toSqlError(error),
								}),
								() =>
									run(sqlTx(true)).pipe(
										Effect.tap(() =>
											Effect.try({
												try: () => {
													active = false;
													if (db.inTransaction) db.exec("COMMIT");
												},
												catch: (error) => toSqlError(error),
											}),
										),
									),
								() =>
									Effect.sync(() => {
										active = false;
										rollbackQuietly();
										try {
											db.exec("PRAGMA query_only = OFF");
										} catch {
											// invariant(01-effect-v4-core-layers-protocol-store §Store): always attempt query_only restoration in release.
										}
									}),
							);
						}

						yield* beginImmediate.pipe(Effect.mapError((error) => toSqlError(error)));
						const fenceCheck = options.checkFence;
						if (fenceCheck) {
							yield* Effect.try({
								try: () => withTx(fenceCheck),
								catch: (error) => {
									rollbackQuietly();
									return toSqlError(error);
								},
							});
						}
						const exit = yield* Effect.exit(run(sqlTx(false)));
						active = false;
						if (Exit.isFailure(exit)) {
							rollbackQuietly();
							return yield* Effect.failCause(exit.cause);
						}
						yield* Effect.try({ try: commitSync, catch: (error) => toSqlError(error) });
						return exit.value;
					}),
				);

			return {
				path: canonicalFile,
				profile,
				rawDatabase: db,
				readQueryOnly,
				writeImmediate,
				checkpoint,
				checkpointBeforeEffect,
				close,
				discard,
				isClosed: () => closed,
				metrics: () => ({ commits, busyRetries, totalCommitMs, maxCommitMs }),
				_internalRunEffectTx,
			};
		}),
		(conn) => conn.discard,
	);
}

export function bunSqliteToSqlExecutor(connection: SqliteConnection): SqlExecutor {
	return {
		transaction: <A, E, R>(run: (tx: SqlTransaction) => Effect.Effect<A, E, R>) =>
			connection._internalRunEffectTx("write", run),
		readTransaction: <A, E, R>(run: (tx: SqlTransaction) => Effect.Effect<A, E, R>) =>
			connection._internalRunEffectTx("read", run),
	};
}

export function isDatabaseOpenInProcess(path: string): boolean {
	if (openPaths.has(path)) return true;
	try {
		const id = inodeKeyOf(path);
		return id !== undefined && openInodes.has(id);
	} catch {
		return false;
	}
}
