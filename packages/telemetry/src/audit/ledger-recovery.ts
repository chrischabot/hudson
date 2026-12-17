import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hexEncode } from "@hudson/protocol/crypto";
import { syncDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import {
	attempt,
	corrupt,
	FIRST_SQL,
	HEAD_SQL,
	SIGNED_CHECKPOINT_SQL,
	type StoredTip,
} from "./common.ts";
import { completePendingSealIfAny, removePurgedPrefixSync } from "./ledger-seal.ts";
import {
	type AuditLedgerRuntime,
	emitCommitted,
	emitNotice,
	finishDamageSync,
	insertPurgeTx,
	linkNewSegment,
	openActiveDb,
	purgeDraft,
	quarantineDamaged,
	readHeadTx,
	readLive,
	withRotationLock,
	writeLive,
} from "./ledger-state.ts";
import {
	inspectPurgeAnchorSync,
	newestPurge,
	newestPurgeCandidateSync,
	newestSegmentPurge,
	type PurgeCandidate,
	purgeBoundary,
	setAsideInvalidPurgeAnchorSync,
	type VerifiedPurgeBoundary,
	verifyPurgeSignature,
	writePurgeAnchorSync,
} from "./purge.ts";
import { listSegments, readDb, withReadonlyDb } from "./sqlite.ts";
import {
	AUDIT_GENESIS_HASH,
	AUDIT_MIN_SIGNATURE_BYTES,
	AuditError,
	type AuditSegment,
	type AuditTip,
} from "./types.ts";
import { markerSeqs, verifyAnchoredRows, verifyAuditChain } from "./verify.ts";

function tailAnchorTip(
	runtime: AuditLedgerRuntime,
	files: readonly AuditSegment[],
	lastSegment: AuditSegment,
): Effect.Effect<AuditTip, AuditError> {
	return Effect.gen(function* () {
		const prevSegment = files.at(-2);
		if (prevSegment) {
			if (prevSegment.last !== lastSegment.first - 1) {
				return yield* Effect.fail(
					corrupt(
						lastSegment.first,
						"Audit segments are not contiguous before writable tail segment",
					),
				);
			}
			const prevPoint = yield* readDb(prevSegment.path, true, (db) => db.get<StoredTip>(HEAD_SQL));
			if (
				!prevPoint ||
				prevPoint.seq !== prevSegment.last ||
				prevPoint.host !== runtime.options.host
			) {
				return yield* Effect.fail(
					new AuditError({
						code: "host_mismatch",
						message: "Invalid prior sealed audit tip before writable tail segment",
					}),
				);
			}
			return { seq: prevPoint.seq, hash: hexEncode(prevPoint.hash) };
		}
		if (lastSegment.first === 1) return { seq: 0, hash: AUDIT_GENESIS_HASH };
		let candidate = yield* readDb(lastSegment.path, false, (db) =>
			newestPurgeCandidateSync(db, lastSegment),
		);
		if (!candidate && lstatSync(runtime.dbPath, { throwIfNoEntry: false })) {
			candidate = yield* readDb(runtime.dbPath, false, (db) => newestPurgeCandidateSync(db));
		}
		let usedExternalAnchor = false;
		if (!candidate) {
			const anchor = inspectPurgeAnchorSync(runtime.home, runtime.options.host);
			if (anchor.status === "valid") {
				candidate = anchor.candidate;
				usedExternalAnchor = true;
			}
		}
		const verified = yield* verifyPurgeSignature(
			candidate?.checkpoint.host === runtime.options.host ? candidate : undefined,
			runtime.verifier,
			usedExternalAnchor,
		);
		if (!verified.candidate || verified.tip.seq !== lastSegment.first - 1) {
			return yield* Effect.fail(
				corrupt(lastSegment.first, "Missing purge anchor for writable tail audit segment"),
			);
		}
		return verified.tip;
	});
}

function verifyWritableTail(
	runtime: AuditLedgerRuntime,
	lastSegment: AuditSegment,
	anchorTip: AuditTip,
): Effect.Effect<string, AuditError> {
	return withReadonlyDb(lastSegment.path, false, (db) =>
		Effect.gen(function* () {
			const segMeta = yield* attempt(() =>
				db.get<{ state: string; first_seq: number; last_seq: number; tip_hash: Uint8Array }>(
					"SELECT state, first_seq, last_seq, tip_hash FROM audit_segments WHERE state IN ('sealing', 'sealed') ORDER BY last_seq DESC LIMIT 1",
				),
			);
			if (
				!segMeta ||
				segMeta.first_seq !== lastSegment.first ||
				segMeta.last_seq !== lastSegment.last ||
				!(segMeta.tip_hash instanceof Uint8Array) ||
				segMeta.tip_hash.byteLength !== 32
			) {
				return yield* Effect.fail(
					corrupt(
						lastSegment.first,
						"Refusing to seal writable tail audit segment without matching sealing metadata",
					),
				);
			}
			const expectedTipHash = hexEncode(segMeta.tip_hash);
			const point = yield* attempt(() => db.get<StoredTip>(HEAD_SQL));
			if (!point || point.seq !== lastSegment.last || point.host !== runtime.options.host) {
				return yield* Effect.fail(
					new AuditError({
						code: "host_mismatch",
						message: "Invalid tail segment tip during interrupted seal recovery",
					}),
				);
			}
			if (hexEncode(point.hash) !== expectedTipHash) {
				return yield* Effect.fail(
					corrupt(
						lastSegment.last,
						"Writable tail audit segment tip hash disagrees with sealing metadata",
					),
				);
			}
			if (
				!(yield* attempt(() =>
					db.get(SIGNED_CHECKPOINT_SQL, lastSegment.last, AUDIT_MIN_SIGNATURE_BYTES),
				))
			) {
				return yield* Effect.fail(
					corrupt(
						lastSegment.last,
						"Writable tail audit segment is missing its signed tip checkpoint",
					),
				);
			}
			const verifiedTip = yield* verifyAnchoredRows(db, anchorTip, new Map());
			if (verifiedTip.seq !== lastSegment.last || verifiedTip.hash !== expectedTipHash) {
				return yield* Effect.fail(
					corrupt(lastSegment.last, "Writable tail audit segment failed hash-chain verification"),
				);
			}
			return segMeta.state;
		}),
	);
}

function finishTailSeal(
	runtime: AuditLedgerRuntime,
	lastSegment: AuditSegment,
	state: string,
): Effect.Effect<void, AuditError> {
	return attempt(() => {
		const segDb = new Database(lastSegment.path, { readonly: false });
		try {
			if (state === "sealing") {
				segDb.run("UPDATE audit_segments SET state = 'sealed' WHERE state = 'sealing'");
			}
			segDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
		} finally {
			segDb.close();
		}
		for (const suffix of ["-wal", "-shm"]) {
			const sidecar = `${lastSegment.path}${suffix}`;
			const st = lstatSync(sidecar, { throwIfNoEntry: false });
			if (!st?.isFile()) continue;
			if (suffix === "-wal" && st.size > 0) {
				throw new AuditError({
					code: "storage_failed",
					message: "Refusing to seal tail audit segment while non-empty WAL remains",
				});
			}
			unlinkSync(sidecar);
		}
		chmodSync(lastSegment.path, 0o400);
		syncDirectorySync(runtime.auditDir);
	});
}

function recoverSealedTail(
	runtime: AuditLedgerRuntime,
	files: readonly AuditSegment[],
): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		const lastSegment = files.at(-1);
		if (!lastSegment) return;
		const lastStat = yield* attempt(() => lstatSync(lastSegment.path, { throwIfNoEntry: false }));
		if (lastStat?.isFile() && (lastStat.mode & 0o777) !== 0o400) {
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): only finish chmod 0400 on a writable tail segment after confirming an explicit sealing/sealed audit_segments row, matching tip/host/checkpoint, and full hash-chain verification before mutating permissions.
			const anchorTip = yield* tailAnchorTip(runtime, files, lastSegment);
			yield* finishTailSeal(
				runtime,
				lastSegment,
				yield* verifyWritableTail(runtime, lastSegment, anchorTip),
			);
		}
		const point = yield* readDb(lastSegment.path, true, (db) => db.get<StoredTip>(HEAD_SQL));
		if (!point || point.seq !== lastSegment.last || point.host !== runtime.options.host) {
			return yield* Effect.fail(
				new AuditError({ code: "host_mismatch", message: "Invalid sealed audit tip" }),
			);
		}
		runtime.priorTip = { seq: point.seq, hash: hexEncode(point.hash) };
	});
}

