import type { Database } from "bun:sqlite";
import { QUERY_CACHE_MAX_AGE_MS } from "./persistence.ts";

const DEFAULT_SQLITE_CACHE_BUDGET_BYTES = 64 * 1024 * 1024;
const INCREMENTAL_VACUUM_PAGES = 2048;

export const SQLITE_CACHE_PRE_DDL = [
	"PRAGMA auto_vacuum = INCREMENTAL;",
	"PRAGMA journal_mode = WAL;",
	"PRAGMA journal_size_limit = 16777216;",
	"PRAGMA foreign_keys = ON;",
] as const;

export const SQLITE_CORE_SCHEMA_DDL = [
	`CREATE TABLE IF NOT EXISTS schema_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS leases (
		lock_name TEXT PRIMARY KEY,
		owner_id TEXT,
		election_generation INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS pending_wipe (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		started_at INTEGER NOT NULL,
		reason TEXT NOT NULL,
		completed_at INTEGER,
		PRIMARY KEY (account_id, principal_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS outbox (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		receipt_target_key TEXT,
		host_id TEXT NOT NULL,
		thread_key TEXT NOT NULL,
		thread_id TEXT,
		local_id TEXT,
		lane TEXT NOT NULL,
		operation_kind TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		status TEXT NOT NULL,
		revision INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		no_delivery_count INTEGER NOT NULL,
		error_message TEXT,
		receipt_json TEXT,
		created_thread_id TEXT,
		mailbox_eligible INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, request_id)
	) STRICT;`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_order ON outbox (account_id, principal_id, seq);`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_thread ON outbox (account_id, principal_id, host_id, thread_key, seq);`,
	`CREATE TABLE IF NOT EXISTS drafts (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		thread_key TEXT NOT NULL,
		text TEXT NOT NULL,
		revision INTEGER NOT NULL,
		departure_generation INTEGER NOT NULL,
		attachments_json TEXT NOT NULL,
		review_comments_json TEXT NOT NULL,
		conflict_signature TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, thread_key)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS queue_actions (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		action_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		thread_key TEXT NOT NULL,
		submission_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		phase TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, action_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS ui_receipts (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		operation_kind TEXT NOT NULL,
		target_key TEXT NOT NULL,
		request_id TEXT NOT NULL,
		status TEXT NOT NULL,
		revision INTEGER NOT NULL,
		created_id TEXT,
		detail_json TEXT,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, operation_kind, target_key, request_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS prefs (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		raw_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS query_cache (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		cache_key TEXT NOT NULL,
		value_json TEXT NOT NULL,
		saved_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, cache_key)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS personal_attention (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		item_id TEXT NOT NULL,
		until INTEGER,
		updated_at INTEGER NOT NULL,
		cleared INTEGER NOT NULL,
		synced INTEGER NOT NULL,
		pending_request_id TEXT,
		PRIMARY KEY (account_id, principal_id, item_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS departure_witness (
		account_id TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		witness_key TEXT NOT NULL,
		raw_hash TEXT NOT NULL,
		recorded_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, principal_id, witness_key)
	) STRICT;`,
] as const;

