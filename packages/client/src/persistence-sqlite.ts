import { Database } from "bun:sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { PersistenceError } from "./errors.ts";
import {
	type AccountScopeKey,
	type ActiveTxLease,
	ActiveTxStoresRef,
	type ClientPersistenceService,
	CURRENT_SCHEMA_VERSION,
	hasActiveTxLease,
	type LeaseFence,
	type LeaseToken,
	type OutboxRecordStatus,
	type PendingWipeRecord,
	QUERY_CACHE_MAX_AGE_MS,
	type StoredAttentionRecord,
	type StoredDraftRecord,
	type StoredOutboxRecord,
	type StoredQueueActionRecord,
	type StoredUiReceiptRecord,
} from "./persistence.ts";

const SQLITE_SCHEMA_DDL = [
	"PRAGMA journal_mode = WAL;",
	"PRAGMA foreign_keys = ON;",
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

interface SqlOutboxRow {
	readonly receipt_target_key: string | null;
	readonly account_id: string;
	readonly principal_id: string;
	readonly request_id: string;
	readonly seq: number;
	readonly host_id: string;
	readonly thread_key: string;
	readonly thread_id: string | null;
	readonly local_id: string | null;
	readonly lane: "thread" | "visit";
	readonly operation_kind: string;
	readonly payload_json: string;
	readonly status: OutboxRecordStatus;
	readonly revision: number;
	readonly created_at: number;
	readonly updated_at: number;
	readonly no_delivery_count: number;
	readonly error_message: string | null;
	readonly receipt_json: string | null;
	readonly created_thread_id: string | null;
	readonly mailbox_eligible: number;
}

function mapSqlOutbox(row: SqlOutboxRow): StoredOutboxRecord {
	return {
		...(row.receipt_target_key !== null ? { receiptTargetKey: row.receipt_target_key } : {}),
		accountId: row.account_id,
		principalId: row.principal_id,
		requestId: row.request_id,
		seq: row.seq,
		hostId: row.host_id,
		threadKey: row.thread_key,
		threadId: row.thread_id,
		localId: row.local_id,
		lane: row.lane,
		operationKind: row.operation_kind,
		payloadJson: row.payload_json,
		status: row.status,
		revision: row.revision,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		noDeliveryCount: row.no_delivery_count,
		errorMessage: row.error_message,
		receiptJson: row.receipt_json,
		createdThreadId: row.created_thread_id,
		mailboxEligible: row.mailbox_eligible === 1,
	};
}

interface SqlDraftRow {
	readonly account_id: string;
	readonly principal_id: string;
	readonly thread_key: string;
	readonly text: string;
	readonly revision: number;
	readonly departure_generation: number;
	readonly attachments_json: string;
	readonly review_comments_json: string;
	readonly conflict_signature: string;
	readonly updated_at: number;
}

function mapSqlDraft(row: SqlDraftRow): StoredDraftRecord {
	return {
		accountId: row.account_id,
		principalId: row.principal_id,
		threadKey: row.thread_key,
		text: row.text,
		revision: row.revision,
		departureGeneration: row.departure_generation,
		attachmentsJson: row.attachments_json,
		reviewCommentsJson: row.review_comments_json,
		conflictSignature: row.conflict_signature,
		updatedAt: row.updated_at,
	};
}

interface SqlQueueActionRow {
	readonly account_id: string;
	readonly principal_id: string;
	readonly action_id: string;
	readonly host_id: string;
	readonly thread_key: string;
	readonly submission_id: string;
	readonly kind: "edit" | "send_now" | "withdraw";
	readonly phase: "pending" | "withdrawn" | "applied" | "failed";
	readonly payload_json: string;
	readonly updated_at: number;
}

function mapSqlQueueAction(row: SqlQueueActionRow): StoredQueueActionRecord {
	return {
		accountId: row.account_id,
		principalId: row.principal_id,
		actionId: row.action_id,
		hostId: row.host_id,
		threadKey: row.thread_key,
		submissionId: row.submission_id,
		kind: row.kind,
		phase: row.phase,
		payloadJson: row.payload_json,
		updatedAt: row.updated_at,
	};
}

interface SqlUiReceiptRow {
	readonly account_id: string;
	readonly principal_id: string;
	readonly operation_kind: string;
	readonly target_key: string;
	readonly request_id: string;
	readonly status: OutboxRecordStatus;
	readonly revision: number;
	readonly created_id: string | null;
	readonly detail_json: string | null;
	readonly updated_at: number;
}

function mapSqlUiReceipt(row: SqlUiReceiptRow): StoredUiReceiptRecord {
	return {
		accountId: row.account_id,
		principalId: row.principal_id,
		operationKind: row.operation_kind,
		targetKey: row.target_key,
		requestId: row.request_id,
		status: row.status,
		revision: row.revision,
		createdId: row.created_id,
		detailJson: row.detail_json,
		updatedAt: row.updated_at,
	};
}

interface SqlAttentionRow {
	readonly account_id: string;
	readonly principal_id: string;
	readonly item_id: string;
	readonly until: number | null;
	readonly updated_at: number;
	readonly cleared: number;
	readonly synced: number;
	readonly pending_request_id: string | null;
}

function mapSqlAttention(row: SqlAttentionRow): StoredAttentionRecord {
	return {
		accountId: row.account_id,
		principalId: row.principal_id,
		itemId: row.item_id,
		until: row.until,
		updatedAt: row.updated_at,
		cleared: row.cleared === 1,
		synced: row.synced === 1,
		pendingRequestId: row.pending_request_id,
	};
}

interface SqlPendingWipeRow {
	readonly account_id: string;
	readonly principal_id: string;
	readonly started_at: number;
	readonly reason: string;
	readonly completed_at: number | null;
}

function mapSqlPendingWipe(row: SqlPendingWipeRow): PendingWipeRecord {
	return {
		accountId: row.account_id,
		principalId: row.principal_id,
		startedAt: row.started_at,
		reason: row.reason,
		completedAt: row.completed_at,
	};
}

function toPersistenceError(cause: unknown, store?: string): PersistenceError {
	if (cause instanceof PersistenceError) return cause;
	return new PersistenceError({
		code: "io_failed",
		message: cause instanceof Error ? cause.message : String(cause),
		...(store !== undefined ? { store } : {}),
	});
}

export function createSqliteClientPersistence(
	path: string = ":memory:",
): Effect.Effect<ClientPersistenceService, PersistenceError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				const db = new Database(path, { create: true, strict: false });
				try {
					const versionRow = db.query("PRAGMA user_version").get() as {
						readonly user_version: number;
					} | null;
					const userVersion = versionRow?.user_version ?? 0;
					if (userVersion > CURRENT_SCHEMA_VERSION) {
						throw new PersistenceError({
							code: "unsupported_version",
							message: `SQLite schema user_version ${userVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`,
							store: "sqlite",
						});
					}
					const hasMeta = db
						.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
						.get();
					if (hasMeta !== null) {
						const minRow = db
							.query("SELECT value FROM schema_meta WHERE key = 'min_reader_version'")
							.get() as { readonly value: string } | null;
						const minReaderVersion = minRow !== null ? Number(minRow.value) : 0;
						if (Number.isFinite(minReaderVersion) && minReaderVersion > CURRENT_SCHEMA_VERSION) {
							throw new PersistenceError({
								code: "unsupported_version",
								message: `SQLite schema min_reader_version ${minReaderVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`,
								store: "sqlite",
							});
						}
					}
					for (const stmt of SQLITE_SCHEMA_DDL) {
						db.run(stmt);
					}
					db.transaction(() => {
						if (
							!db
								.query(
									"SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'receipt_target_key'",
								)
								.get()
						) {
							db.run("ALTER TABLE outbox ADD COLUMN receipt_target_key TEXT");
						}
					}).immediate();
					if (userVersion === 0) {
						db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
					}
					db.run(
						`INSERT INTO schema_meta (key, value) VALUES ('min_reader_version', ?)
						 ON CONFLICT(key) DO NOTHING`,
						[String(CURRENT_SCHEMA_VERSION)],
					);
					return db;
				} catch (err) {
					db.close(false);
					throw err;
				}
			},
			catch: (cause) => toPersistenceError(cause, "sqlite"),
		}),
		(db) =>
			Effect.sync(() => {
				db.close(false);
			}),
	).pipe(
		Effect.map((db) => {
			const txSem = Semaphore.makeUnsafe(1);
			const storeToken = Symbol("sqlite_persistence_tx");
			let txDepth = 0;
			let savepointSeq = 0;

			const withStorePermit = <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E> =>
				Effect.gen(function* () {
					const active = yield* ActiveTxStoresRef;
					return hasActiveTxLease(active, storeToken)
						? yield* eff
						: yield* txSem.withPermits(1)(eff);
				});

			const runInTx = <A>(fn: () => A): A => {
				if (txDepth > 0) {
					const sp = `hudson_sp_${++savepointSeq}`;
					db.run(`SAVEPOINT ${sp}`);
					try {
						const res = fn();
						db.run(`RELEASE SAVEPOINT ${sp}`);
						return res;
					} catch (err) {
						db.run(`ROLLBACK TO SAVEPOINT ${sp}`);
						db.run(`RELEASE SAVEPOINT ${sp}`);
						throw err;
					}
				}
				return db.transaction(fn).immediate();
			};

			const assertNotErased = (scope: AccountScopeKey): void => {
				const wipe = db
					.query(
						"SELECT started_at, completed_at FROM pending_wipe WHERE account_id = ? AND principal_id = ?",
					)
					.get(scope.accountId, scope.principalId) as {
					readonly started_at: number;
					readonly completed_at: number | null;
				} | null;
				if (wipe !== null) {
					throw new PersistenceError({
						code: "erased",
						message: `Account ${scope.accountId} has been erased or has a pending wipe`,
						store: "pending_wipe",
					});
				}
			};

			const checkLeaseSync = (fence: LeaseFence, now: number): boolean => {
				if (fence.ownerId === "") return false;
				const row = db
					.query("SELECT owner_id, election_generation, expires_at FROM leases WHERE lock_name = ?")
					.get(fence.lockName) as {
					readonly owner_id: string | null;
					readonly election_generation: number;
					readonly expires_at: number;
				} | null;
				return (
					row !== null &&
					row.owner_id !== null &&
					row.owner_id !== "" &&
					row.owner_id === fence.ownerId &&
					row.election_generation === fence.electionGeneration &&
					row.expires_at > now
				);
			};

			const runSync = <A>(
				store: string,
				fn: (now: number) => A,
			): Effect.Effect<A, PersistenceError> =>
				withStorePermit(
					Clock.currentTimeMillis.pipe(
						Effect.flatMap((now) =>
							Effect.try({
								try: () => fn(now),
								catch: (cause) => toPersistenceError(cause, store),
							}),
						),
					),
				);

			const service: ClientPersistenceService = {
				mode: "sqlite",
				withTransaction: <A, E>(eff: Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						const active = yield* ActiveTxStoresRef;
						if (hasActiveTxLease(active, storeToken)) {
							return yield* Effect.uninterruptibleMask((restore) =>
								Effect.gen(function* () {
									const sp = `hudson_sp_${++savepointSeq}`;
									yield* Effect.try({
										try: () => {
											db.run(`SAVEPOINT ${sp};`);
											txDepth += 1;
										},
										catch: (cause) => toPersistenceError(cause, "sqlite"),
									});
									const exit = yield* Effect.exit(restore(eff));
									if (Exit.isSuccess(exit)) {
										yield* Effect.try({
											try: () => {
												txDepth -= 1;
												db.run(`RELEASE SAVEPOINT ${sp};`);
											},
											catch: (cause) => toPersistenceError(cause, "sqlite"),
										});
										return exit.value;
									}
									yield* Effect.sync(() => {
										txDepth = Math.max(0, txDepth - 1);
										try {
											db.run(`ROLLBACK TO SAVEPOINT ${sp};`);
											db.run(`RELEASE SAVEPOINT ${sp};`);
										} catch {}
									});
									return yield* exit;
								}),
							);
						}
						// invariant(BP05-2.2): serialize all external SQLite operations against open transactions via per-store semaphore while re-entrant transaction calls bypass via live-checked ActiveTxLease
						return yield* txSem.withPermits(1)(
							Effect.uninterruptibleMask((restore) =>
								Effect.gen(function* () {
									yield* Effect.try({
										try: () => {
											db.run("BEGIN IMMEDIATE;");
											txDepth += 1;
										},
										catch: (cause) => toPersistenceError(cause, "sqlite"),
									});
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
										yield* Effect.try({
											try: () => {
												txDepth -= 1;
												db.run("COMMIT;");
											},
											catch: (cause) => {
												try {
													db.run("ROLLBACK;");
												} catch {}
												return toPersistenceError(cause, "sqlite");
											},
										});
										return exit.value;
									}
									yield* Effect.sync(() => {
										txDepth = Math.max(0, txDepth - 1);
										try {
											db.run("ROLLBACK;");
										} catch {}
									});
									return yield* exit;
								}),
							),
						);
					}),
				isErased: (scope) =>
					runSync("pending_wipe", () => {
						const row = db
							.query(
								"SELECT started_at FROM pending_wipe WHERE account_id = ? AND principal_id = ?",
							)
							.get(scope.accountId, scope.principalId);
						return row !== null;
					}),
				acquireLease: (lockName, ownerId, ttlMs) =>
					runSync("leases", (now) =>
						runInTx(() => {
							const existing = db
								.query(
									"SELECT owner_id, election_generation, expires_at FROM leases WHERE lock_name = ?",
								)
								.get(lockName) as {
								readonly owner_id: string | null;
								readonly election_generation: number;
								readonly expires_at: number;
							} | null;
							if (
								existing &&
								existing.owner_id !== null &&
								existing.owner_id !== "" &&
								existing.expires_at > now &&
								existing.owner_id !== ownerId
							) {
								return null;
							}
							const generation = (existing?.election_generation ?? 0) + 1;
							const expiresAt = now + ttlMs;
							db.run(
								`INSERT INTO leases (lock_name, owner_id, election_generation, expires_at)
								 VALUES (?, ?, ?, ?)
								 ON CONFLICT(lock_name) DO UPDATE SET
									owner_id = excluded.owner_id,
									election_generation = excluded.election_generation,
									expires_at = excluded.expires_at`,
								[lockName, ownerId, generation, expiresAt],
							);
							return {
								lockName,
								ownerId,
								electionGeneration: generation,
								expiresAt,
							} satisfies LeaseToken;
						}),
					),
				renewLease: (token, ttlMs) =>
					runSync("leases", (now) => {
						if (token.ownerId === "") return null;
						const expiresAt = now + ttlMs;
						const result = db.run(
							`UPDATE leases SET expires_at = ?
							 WHERE lock_name = ? AND owner_id = ? AND election_generation = ?`,
							[expiresAt, token.lockName, token.ownerId, token.electionGeneration],
						);
						if (result.changes !== 1) return null;
						return { ...token, expiresAt };
					}),
				releaseLease: (token) =>
					runSync("leases", () => {
						// invariant(BP05-2.2): retain lease row with empty-string sentinel so legacy NOT NULL owner_id schemas stay compatible and election_generation remains strictly monotonic across release/reacquire
						db.run(
							`UPDATE leases SET owner_id = '', expires_at = 0
							 WHERE lock_name = ? AND owner_id = ? AND election_generation = ?`,
							[token.lockName, token.ownerId, token.electionGeneration],
						);
					}),
				verifyLease: (fence) => runSync("leases", (now) => checkLeaseSync(fence, now)),
				putOutbox: (record, clearDraftIfRevision, uiReceipt) =>
					runSync("outbox", (now) =>
						runInTx(() => {
							assertNotErased({
								accountId: record.accountId,
								principalId: record.principalId,
							});
							const existing = db
								.query(
									"SELECT * FROM outbox WHERE account_id = ? AND principal_id = ? AND request_id = ?",
								)
								.get(record.accountId, record.principalId, record.requestId) as SqlOutboxRow | null;
							if (existing) {
								return mapSqlOutbox(existing);
							}
							const maxRow = db
								.query(
									"SELECT COALESCE(MAX(seq), 0) AS max_seq FROM outbox WHERE account_id = ? AND principal_id = ?",
								)
								.get(record.accountId, record.principalId) as { readonly max_seq: number };
							const seq = maxRow.max_seq + 1;
							db.run(
								`INSERT INTO outbox (
									account_id, principal_id, request_id, seq, host_id, thread_key,
									thread_id, local_id, lane, operation_kind, payload_json, status,
									revision, created_at, updated_at, no_delivery_count, error_message,
									receipt_json, created_thread_id, mailbox_eligible, receipt_target_key
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
								[
									record.accountId,
									record.principalId,
									record.requestId,
									seq,
									record.hostId,
									record.threadKey,
									record.threadId,
									record.localId,
									record.lane,
									record.operationKind,
									record.payloadJson,
									record.status,
									record.revision,
									record.createdAt,
									record.updatedAt,
									record.noDeliveryCount,
									record.errorMessage,
									record.receiptJson,
									record.createdThreadId,
									record.mailboxEligible ? 1 : 0,
									record.receiptTargetKey ?? null,
								],
							);
							if (clearDraftIfRevision !== undefined) {
								db.run(
									`DELETE FROM drafts WHERE account_id = ? AND principal_id = ? AND thread_key = ? AND revision = ?`,
									[
										record.accountId,
										record.principalId,
										clearDraftIfRevision.threadKey,
										clearDraftIfRevision.revision,
									],
								);
							}
							if (uiReceipt !== undefined) {
								db.run(
									`INSERT INTO ui_receipts (
										account_id, principal_id, operation_kind, target_key, request_id,
										status, revision, created_id, detail_json, updated_at
									) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
									ON CONFLICT(account_id, principal_id, operation_kind, target_key, request_id)
									DO UPDATE SET
										status = excluded.status,
										revision = excluded.revision,
										created_id = excluded.created_id,
										detail_json = excluded.detail_json,
										updated_at = excluded.updated_at`,
									[
										uiReceipt.accountId,
										uiReceipt.principalId,
										uiReceipt.operationKind,
										uiReceipt.targetKey,
										uiReceipt.requestId,
										uiReceipt.status,
										uiReceipt.revision,
										uiReceipt.createdId,
										uiReceipt.detailJson,
										now,
									],
								);
							}
							return { ...record, seq };
						}),
					),
				getOutbox: (scope, requestId) =>
					runSync("outbox", () => {
						const row = db
							.query(
								"SELECT * FROM outbox WHERE account_id = ? AND principal_id = ? AND request_id = ?",
							)
							.get(scope.accountId, scope.principalId, requestId) as SqlOutboxRow | null;
						return row ? mapSqlOutbox(row) : null;
					}),
				listOutbox: (scope) =>
					runSync("outbox", () => {
						const rows = db
							.query(
								"SELECT * FROM outbox WHERE account_id = ? AND principal_id = ? ORDER BY seq ASC",
							)
							.all(scope.accountId, scope.principalId) as SqlOutboxRow[];
						return rows.map(mapSqlOutbox);
					}),
				casOutbox: (scope, requestId, expectedRevision, patch, fence) =>
					runSync("outbox", (now) =>
						runInTx(() => {
							assertNotErased(scope);
							if (fence !== undefined && !checkLeaseSync(fence, now)) {
								throw new PersistenceError({
									code: "lease_lost",
									message: `Lease fence failed for ${fence.lockName}`,
									store: "outbox",
								});
							}
							const existing = db
								.query(
									"SELECT * FROM outbox WHERE account_id = ? AND principal_id = ? AND request_id = ?",
								)
								.get(scope.accountId, scope.principalId, requestId) as SqlOutboxRow | null;
							if (!existing || existing.revision !== expectedRevision) {
								return null;
							}
							const nextRevision = expectedRevision + 1;
							const nextStatus = patch.status ?? existing.status;
							const nextThreadKey = patch.threadKey ?? existing.thread_key;
							const nextThreadId =
								patch.threadId !== undefined ? patch.threadId : existing.thread_id;
							const nextPayloadJson = patch.payloadJson ?? existing.payload_json;
							const nextNoDelivery = patch.noDeliveryCount ?? existing.no_delivery_count;
							const nextError =
								patch.errorMessage !== undefined ? patch.errorMessage : existing.error_message;
							const nextReceipt =
								patch.receiptJson !== undefined ? patch.receiptJson : existing.receipt_json;
							const nextCreatedThreadId =
								patch.createdThreadId !== undefined
									? patch.createdThreadId
									: existing.created_thread_id;
							const nextUpdatedAt = patch.updatedAt ?? now;
							const res = db.run(
								`UPDATE outbox
								 SET status = ?, thread_key = ?, thread_id = ?, payload_json = ?,
								     no_delivery_count = ?, error_message = ?, receipt_json = ?,
								     created_thread_id = ?, updated_at = ?, revision = ?
								 WHERE account_id = ? AND principal_id = ? AND request_id = ? AND revision = ?`,
								[
									nextStatus,
									nextThreadKey,
									nextThreadId,
									nextPayloadJson,
									nextNoDelivery,
									nextError,
									nextReceipt,
									nextCreatedThreadId,
									nextUpdatedAt,
									nextRevision,
									scope.accountId,
									scope.principalId,
									requestId,
									expectedRevision,
								],
							);
							if (res.changes !== 1) return null;
							return {
								...mapSqlOutbox(existing),
								status: nextStatus,
								threadKey: nextThreadKey,
								threadId: nextThreadId,
								payloadJson: nextPayloadJson,
								noDeliveryCount: nextNoDelivery,
								errorMessage: nextError,
								receiptJson: nextReceipt,
								createdThreadId: nextCreatedThreadId,
								updatedAt: nextUpdatedAt,
								revision: nextRevision,
							};
						}),
					),
				deleteOutbox: (scope, requestId) =>
					runSync("outbox", () => {
						db.run(
							"DELETE FROM outbox WHERE account_id = ? AND principal_id = ? AND request_id = ?",
							[scope.accountId, scope.principalId, requestId],
						);
					}),
				putDraft: (record, expectedBaseRevision, expectedBaseSignature) =>
					runSync("drafts", () =>
						runInTx(() => {
							assertNotErased({
								accountId: record.accountId,
								principalId: record.principalId,
							});
							const existing = db
								.query(
									"SELECT revision, conflict_signature FROM drafts WHERE account_id = ? AND principal_id = ? AND thread_key = ?",
								)
								.get(record.accountId, record.principalId, record.threadKey) as {
								readonly revision: number;
								readonly conflict_signature: string;
							} | null;
							const currentRev = existing?.revision ?? 0;
							const requiredBase = expectedBaseRevision ?? record.revision - 1;
							if (currentRev !== requiredBase) {
								return false;
							}
							if (
								existing !== null &&
								expectedBaseSignature !== undefined &&
								existing.conflict_signature !== expectedBaseSignature
							) {
								return false;
							}
							const committedRevision = currentRev + 1;
							db.run(
								`INSERT INTO drafts (
									account_id, principal_id, thread_key, text, revision,
									departure_generation, attachments_json, review_comments_json,
									conflict_signature, updated_at
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
								ON CONFLICT(account_id, principal_id, thread_key) DO UPDATE SET
									text = excluded.text,
									revision = excluded.revision,
									departure_generation = excluded.departure_generation,
									attachments_json = excluded.attachments_json,
									review_comments_json = excluded.review_comments_json,
									conflict_signature = excluded.conflict_signature,
									updated_at = excluded.updated_at`,
								[
									record.accountId,
									record.principalId,
									record.threadKey,
									record.text,
									committedRevision,
									record.departureGeneration,
									record.attachmentsJson,
									record.reviewCommentsJson,
									record.conflictSignature,
									record.updatedAt,
								],
							);
							return true;
						}),
					),
				getDraft: (scope, threadKey) =>
					runSync("drafts", () => {
						const row = db
							.query(
								"SELECT * FROM drafts WHERE account_id = ? AND principal_id = ? AND thread_key = ?",
							)
							.get(scope.accountId, scope.principalId, threadKey) as SqlDraftRow | null;
						return row ? mapSqlDraft(row) : null;
					}),
				listDrafts: (scope) =>
					runSync("drafts", () => {
						const rows = db
							.query(
								"SELECT * FROM drafts WHERE account_id = ? AND principal_id = ? ORDER BY updated_at DESC, thread_key ASC",
							)
							.all(scope.accountId, scope.principalId) as SqlDraftRow[];
						return rows.map(mapSqlDraft);
					}),
				deleteDraft: (scope, threadKey, expectedRevision) =>
					runSync("drafts", () => {
						const res =
							expectedRevision === undefined
								? db.run(
										"DELETE FROM drafts WHERE account_id = ? AND principal_id = ? AND thread_key = ?",
										[scope.accountId, scope.principalId, threadKey],
									)
								: db.run(
										"DELETE FROM drafts WHERE account_id = ? AND principal_id = ? AND thread_key = ? AND revision = ?",
										[scope.accountId, scope.principalId, threadKey, expectedRevision],
									);
						return res.changes > 0;
					}),
				putQueueAction: (record) =>
					runSync("queue_actions", () => {
						assertNotErased({ accountId: record.accountId, principalId: record.principalId });
						db.run(
							`INSERT INTO queue_actions (
								account_id, principal_id, action_id, host_id, thread_key,
								submission_id, kind, phase, payload_json, updated_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(account_id, principal_id, action_id) DO UPDATE SET
								phase = excluded.phase,
								payload_json = excluded.payload_json,
								updated_at = excluded.updated_at`,
							[
								record.accountId,
								record.principalId,
								record.actionId,
								record.hostId,
								record.threadKey,
								record.submissionId,
								record.kind,
								record.phase,
								record.payloadJson,
								record.updatedAt,
							],
						);
					}),
				listQueueActions: (scope, threadKey) =>
					runSync("queue_actions", () => {
						const rows = (
							threadKey === undefined
								? db
										.query(
											"SELECT * FROM queue_actions WHERE account_id = ? AND principal_id = ? ORDER BY updated_at ASC",
										)
										.all(scope.accountId, scope.principalId)
								: db
										.query(
											"SELECT * FROM queue_actions WHERE account_id = ? AND principal_id = ? AND thread_key = ? ORDER BY updated_at ASC",
										)
										.all(scope.accountId, scope.principalId, threadKey)
						) as SqlQueueActionRow[];
						return rows.map(mapSqlQueueAction);
					}),
				deleteQueueAction: (scope, actionId) =>
					runSync("queue_actions", () => {
						db.run(
							"DELETE FROM queue_actions WHERE account_id = ? AND principal_id = ? AND action_id = ?",
							[scope.accountId, scope.principalId, actionId],
						);
					}),
				putUiReceipt: (record) =>
					runSync("ui_receipts", () => {
						assertNotErased({ accountId: record.accountId, principalId: record.principalId });
						db.run(
							`INSERT INTO ui_receipts (
								account_id, principal_id, operation_kind, target_key, request_id,
								status, revision, created_id, detail_json, updated_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(account_id, principal_id, operation_kind, target_key, request_id)
							DO UPDATE SET
								status = excluded.status,
								revision = excluded.revision,
								created_id = excluded.created_id,
								detail_json = excluded.detail_json,
								updated_at = excluded.updated_at`,
							[
								record.accountId,
								record.principalId,
								record.operationKind,
								record.targetKey,
								record.requestId,
								record.status,
								record.revision,
								record.createdId,
								record.detailJson,
								record.updatedAt,
							],
						);
					}),
				getUiReceipt: (scope, operationKind, targetKey, requestId) =>
					runSync("ui_receipts", () => {
						const row = db
							.query(
								`SELECT * FROM ui_receipts
								 WHERE account_id = ? AND principal_id = ? AND operation_kind = ? AND target_key = ? AND request_id = ?`,
							)
							.get(
								scope.accountId,
								scope.principalId,
								operationKind,
								targetKey,
								requestId,
							) as SqlUiReceiptRow | null;
						return row ? mapSqlUiReceipt(row) : null;
					}),
				listUiReceipts: (scope, operationKind, targetKey) =>
					runSync("ui_receipts", () => {
						let rows: SqlUiReceiptRow[];
						if (operationKind !== undefined && targetKey !== undefined) {
							rows = db
								.query(
									`SELECT * FROM ui_receipts
									 WHERE account_id = ? AND principal_id = ? AND operation_kind = ? AND target_key = ?
									 ORDER BY updated_at DESC`,
								)
								.all(
									scope.accountId,
									scope.principalId,
									operationKind,
									targetKey,
								) as SqlUiReceiptRow[];
						} else if (operationKind !== undefined) {
							rows = db
								.query(
									`SELECT * FROM ui_receipts
									 WHERE account_id = ? AND principal_id = ? AND operation_kind = ?
									 ORDER BY updated_at DESC`,
								)
								.all(scope.accountId, scope.principalId, operationKind) as SqlUiReceiptRow[];
						} else {
							rows = db
								.query(
									`SELECT * FROM ui_receipts
									 WHERE account_id = ? AND principal_id = ?
									 ORDER BY updated_at DESC`,
								)
								.all(scope.accountId, scope.principalId) as SqlUiReceiptRow[];
						}
						return rows.map(mapSqlUiReceipt);
					}),
				getPrefsRaw: (scope) =>
					runSync("prefs", () => {
						const row = db
							.query("SELECT raw_json FROM prefs WHERE account_id = ? AND principal_id = ?")
							.get(scope.accountId, scope.principalId) as { readonly raw_json: string } | null;
						return row ? row.raw_json : null;
					}),
				putPrefsRaw: (scope, rawJson) =>
					runSync("prefs", (now) => {
						assertNotErased(scope);
						db.run(
							`INSERT INTO prefs (account_id, principal_id, raw_json, updated_at)
							 VALUES (?, ?, ?, ?)
							 ON CONFLICT(account_id, principal_id) DO UPDATE SET
								raw_json = excluded.raw_json,
								updated_at = excluded.updated_at`,
							[scope.accountId, scope.principalId, rawJson, now],
						);
					}),
				saveQuery: (scope, cacheKey, value) =>
					runSync("query_cache", (now) => {
						assertNotErased(scope);
						const valueJson = JSON.stringify(value);
						db.run(
							`INSERT INTO query_cache (account_id, principal_id, cache_key, value_json, saved_at)
							 VALUES (?, ?, ?, ?, ?)
							 ON CONFLICT(account_id, principal_id, cache_key) DO UPDATE SET
								value_json = excluded.value_json,
								saved_at = excluded.saved_at`,
							[scope.accountId, scope.principalId, cacheKey, valueJson, now],
						);
					}),
				readQuery: <T = unknown>(scope: AccountScopeKey, cacheKey: string) =>
					runSync("query_cache", (now) => {
						const row = db
							.query(
								`SELECT value_json, saved_at FROM query_cache
								 WHERE account_id = ? AND principal_id = ? AND cache_key = ?`,
							)
							.get(scope.accountId, scope.principalId, cacheKey) as {
							readonly value_json: string;
							readonly saved_at: number;
						} | null;
						if (!row) return null;
						if (row.saved_at > now || now - row.saved_at > QUERY_CACHE_MAX_AGE_MS) {
							db.run(
								"DELETE FROM query_cache WHERE account_id = ? AND principal_id = ? AND cache_key = ?",
								[scope.accountId, scope.principalId, cacheKey],
							);
							return null;
						}
						return JSON.parse(row.value_json) as T;
					}),
				putAttention: (record) =>
					runSync("personal_attention", () => {
						assertNotErased({ accountId: record.accountId, principalId: record.principalId });
						db.run(
							`INSERT INTO personal_attention (
								account_id, principal_id, item_id, until, updated_at,
								cleared, synced, pending_request_id
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(account_id, principal_id, item_id) DO UPDATE SET
								until = excluded.until,
								updated_at = excluded.updated_at,
								cleared = excluded.cleared,
								synced = excluded.synced,
								pending_request_id = excluded.pending_request_id`,
							[
								record.accountId,
								record.principalId,
								record.itemId,
								record.until,
								record.updatedAt,
								record.cleared ? 1 : 0,
								record.synced ? 1 : 0,
								record.pendingRequestId,
							],
						);
					}),
				listAttention: (scope) =>
					runSync("personal_attention", () => {
						const rows = db
							.query(
								"SELECT * FROM personal_attention WHERE account_id = ? AND principal_id = ? ORDER BY updated_at ASC, item_id ASC",
							)
							.all(scope.accountId, scope.principalId) as SqlAttentionRow[];
						return rows.map(mapSqlAttention);
					}),
				deleteAttention: (scope, itemId) =>
					runSync("personal_attention", () => {
						db.run(
							"DELETE FROM personal_attention WHERE account_id = ? AND principal_id = ? AND item_id = ?",
							[scope.accountId, scope.principalId, itemId],
						);
					}),
				recordWitness: (scope, witnessKey, rawHash) =>
					runSync("departure_witness", (now) => {
						assertNotErased(scope);
						db.run(
							`INSERT INTO departure_witness (account_id, principal_id, witness_key, raw_hash, recorded_at)
							 VALUES (?, ?, ?, ?, ?)
							 ON CONFLICT(account_id, principal_id, witness_key) DO UPDATE SET
								raw_hash = excluded.raw_hash,
								recorded_at = excluded.recorded_at`,
							[scope.accountId, scope.principalId, witnessKey, rawHash, now],
						);
					}),
				getWitness: (scope, witnessKey) =>
					runSync("departure_witness", () => {
						const row = db
							.query(
								"SELECT raw_hash FROM departure_witness WHERE account_id = ? AND principal_id = ? AND witness_key = ?",
							)
							.get(scope.accountId, scope.principalId, witnessKey) as {
							readonly raw_hash: string;
						} | null;
						return row ? row.raw_hash : null;
					}),
				beginDeviceErase: (scope, reason) =>
					runSync("pending_wipe", (now) => {
						const record: PendingWipeRecord = {
							accountId: scope.accountId,
							principalId: scope.principalId,
							startedAt: now,
							reason,
							completedAt: null,
						};
						db.run(
							`INSERT INTO pending_wipe (account_id, principal_id, started_at, reason, completed_at)
							 VALUES (?, ?, ?, ?, NULL)
							 ON CONFLICT(account_id, principal_id) DO UPDATE SET
								started_at = excluded.started_at,
								reason = excluded.reason,
								completed_at = NULL`,
							[scope.accountId, scope.principalId, now, reason],
						);
						return record;
					}),
				getPendingWipe: (scope) =>
					runSync("pending_wipe", () => {
						const row = db
							.query("SELECT * FROM pending_wipe WHERE account_id = ? AND principal_id = ?")
							.get(scope.accountId, scope.principalId) as SqlPendingWipeRow | null;
						return row ? mapSqlPendingWipe(row) : null;
					}),
				finishDeviceErase: (scope) =>
					runSync("pending_wipe", (now) =>
						runInTx(() => {
							const pending = db
								.query("SELECT * FROM pending_wipe WHERE account_id = ? AND principal_id = ?")
								.get(scope.accountId, scope.principalId) as SqlPendingWipeRow | null;
							if (!pending) return false;
							const tables = [
								"outbox",
								"drafts",
								"queue_actions",
								"ui_receipts",
								"prefs",
								"query_cache",
								"personal_attention",
								"departure_witness",
							] as const;
							for (const table of tables) {
								db.run(`DELETE FROM ${table} WHERE account_id = ? AND principal_id = ?`, [
									scope.accountId,
									scope.principalId,
								]);
							}
							db.run(
								"UPDATE pending_wipe SET completed_at = ? WHERE account_id = ? AND principal_id = ?",
								[now, scope.accountId, scope.principalId],
							);
							return true;
						}),
					),
				collectUnsentWork: (scope) =>
					runSync("outbox", () => {
						const outboxRows = (
							db
								.query(
									`SELECT * FROM outbox
									 WHERE account_id = ? AND principal_id = ?
									   AND status IN ('queued', 'sending', 'uncertain', 'failed', 'rejected', 'conflict')
									 ORDER BY created_at ASC, seq ASC`,
								)
								.all(scope.accountId, scope.principalId) as SqlOutboxRow[]
						).map(mapSqlOutbox);
						const draftRows = (
							db
								.query(
									`SELECT * FROM drafts
									 WHERE account_id = ? AND principal_id = ?
									 ORDER BY updated_at DESC, thread_key ASC`,
								)
								.all(scope.accountId, scope.principalId) as SqlDraftRow[]
						).map(mapSqlDraft);
						return { outbox: outboxRows, drafts: draftRows };
					}),
			};
			return service;
		}),
	);
}
