import { chmodSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hexDecode, hexEncode } from "@hudson/protocol/crypto";
import type { SqlTransaction } from "@hudson/shared/sql";
import { syncDirectorySync } from "@hudson/store/fs";
import { acquireServiceLeaseSync } from "@hudson/store/lock";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { attempt, corrupt, HEAD_SQL, julianMs, nowIso, type StoredTip, stored } from "./common.ts";
import {
	type AuditLedgerRuntime,
	closeActiveDb,
	emitCommitted,
	linkNewSegment,
	openActiveDb,
	readHeadTx,
	readLive,
	requireActiveConn,
	setCheckpointHealth,
	signTipTx,
	withRotationLock,
	writeLive,
} from "./ledger-state.ts";
import {
	listAuditSegments,
	listSegments,
	querySegmentBoundsSync,
	readDb,
	type SyncReadDb,
} from "./sqlite.ts";
import {
	AuditError,
	type AuditSegmentBounds,
	type AuditTip,
	type SignedAuditCheckpoint,
} from "./types.ts";

function markSealingTx(
	runtime: AuditLedgerRuntime,
	tx: SqlTransaction,
	first: number,
	head: AuditTip,
): Effect.Effect<SignedAuditCheckpoint | undefined, AuditError> {
	return Effect.gen(function* () {
		const point = yield* signTipTx(runtime, tx, head);
		const range = Option.getOrUndefined(
			yield* stored(
				tx.get<{ firstJd: number | null; lastJd: number | null }>(
					"SELECT min(julianday(at)) AS firstJd, max(julianday(at)) AS lastJd FROM audit_records",
				),
			),
		);
		yield* stored(tx.run("DELETE FROM audit_segments WHERE state = 'sealing'"));
		yield* stored(
			tx.run(
				"INSERT OR REPLACE INTO audit_segments(segment_id, first_seq, last_seq, first_at_ms, last_at_ms, tip_hash, sealed_at, state) VALUES(?, ?, ?, ?, ?, ?, ?, 'sealing')",
				`segment-${first}-${head.seq}`,
				first,
				head.seq,
				julianMs(range?.firstJd),
				julianMs(range?.lastJd),
				hexDecode(head.hash),
				nowIso(runtime.nowMs),
			),
		);
		return point;
	});
}