function openLiveVerified(
	runtime: AuditLedgerRuntime,
	persistedAnchor: PurgeCandidate | undefined,
	onLivePurge: (candidate: PurgeCandidate) => void,
): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		yield* openActiveDb(runtime);
		const latest = yield* readLive(runtime, (tx) => newestPurgeCandidateSync(tx));
		if (latest && latest.checkpoint.host !== runtime.options.host) {
			return yield* Effect.fail(
				new AuditError({ code: "host_mismatch", message: "Audit host identity mismatch" }),
			);
		}
		const verified = yield* verifyPurgeSignature(latest, runtime.verifier, false);
		let liveTip = runtime.priorTip;
		if (verified.candidate) {
			onLivePurge(verified.candidate);
			if (verified.tip.seq > liveTip.seq) liveTip = verified.tip;
		}
		const firstLive = yield* readLive(runtime, (tx) => tx.get<{ seq: number }>(FIRST_SQL));
		if (
			firstLive &&
			firstLive.seq > liveTip.seq + 1 &&
			!latest &&
			persistedAnchor?.purge.throughSeq === firstLive.seq - 1
		) {
			liveTip = {
				seq: persistedAnchor.purge.throughSeq,
				hash: persistedAnchor.purge.throughHash,
			};
		}
		const start = liveTip;
		yield* withReadonlyDb(runtime.dbPath, false, (db) => verifyAnchoredRows(db, start, new Map()));
		const head = yield* readLive(runtime, (tx) => tx.get<StoredTip>(HEAD_SQL));
		if (head && head.host !== runtime.options.host) {
			return yield* Effect.fail(
				new AuditError({ code: "host_mismatch", message: "Audit host identity mismatch" }),
			);
		}
		runtime.priorTip = liveTip;
	});
}

