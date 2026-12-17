import { chmodSync, lstatSync, mkdirSync, renameSync, statfsSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { base64UrlEncode, hexDecode, hexEncode } from "@hudson/protocol/crypto";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { SqlTransaction } from "@hudson/shared/sql";
import { ensurePrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import {
	acquireServiceLeaseSync,
	type SyncFileLockHandle,
	tryAcquireFileLockSync,
} from "@hudson/store/lock";
import {
	bunSqliteToSqlExecutor,
	openSqliteDatabase,
	type SqliteConnection,
} from "@hudson/store/sqlite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { Redactor, type RedactorService } from "../redact.ts";
import {
	attempt,
	auditClock,
	chainHas,
	computeAuditChainHash,
	HEAD_SQL,
	hasCode,
	invoke,
	nowIso,
	type StoredTip,
	stored,
} from "./common.ts";
import { safeAuditDraft } from "./draft.ts";
import { AuditWriteRecovery } from "./queue.ts";
import { readDb, type SyncReadDb } from "./sqlite.ts";
import {
	AUDIT_CHECKPOINT_INTERVAL_MS,
	AUDIT_DEFAULT_SEGMENT_BYTES,
	AUDIT_GENESIS_HASH,
	AUDIT_MIN_SIGNATURE_BYTES,
	AUDIT_SCHEMA_V1_SQL,
	AUDIT_SCHEMA_VERSION,
	AUDIT_SIGNER_TIMEOUT_MS,
	type AuditDraft,
	AuditError,
	AuditFault,
	type AuditLedgerOptions,
	type AuditNotice,
	type AuditPurge,
	type AuditSegmentBounds,
	type AuditSignatureVerifier,
	type AuditTip,
	type SignedAuditCheckpoint,
} from "./types.ts";

export interface AuditLedgerRuntime {
	readonly options: AuditLedgerOptions;
	readonly redactor: RedactorService;
	readonly scope: Scope.Scope;
	readonly nowMs: () => number;
	readonly sleepMs: (ms: number) => Effect.Effect<void>;
	readonly home: string;
	readonly auditDir: string;
	readonly dbPath: string;
	readonly segmentBytesThreshold: number;
	readonly checkpointIntervalMs: number;
	readonly signerTimeoutMs: number;
	readonly verifier: AuditSignatureVerifier | undefined;
	readonly availableBytes: () => bigint;
	readonly writerLease: SyncFileLockHandle;
	readonly serialLock: Semaphore.Semaphore;
	readonly segmentBoundsCache: Map<string, AuditSegmentBounds>;
	readonly checkpointRecovery: AuditWriteRecovery;
	activeConn: SqliteConnection | undefined;
	activeDbScope: Scope.Closeable | undefined;
	priorTip: AuditTip;
	closed: boolean;
	checkpointTimerFiber: Fiber.Fiber<void, never> | undefined;
	checkpointUnwritable: boolean;
	sealDeferred: boolean;
}

export function createAuditLedgerRuntime(
	options: AuditLedgerOptions,
): Effect.Effect<AuditLedgerRuntime, AuditError, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const scope = yield* Scope.Scope;
		const { nowMs, sleepMs } = yield* auditClock();
		const home = resolve(options.home);
		const auditDir = join(home, "audit");
		const dbPath = join(home, "audit.sqlite");
		const segmentBytesThreshold = options.segmentBytes ?? AUDIT_DEFAULT_SEGMENT_BYTES;
		const checkpointIntervalMs = options.checkpointIntervalMs ?? AUDIT_CHECKPOINT_INTERVAL_MS;
		const signerTimeoutMs = options.signerTimeoutMs ?? AUDIT_SIGNER_TIMEOUT_MS;
		const verifier = options.verifySignature;

		const availableBytes = (): bigint => {
			if (options.availableBytes) return options.availableBytes();
			const { bavail, bsize } = statfsSync(home, { bigint: true });
			return bavail * bsize;
		};

		yield* attempt(() => {
			ensurePrivateDirectorySync(home, { recursive: true });
			ensurePrivateDirectorySync(auditDir, { stopAt: home });
		});

		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): acquire writer lease inside the Effect scope BEFORE any fallible open/recovery work so failures, defects, or interrupts never leak the lease.
		const writerLease = yield* Effect.acquireRelease(
			attempt(() => {
				const lock = tryAcquireFileLockSync(join(home, "audit.writer.lock"), "exclusive");
				if (!lock)
					throw new AuditError({ code: "locked", message: "Audit writer is already active" });
				return lock;
			}, "locked"),
			(lock) => Effect.sync(() => lock.release()),
		);

		return {
			options,
			redactor,
			scope,
			nowMs,
			sleepMs,
			home,
			auditDir,
			dbPath,
			segmentBytesThreshold,
			checkpointIntervalMs,
			signerTimeoutMs,
			verifier,
			availableBytes,
			writerLease,
			serialLock: Semaphore.makeUnsafe(1),
			segmentBoundsCache: new Map<string, AuditSegmentBounds>(),
			checkpointRecovery: new AuditWriteRecovery(availableBytes),
			activeConn: undefined,
			activeDbScope: undefined,
			priorTip: { seq: 0, hash: AUDIT_GENESIS_HASH },
			closed: false,
			checkpointTimerFiber: undefined,
			checkpointUnwritable: false,
			sealDeferred: false,
		};
	});
}

