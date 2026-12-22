import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { SqlError } from "@hudson/shared/sql";
import type * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import {
	BusyBeforeBeginError,
	CommitOutcomeUnknownError,
	FenceSupersededError,
	PragmaMismatchError,
	PrivatePathError,
	StoreError,
} from "./errors.ts";
import {
	assertPrivateDirectorySync,
	openPrivateFileSync,
	readProcessIdentitySync,
	syncDirectorySync,
} from "./fs.ts";
import { THREAD_APPLICATION_ID } from "./schema-v1.ts";

export type DurabilityProfile = "safe" | "fast" | "strict" | "rollback";
export type DatabaseProfile = "service" | DurabilityProfile;
export type BootRecoveryKind = "clean" | "same_boot_dirty" | "cross_boot_dirty" | "corrupt";
export interface CheckpointResult {
	readonly busy: number;
	readonly log: number;
	readonly checkpointed: number;
}

export const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 16_777_216;
const STATEMENT_CACHE_MAX_SIZE = 256;
const WAL_QUIET_DELAY_MS = 2_000;
const WAL_MAX_DIRTY_WINDOW_MS = 8_000;
const WAL_PAGE_TRIGGER_THRESHOLD = 1_000;
const WAL_RETRY_BASE_MS = 250;
const WAL_RETRY_MAX_MS = 2_000;
const WAL_CHECKPOINT_BUSY_MS = 100;