function carryPurgeAnchor(
	runtime: AuditLedgerRuntime,
	files: readonly AuditSegment[],
	carried: PurgeCandidate,
	fromPersistedAnchor: boolean,
): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		if ((yield* readLive(runtime, (tx) => tx.get<{ seq: number }>(HEAD_SQL))) !== undefined) return;
		const segmentPurge = yield* newestSegmentPurge(files);
		if (segmentPurge && segmentPurge.purge.throughSeq >= carried.purge.throughSeq) return;
		const verified = yield* verifyPurgeSignature(carried, runtime.verifier, fromPersistedAnchor);
		if (verified.tip.seq > runtime.priorTip.seq) runtime.priorTip = verified.tip;
		const by = carried.byDevice ?? runtime.options.host;
		const key = `audit.purge.anchor:${runtime.priorTip.seq}:${carried.purge.throughSeq}:${carried.purge.throughHash}`;
		const draft = yield* purgeDraft(runtime, by, carried.purge.before);
		const signed = yield* writeLive(runtime, (tx) =>
			Effect.gen(function* () {
				if ((yield* readHeadTx(tx)) !== undefined) return undefined;
				return yield* insertPurgeTx(runtime, tx, key, draft, runtime.priorTip, carried.purge, by);
			}),
		);
		if (!signed) return;
		const candidate = yield* readLive(runtime, (tx) => newestPurgeCandidateSync(tx));
		yield* verifyPurgeSignature(candidate, runtime.verifier, false);
		yield* attempt(() => writePurgeAnchorSync(runtime.home, candidate, runtime.options.host));
		emitCommitted(runtime, signed);
	});
}

export function requireVerifiedChain(runtime: AuditLedgerRuntime): Effect.Effect<void, AuditError> {
	return Effect.flatMap(verifyAuditChain(runtime.home, undefined, runtime.verifier), (verified) =>
		verified.ok
			? Effect.void
			: Effect.fail(
					new AuditError({
						code: "verification_failed",
						message: verified.reason ?? "Audit verification failed",
					}),
				),
	);
}

function completePendingPurge(
	runtime: AuditLedgerRuntime,
	boundary: VerifiedPurgeBoundary,
): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): refuse to delete purged segments during open recovery unless a cryptographic signature verifier verified the purge checkpoint.
		if (!runtime.verifier || boundary.purgeSignatureVerified !== true) {
			return yield* Effect.fail(
				new AuditError({
					code: "verification_failed",
					message:
						"Completing pending audit segment deletion requires a cryptographic signature verifier",
				}),
			);
		}
		yield* requireVerifiedChain(runtime);
		yield* withRotationLock(
			runtime,
			attempt(() => {
				// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): persist purge-anchor.json atomically before removing purged prefix segments during open-time crash recovery.
				writePurgeAnchorSync(runtime.home, boundary.candidate, runtime.options.host);
				removePurgedPrefixSync(runtime, boundary.tip.seq);
			}),
		);
	});
}

