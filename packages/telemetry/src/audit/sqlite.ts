import { Database } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SqlValue } from "@hudson/shared/sql";
import { assertPrivateDirectorySync } from "@hudson/store/fs";
import { acquireServiceLeaseSync } from "@hudson/store/lock";
import * as Effect from "effect/Effect";
import { attempt, chainHas, hasCode, julianMs } from "./common.ts";
import type { AuditError, AuditSegment, AuditSegmentBounds } from "./types.ts";

export interface SyncReadDb {
	readonly get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T | undefined;
	readonly all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) => T[];
}

function makeSyncReadDb(db: Database): SyncReadDb {
	const prepared = <T>(sql: string, use: (stmt: ReturnType<Database["prepare"]>) => T): T => {
		const stmt = db.prepare(sql);
		try {
			return use(stmt);
		} finally {
			stmt.finalize();
		}
	};
	return {
		get: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
			prepared(sql, (stmt) => (stmt.get(...bindings) ?? undefined) as T | undefined),
		all: <T extends object>(sql: string, ...bindings: readonly SqlValue[]) =>
			prepared(sql, (stmt) => stmt.all(...bindings) as T[]),
	};
}

const hasActiveWalOrJournalSync = (dbPath: string): boolean =>
	["-wal", "-journal", "-shm"].some(
		(suffix) => (lstatSync(`${dbPath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0,
	);

function openReadonlyDatabase(path: string, immutable: boolean): Database {
	const open = (asImmutable: boolean): Database => {
		const uri = asImmutable
			? `file:${encodeURI(path).replaceAll("#", "%23").replaceAll("?", "%3F")}?immutable=1`
			: path;
		const db = new Database(uri, { readonly: true, strict: true });
		try {
			db.exec("PRAGMA busy_timeout = 5000");
			db.exec("PRAGMA query_only = ON");
			return db;
		} catch (error) {
			db.close();
			throw error;
		}
	};
	try {
		return open(immutable);
	} catch (error) {
		if (
			immutable ||
			!chainHas(error, hasCode("SQLITE_CANTOPEN")) ||
			hasActiveWalOrJournalSync(path)
		) {
			throw error;
		}
		return open(true);
	}
}

function openReadonlySqlite(
	path: string,
	sealed: boolean,
): { readonly reader: SyncReadDb; readonly close: () => void } {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
		throw new Error(`Invalid audit database identity: ${path}`);
	}
	if (sealed && (stat.mode & 0o777) !== 0o400) {
		throw new Error("Invalid sealed audit file mode or identity");
	}
	const lease = sealed ? undefined : acquireServiceLeaseSync(path, "shared");
	try {
		// workaround(apple-sqlite-readonly-wal): macOS SQLite throws SQLITE_CANTOPEN when opening a cleanly closed WAL database read-only without -shm; use immutable=1 whenever the database is sealed or has no active WAL/SHM/journal companions under the shared lease.
		const db = openReadonlyDatabase(path, sealed || !hasActiveWalOrJournalSync(path));
		return {
			reader: makeSyncReadDb(db),
			close: () => {
				try {
					db.close();
				} finally {
					lease?.release();
				}
			},
		};
	} catch (error) {
		lease?.release();
		throw error;
	}
}

export function withReadonlyDb<A, E>(
	path: string,
	sealed: boolean,
	use: (db: SyncReadDb) => Effect.Effect<A, E>,
): Effect.Effect<A, E | AuditError> {
	return Effect.acquireUseRelease(
		attempt(() => openReadonlySqlite(path, sealed)),
		(handle) => use(handle.reader),
		(handle) => Effect.sync(handle.close),
	);
}

export const readDb = <A>(
	path: string,
	sealed: boolean,
	read: (db: SyncReadDb) => A,
): Effect.Effect<A, AuditError> => withReadonlyDb(path, sealed, (db) => attempt(() => read(db)));

export function listAuditSegments(home: string): AuditSegment[] {
	const dir = join(home, "audit");
	if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
	assertPrivateDirectorySync(dir);
	return readdirSync(dir)
		.filter(
			(name) =>
				name.startsWith("segment-") &&
				!/^segment-[1-9]\d*-[1-9]\d*\.sqlite(?:\.maintenance\.lock|-wal|-shm)$/u.test(name),
		)
		.map((name) => {
			const match = /^segment-([1-9]\d*)-([1-9]\d*)\.sqlite$/u.exec(name);
			if (!match) throw new Error("Invalid audit segment filename");
			const first = Number(match[1]);
			const last = Number(match[2]);
			if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) {
				throw new Error("Invalid audit segment range");
			}
			return { path: join(dir, name), first, last };
		})
		.sort((a, b) => a.first - b.first);
}

export const listSegments = (home: string): Effect.Effect<AuditSegment[], AuditError> =>
	attempt(() => listAuditSegments(home));

export function querySegmentBoundsSync(segment: AuditSegment, db: SyncReadDb): AuditSegmentBounds {
	const range = db.get<{
		firstJd: number | null;
		lastJd: number | null;
		minRequestId: string | null;
		maxRequestId: string | null;
	}>(
		"SELECT min(julianday(at)) AS firstJd, max(julianday(at)) AS lastJd, min(request_id) AS minRequestId, max(request_id) AS maxRequestId FROM audit_records",
	);
	const threads = db.all<{ thread: string }>(
		"SELECT DISTINCT thread FROM audit_records WHERE kind = 'action' AND thread IS NOT NULL",
	);
	return {
		...segment,
		firstAtMs: julianMs(range?.firstJd),
		lastAtMs: julianMs(range?.lastJd),
		minRequestId: range?.minRequestId ?? null,
		maxRequestId: range?.maxRequestId ?? null,
		actionThreads: new Set(threads.map((row) => row.thread)),
	};
}

export const segmentMayHold = (seg: AuditSegmentBounds, ids: readonly string[]): boolean =>
	seg.minRequestId !== null &&
	seg.maxRequestId !== null &&
	ids.some((id) => id >= (seg.minRequestId ?? "") && id <= (seg.maxRequestId ?? ""));
