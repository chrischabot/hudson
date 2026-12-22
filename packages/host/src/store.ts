import { dirname, resolve } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import {
	type EnqueueOutboxInput,
	enqueueOutbox as enqueueSharedOutbox,
	type OutboxError,
	type OutboxPortService,
	type OutboxTable,
	sqlOutboxPort,
} from "@hudson/shared/outbox";
import type { SqlExecutor } from "@hudson/shared/sql";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import {
	bunSqliteToSqlExecutor,
	openSqliteDatabase,
	type SqliteConnection,
	type SqliteLockHistograms,
	type SqliteReadSyncTx,
	type SqliteSyncTx,
} from "@hudson/store/sqlite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { catalogueTables } from "./catalogue-tables.ts";
import { HostStoreError } from "./errors.ts";
import { missionTables } from "./mission-store.ts";

export const HOST_DB_SCHEMA_VERSION = 1 as const;

export function kvPrefixBounds(prefix: string): readonly [string, string] {
	if (prefix.length === 0) {
		throw new RangeError("kvPrefixBounds requires a non-empty prefix");
	}
	const last = prefix.charCodeAt(prefix.length - 1);
	if (last >= 0xffff) {
		throw new RangeError("kvPrefixBounds prefix last code unit cannot exceed 0xfffe");
	}
	return [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`];
}

export const HOST_SQLITE_V1_DDL: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS hudson_host_schema(component TEXT PRIMARY KEY,version INTEGER NOT NULL CHECK(version>=1),min_reader_version INTEGER NOT NULL DEFAULT 1 CHECK(min_reader_version>=1)) STRICT,WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS daemon_meta(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS threads(thread_id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT,staff_id TEXT,kind TEXT NOT NULL CHECK(kind IN('direct','project','chief','errand','helper')),lifecycle TEXT NOT NULL CHECK(lifecycle IN('creating','live','active','parked','archived','erasing','deleted')),title TEXT NOT NULL DEFAULT '',title_source TEXT NOT NULL DEFAULT 'none' CHECK(title_source IN('none','generated','user','owner','auto','project')),role TEXT NOT NULL DEFAULT 'assistant',harness TEXT NOT NULL DEFAULT 'native',model_id TEXT,directory_path TEXT NOT NULL,placement_state TEXT NOT NULL DEFAULT 'here' CHECK(placement_state IN('here','migrating_in','migrating_out','released','moved','stored','quarantined')),placement_epoch INTEGER NOT NULL DEFAULT 1 CHECK(placement_epoch>=1),writer_epoch INTEGER NOT NULL DEFAULT 0 CHECK(writer_epoch>=0),host_id TEXT NOT NULL,moved_to_host_id TEXT,active_conversation_id INTEGER NOT NULL DEFAULT 1 CHECK(active_conversation_id>=1),last_entry_id INTEGER NOT NULL DEFAULT 0 CHECK(last_entry_id>=0),pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN(0,1)),pin_order_key TEXT,summary_rev INTEGER NOT NULL DEFAULT 1 CHECK(summary_rev>=1),published_rev INTEGER NOT NULL DEFAULT 0 CHECK(published_rev>=0),interactive_score INTEGER NOT NULL DEFAULT 0,crash_count INTEGER NOT NULL DEFAULT 0 CHECK(crash_count>=0),crash_window_start_ms INTEGER,retry_after_ms INTEGER,summary_json TEXT NOT NULL DEFAULT '{}',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	...missionTables,
	`CREATE TABLE IF NOT EXISTS host_spawn_reservations(thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,request_json TEXT NOT NULL CHECK(json_valid(request_json)),digest TEXT NOT NULL,created_ms INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('reserved','active')),delivery_id TEXT) STRICT`,
	`CREATE TABLE IF NOT EXISTS change_watches(thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,repository_id TEXT NOT NULL,number INTEGER NOT NULL,conversation_id INTEGER NOT NULL,generation INTEGER NOT NULL,active INTEGER NOT NULL,request_id TEXT NOT NULL,swept_ms INTEGER,woke_request_id TEXT,updated_ms INTEGER NOT NULL,PRIMARY KEY(thread_id,repository_id,number)) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_spaces(space_id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,title TEXT NOT NULL,description TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('ui_spec','html')),pinned INTEGER NOT NULL,refresh_schedule_id TEXT,spec_json TEXT CHECK(spec_json IS NULL OR json_valid(spec_json)),html TEXT,table_count INTEGER NOT NULL,as_of INTEGER,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT`,
	`CREATE TABLE IF NOT EXISTS runner_deadlines(thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,placement_epoch INTEGER NOT NULL,wake_at_ms INTEGER) STRICT`,
	`CREATE INDEX IF NOT EXISTS runner_deadlines_due ON runner_deadlines(wake_at_ms) WHERE wake_at_ms IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_threads_placement ON threads(placement_state, lifecycle, updated_ms DESC)`,
	`CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, lifecycle) WHERE project_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_threads_active_pinned_updated ON threads(pinned DESC, updated_ms DESC) WHERE lifecycle != 'deleted'`,
	`CREATE INDEX IF NOT EXISTS idx_threads_active_updated_id ON threads((updated_ms / 60000) DESC, thread_id DESC) WHERE lifecycle != 'deleted'`,
	`CREATE TABLE IF NOT EXISTS placements(thread_id TEXT PRIMARY KEY,account_id TEXT,host_id TEXT NOT NULL,placement_epoch INTEGER NOT NULL DEFAULT 1 CHECK(placement_epoch>=1),writer_epoch INTEGER NOT NULL DEFAULT 0 CHECK(writer_epoch>=0),state TEXT NOT NULL CHECK(state IN('settled','migrating','stored','released','moved')),migration_id TEXT,peer_host_id TEXT,snapshot_digest TEXT,deadline_ms INTEGER,arbiter_json TEXT NOT NULL DEFAULT '{}',updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS deliveries(seq INTEGER PRIMARY KEY AUTOINCREMENT,delivery_id TEXT NOT NULL UNIQUE,thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,request_id TEXT NOT NULL,request_digest TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('input','wake','message','write','signal','answer','abort')),state TEXT NOT NULL CHECK(state IN('received','held','pending','handed','settled','withdrawn')),hold_reason TEXT,priority INTEGER NOT NULL DEFAULT 0,interactive INTEGER NOT NULL DEFAULT 0 CHECK(interactive IN(0,1)),sender_json TEXT NOT NULL,payload_json TEXT NOT NULL,runner_instance_id TEXT,placement_epoch INTEGER NOT NULL DEFAULT 1 CHECK(placement_epoch>=1),result_json TEXT,received_ms INTEGER NOT NULL,handed_ms INTEGER,settled_ms INTEGER,updated_ms INTEGER NOT NULL) STRICT`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_thread_req ON deliveries(thread_id, request_id)`,
	`CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON deliveries(thread_id, state, seq ASC)`,
	`CREATE INDEX IF NOT EXISTS idx_deliveries_runner ON deliveries(runner_instance_id, state) WHERE runner_instance_id IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS host_schedules(schedule_id TEXT PRIMARY KEY,owner_kind TEXT NOT NULL,owner_id TEXT NOT NULL,job_name TEXT NOT NULL,spec_json TEXT NOT NULL,timezone TEXT NOT NULL DEFAULT 'UTC',jitter_ms INTEGER NOT NULL DEFAULT 0 CHECK(jitter_ms>=0),enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN(0,1)),disabled_reason TEXT,next_due_ms INTEGER,slot_ms INTEGER,last_slot_ms INTEGER,payload_json TEXT NOT NULL DEFAULT '{}',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_host_schedules_due ON host_schedules(enabled, next_due_ms ASC) WHERE enabled = 1`,
	`CREATE TABLE IF NOT EXISTS host_schedule_runs(run_key TEXT PRIMARY KEY,schedule_id TEXT NOT NULL REFERENCES host_schedules(schedule_id) ON DELETE CASCADE,slot_ms INTEGER NOT NULL,request_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('reserved','running','done','failed','skipped')),attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),next_retry_ms INTEGER,payload_json TEXT NOT NULL DEFAULT '{}',result_json TEXT,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_host_schedule_runs_sched ON host_schedule_runs(schedule_id, slot_ms DESC)`,
	`CREATE TABLE IF NOT EXISTS migrations(migration_id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN('source','destination')),thread_id TEXT NOT NULL,account_id TEXT NOT NULL,source_host_id TEXT NOT NULL,destination_host_id TEXT NOT NULL,expected_epoch INTEGER NOT NULL CHECK(expected_epoch>=1),phase TEXT NOT NULL,begin_sent INTEGER NOT NULL DEFAULT 0 CHECK(begin_sent IN(0,1)),cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN(0,1)),watermark_seq INTEGER,snapshot_digest TEXT,manifest_digest TEXT,activation_head INTEGER,retain_until_ms INTEGER,deadline_ms INTEGER NOT NULL,state_json TEXT NOT NULL DEFAULT '{}',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_migrations_thread ON migrations(thread_id, role, updated_ms DESC)`,
	`CREATE TABLE IF NOT EXISTS suspensions(scope TEXT NOT NULL CHECK(scope IN('host','thread','project','profile','agent')),target TEXT NOT NULL,reason TEXT NOT NULL,detail_json TEXT NOT NULL DEFAULT '{}',revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL,CHECK((scope!='host') OR (target='*')),PRIMARY KEY(scope,target,reason)) STRICT,WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS containers(container_host_id TEXT PRIMARY KEY,engine TEXT NOT NULL CHECK(engine IN('docker','apple','fly')),engine_object_id TEXT,image_ref TEXT NOT NULL,desired_state TEXT NOT NULL CHECK(desired_state IN('running','stopped','destroyed')),observed_state TEXT NOT NULL CHECK(observed_state IN('requested','creating','bootstrapping','running','stopping','stopped','starting','failed','lost','destroying','destroyed')),epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch>=1),home_volume TEXT NOT NULL,work_volume TEXT,last_request_id TEXT,last_digest TEXT,journal_json TEXT NOT NULL DEFAULT '{}',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS sandboxes(sandbox_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,provider TEXT NOT NULL,custody TEXT NOT NULL CHECK(custody IN('tools_only','host_kept','self_kept')),provider_handle TEXT,state TEXT NOT NULL CHECK(state IN('requested','provisioning','bootstrapping','running','pausing','paused','resuming','turning_over','releasing','released','failed','lost','destroying','destroyed')),substate TEXT CHECK(substate IS NULL OR substate IN('busy','waiting','idle','resume_after_pause')),epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch>=1),keeper_id TEXT,lease_expires_ms INTEGER,paused_retention_until_ms INTEGER,last_heartbeat_ms INTEGER,budget_json TEXT NOT NULL DEFAULT '{}',journal_json TEXT NOT NULL DEFAULT '{}',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT,WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_sandboxes_thread ON sandboxes(thread_id, state)`,

	`CREATE TABLE IF NOT EXISTS runners (
  runner_instance_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('work', 'view', 'maint', 'custody')),
  pid INTEGER NOT NULL CHECK (pid >= 0),
  boot_id TEXT NOT NULL,
  process_start TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL DEFAULT 0 CHECK (writer_epoch >= 0),
  placement_epoch INTEGER NOT NULL DEFAULT 1 CHECK (placement_epoch >= 1),
  secret_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('spawning', 'connected', 'detached', 'draining', 'exited')),
  release_version TEXT NOT NULL,
  started_ms INTEGER NOT NULL,
  detached_ms INTEGER,
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_runners_thread ON runners(thread_id, state)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_runners_single_active_work ON runners(thread_id) WHERE mode = 'work' AND state IN ('spawning', 'connected', 'detached')`,

	`CREATE TABLE IF NOT EXISTS host_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_key TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL,
  effect TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'done', 'unknown', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  probes INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  lease_until_ms INTEGER NOT NULL DEFAULT 0,
  next_at_ms INTEGER,
  result_json TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL DEFAULT 0
) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_host_outbox_due ON host_outbox(state, priority DESC, next_at_ms ASC, seq ASC)`,

	`CREATE TABLE IF NOT EXISTS export_receipts (
  export_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('thread', 'project', 'account')),
  target_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  archive_path TEXT NOT NULL,
  archive_sha256 TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  audit_digest TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  created_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS removal_journal (
  removal_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('thread_delete', 'account_erase', 'host_remove', 'host_uninstall')),
  target_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  placement_epoch INTEGER,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'draining', 'trashed', 'observed', 'receipted', 'purged', 'completed', 'failed')),
  trash_path TEXT,
  purge_after_ms INTEGER,
  receipt_json TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS project_publications (seq INTEGER PRIMARY KEY, event_key TEXT NOT NULL UNIQUE REFERENCES kv(key)) STRICT`,
	`CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS host_requests (
  request_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'refused')),
  result_json TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS fleet_hosts (
  name TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('ssh', 'container', 'sandbox')),
  host_id TEXT UNIQUE,
  route_json TEXT NOT NULL,
  facts_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL CHECK (state IN ('ready', 'unreachable', 'stopped', 'removed')),
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	...catalogueTables,
]);

type StoreWritePriority = "priority" | "normal";

interface HostStoreMetrics {
	readonly commits: number;
	readonly coalescedOps: number;
	readonly maxBatchSize: number;
	readonly busyRetries: number;
	readonly priorityPromotions: number;
	readonly totalCommitMs: number;
	readonly maxCommitMs: number;
}

interface HostCommitWithOutboxInput<P, A> {
	readonly requestId: string;
	readonly requestDigest?: string;
	readonly outboxKey: string;
	readonly target: string;
	readonly effect: string;
	readonly payload: P;
	readonly priority?: number;
	readonly writePriority?: StoreWritePriority;
	readonly apply: (tx: SqliteSyncTx, nowMs: number) => A;
}

type HostCommitWithOutboxResult<A> =
	| { readonly duplicate: true; readonly resultJson: string | null }
	| { readonly duplicate: false; readonly result: A; readonly outboxKey: string };

interface QueuedWriteOp {
	readonly fn: (tx: SqliteSyncTx, nowMs: number) => unknown;
	readonly priority: StoreWritePriority;
	readonly durable: boolean;
	readonly deferred: Deferred.Deferred<unknown, HostStoreError>;
	readonly clock: Clock.Clock;
}

const HOST_OUTBOX_TABLE: OutboxTable = {
	name: "host_outbox",
	key: "outbox_key",
	payload: "payload_json",
	createdAt: "created_ms",
	nextAt: "next_at_ms",
	leaseUntil: "lease_until_ms",
	result: "result_json",
};

export interface HostStoreWorkerService {
	readonly path: string;
	readonly connection: SqliteConnection;
	readonly sqlExecutor: SqlExecutor;
	readonly write: <A>(
		fn: (tx: SqliteSyncTx, nowMs: number) => A,
		options?: { readonly priority?: StoreWritePriority; readonly durable?: boolean },
	) => Effect.Effect<A, HostStoreError>;
	readonly read: <A>(fn: (tx: SqliteReadSyncTx) => A) => Effect.Effect<A, HostStoreError>;
	readonly commitWithOutbox: <P, A>(
		input: HostCommitWithOutboxInput<P, A>,
	) => Effect.Effect<HostCommitWithOutboxResult<A>, HostStoreError>;
	readonly enqueueSharedOutbox: <P>(
		input: EnqueueOutboxInput<P>,
	) => Effect.Effect<void, OutboxError | HostStoreError>;
	readonly createOutboxPort: <P, R>(
		decodePayload: (raw: unknown) => Effect.Effect<P, OutboxError>,
		target?: string,
		effects?: readonly string[],
	) => OutboxPortService<P, R>;
	readonly getKv: (key: string) => Effect.Effect<unknown | undefined, HostStoreError>;
	readonly setKv: (key: string, value: unknown) => Effect.Effect<number, HostStoreError>;
	readonly checkpointTruncate: Effect.Effect<void, HostStoreError>;
	readonly lockHistograms?: () => SqliteLockHistograms;
	readonly metrics: () => HostStoreMetrics;
	readonly close: Effect.Effect<void, HostStoreError>;
}

interface OpenHostStoreWorkerOptions {
	readonly databasePath: string;
	readonly maxCoalesceBatch?: number;
}

const RAW_TX_CONTROL_RE = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/iu;
const RAW_TX_CONTROL_CACHE_MAX = 1024;
const RAW_TX_CONTROL_MAX_CACHED_SQL_LEN = 4096;
const rawTxControlCache = new Map<string, boolean>();

function scanRawTransactionControlSql(sql: string): boolean {
	let cleaned = "";
	let i = 0;
	const len = sql.length;
	while (i < len) {
		const ch = sql[i];
		const next = sql[i + 1];
		if (ch === "-" && next === "-") {
			i += 2;
			while (i < len && sql[i] !== "\n") i += 1;
			cleaned += " ";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
			i += 2;
			cleaned += " ";
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch;
			i += 1;
			while (i < len) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					i += 1;
					break;
				}
				i += 1;
			}
			cleaned += quote === "'" ? "''" : '""';
			continue;
		}
		if (ch === "[") {
			i += 1;
			while (i < len && sql[i] !== "]") i += 1;
			if (i < len) i += 1;
			cleaned += '""';
			continue;
		}
		cleaned += ch;
		i += 1;
	}
	for (const part of cleaned.split(";")) {
		const trimmed = part.trim();
		if (trimmed.length > 0 && RAW_TX_CONTROL_RE.test(trimmed)) {
			return true;
		}
	}
	return false;
}

function containsRawTransactionControlSql(sql: string): boolean {
	if (sql.length <= RAW_TX_CONTROL_MAX_CACHED_SQL_LEN) {
		const cached = rawTxControlCache.get(sql);
		if (cached !== undefined) {
			rawTxControlCache.delete(sql);
			rawTxControlCache.set(sql, cached);
			return cached;
		}
	}
	const result = scanRawTransactionControlSql(sql);
	if (sql.length <= RAW_TX_CONTROL_MAX_CACHED_SQL_LEN) {
		if (rawTxControlCache.size >= RAW_TX_CONTROL_CACHE_MAX) {
			const oldest = rawTxControlCache.keys().next().value;
			if (oldest !== undefined) rawTxControlCache.delete(oldest);
		}
		rawTxControlCache.set(sql, result);
	}
	return result;
}

function makeGuardedBatchedTx(tx: SqliteSyncTx): SqliteSyncTx {
	const assertAllowed = (sql: string): void => {
		if (containsRawTransactionControlSql(sql)) {
			throw new HostStoreError({
				code: "io",
				message: "Raw transaction or savepoint control SQL is forbidden inside coalesced writes",
			});
		}
	};
	return {
		exec(sql) {
			assertAllowed(sql);
			tx.exec(sql);
		},
		run(sql, ...bindings) {
			assertAllowed(sql);
			return tx.run(sql, ...bindings);
		},
		get(sql, ...bindings) {
			assertAllowed(sql);
			return tx.get(sql, ...bindings);
		},
		all(sql, ...bindings) {
			assertAllowed(sql);
			return tx.all(sql, ...bindings);
		},
	};
}

function mapToHostStoreError(error: unknown, fallback: string): HostStoreError {
	if (error instanceof HostStoreError) return error;
	const innerCause =
		typeof error === "object" &&
		error !== null &&
		"cause" in error &&
		(error as { readonly cause?: unknown }).cause !== undefined
			? (error as { readonly cause?: unknown }).cause
			: error;
	if (innerCause instanceof HostStoreError) return innerCause;
	const msg = error instanceof Error ? error.message : String(error);
	const rawCode =
		typeof error === "object" && error !== null && "code" in error
			? String((error as { readonly code?: unknown }).code)
			: "";
	if (rawCode === "fence_superseded" || msg.includes("fenced")) {
		return new HostStoreError({ code: "fenced", message: msg, cause: innerCause });
	}
	if (rawCode.includes("BUSY") || rawCode === "busy_before_begin") {
		return new HostStoreError({ code: "busy", message: msg, cause: innerCause });
	}
	if (rawCode.includes("CORRUPT") || rawCode === "SQLITE_NOTADB") {
		return new HostStoreError({ code: "corrupt", message: msg, cause: innerCause });
	}
	return new HostStoreError({ code: "io", message: `${fallback}: ${msg}`, cause: innerCause });
}

export function openHostStoreWorker(
	options: OpenHostStoreWorkerOptions,
): Effect.Effect<HostStoreWorkerService, HostStoreError, Scope.Scope> {
	return Effect.gen(function* () {
		const dbPath = resolve(options.databasePath);
		const maxCoalesceBatch = Math.max(1, options.maxCoalesceBatch ?? 64);

		yield* Effect.try({
			try: () => ensurePrivateDirectorySync(dirname(dbPath), { recursive: true }),
			catch: (error) => mapToHostStoreError(error, "Failed preparing host.sqlite directory"),
		});

		const connection = yield* openSqliteDatabase(dbPath, "service", { create: true }).pipe(
			Effect.mapError((error) => mapToHostStoreError(error, "Failed opening host.sqlite")),
		);
		const sqlExecutor = bunSqliteToSqlExecutor(connection);
		const durableSqlExecutor = bunSqliteToSqlExecutor(connection, { durable: true });

		const initNowMs = yield* Clock.currentTimeMillis;
		yield* connection
			.writeImmediate((tx) => {
				for (const ddl of HOST_SQLITE_V1_DDL) tx.exec(ddl);
				const schemaRow = tx.get<{ readonly version: number; readonly min_reader_version: number }>(
					"SELECT version, min_reader_version FROM hudson_host_schema WHERE component = 'hudson.host'",
				);
				if (schemaRow && schemaRow.min_reader_version > HOST_DB_SCHEMA_VERSION) {
					throw new HostStoreError({
						code: "invalid",
						message: `Host database requires reader version ${schemaRow.min_reader_version}, supported ${HOST_DB_SCHEMA_VERSION}`,
					});
				}
				const metaVer = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM daemon_meta WHERE key = 'schema_version'",
				);
				if (metaVer) {
					const parsedVer = Number(JSON.parse(metaVer.value_json));
					if (Number.isFinite(parsedVer) && parsedVer > HOST_DB_SCHEMA_VERSION && !schemaRow) {
						throw new HostStoreError({
							code: "invalid",
							message: `Host database schema_version ${parsedVer} exceeds supported ${HOST_DB_SCHEMA_VERSION}`,
						});
					}
				}
				tx.run(
					"INSERT INTO hudson_host_schema(component, version, min_reader_version) VALUES('hudson.host', ?, 1) ON CONFLICT(component) DO NOTHING",
					HOST_DB_SCHEMA_VERSION,
				);
				tx.run(
					"INSERT INTO daemon_meta(key, value_json, updated_ms) VALUES('schema_version', ?, ?) ON CONFLICT(key) DO NOTHING",
					String(HOST_DB_SCHEMA_VERSION),
					initNowMs,
				);
				const scheduleCols = tx.all<{ readonly name: string }>(
					"SELECT name FROM pragma_table_info('host_schedules')",
				);
				if (!scheduleCols.some((c) => c.name === "slot_ms"))
					tx.exec("ALTER TABLE host_schedules ADD COLUMN slot_ms INTEGER");
				tx.run(
					"DELETE FROM suspensions WHERE scope = 'host' AND target != '*' AND EXISTS(SELECT 1 FROM suspensions s2 WHERE s2.scope = 'host' AND s2.target = '*' AND s2.reason = suspensions.reason)",
				);
				tx.run("UPDATE suspensions SET target = '*' WHERE scope = 'host' AND target != '*'");
				tx.run("DELETE FROM host_requests WHERE state = 'pending' AND request_id LIKE 'ssp:%'");
			})
			.pipe(
				Effect.mapError((error) => mapToHostStoreError(error, "Failed initializing host v1 DDL")),
			);

		const semaphore = yield* Semaphore.make(1);
		const priorityQueue: QueuedWriteOp[] = [];
		const normalQueue: QueuedWriteOp[] = [];

		let closed = false;
		let activeDrain: symbol | null = null;
		let coalescedOps = 0;
		let maxBatchSize = 0;
		let priorityPromotions = 0;
		let workerCommits = 0;
		let batchSequence = 0;

		const failQueuedOps = (error: HostStoreError): void => {
			for (const queue of [priorityQueue, normalQueue]) {
				while (queue.length > 0) {
					const op = queue.shift();
					if (!op) continue;
					try {
						Deferred.doneUnsafe(op.deferred, Exit.fail(error));
					} catch {}
				}
			}
		};

		const popNextBatch = (): QueuedWriteOp[] => {
			const batch: QueuedWriteOp[] = [];
			while (batch.length < maxCoalesceBatch && priorityQueue.length > 0) {
				const op = priorityQueue.shift();
				if (op) {
					if (normalQueue.length > 0) priorityPromotions += 1;
					batch.push(op);
				}
			}
			while (batch.length < maxCoalesceBatch && normalQueue.length > 0) {
				const op = normalQueue.shift();
				if (op) batch.push(op);
			}
			return batch;
		};

		const drainNextBatch = (): Effect.Effect<void, never> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const batch = popNextBatch();
					if (batch.length === 0) return;
					let settled = false;
					const settleAllSync = (settle: (item: QueuedWriteOp, index: number) => void): void => {
						if (settled) return;
						settled = true;
						for (let i = 0; i < batch.length; i++) {
							const item = batch[i];
							if (!item) continue;
							try {
								settle(item, i);
							} catch {}
						}
					};
					yield* Effect.gen(function* () {
						if (closed) {
							const err = new HostStoreError({
								code: "closed",
								message: `HostStoreWorker is closed: ${dbPath}`,
							});
							settleAllSync((op) => {
								Deferred.doneUnsafe(op.deferred, Exit.fail(err));
							});
							return;
						}

						if (batch.length > maxBatchSize) maxBatchSize = batch.length;
						coalescedOps += batch.length;

						const outcomes: (
							| { readonly ok: true; readonly value: unknown }
							| { readonly ok: false; readonly error: HostStoreError }
						)[] = new Array(batch.length);

						// invariant(W4/ADR-E11/P2-2): coalesce queued writes into one BEGIN IMMEDIATE transaction with guarded tx handles and per-operation savepoints so raw COMMIT/ROLLBACK/RELEASE never silently commits failed ops or leaks across sibling ops.
						const useSavepoints = batch.length > 1;
						const useDurable = batch.some((item) => item.durable);
						const currentBatchId = ++batchSequence;
						const rawDb = connection.rawDatabase;
						const runBatch = (
							useDurable ? connection.withDurableCommit : connection.writeImmediate
						)<void>((tx) => {
							const guardedTx = makeGuardedBatchedTx(tx);
							for (let i = 0; i < batch.length; i++) {
								const item = batch[i];
								if (!item) continue;
								const nowMs = item.clock.currentTimeMillisUnsafe();
								if (!rawDb.inTransaction) {
									throw new HostStoreError({
										code: "io",
										message:
											"Coalesced transaction aborted: outer SQLite transaction was terminated",
									});
								}
								if (!useSavepoints) {
									const value = item.fn(guardedTx, nowMs);
									if (!rawDb.inTransaction)
										throw new HostStoreError({
											code: "io",
											message: "Write operation terminated outer SQLite transaction",
										});
									outcomes[i] = { ok: true, value };
									continue;
								}
								const sp = `sp_batch_${currentBatchId}_${i}`;
								tx.exec(`SAVEPOINT ${sp}`);
								let opFailed = false;
								let opValue: unknown;
								let opError: unknown;
								try {
									opValue = item.fn(guardedTx, nowMs);
								} catch (error) {
									opFailed = true;
									opError = error;
								}
								if (!rawDb.inTransaction) {
									throw new HostStoreError({
										code: "io",
										message:
											"Coalesced write operation terminated outer SQLite transaction outside savepoint control",
										...(opFailed ? { cause: opError } : {}),
									});
								}
								if (opFailed) {
									try {
										tx.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
										tx.exec(`RELEASE SAVEPOINT ${sp}`);
									} catch (rollbackError) {
										throw new HostStoreError({
											code: "io",
											message: `Coalesced write operation violated savepoint ${sp} boundary`,
											cause: rollbackError,
										});
									}
									if (!rawDb.inTransaction)
										throw new HostStoreError({
											code: "io",
											message: "Outer SQLite transaction lost during savepoint rollback",
										});
									outcomes[i] = {
										ok: false,
										error: mapToHostStoreError(opError, "Host store write failed"),
									};
								} else {
									try {
										tx.exec(`RELEASE SAVEPOINT ${sp}`);
									} catch (releaseError) {
										throw new HostStoreError({
											code: "io",
											message: `Coalesced write operation prematurely released savepoint ${sp}`,
											cause: releaseError,
										});
									}
									if (!rawDb.inTransaction)
										throw new HostStoreError({
											code: "io",
											message: "Outer SQLite transaction lost during savepoint release",
										});
									outcomes[i] = { ok: true, value: opValue };
								}
							}
							if (!rawDb.inTransaction)
								throw new HostStoreError({
									code: "io",
									message: "Coalesced batch ended without an active outer SQLite transaction",
								});
						}).pipe(
							Effect.mapError((error) =>
								mapToHostStoreError(error, "Host store batch commit failed"),
							),
						);
						const commitExit = yield* Effect.exit(runBatch);

						if (commitExit._tag === "Success") {
							workerCommits += 1;
							settleAllSync((item, i) => {
								const outcome = outcomes[i];
								if (!outcome) {
									Deferred.doneUnsafe(
										item.deferred,
										Exit.fail(
											new HostStoreError({
												code: "io",
												message: "Host store batch item missing outcome",
											}),
										),
									);
									return;
								}
								Deferred.doneUnsafe(
									item.deferred,
									outcome.ok ? Exit.succeed(outcome.value) : Exit.fail(outcome.error),
								);
							});
						} else {
							const squashed = Cause.squash(commitExit.cause);
							const batchErr =
								squashed instanceof HostStoreError
									? squashed
									: new HostStoreError({
											code: "io",
											message: "Host store batch commit terminated unexpectedly",
											cause: squashed,
										});
							settleAllSync((item) => {
								Deferred.doneUnsafe(item.deferred, Exit.fail(batchErr));
							});
						}
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (!settled) {
									const fallbackErr = new HostStoreError({
										code: closed ? "closed" : "io",
										message: closed
											? `HostStoreWorker is closed: ${dbPath}`
											: "Host store batch terminated unexpectedly before settlement",
									});
									settleAllSync((item) => {
										Deferred.doneUnsafe(item.deferred, Exit.fail(fallbackErr));
									});
								}
							}),
						),
					);
				}),
			);

		const drainQueuedWrites = (): Effect.Effect<void, never> =>
			semaphore.withPermit(
				Effect.gen(function* () {
					if (priorityQueue.length + normalQueue.length > 0) {
						yield* Effect.yieldNow;
					}
					while (priorityQueue.length > 0 || normalQueue.length > 0) {
						yield* drainNextBatch();
					}
				}),
			);

		const runDrainLoop = (token: symbol): Effect.Effect<void, never> =>
			Effect.gen(function* () {
				while (true) {
					yield* drainQueuedWrites();
					if (priorityQueue.length === 0 && normalQueue.length === 0) {
						if (activeDrain === token) activeDrain = null;
						return;
					}
				}
			}).pipe(
				Effect.onExit(() =>
					Effect.sync(() => {
						if (activeDrain === token) activeDrain = null;
						if (priorityQueue.length > 0 || normalQueue.length > 0) {
							failQueuedOps(
								new HostStoreError({
									code: closed ? "closed" : "io",
									message: closed
										? `HostStoreWorker is closed: ${dbPath}`
										: "HostStoreWorker drain loop exited unexpectedly",
								}),
							);
						}
					}),
				),
			);

		const write: HostStoreWorkerService["write"] = <A>(
			fn: (tx: SqliteSyncTx, nowMs: number) => A,
			writeOptions?: { readonly priority?: StoreWritePriority; readonly durable?: boolean },
		): Effect.Effect<A, HostStoreError> =>
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					const clock = yield* Clock.Clock;
					const deferred = yield* Deferred.make<unknown, HostStoreError>();
					if (closed) {
						return yield* Effect.fail(
							new HostStoreError({
								code: "closed",
								message: `HostStoreWorker is closed: ${dbPath}`,
							}),
						);
					}
					const priority = writeOptions?.priority ?? "normal";
					const op: QueuedWriteOp = {
						fn,
						priority,
						durable: writeOptions?.durable === true,
						deferred,
						clock,
					};
					if (priority === "priority") {
						priorityQueue.push(op);
					} else {
						normalQueue.push(op);
					}
					if (activeDrain === null) {
						const token = Symbol("drain");
						activeDrain = token;
						yield* Effect.forkDetach(runDrainLoop(token));
					}
					return (yield* restore(Deferred.await(deferred))) as A;
				}),
			);

		const read: HostStoreWorkerService["read"] = <A>(
			fn: (tx: SqliteReadSyncTx) => A,
		): Effect.Effect<A, HostStoreError> =>
			Effect.gen(function* () {
				if (closed) {
					return yield* Effect.fail(
						new HostStoreError({
							code: "closed",
							message: `HostStoreWorker is closed: ${dbPath}`,
						}),
					);
				}
				return yield* connection
					.readQueryOnly(fn)
					.pipe(Effect.mapError((error) => mapToHostStoreError(error, "Host store read failed")));
			});

		const commitWithOutbox: HostStoreWorkerService["commitWithOutbox"] = <P, A>(
			input: HostCommitWithOutboxInput<P, A>,
		): Effect.Effect<HostCommitWithOutboxResult<A>, HostStoreError> =>
			write(
				(tx, nowMs) => {
					const payloadJson = canonicalJson(input.payload);
					const digest =
						input.requestDigest ??
						hexEncode(
							sha256(
								new TextEncoder().encode(
									canonicalJson({
										outboxKey: input.outboxKey,
										target: input.target,
										effect: input.effect,
										payload: payloadJson,
									}),
								),
							),
						);

					const existingReq = tx.get<{
						readonly digest: string;
						readonly state: string;
						readonly result_json: string | null;
					}>(
						"SELECT digest, state, result_json FROM host_requests WHERE request_id = ?",
						input.requestId,
					);

					if (existingReq) {
						if (existingReq.digest !== digest) {
							throw new HostStoreError({
								code: "idempotency_conflict",
								message: `Request ${input.requestId} already committed with a different digest`,
							});
						}
						return { duplicate: true, resultJson: existingReq.result_json } as const;
					}

					const result = input.apply(tx, nowMs);
					const resultJson = result === undefined ? null : canonicalJson(result);

					tx.run(
						`INSERT INTO host_requests(request_id, digest, state, result_json, created_ms, updated_ms)
						 VALUES(?, ?, 'committed', ?, ?, ?)`,
						input.requestId,
						digest,
						resultJson,
						nowMs,
						nowMs,
					);

					const existingOutbox = tx.get<{
						readonly target: string;
						readonly effect: string;
						readonly payload_json: string;
					}>(
						"SELECT target, effect, payload_json FROM host_outbox WHERE outbox_key = ?",
						input.outboxKey,
					);
					if (existingOutbox) {
						if (
							existingOutbox.target !== input.target ||
							existingOutbox.effect !== input.effect ||
							existingOutbox.payload_json !== payloadJson
						) {
							throw new HostStoreError({
								code: "idempotency_conflict",
								message: `Outbox key ${input.outboxKey} conflicts with an existing row`,
							});
						}
					} else {
						tx.run(
							`INSERT INTO host_outbox(
								outbox_key, target, effect, payload_json, priority, state, attempts, next_at_ms, created_ms, updated_ms
							) VALUES(?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
							input.outboxKey,
							input.target,
							input.effect,
							payloadJson,
							input.priority ?? 0,
							nowMs,
							nowMs,
							nowMs,
						);
					}

					return { duplicate: false, result, outboxKey: input.outboxKey } as const;
				},
				{ priority: input.writePriority ?? "normal", durable: true },
			);

		const enqueueSharedOutboxFn: HostStoreWorkerService["enqueueSharedOutbox"] = (input) =>
			durableSqlExecutor
				.transaction((tx) => enqueueSharedOutbox(tx, input, HOST_OUTBOX_TABLE))
				.pipe(
					Effect.mapError((error) =>
						error._tag === "OutboxError"
							? error
							: mapToHostStoreError(error, "Failed enqueueing shared outbox row"),
					),
				);

		const getKv: HostStoreWorkerService["getKv"] = (key) =>
			read((tx) => {
				const row = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					key,
				);
				return row ? (JSON.parse(row.value_json) as unknown) : undefined;
			});

		const setKv: HostStoreWorkerService["setKv"] = (key, value) =>
			write((tx, nowMs) => {
				const json = canonicalJson(value);
				tx.run(
					`INSERT INTO kv(key, value_json, revision, updated_ms)
					 VALUES(?, ?, 1, ?)
					 ON CONFLICT(key) DO UPDATE SET
					   value_json = excluded.value_json,
					   revision = kv.revision + 1,
					   updated_ms = excluded.updated_ms`,
					key,
					json,
					nowMs,
				);
				const row = tx.get<{ readonly revision: number }>(
					"SELECT revision FROM kv WHERE key = ?",
					key,
				);
				return row?.revision ?? 1;
			});

		const checkpointTruncate: HostStoreWorkerService["checkpointTruncate"] = connection
			.checkpoint("TRUNCATE")
			.pipe(
				Effect.asVoid,
				Effect.mapError((error) => mapToHostStoreError(error, "Failed TRUNCATE checkpoint")),
			);

		const close: HostStoreWorkerService["close"] = Effect.uninterruptible(
			Effect.gen(function* () {
				if (closed) return;
				closed = true;
				const closedErr = new HostStoreError({
					code: "closed",
					message: `HostStoreWorker is closed: ${dbPath}`,
				});
				failQueuedOps(closedErr);
				yield* semaphore.withPermit(Effect.sync(() => failQueuedOps(closedErr)));
				if (!connection.isClosed()) {
					yield* connection.checkpoint("TRUNCATE").pipe(Effect.ignore);
					yield* connection.close.pipe(
						Effect.mapError((error) => mapToHostStoreError(error, "Failed closing host.sqlite")),
					);
				}
			}),
		);

		yield* Effect.addFinalizer(() => close.pipe(Effect.ignore));

		const service: HostStoreWorkerService = {
			path: connection.path,
			connection,
			sqlExecutor,
			write,
			read,
			commitWithOutbox,
			enqueueSharedOutbox: enqueueSharedOutboxFn,
			createOutboxPort: (decodePayload, target, effects) =>
				sqlOutboxPort(durableSqlExecutor, decodePayload, target, {
					table: HOST_OUTBOX_TABLE,
					...(effects !== undefined ? { effects } : {}),
				}),
			getKv,
			setKv,
			checkpointTruncate,
			lockHistograms: () => connection.lockHistograms(),
			metrics: () => {
				const raw = connection.metrics();
				return {
					commits: workerCommits,
					coalescedOps,
					maxBatchSize,
					busyRetries: raw.busyRetries,
					priorityPromotions,
					totalCommitMs: raw.totalCommitMs,
					maxCommitMs: raw.maxCommitMs,
				};
			},
			close,
		};

		return service;
	});
}
