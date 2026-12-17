import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode } from "@hudson/protocol/crypto";
import { assertPrivateDirectorySync } from "@hudson/store/fs";
import { tryAcquireFileLockSync } from "@hudson/store/lock";
import * as Effect from "effect/Effect";
import {
	attempt,
	computeAuditChainHash,
	corrupt,
	FIRST_SQL,
	SIGNED_CHECKPOINT_SQL,
	type StoredAuditRow,
} from "./common.ts";
import {
	checkSignature,
	GENESIS_BOUNDARY,
	inspectPurgeAnchorSync,
	newestPurgeCandidateSync,
	purgeBoundary,
	verifyPurgeSignature,
} from "./purge.ts";
import { listSegments, readDb, type SyncReadDb, withReadonlyDb } from "./sqlite.ts";
import {
	AUDIT_GENESIS_HASH,
	AUDIT_MIN_SIGNATURE_BYTES,
	type AuditError,
	type AuditRecord,
	type AuditSignatureVerifier,
	type AuditTip,
	type AuditVerification,
	type AuditWitnesses,
	type SignedAuditCheckpoint,
} from "./types.ts";

function rowMatchesRecord(row: StoredAuditRow, data: AuditRecord, tip: AuditTip): boolean {
	return (
		canonicalJson(data) === row.record &&
		data.prevHash === tip.hash &&
		data.seq === tip.seq + 1 &&
		data.requestId === row.request_id &&
		data.at === row.at &&
		data.kind === row.kind &&
		(data.thread ?? null) === row.thread &&
		(data.project ?? null) === row.project &&
		(data.agent ?? null) === row.agent &&
		(data.conversation ?? null) === row.conversation &&
		(data.entry ?? null) === row.entry_id
	);
}

export function verifyAnchoredRows(
	db: SyncReadDb,
	prior: AuditTip,
	witnesses: ReadonlyMap<number, SignedAuditCheckpoint>,
): Effect.Effect<AuditTip, AuditError> {
	return Effect.gen(function* () {
		let tip = prior;
		for (;;) {
			const rows = yield* attempt(() =>
				db.all<StoredAuditRow>(
					"SELECT * FROM audit_records WHERE seq > ? ORDER BY seq LIMIT 256",
					tip === prior ? -1 : tip.seq,
				),
			);
			if (rows.length === 0) break;
			for (const row of rows) {
				const seq = tip.seq + 1;
				if (row.seq !== seq) return yield* Effect.fail(corrupt(seq, "Sequence gap"));
				let data: AuditRecord | undefined;
				try {
					data = JSON.parse(row.record) as AuditRecord;
				} catch {
					data = undefined;
				}
				if (!data || !rowMatchesRecord(row, data, tip)) {
					return yield* Effect.fail(
						corrupt(seq, "Record differs from its canonical indexed fields"),
					);
				}
				const hashHex = hexEncode(computeAuditChainHash(tip.hash, row.record));
				if (hexEncode(row.prev_hash) !== tip.hash || hexEncode(row.hash) !== hashHex) {
					return yield* Effect.fail(corrupt(seq, "Audit hash mismatch"));
				}
				const witness = witnesses.get(seq);
				if (witness && (witness.hash !== hashHex || witness.host !== data.host)) {
					return yield* Effect.fail(
						corrupt(seq, "Audit record differs from the independently retained checkpoint"),
					);
				}
				tip = { seq, hash: hashHex };
			}
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): yield between 256-row verification pages so large-ledger verification remains cooperative and interruptible.
			yield* Effect.yieldNow;
		}
		const bad = yield* attempt(() =>
			db.get<{ seq: number }>(
				"SELECT c.seq FROM audit_checkpoints c LEFT JOIN audit_records a ON a.seq = c.seq WHERE a.seq IS NULL OR a.hash != c.hash OR length(c.signature) < ? LIMIT 1",
				AUDIT_MIN_SIGNATURE_BYTES,
			),
		);
		if (bad)
			return yield* Effect.fail(corrupt(bad.seq, "Checkpoint does not match the stored record"));
		return tip;
	});
}