export function emitNotice(runtime: AuditLedgerRuntime, notice: AuditNotice): void {
	try {
		runtime.options.notice?.(notice);
	} catch {
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): notice callback failure must not abort ledger transitions.
	}
}

export function emitCommitted(
	runtime: AuditLedgerRuntime,
	point: SignedAuditCheckpoint | undefined,
): void {
	if (!point) return;
	try {
		runtime.options.checkpointCommitted?.(point);
	} catch {
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): checkpointCommitted listener failure must not roll back committed audit state.
	}
}

export function setCheckpointHealth(runtime: AuditLedgerRuntime, unwritable: boolean): void {
	if (runtime.checkpointUnwritable === unwritable) return;
	runtime.checkpointUnwritable = unwritable;
	emitNotice(runtime, { kind: unwritable ? "unwritable" : "recovered" });
}

export function withRotationLock<A>(
	runtime: AuditLedgerRuntime,
	work: Effect.Effect<A, AuditError>,
): Effect.Effect<A, AuditError> {
	return Effect.suspend(() => {
		const lock = tryAcquireFileLockSync(join(runtime.home, "audit.rotation.lock"), "exclusive");
		if (!lock) {
			return Effect.fail(
				new AuditError({ code: "locked", message: "Audit verification in progress" }),
			);
		}
		return work.pipe(Effect.ensuring(Effect.sync(() => lock.release())));
	});
}

export function closeActiveDb(
	runtime: AuditLedgerRuntime,
	clean: boolean,
): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		const conn = runtime.activeConn;
		const dbScope = runtime.activeDbScope;
		runtime.activeConn = undefined;
		runtime.activeDbScope = undefined;
		let closeError: AuditError | undefined;
		if (conn && clean) {
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): never swallow clean-close TRUNCATE checkpoint errors; propagate so rotation aborts before renaming an uncheckpointed database.
			const closeRes = yield* Effect.result(stored(conn.close));
			if (closeRes._tag === "Failure") closeError = closeRes.failure;
		}
		if (conn && (!clean || closeError)) yield* conn.discard;
		if (dbScope) yield* Scope.close(dbScope, Exit.void);
		if (closeError) return yield* Effect.fail(closeError);
	});
}

const readSchemaVersion = (db: { readonly get: SyncReadDb["get"] }): number | undefined =>
	db.get<{ name: string }>(
		"SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'audit_schema'",
	)
		? db.get<{ version: number }>("SELECT version FROM audit_schema WHERE id = 1")?.version
		: undefined;

const futureSchema = (version: number): AuditError =>
	new AuditError({
		code: "future_schema_version",
		message: `Audit database schema version ${version} is newer than supported version ${AUDIT_SCHEMA_VERSION}`,
	});