export const SQLITE_CACHE_SCHEMA_DDL = [
	`CREATE TABLE IF NOT EXISTS cache_held (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		bytes INTEGER NOT NULL DEFAULT 0
	) STRICT;`,
	`INSERT INTO cache_held (id, bytes) VALUES (1, 0) ON CONFLICT(id) DO NOTHING;`,
	`CREATE TABLE IF NOT EXISTS cache_meta (
		scope_key TEXT PRIMARY KEY,
		budget_bytes INTEGER NOT NULL,
		window_turns INTEGER NOT NULL DEFAULT 3,
		directory_paged INTEGER NOT NULL DEFAULT 0
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS cache_threads (
		scope_key TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		wanted INTEGER NOT NULL DEFAULT 1,
		viewed_at INTEGER NOT NULL DEFAULT 0,
		needs_level INTEGER NOT NULL DEFAULT 0,
		held_from INTEGER NOT NULL DEFAULT 0,
		byte_size INTEGER NOT NULL DEFAULT 0,
		payload_json TEXT NOT NULL,
		PRIMARY KEY (scope_key, thread_id)
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS cache_turns (
		scope_key TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		byte_size INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (scope_key, thread_id, seq),
		FOREIGN KEY (scope_key, thread_id) REFERENCES cache_threads(scope_key, thread_id) ON DELETE CASCADE
	) STRICT;`,
	`CREATE TABLE IF NOT EXISTS cache_rows (
		scope_key TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		tbl TEXT NOT NULL CHECK (tbl IN ('body', 'fetch')),
		level INTEGER NOT NULL,
		byte_size INTEGER NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (scope_key, thread_id, seq, tbl, level),
		FOREIGN KEY (scope_key, thread_id, seq) REFERENCES cache_turns(scope_key, thread_id, seq) ON DELETE CASCADE
	) STRICT;`,
	`CREATE INDEX IF NOT EXISTS idx_cache_rows_evict ON cache_rows (scope_key, level, tbl, seq);`,
	`CREATE INDEX IF NOT EXISTS idx_cache_threads_lru ON cache_threads (scope_key, wanted, viewed_at, needs_level);`,
	`CREATE TRIGGER IF NOT EXISTS rows_added AFTER INSERT ON cache_rows BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + NEW.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS rows_dropped AFTER DELETE ON cache_rows BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes - OLD.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS rows_changed AFTER UPDATE OF byte_size ON cache_rows BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + NEW.byte_size - OLD.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS threads_added AFTER INSERT ON cache_threads BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + NEW.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS threads_dropped AFTER DELETE ON cache_threads BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes - OLD.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS threads_changed AFTER UPDATE OF byte_size ON cache_threads BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + NEW.byte_size - OLD.byte_size) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS query_added AFTER INSERT ON query_cache BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + LENGTH(CAST(NEW.value_json AS BLOB))) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS query_dropped AFTER DELETE ON query_cache BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes - LENGTH(CAST(OLD.value_json AS BLOB))) WHERE id = 1;
	END;`,
	`CREATE TRIGGER IF NOT EXISTS query_changed AFTER UPDATE OF value_json ON query_cache BEGIN
		UPDATE cache_held SET bytes = MAX(0, bytes + LENGTH(CAST(NEW.value_json AS BLOB)) - LENGTH(CAST(OLD.value_json AS BLOB))) WHERE id = 1;
	END;`,
] as const;

interface SqliteByteCache {
	readonly evictToBudget: (scopeKey: string, nowMs: number, budgetOverride?: number) => void;
	readonly eraseScope: (scopeKey: string) => void;
	readonly shrink: () => void;
}