export const markerSeqs = (
	auditDir: string,
	pattern: RegExp,
): Effect.Effect<number[], AuditError> =>
	attempt(() =>
		readdirSync(auditDir).flatMap((name) => {
			const match = pattern.exec(name);
			return match ? [Number(match[1])] : [];
		}),
	);

function collectWitnesses(
	witnesses: AuditWitnesses | undefined,
): Effect.Effect<
	Map<number, SignedAuditCheckpoint>,
	{ readonly seq: number; readonly reason: string }
> {
	return Effect.gen(function* () {
		const anchors = new Map<number, SignedAuditCheckpoint>();
		for (const witness of witnesses?.checkpoints ?? []) {
			const point: SignedAuditCheckpoint = {
				host: witness.host,
				seq: witness.seq,
				hash: witness.hash,
				signature: witness.signature,
			};
			if (
				point.host !== witnesses?.host ||
				!Number.isSafeInteger(point.seq) ||
				point.seq < 1 ||
				!/^[a-f0-9]{64}$/u.test(point.hash) ||
				!(yield* checkSignature(point, witnesses.verify))
			) {
				return yield* Effect.fail({
					seq: point.seq,
					reason: "Invalid signature or host on an independent audit checkpoint",
				});
			}
			const existing = anchors.get(point.seq);
			if (existing && existing.hash !== point.hash) {
				return yield* Effect.fail({ seq: point.seq, reason: "Independent checkpoints disagree" });
			}
			anchors.set(point.seq, point);
		}
		return anchors;
	});
}

function verifyLedgerFiles(
	home: string,
	anchors: ReadonlyMap<number, SignedAuditCheckpoint>,
	witnesses: AuditWitnesses | undefined,
	verifier: AuditSignatureVerifier | undefined,
	onTip: (tip: AuditTip) => void,
): Effect.Effect<AuditVerification, AuditError> {
	return Effect.gen(function* () {
		const files = yield* listSegments(home);
		const livePath = join(home, "audit.sqlite");
		const liveExists = yield* attempt(() =>
			Boolean(lstatSync(livePath, { throwIfNoEntry: false })),
		);
		const liveInfo = liveExists
			? yield* readDb(livePath, false, (db) => ({
					purge: newestPurgeCandidateSync(db),
					firstRow: db.get<{ seq: number; host: string | null }>(FIRST_SQL),
				}))
			: undefined;
		let expectedHost = witnesses?.host ?? liveInfo?.firstRow?.host ?? undefined;
		const firstSegment = files[0];
		if (!expectedHost && firstSegment) {
			expectedHost =
				(yield* readDb(firstSegment.path, true, (db) => db.get<{ host: string | null }>(FIRST_SQL)))
					?.host || undefined;
		}
		const earliestSurvivingSeq = firstSegment ? firstSegment.first : liveInfo?.firstRow?.seq;
		let boundary = GENESIS_BOUNDARY;
		if (liveExists || files.length > 0) {
			boundary = yield* purgeBoundary(files, liveInfo?.purge, verifier, false);
			if (!boundary.candidate && earliestSurvivingSeq !== undefined && earliestSurvivingSeq > 1) {
				const anchor = inspectPurgeAnchorSync(home, expectedHost);
				if (anchor.status === "invalid") return yield* Effect.fail(anchor.error);
				if (anchor.status === "valid") {
					boundary = yield* verifyPurgeSignature(anchor.candidate, verifier, true);
				}
			}
		}
		let tip = boundary.tip;
		onTip(tip);
		const floor = tip.seq;
		const boundaryWitness = anchors.get(floor);
		if (boundaryWitness && boundaryWitness.hash !== tip.hash) {
			return yield* Effect.fail(
				corrupt(floor, "Purge boundary differs from the independently retained checkpoint"),
			);
		}
		let verifiedSegmentCount = 0;
		for (const segment of files) {
			if (segment.last <= floor) continue;
			if (segment.first !== tip.seq + 1) {
				return yield* Effect.fail(corrupt(tip.seq + 1, "Audit segments are not contiguous"));
			}
			const start = tip;
			tip = yield* withReadonlyDb(segment.path, true, (db) =>
				Effect.gen(function* () {
					const finalTip = yield* verifyAnchoredRows(db, start, anchors);
					const hasTipCp = yield* attempt(() =>
						db.get(SIGNED_CHECKPOINT_SQL, segment.last, AUDIT_MIN_SIGNATURE_BYTES),
					);
					if (finalTip.seq !== segment.last || !hasTipCp) {
						return yield* Effect.fail(corrupt(segment.last, "Incomplete sealed segment"));
					}
					return finalTip;
				}),
			);
			onTip(tip);
			verifiedSegmentCount += 1;
			yield* Effect.yieldNow;
		}
		const auditDir = join(home, "audit");
		if (lstatSync(auditDir, { throwIfNoEntry: false })) {
			const damaged = [
				...(yield* markerSeqs(auditDir, /^damage-pending-([1-9]\d*)(?:-|$)/u)),
				...(liveExists ? [] : yield* markerSeqs(auditDir, /^damaged-([1-9]\d*)(?:-|$)/u)),
			];
			if (damaged.length > 0) {
				return yield* Effect.fail(
					corrupt(Math.min(...damaged), "A damaged audit segment has been retained"),
				);
			}
		}
		if (liveExists) {
			const start = tip;
			tip = yield* withReadonlyDb(livePath, false, (db) => verifyAnchoredRows(db, start, anchors));
			onTip(tip);
		}
		const missing = Math.min(...[...anchors.keys()].filter((seq) => seq > tip.seq));
		if (Number.isFinite(missing)) {
			return yield* Effect.fail(
				corrupt(tip.seq + 1, `Audit log ends before independently retained checkpoint ${missing}`),
			);
		}
		if (!liveExists && verifiedSegmentCount === 0) {
			return { ...tip, ok: false, witnessVerified: false, reason: "No audit log" };
		}
		const verifiedCount = witnesses
			? [...anchors.keys()].filter((seq) => seq >= floor).length
			: undefined;
		return {
			...tip,
			ok: true,
			witnessVerified: verifiedCount !== undefined && verifiedCount > 0,
			...(boundary.purgeSignatureVerified !== undefined
				? { purgeSignatureVerified: boundary.purgeSignatureVerified }
				: {}),
			...(verifiedCount !== undefined ? { checkpointsVerified: verifiedCount } : {}),
		};
	});
}