export function openActiveDb(
	runtime: AuditLedgerRuntime,
): Effect.Effect<SqliteConnection, AuditError> {
	return Effect.gen(function* () {
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): check audit_schema.version read-only BEFORE running DDL so a future-version database is rejected cleanly without mutation or quarantine; fall through on SQLITE_READONLY_ROLLBACK so read-write open recovers a hot rollback journal before checking audit_schema.version in-tx.
		if (lstatSync(runtime.dbPath, { throwIfNoEntry: false })) {
			const probe = yield* Effect.result(readDb(runtime.dbPath, false, readSchemaVersion));
			if (probe._tag === "Failure") {
				const hotJournal = chainHas(
					probe.failure,
					(link) =>
						hasCode("SQLITE_READONLY_ROLLBACK", "SQLITE_READONLY")(link) ||
						(link instanceof Error &&
							/SQLITE_READONLY_ROLLBACK|attempt to write a readonly database/u.test(link.message)),
				);
				if (!hotJournal) return yield* Effect.fail(probe.failure);
			} else if (probe.success !== undefined && probe.success > AUDIT_SCHEMA_VERSION) {
				return yield* Effect.fail(futureSchema(probe.success));
			}
		}
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): acquire and initialize the SQLite handle inside uninterruptibleMask + onExit so fiber interruption during open always discards the handle and closes dbScope without leaking "already open in this process".
		return yield* Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const dbScope = yield* Scope.make();
				let opened: SqliteConnection | undefined;
				return yield* Effect.gen(function* () {
					const conn = yield* restore(
						stored(openSqliteDatabase(runtime.dbPath, "service").pipe(Scope.provide(dbScope))),
					);
					opened = conn;
					yield* restore(
						stored(
							conn.writeImmediate((tx) => {
								const existing = readSchemaVersion(tx);
								if (existing !== undefined && existing > AUDIT_SCHEMA_VERSION) {
									throw futureSchema(existing);
								}
								tx.exec(AUDIT_SCHEMA_V1_SQL);
								tx.run(
									"INSERT OR IGNORE INTO audit_schema(id, version, created_at) VALUES(1, ?, ?)",
									AUDIT_SCHEMA_VERSION,
									nowIso(runtime.nowMs),
								);
								tx.run(
									"INSERT OR IGNORE INTO audit_cursor(id, pending_checkpoint_since_ms, daemon_cursor_seq, last_reconciled_at) VALUES(1, NULL, 0, NULL)",
								);
								const version = readSchemaVersion(tx);
								if (version !== AUDIT_SCHEMA_VERSION) {
									throw new AuditFault(
										runtime.priorTip.seq + 1,
										`Unsupported audit schema version: ${String(version)}`,
									);
								}
							}),
						),
					);
					if (runtime.options.configure) yield* restore(stored(runtime.options.configure(conn)));
					runtime.activeConn = conn;
					runtime.activeDbScope = dbScope;
					return conn;
				}).pipe(
					Effect.onError(() =>
						Effect.andThen(
							opened ? Effect.ignore(opened.discard) : Effect.void,
							Effect.ignore(Scope.close(dbScope, Exit.void)),
						),
					),
				);
			}),
		);
	});
}

export function requireActiveConn(
	runtime: AuditLedgerRuntime,
): Effect.Effect<SqliteConnection, AuditError> {
	return runtime.activeConn
		? Effect.succeed(runtime.activeConn)
		: Effect.fail(
				new AuditError({ code: "storage_failed", message: "Audit database is unavailable" }),
			);
}

export function readLive<A>(
	runtime: AuditLedgerRuntime,
	read: (db: SyncReadDb) => A,
): Effect.Effect<A, AuditError> {
	return Effect.flatMap(requireActiveConn(runtime), (conn) => stored(conn.readQueryOnly(read)));
}