export function openSqliteByteCache(
	db: Database,
	defaultBudgetBytes: number = DEFAULT_SQLITE_CACHE_BUDGET_BYTES,
): SqliteByteCache {
	const readHeld = (): number => {
		const row = db.query("SELECT bytes FROM cache_held WHERE id = 1").get() as {
			readonly bytes: number;
		} | null;
		return row?.bytes ?? 0;
	};

	const ensureMeta = (scopeKey: string, budget: number): { windowTurns: number } => {
		db.run(
			`INSERT INTO cache_meta (scope_key, budget_bytes, window_turns, directory_paged)
			 VALUES (?, ?, 3, 0) ON CONFLICT(scope_key) DO NOTHING`,
			[scopeKey, budget],
		);
		const meta = db
			.query("SELECT window_turns FROM cache_meta WHERE scope_key = ?")
			.get(scopeKey) as { readonly window_turns: number } | null;
		return { windowTurns: Math.max(1, meta?.window_turns ?? 3) };
	};

	const evictRowTier = (scopeKey: string, level: number, budget: number): void => {
		for (const tbl of ["body", "fetch"] as const) {
			while (readHeld() > budget) {
				const victim = db
					.query(
						`SELECT r.thread_id, r.seq
						 FROM cache_rows r
						 JOIN cache_threads t ON t.scope_key = r.scope_key AND t.thread_id = r.thread_id
						 WHERE r.scope_key = ? AND r.level = ? AND r.tbl = ?
						 ORDER BY t.viewed_at ASC, r.seq ASC, r.thread_id ASC
						 LIMIT 1`,
					)
					.get(scopeKey, level, tbl) as {
					readonly thread_id: string;
					readonly seq: number;
				} | null;
				if (!victim) break;
				db.run(
					`DELETE FROM cache_rows
					 WHERE scope_key = ? AND thread_id = ? AND seq = ? AND tbl = ? AND level = ?`,
					[scopeKey, victim.thread_id, victim.seq, tbl, level],
				);
			}
		}
	};

	const trimTurnsBeyondWindow = (scopeKey: string, windowTurns: number, budget: number): void => {
		while (readHeld() > budget) {
			const victimThread = db
				.query(
					`SELECT t.thread_id,
					        (SELECT COUNT(*) FROM cache_turns tu WHERE tu.scope_key = t.scope_key AND tu.thread_id = t.thread_id) AS turn_count
					 FROM cache_threads t
					 WHERE t.scope_key = ? AND t.wanted = 1
					   AND (SELECT COUNT(*) FROM cache_turns tu WHERE tu.scope_key = t.scope_key AND tu.thread_id = t.thread_id) > ?
					 ORDER BY t.viewed_at ASC, t.thread_id ASC
					 LIMIT 1`,
				)
				.get(scopeKey, windowTurns) as {
				readonly thread_id: string;
				readonly turn_count: number;
			} | null;
			if (!victimThread) break;
			const excess = victimThread.turn_count - windowTurns;
			const maxRow = db
				.query(
					`SELECT MAX(seq) AS cutoff_seq FROM (
						SELECT seq FROM cache_turns
						WHERE scope_key = ? AND thread_id = ?
						ORDER BY seq ASC LIMIT ?
					)`,
				)
				.get(scopeKey, victimThread.thread_id, excess) as {
				readonly cutoff_seq: number | null;
			} | null;
			if (!maxRow || maxRow.cutoff_seq === null) break;
			db.run(`DELETE FROM cache_turns WHERE scope_key = ? AND thread_id = ? AND seq <= ?`, [
				scopeKey,
				victimThread.thread_id,
				maxRow.cutoff_seq,
			]);
			db.run(
				`UPDATE cache_threads SET held_from = MAX(held_from, ?) WHERE scope_key = ? AND thread_id = ?`,
				[maxRow.cutoff_seq + 1, scopeKey, victimThread.thread_id],
			);
		}
	};

	const evictToBudget = (scopeKey: string, nowMs: number, budgetOverride?: number): void => {
		const budget = Math.max(0, budgetOverride ?? defaultBudgetBytes);
		if (readHeld() <= budget) return;
		const expiredCutoff = nowMs - QUERY_CACHE_MAX_AGE_MS;
		db.run("DELETE FROM query_cache WHERE saved_at > ? OR saved_at < ?", [nowMs, expiredCutoff]);
		if (readHeld() <= budget) {
			db.run(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
			return;
		}
		const meta = ensureMeta(scopeKey, budget);
		evictRowTier(scopeKey, 4, budget);
		evictRowTier(scopeKey, 2, budget);
		trimTurnsBeyondWindow(scopeKey, meta.windowTurns, budget);
		let win = meta.windowTurns;
		while (win > 1 && readHeld() > budget) {
			win -= 1;
			db.run("UPDATE cache_meta SET window_turns = ? WHERE scope_key = ?", [win, scopeKey]);
			trimTurnsBeyondWindow(scopeKey, win, budget);
		}
		while (readHeld() > budget) {
			const coldest = db
				.query(
					`SELECT t.thread_id
					 FROM cache_threads t
					 WHERE t.scope_key = ? AND EXISTS (
					   SELECT 1 FROM cache_turns tu WHERE tu.scope_key = t.scope_key AND tu.thread_id = t.thread_id
					 )
					 ORDER BY t.viewed_at ASC, t.thread_id ASC
					 LIMIT 1`,
				)
				.get(scopeKey) as { readonly thread_id: string } | null;
			if (!coldest) break;
			db.run(
				"UPDATE cache_threads SET wanted = 0, held_from = 0 WHERE scope_key = ? AND thread_id = ?",
				[scopeKey, coldest.thread_id],
			);
			db.run("DELETE FROM cache_turns WHERE scope_key = ? AND thread_id = ?", [
				scopeKey,
				coldest.thread_id,
			]);
		}
		for (const level of [0, 1] as const) {
			while (readHeld() > budget) {
				const dirRow = db
					.query(
						`SELECT thread_id FROM cache_threads
						 WHERE scope_key = ? AND needs_level = ?
						 ORDER BY viewed_at ASC, thread_id ASC
						 LIMIT 1`,
					)
					.get(scopeKey, level) as { readonly thread_id: string } | null;
				if (!dirRow) break;
				db.run("DELETE FROM cache_threads WHERE scope_key = ? AND thread_id = ?", [
					scopeKey,
					dirRow.thread_id,
				]);
				db.run("UPDATE cache_meta SET directory_paged = 1 WHERE scope_key = ?", [scopeKey]);
			}
		}
		while (readHeld() > budget) {
			const qRow = db
				.query(
					"SELECT account_id, principal_id, cache_key FROM query_cache ORDER BY saved_at ASC LIMIT 1",
				)
				.get() as {
				readonly account_id: string;
				readonly principal_id: string;
				readonly cache_key: string;
			} | null;
			if (!qRow) break;
			db.run(
				"DELETE FROM query_cache WHERE account_id = ? AND principal_id = ? AND cache_key = ?",
				[qRow.account_id, qRow.principal_id, qRow.cache_key],
			);
		}
		db.run(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
	};

	const eraseScope = (scopeKey: string): void => {
		db.run("DELETE FROM cache_threads WHERE scope_key = ?", [scopeKey]);
		db.run("DELETE FROM cache_meta WHERE scope_key = ?", [scopeKey]);
		db.run(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
	};

	const shrink = (): void => {
		try {
			db.run(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
			db.run("PRAGMA wal_checkpoint(TRUNCATE);");
		} catch {}
	};

	return { evictToBudget, eraseScope, shrink };
}