export function verifyAuditChain(
	home: string,
	witnesses?: AuditWitnesses,
	verifySignature?: AuditSignatureVerifier,
): Effect.Effect<AuditVerification, AuditError> {
	return Effect.gen(function* () {
		let tip: AuditTip = { seq: 0, hash: AUDIT_GENESIS_HASH };
		const failed = (reason: string, firstInvalidSeq?: number): AuditVerification => ({
			...tip,
			ok: false,
			witnessVerified: false,
			...(firstInvalidSeq !== undefined ? { firstInvalidSeq } : {}),
			reason,
		});
		const resolvedHome = resolve(home);
		if (!(yield* attempt(() => lstatSync(resolvedHome, { throwIfNoEntry: false })))) {
			return failed("Audit home is unavailable");
		}
		try {
			assertPrivateDirectorySync(resolvedHome);
		} catch (error) {
			return failed(
				error instanceof Error ? error.message : "Audit home is not a private directory",
				1,
			);
		}
		const lock = yield* attempt(() =>
			tryAcquireFileLockSync(join(resolvedHome, "audit.rotation.lock"), "shared"),
		);
		if (!lock) return failed("Audit rotation in progress");
		return yield* Effect.gen(function* () {
			const anchors = yield* Effect.result(collectWitnesses(witnesses));
			if (anchors._tag === "Failure") return failed(anchors.failure.reason, anchors.failure.seq);
			const outcome = yield* Effect.result(
				verifyLedgerFiles(
					resolvedHome,
					anchors.success,
					witnesses,
					verifySignature ?? witnesses?.verify,
					(next) => {
						tip = next;
					},
				),
			);
			if (outcome._tag === "Success") return outcome.success;
			return failed(outcome.failure.message, outcome.failure.seq ?? tip.seq + 1);
		}).pipe(Effect.ensuring(Effect.sync(() => lock.release())));
	});
}