export function writeLive<A, E>(
	runtime: AuditLedgerRuntime,
	run: (tx: SqlTransaction) => Effect.Effect<A, E>,
): Effect.Effect<A, AuditError> {
	return Effect.flatMap(requireActiveConn(runtime), (conn) =>
		stored(bunSqliteToSqlExecutor(conn).transaction(run)),
	);
}

export function finishDamageSync(runtime: AuditLedgerRuntime, marker: string, seq: number): void {
	const maintLease = acquireServiceLeaseSync(runtime.dbPath, "exclusive");
	try {
		for (const suffix of ["-wal", "-shm", ""]) {
			const src = runtime.dbPath + suffix;
			if (lstatSync(src, { throwIfNoEntry: false })) {
				const dest = join(marker, `audit.sqlite${suffix}`);
				renameSync(src, dest);
				chmodSync(dest, 0o400);
			}
		}
		syncDirectorySync(marker);
		syncDirectorySync(runtime.home);
		const damagedPath = join(runtime.auditDir, `damaged-${seq}-${mintUuidv7Sync()}`);
		renameSync(marker, damagedPath);
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): mark damaged quarantine directory read-only (0500) so retained forensic evidence cannot be modified accidentally.
		chmodSync(damagedPath, 0o500);
		syncDirectorySync(runtime.auditDir);
	} finally {
		maintLease.release();
	}
}

export function quarantineDamaged(
	runtime: AuditLedgerRuntime,
	seq: number,
): Effect.Effect<void, AuditError> {
	return Effect.andThen(
		Effect.ignore(closeActiveDb(runtime, false)),
		withRotationLock(
			runtime,
			attempt(() => {
				const marker = join(runtime.auditDir, `damage-pending-${seq}`);
				mkdirSync(marker, { mode: 0o700 });
				syncDirectorySync(runtime.auditDir);
				finishDamageSync(runtime, marker, seq);
			}),
		),
	).pipe(Effect.tap(() => Effect.sync(() => emitNotice(runtime, { kind: "damaged", seq }))));
}

export function signTipTx(
	runtime: AuditLedgerRuntime,
	tx: SqlTransaction,
	tip: AuditTip,
): Effect.Effect<SignedAuditCheckpoint | undefined, AuditError> {
	return Effect.gen(function* () {
		const existing = yield* stored(
			tx.get<{ seq: number }>("SELECT seq FROM audit_checkpoints WHERE seq = ?", tip.seq),
		);
		if (Option.isSome(existing)) return undefined;
		const signature = yield* invoke((signal) =>
			runtime.options.sign({ host: runtime.options.host, seq: tip.seq, hash: tip.hash }, signal),
		).pipe(
			Effect.mapError((error) =>
				error instanceof AuditError
					? error
					: new AuditError({
							code: "signer_failed",
							message: error instanceof Error ? error.message : String(error),
							cause: error,
						}),
			),
			Effect.timeoutOrElse({
				duration: Duration.millis(runtime.signerTimeoutMs),
				orElse: () =>
					Effect.fail(
						new AuditError({
							code: "signer_timeout",
							message: `Audit signer did not respond within ${runtime.signerTimeoutMs}ms`,
						}),
					),
			}),
		);
		if (!(signature instanceof Uint8Array) || signature.byteLength < AUDIT_MIN_SIGNATURE_BYTES) {
			return yield* Effect.fail(
				new AuditError({
					code: "signer_failed",
					message: "Audit checkpoint signature is empty or below minimum length",
				}),
			);
		}
		yield* stored(
			tx.run(
				"INSERT INTO audit_checkpoints(seq, hash, signed_at, signature, published) VALUES(?, ?, ?, ?, 0)",
				tip.seq,
				hexDecode(tip.hash),
				nowIso(runtime.nowMs),
				Uint8Array.from(signature),
			),
		);
		yield* stored(
			tx.run("UPDATE audit_cursor SET pending_checkpoint_since_ms = NULL WHERE id = 1"),
		);
		return {
			host: runtime.options.host,
			seq: tip.seq,
			hash: tip.hash,
			signature: base64UrlEncode(signature),
		};
	});
}