export function openAndRecover(runtime: AuditLedgerRuntime): Effect.Effect<void, AuditError> {
	return Effect.gen(function* () {
		const files = yield* listSegments(runtime.home);
		yield* recoverSealedTail(runtime, files);
		for (const seq of yield* markerSeqs(runtime.auditDir, /^damage-pending-([1-9]\d*)$/u)) {
			yield* attempt(() =>
				finishDamageSync(runtime, join(runtime.auditDir, `damage-pending-${seq}`), seq),
			);
			emitNotice(runtime, { kind: "damaged", seq });
		}
		// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): restore write mode on a 0400 active audit.sqlite only when a pending sealing row exists so crash recovery can finish rotation without leaving the ledger unwritable.
		const existingDbStat = lstatSync(runtime.dbPath, { throwIfNoEntry: false });
		if (existingDbStat?.isFile() && (existingDbStat.mode & 0o777) === 0o400) {
			const hasPendingSeal = yield* Effect.result(
				readDb(runtime.dbPath, true, (db) =>
					Boolean(db.get("SELECT 1 FROM audit_segments WHERE state = 'sealing' LIMIT 1")),
				),
			);
			if (hasPendingSeal._tag === "Success" && hasPendingSeal.success) {
				yield* attempt(() => chmodSync(runtime.dbPath, 0o600));
			}
		}

		const anchor = inspectPurgeAnchorSync(runtime.home, runtime.options.host);
		let persistedAnchor: PurgeCandidate | undefined;
		let invalidAnchorReason = anchor.status === "invalid" ? anchor.error.message : undefined;
		if (anchor.status === "valid") {
			const checked = yield* Effect.result(
				verifyPurgeSignature(anchor.candidate, runtime.verifier, true),
			);
			if (checked._tag === "Success") persistedAnchor = anchor.candidate;
			else
				invalidAnchorReason =
					"Persisted audit purge anchor failed cryptographic signature verification";
		}

		let livePurge: PurgeCandidate | undefined;
		const opened = yield* Effect.result(
			openLiveVerified(runtime, persistedAnchor, (candidate) => {
				livePurge = candidate;
			}),
		);
		if (opened._tag === "Failure") {
			if (opened.failure.code !== "corrupt") return yield* Effect.fail(opened.failure);
			yield* attempt(() => writePurgeAnchorSync(runtime.home, livePurge, runtime.options.host));
			yield* quarantineDamaged(runtime, opened.failure.seq ?? runtime.priorTip.seq + 1);
			yield* openActiveDb(runtime);
		}

		yield* completePendingSealIfAny(runtime);
		const carried = newestPurge([livePurge, persistedAnchor]);
		if (carried && carried.purge.throughSeq > 0) {
			yield* carryPurgeAnchor(runtime, files, carried, carried === persistedAnchor);
		}
		yield* linkNewSegment(runtime);

		const livePurgeCandidate = yield* readLive(runtime, (tx) => newestPurgeCandidateSync(tx));
		const firstLive = yield* readLive(runtime, (tx) => tx.get<{ seq: number }>(FIRST_SQL));
		const earliestSurvivingSeq = files[0]?.first ?? firstLive?.seq;
		const boundary = yield* purgeBoundary(
			files,
			livePurgeCandidate,
			runtime.verifier,
			false,
			earliestSurvivingSeq !== undefined && earliestSurvivingSeq > 1 ? persistedAnchor : undefined,
		);
		if (invalidAnchorReason !== undefined) {
			if (!boundary.candidate && earliestSurvivingSeq !== undefined && earliestSurvivingSeq !== 1) {
				return yield* Effect.fail(
					new AuditError({ code: "verification_failed", message: invalidAnchorReason }),
				);
			}
			yield* attempt(() => setAsideInvalidPurgeAnchorSync(runtime.home));
			emitNotice(runtime, { kind: "purge_anchor_ignored", reason: invalidAnchorReason });
		}
		if (files.some((file) => file.last <= boundary.tip.seq)) {
			yield* completePendingPurge(runtime, boundary);
		}
	});
}