function rotateActiveSegment(
	runtime: AuditLedgerRuntime,
	first: number,
	last: number,
): Effect.Effect<void, AuditError> {
	return withRotationLock(
		runtime,
		Effect.gen(function* () {
			const conn = yield* requireActiveConn(runtime);
			const headRow = yield* readLive(runtime, (tx) => tx.get<StoredTip>(HEAD_SQL));
			if (!headRow)
				return yield* Effect.fail(corrupt(undefined, "Audit seal has no active records"));
			if (headRow.seq < last) {
				return yield* Effect.fail(corrupt(undefined, "Audit seal tip regressed"));
			}
			const head = { seq: headRow.seq, hash: hexEncode(headRow.hash) };
			if (head.seq > last) {
				emitCommitted(
					runtime,
					yield* writeLive(runtime, (tx) => markSealingTx(runtime, tx, first, head)),
				);
			}

			const dest = join(runtime.auditDir, `segment-${first}-${head.seq}.sqlite`);
			const sealedBounds = yield* stored(
				conn.readQueryOnly((tx) =>
					querySegmentBoundsSync({ path: dest, first, last: head.seq }, tx),
				),
			);
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): require clean close (TRUNCATE checkpoint) to succeed before renaming, and verify no non-empty WAL remains so committed records are never lost.
			yield* closeActiveDb(runtime, true).pipe(
				Effect.tapError(() => Effect.ignore(openActiveDb(runtime))),
			);
			yield* attempt(() => {
				const maintLease = acquireServiceLeaseSync(runtime.dbPath, "exclusive");
				try {
					if ((lstatSync(`${runtime.dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) {
						throw new AuditError({
							code: "storage_failed",
							message: "Refusing to seal audit segment while non-empty WAL remains",
						});
					}
					if (lstatSync(dest, { throwIfNoEntry: false })) {
						throw new AuditError({
							code: "storage_failed",
							message: "Audit segment already exists",
						});
					}
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): rename audit.sqlite to segment-*.sqlite BEFORE chmod 0400 so crash before rename never leaves active audit.sqlite read-only.
					renameSync(runtime.dbPath, dest);
					chmodSync(dest, 0o400);
					syncDirectorySync(runtime.auditDir);
					syncDirectorySync(runtime.home);
				} finally {
					maintLease.release();
				}
			}).pipe(
				Effect.tapError(() =>
					lstatSync(runtime.dbPath, { throwIfNoEntry: false })
						? Effect.ignore(openActiveDb(runtime))
						: Effect.void,
				),
			);
			runtime.segmentBoundsCache.set(dest, sealedBounds);
			runtime.priorTip = head;
			yield* openActiveDb(runtime);
			yield* linkNewSegment(runtime);
			runtime.sealDeferred = false;
		}),
	);
}

export function completePendingSealIfAny(
	runtime: AuditLedgerRuntime,
): Effect.Effect<boolean, AuditError> {
	return Effect.gen(function* () {
		const pending = yield* readLive(runtime, (tx) =>
			tx.get<{ first_seq: number; last_seq: number }>(
				"SELECT first_seq, last_seq FROM audit_segments WHERE state = 'sealing' ORDER BY last_seq DESC LIMIT 1",
			),
		);
		if (!pending) return false;
		yield* rotateActiveSegment(runtime, pending.first_seq, pending.last_seq);
		return true;
	});
}

export function sealInternal(runtime: AuditLedgerRuntime): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		if (yield* completePendingSealIfAny(runtime)) return;
		const sealed = yield* writeLive(runtime, (tx) =>
			Effect.gen(function* () {
				const head = yield* readHeadTx(tx);
				if (!head) return undefined;
				const first = Option.getOrUndefined(
					yield* stored(
						tx.get<{ firstSeq: number | null }>("SELECT min(seq) AS firstSeq FROM audit_records"),
					),
				)?.firstSeq;
				if (first === undefined || first === null) {
					return yield* Effect.fail(corrupt(undefined, "Audit seal is missing its first sequence"));
				}
				return {
					first,
					last: head.seq,
					committed: yield* markSealingTx(runtime, tx, first, head),
				};
			}),
		);
		if (!sealed) return;
		emitCommitted(runtime, sealed.committed);
		yield* rotateActiveSegment(runtime, sealed.first, sealed.last);
	});
}

export function removePurgedPrefixSync(runtime: AuditLedgerRuntime, throughSeq: number): void {
	for (const file of listAuditSegments(runtime.home)) {
		if (file.last > throughSeq) break;
		unlinkSync(file.path);
		runtime.segmentBoundsCache.delete(file.path);
	}
	syncDirectorySync(runtime.auditDir);
}

export function loadSegmentBounds(
	runtime: AuditLedgerRuntime,
): Effect.Effect<AuditSegmentBounds[], AuditError> {
	return Effect.gen(function* () {
		const current = yield* listSegments(runtime.home);
		const present = new Set(current.map((segment) => segment.path));
		for (const path of runtime.segmentBoundsCache.keys()) {
			if (!present.has(path)) runtime.segmentBoundsCache.delete(path);
		}
		return yield* Effect.forEach(current, (segment) => {
			const cached = runtime.segmentBoundsCache.get(segment.path);
			if (cached) return Effect.succeed(cached);
			return readDb(segment.path, true, (db) => querySegmentBoundsSync(segment, db)).pipe(
				Effect.tap((bounds) =>
					Effect.sync(() => runtime.segmentBoundsCache.set(segment.path, bounds)),
				),
			);
		});
	});
}

export function cancelCheckpointTimer(runtime: AuditLedgerRuntime): Effect.Effect<void> {
	return Effect.suspend(() => {
		const active = runtime.checkpointTimerFiber;
		runtime.checkpointTimerFiber = undefined;
		return active ? Fiber.interrupt(active) : Effect.void;
	});
}

const pendingCheckpointSince = (db: { readonly get: SyncReadDb["get"] }): number | null =>
	db.get<{ since_ms: number | null }>(
		"SELECT pending_checkpoint_since_ms AS since_ms FROM audit_cursor WHERE id = 1",
	)?.since_ms ?? null;

function checkpointDue(runtime: AuditLedgerRuntime): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		yield* completePendingSealIfAny(runtime);
		const committed = yield* writeLive(runtime, (tx) =>
			Effect.gen(function* () {
				const sinceMs = Option.getOrUndefined(
					yield* stored(
						tx.get<{ since_ms: number | null }>(
							"SELECT pending_checkpoint_since_ms AS since_ms FROM audit_cursor WHERE id = 1",
						),
					),
				)?.since_ms;
				if (
					sinceMs === undefined ||
					sinceMs === null ||
					sinceMs + runtime.checkpointIntervalMs > runtime.nowMs()
				) {
					return undefined;
				}
				const head = yield* readHeadTx(tx);
				return head ? yield* signTipTx(runtime, tx, head) : undefined;
			}),
		);
		emitCommitted(runtime, committed);
		runtime.checkpointRecovery.progress();
		setCheckpointHealth(runtime, false);
	});
}

function scheduleCheckpointTimer(
	runtime: AuditLedgerRuntime,
	delayMs: number,
): Effect.Effect<void> {
	return Effect.suspend(() => {
		if (
			runtime.closed ||
			runtime.checkpointTimerFiber !== undefined ||
			!runtime.checkpointRecovery.canObserve
		) {
			return Effect.void;
		}
		const task = Effect.gen(function* () {
			yield* runtime.sleepMs(delayMs);
			runtime.checkpointTimerFiber = undefined;
			if (runtime.closed) return;
			if (!runtime.checkpointRecovery.canAttempt()) {
				return yield* scheduleCheckpointTimer(runtime, 1_000);
			}
			const outcome = yield* Effect.exit(runtime.serialLock.withPermits(1)(checkpointDue(runtime)));
			if (Exit.isSuccess(outcome)) return yield* armCheckpoint(runtime);
			if (runtime.closed) return;
			runtime.checkpointRecovery.failed(Cause.squash(outcome.cause));
			setCheckpointHealth(runtime, true);
			yield* scheduleCheckpointTimer(runtime, 1_000);
		});
		return Effect.forkIn(task, runtime.scope, { startImmediately: true }).pipe(
			Effect.flatMap((fiber) =>
				Effect.sync(() => {
					runtime.checkpointTimerFiber = fiber;
				}),
			),
		);
	});
}

export function armCheckpoint(runtime: AuditLedgerRuntime): Effect.Effect<void> {
	return Effect.gen(function* () {
		if (runtime.closed || runtime.checkpointTimerFiber !== undefined || !runtime.activeConn) {
			return;
		}
		const since = yield* Effect.result(runtime.activeConn.readQueryOnly(pendingCheckpointSince));
		if (since._tag === "Success" && since.success !== null) {
			yield* scheduleCheckpointTimer(
				runtime,
				Math.max(0, since.success + runtime.checkpointIntervalMs - runtime.nowMs()),
			);
		}
	});
}