export function insertRowTx(
	runtime: AuditLedgerRuntime,
	tx: SqlTransaction,
	requestId: string,
	draft: AuditDraft,
	tip: AuditTip,
	purge?: AuditPurge,
): Effect.Effect<AuditTip, AuditError> {
	return Effect.gen(function* () {
		const seq = tip.seq + 1;
		const recordJson = yield* attempt(
			() =>
				canonicalJson({
					...draft,
					...(purge !== undefined ? { purge } : {}),
					requestId,
					seq,
					prevHash: tip.hash,
					host: runtime.options.host,
				}),
			"invalid_input",
		);
		const hashBytes = computeAuditChainHash(tip.hash, recordJson);
		yield* stored(
			tx.run(
				"INSERT INTO audit_records(seq, prev_hash, hash, at, kind, thread, conversation, agent, project, request_id, entry_id, record) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				seq,
				hexDecode(tip.hash),
				hashBytes,
				draft.at,
				draft.kind,
				draft.thread ?? null,
				draft.conversation ?? null,
				draft.agent ?? null,
				draft.project ?? null,
				requestId,
				draft.entry ?? null,
				recordJson,
			),
		);
		yield* stored(
			tx.run(
				"UPDATE audit_cursor SET pending_checkpoint_since_ms = COALESCE(pending_checkpoint_since_ms, ?) WHERE id = 1",
				runtime.nowMs(),
			),
		);
		return { seq, hash: hexEncode(hashBytes) };
	});
}

export function readHeadTx(tx: SqlTransaction): Effect.Effect<AuditTip | undefined, AuditError> {
	return stored(tx.get<StoredTip>(HEAD_SQL)).pipe(
		Effect.map((row) =>
			Option.isSome(row) ? { seq: row.value.seq, hash: hexEncode(row.value.hash) } : undefined,
		),
	);
}

export function insertPurgeTx(
	runtime: AuditLedgerRuntime,
	tx: SqlTransaction,
	key: string,
	draft: AuditDraft,
	tip: AuditTip,
	purge: AuditPurge,
	by: string,
): Effect.Effect<SignedAuditCheckpoint, AuditError> {
	return Effect.gen(function* () {
		const point = yield* insertRowTx(runtime, tx, key, draft, tip, purge);
		yield* stored(
			tx.run(
				"INSERT INTO audit_purge_log(seq, before_date, segments_removed, through_seq, through_hash, by_device, request_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
				point.seq,
				purge.before,
				purge.segments,
				purge.throughSeq,
				hexDecode(purge.throughHash),
				by,
				key,
				draft.at,
			),
		);
		const signed = yield* signTipTx(runtime, tx, point);
		if (!signed) {
			return yield* Effect.fail(
				new AuditError({ code: "signer_failed", message: "Purge record could not be signed" }),
			);
		}
		return signed;
	});
}

export function purgeDraft(
	runtime: AuditLedgerRuntime,
	by: string,
	before: string,
): Effect.Effect<AuditDraft, AuditError> {
	return attempt(
		() =>
			safeAuditDraft(
				{
					at: nowIso(runtime.nowMs),
					kind: "delete",
					by: { kind: "owner_device", id: by },
					outcome: "done",
					reason: `Audit segments before ${before}`,
				},
				runtime.redactor,
			),
		"invalid_input",
	);
}

export function linkNewSegment(runtime: AuditLedgerRuntime): Effect.Effect<void, AuditError> {
	return runtime.priorTip.seq === 0
		? Effect.void
		: writeLive(runtime, (tx) =>
				Effect.gen(function* () {
					if ((yield* readHeadTx(tx)) !== undefined) return;
					const linkDraft = safeAuditDraft(
						{ kind: "checkpoint", at: nowIso(runtime.nowMs) },
						runtime.redactor,
					);
					yield* insertRowTx(
						runtime,
						tx,
						`segment:${runtime.priorTip.seq}:${runtime.priorTip.hash}`,
						linkDraft,
						runtime.priorTip,
					);
				}),
			);
}