export class StatementCache {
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

export function verifyPragma(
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
export const setAndVerifyPragma = (
	db: Database,
	name: string,
	sqlValue: string | number,
	expected: string | number = sqlValue,
): void => verifyPragma(db, name, expected, sqlValue);
function validateThreadSchemaSafety(db: Database): void {
	setAndVerifyPragma(db, "trusted_schema", 0);
	setAndVerifyPragma(db, "cell_size_check", 1);
	for (const row of db
		.query<{ type: string; name: string; tbl_name: string }, []>(
			"SELECT type, name, tbl_name FROM main.sqlite_schema WHERE type IN ('trigger', 'view')",
		)
		.all()) {
		if (row.type === "trigger")
			throw new StoreError({
				code: "unexpected_trigger",
				message: `Thread database contains unexpected trigger "${row.name}" on "${row.tbl_name}"`,
			});
		db.prepare(`SELECT * FROM main."${row.name.replaceAll('"', '""')}"`).finalize();
	}
}
export function applyAndVerifyPragmas(
	db: Database,
	profile: DatabaseProfile,
	bootRecovery?: BootRecoveryKind,
): void {
	if (profile !== "service") validateThreadSchemaSafety(db);
	else {
		setAndVerifyPragma(db, "trusted_schema", 0);
		setAndVerifyPragma(db, "cell_size_check", 1);
	}
	setAndVerifyPragma(db, "busy_timeout", SQLITE_BUSY_TIMEOUT_MS);
	if (profile !== "service") {
		const empty = db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get() === null;
		setAndVerifyPragma(db, "page_size", 4096);
		if (empty) setAndVerifyPragma(db, "auto_vacuum", "INCREMENTAL", 2);
		else verifyPragma(db, "auto_vacuum", 2);
		if (empty) setAndVerifyPragma(db, "application_id", THREAD_APPLICATION_ID);
		else verifyPragma(db, "application_id", THREAD_APPLICATION_ID);
	}
	const isRollback = profile === "rollback";
	setAndVerifyPragma(
		db,
		"journal_mode",
		isRollback ? "DELETE" : "WAL",
		isRollback ? "delete" : "wal",
	);
	if (!isRollback && (bootRecovery === "cross_boot_dirty" || bootRecovery === "corrupt")) {
		setAndVerifyPragma(db, "synchronous", 2);
		if (process.platform === "darwin") setAndVerifyPragma(db, "fullfsync", 1);
		if (bootRecovery === "corrupt") db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
	}
	setAndVerifyPragma(db, "synchronous", isRollback ? 3 : profile === "strict" ? 2 : 1);
	setAndVerifyPragma(db, "foreign_keys", 1);
	setAndVerifyPragma(db, "journal_size_limit", SQLITE_JOURNAL_SIZE_LIMIT_BYTES);
	if (process.platform === "darwin" || profile !== "service")
		setAndVerifyPragma(db, "checkpoint_fullfsync", 1);
	if (!isRollback) setAndVerifyPragma(db, "wal_autocheckpoint", 0);
	if (profile !== "service") {
		setAndVerifyPragma(db, "fullfsync", profile === "strict" ? 1 : 0);
		setAndVerifyPragma(db, "temp_store", 2);
		setAndVerifyPragma(db, "mmap_size", 0);
	}
}

export function applyReaderPragmas(db: Database): void {
	for (const [k, v] of Object.entries({
		trusted_schema: 0,
		cell_size_check: 1,
		busy_timeout: SQLITE_BUSY_TIMEOUT_MS,
		query_only: 1,
		foreign_keys: 1,
		journal_size_limit: SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
		temp_store: 2,
		mmap_size: 0,
	}))
		setAndVerifyPragma(db, k, v);
}

export function prepareWalBootStateSync(canonicalFile: string): {
	readonly currentBootId: string;
	readonly recoveryKind: BootRecoveryKind;
	readonly sidecarPath: string;
} {
	const sidecarPath = join(dirname(canonicalFile), `.${basename(canonicalFile)}.boot-state`);
	let currentBootId = "unknown-boot";
	try {
		currentBootId = readProcessIdentitySync(process.pid).bootId;
	} catch {}
	if (!fs.lstatSync(sidecarPath, { throwIfNoEntry: false }))
		return { currentBootId, recoveryKind: "clean", sidecarPath };
	try {
		const fd = openPrivateFileSync(sidecarPath, fs.constants.O_RDONLY, dirname(canonicalFile));
		let text = "";
		try {
			text = fs.readFileSync(fd, "utf8");
		} finally {
			fs.closeSync(fd);
		}
		const lines = text.trim().split("\n");
		const [v, bootLine = "", stateLine = ""] = lines;
		if (
			lines.length !== 3 ||
			v !== "v1" ||
			!bootLine.startsWith("boot:") ||
			!stateLine.startsWith("state:")
		)
			return { currentBootId, recoveryKind: "corrupt", sidecarPath };
		const state = stateLine.slice(6);
		if (state === "clean") return { currentBootId, recoveryKind: "clean", sidecarPath };
		if (state === "open")
			return {
				currentBootId,
				recoveryKind: bootLine.slice(5) === currentBootId ? "same_boot_dirty" : "cross_boot_dirty",
				sidecarPath,
			};
		return { currentBootId, recoveryKind: "corrupt", sidecarPath };
	} catch {
		return { currentBootId, recoveryKind: "corrupt", sidecarPath };
	}
}

export function writeWalBootStateSync(
	sidecarPath: string,
	bootId: string,
	state: "open" | "clean",
	stopAt: string,
): void {
	const dir = assertPrivateDirectorySync(dirname(sidecarPath), stopAt).canonicalPath;
	const target = join(dir, basename(sidecarPath));
	const tmp = join(
		dir,
		`.${basename(sidecarPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const payload = `v1\nboot:${bootId}\nstate:${state}\n`;
	let renamed = false;
	const fd = fs.openSync(
		tmp,
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
		0o600,
	);
	try {
		fs.fchmodSync(fd, 0o600);
		fs.writeFileSync(fd, payload, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmp, target);
		renamed = true;
		try {
			syncDirectorySync(dir);
		} catch {}
	} finally {
		if (!renamed) fs.rmSync(tmp, { force: true });
	}
}

export function fsyncFileIfExistsSync(filePath: string): void {
	if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return;
	const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

export interface WalCheckpointerHandle {
	readonly beginWrite: () => void;
	readonly endWrite: () => void;
	readonly notifyCommit: () => void;
	readonly fsyncWalSync: () => void;
	readonly shutdownFence: () => Effect.Effect<{
		readonly commits: number;
		readonly activeWriters: number;
	}>;
	readonly activeWriters: () => number;
	readonly commits: () => number;
}

export function startWalCheckpointer(input: {
	readonly canonicalFile: string;
	readonly clock: Clock.Clock;
	readonly runPassive: () => Effect.Effect<CheckpointResult | undefined, never>;
	readonly isClosed: () => boolean;
}): Effect.Effect<WalCheckpointerHandle, never, Scope.Scope> {
	return Effect.gen(function* () {
		const walPath = `${input.canonicalFile}-wal`;
		let dirty = false;
		let firstDirtyMs: number | null = null;
		let lastCommitMs = 0;
		let commits = 0;
		let checkpointedPages = 0;
		let walPages = 0;
		let activeWriters = 0;
		let shutdownFenced = false;
		let stopped = false;
		let walParentSynced = false;
		let retryMs = WAL_RETRY_BASE_MS;
		let wakeDeferred = yield* Deferred.make<void>();
		const wake = (): void => {
			Deferred.doneUnsafe(wakeDeferred, Exit.void);
		};
		const fsyncWalSync = (): void => {
			fsyncFileIfExistsSync(walPath);
			if (!walParentSynced) {
				try {
					syncDirectorySync(dirname(input.canonicalFile));
					walParentSynced = true;
				} catch {}
			}
		};
		const loop: Fiber.Fiber<void, never> = yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					if (stopped || shutdownFenced || input.isClosed()) return yield* Effect.interrupt;
					const currentWake = wakeDeferred;
					wakeDeferred = yield* Deferred.make<void>();
					if (!dirty) {
						yield* Deferred.await(currentWake);
						return;
					}
					const nowMs = input.clock.currentTimeMillisUnsafe();
					const targetAt = Math.min(
						lastCommitMs + WAL_QUIET_DELAY_MS,
						(firstDirtyMs ?? nowMs) + WAL_MAX_DIRTY_WINDOW_MS,
					);
					if (walPages - checkpointedPages < WAL_PAGE_TRIGGER_THRESHOLD && targetAt > nowMs) {
						yield* Effect.raceFirst(
							Deferred.await(currentWake),
							input.clock.sleep(Duration.millis(Math.max(10, targetAt - nowMs))),
						);
					}
					if (stopped || shutdownFenced || input.isClosed()) return;
					const cp = yield* input.runPassive();
					if (!cp) return;
					if (cp.busy === 0 && cp.checkpointed >= cp.log) {
						dirty = false;
						firstDirtyMs = null;
						checkpointedPages = cp.checkpointed;
						walPages = 0;
						retryMs = WAL_RETRY_BASE_MS;
					} else {
						// invariant(07-durable-runtime §1.2): when a long-lived reader pins WAL frames, fsync -wal directly so power-loss rollback stays <= 10s without blocking readers.
						fsyncWalSync();
						checkpointedPages = cp.checkpointed;
						firstDirtyMs = input.clock.currentTimeMillisUnsafe();
						const delay = retryMs;
						retryMs = Math.min(WAL_RETRY_MAX_MS, retryMs * 2);
						yield* Effect.raceFirst(
							Deferred.await(wakeDeferred),
							input.clock.sleep(Duration.millis(delay)),
						);
					}
				}),
			).pipe(Effect.ignore),
		);

		return {
			beginWrite: () => {
				activeWriters += 1;
			},
			endWrite: () => {
				activeWriters = Math.max(0, activeWriters - 1);
			},
			notifyCommit: () => {
				const nowMs = input.clock.currentTimeMillisUnsafe();
				dirty = true;
				firstDirtyMs ??= nowMs;
				lastCommitMs = nowMs;
				commits += 1;
				try {
					walPages = Math.floor(fs.statSync(walPath).size / 4096);
				} catch {
					walPages += 1;
				}
				if (
					walPages - checkpointedPages >= WAL_PAGE_TRIGGER_THRESHOLD ||
					commits === 1 ||
					walPages <= 1
				)
					wake();
			},
			fsyncWalSync,
			shutdownFence: () =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						shutdownFenced = true;
						stopped = true;
						wake();
						yield* Fiber.interrupt(loop).pipe(Effect.ignore);
						return { commits, activeWriters };
					}),
				),
			activeWriters: () => activeWriters,
			commits: () => commits,
		};
	});
}

export function runPassiveCheckpointLowBusySync(db: Database): CheckpointResult {
	db.exec(`PRAGMA busy_timeout = ${WAL_CHECKPOINT_BUSY_MS}`);
	try {
		const passive = db.query<CheckpointResult, []>("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {
			busy: 1,
			log: 0,
			checkpointed: 0,
		};
		if (passive.busy === 0 && passive.checkpointed >= passive.log && passive.log > 0) {
			const truncated = db.query<CheckpointResult, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
			if (truncated && truncated.busy === 0) return truncated;
		}
		return passive;
	} finally {
		db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
	}
}

export function openReadOnlyHandle(canonicalFile: string): {
	readonly db: Database;
	readonly cache: StatementCache;
} {
	const db = new Database(canonicalFile, { strict: true, readonly: true });
	try {
		applyReaderPragmas(db);
		return { db, cache: new StatementCache(db) };
	} catch (error) {
		try {
			db.close();
		} catch {}
		throw error;
	}
}

export const isSqliteBusyError = (error: unknown): boolean =>
	error instanceof Error &&
	(("code" in error &&
		typeof error.code === "string" &&
		(error.code === "SQLITE_BUSY" || error.code.startsWith("SQLITE_BUSY_"))) ||
		/database is locked|SQLITE_BUSY/iu.test(error.message));

export const isErrnoCode = (error: unknown, code: string) =>
	typeof error === "object" &&
	error !== null &&
	"code" in error &&
	(error as { code?: unknown }).code === code;

export const isRetryablePragmaBusyError = (error: unknown): boolean =>
	isSqliteBusyError(error) ||
	(error instanceof PragmaMismatchError &&
		(isSqliteBusyError(error.cause) ||
			(error.name === "journal_mode" && error.expected === "wal" && error.actual === "delete")));

const HISTOGRAM_BUCKETS = 160;
const SUB_BUCKETS = 4;

export interface LockHistogramSnapshot {
	readonly count: number;
	readonly totalMs: number;
	readonly maxMs: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly p99Ms: number;
	readonly buckets: readonly number[];
}

export interface SqliteLockHistograms {
	readonly writeWait: LockHistogramSnapshot;
	readonly writeHold: LockHistogramSnapshot;
	readonly readWait: LockHistogramSnapshot;
	readonly readHold: LockHistogramSnapshot;
}

class LockHistogram {
	private readonly counts = new Uint32Array(HISTOGRAM_BUCKETS);
	private totalCount = 0;
	private totalNs = 0n;
	private maxNs = 0n;

	private bucketFor(us: number): number {
		if (us < 1) return 0;
		const exp = Math.min(38, Math.floor(Math.log2(us)));
		const base = 1 << exp;
		const frac = Math.min(
			SUB_BUCKETS - 1,
			Math.floor(((us - base) * SUB_BUCKETS) / Math.max(1, base)),
		);
		return Math.min(HISTOGRAM_BUCKETS - 1, 1 + exp * SUB_BUCKETS + frac);
	}

	private upperMsForBucket(bucket: number): number {
		if (bucket <= 0) return 0.001;
		const idx = bucket - 1;
		const exp = Math.floor(idx / SUB_BUCKETS);
		const sub = idx % SUB_BUCKETS;
		const us = (1 << exp) * (1 + (sub + 1) / SUB_BUCKETS);
		return us / 1_000;
	}

	record(durationNs: bigint): void {
		const ns = durationNs < 0n ? 0n : durationNs;
		const idx = this.bucketFor(Number(ns) / 1_000);
		this.counts[idx] = (this.counts[idx] ?? 0) + 1;
		this.totalCount += 1;
		this.totalNs += ns;
		if (ns > this.maxNs) this.maxNs = ns;
	}

	private quantileMs(q: number): number {
		if (this.totalCount === 0) return 0;
		const target = Math.ceil(this.totalCount * q);
		let seen = 0;
		for (let i = 0; i < HISTOGRAM_BUCKETS; i++) {
			seen += this.counts[i] ?? 0;
			if (seen >= target) return Math.min(Number(this.maxNs) / 1_000_000, this.upperMsForBucket(i));
		}
		return Number(this.maxNs) / 1_000_000;
	}

	snapshot(): LockHistogramSnapshot {
		return {
			count: this.totalCount,
			totalMs: Number(this.totalNs) / 1_000_000,
			maxMs: Number(this.maxNs) / 1_000_000,
			p50Ms: this.quantileMs(0.5),
			p95Ms: this.quantileMs(0.95),
			p99Ms: this.quantileMs(0.99),
			buckets: Array.from(this.counts),
		};
	}
}

export function createLockStats() {
	const writeWait = new LockHistogram();
	const writeHold = new LockHistogram();
	const readWait = new LockHistogram();
	const readHold = new LockHistogram();
	return {
		measure<A, E, R>(
			kind: "write" | "read",
			sem: Semaphore.Semaphore,
			clock: Clock.Clock,
			effect: Effect.Effect<A, E, R>,
		): Effect.Effect<A, E, R> {
			const waitHist = kind === "write" ? writeWait : readWait;
			const holdHist = kind === "write" ? writeHold : readHold;
			return Effect.suspend(() => {
				const enqueuedNs = clock.monotonicTimeNanosUnsafe();
				return sem.withPermit(
					Effect.suspend(() => {
						const acquiredNs = clock.monotonicTimeNanosUnsafe();
						waitHist.record(acquiredNs - enqueuedNs);
						return effect.pipe(
							Effect.ensuring(
								Effect.sync(() => {
									holdHist.record(clock.monotonicTimeNanosUnsafe() - acquiredNs);
								}),
							),
						);
					}),
				);
			});
		},
		snapshot: (): SqliteLockHistograms => ({
			writeWait: writeWait.snapshot(),
			writeHold: writeHold.snapshot(),
			readWait: readWait.snapshot(),
			readHold: readHold.snapshot(),
		}),
	};
}

export function assertPrivateDbFileIfPresent(path: string, allowRepairNew: boolean): void {
	const stat = fs.lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	const fail = (
		code: "symlink" | "not_regular_file" | "bad_owner" | "bad_mode",
		message: string,
	) => {
		throw new PrivatePathError({ path, code, message });
	};
	if (stat.isSymbolicLink()) fail("symlink", `Refusing to open symbolic link SQLite file: ${path}`);
	if (!stat.isFile()) fail("not_regular_file", `Expected regular SQLite file at ${path}`);
	if (stat.uid !== process.getuid?.())
		fail("bad_owner", `Unexpected owner uid ${stat.uid} on SQLite file ${path}`);
	if ((stat.mode & 0o7777) === 0o600) return;
	if (!allowRepairNew)
		fail(
			"bad_mode",
			`Refusing to open SQLite file ${path} with insecure mode 0${(stat.mode & 0o7777).toString(8)}; expected 0600`,
		);
	fs.chmodSync(path, 0o600);
	if ((fs.lstatSync(path).mode & 0o7777) !== 0o600)
		fail("bad_mode", `Newly created SQLite file ${path} has insecure mode; expected 0600`);
}

export function toSqlError(error: unknown, sql?: string): SqlError {
	if (error instanceof SqlError) return error;
	const rawCode =
		error instanceof Error && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	const code =
		rawCode ??
		(error instanceof FenceSupersededError
			? "fence_superseded"
			: error instanceof BusyBeforeBeginError
				? "busy_before_begin"
				: error instanceof CommitOutcomeUnknownError
					? "commit_outcome_unknown"
					: undefined);
	return new SqlError({
		message: error instanceof Error ? error.message : String(error),
		...(code !== undefined ? { code } : {}),
		...(sql !== undefined ? { sql } : {}),
	});
}
