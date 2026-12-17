import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	readFileSync,
	renameSync,
} from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode, hexEncode } from "@hudson/protocol/crypto";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import {
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	syncDirectorySync,
} from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { chainHas, computeAuditChainHash, hasCode, invoke, toAuditError } from "./common.ts";
import { readDb, type SyncReadDb } from "./sqlite.ts";
import {
	AUDIT_GENESIS_HASH,
	AUDIT_MIN_SIGNATURE_BYTES,
	AuditError,
	AuditFault,
	type AuditPurge,
	type AuditRecord,
	type AuditSegment,
	type AuditSignatureVerifier,
	type AuditTip,
	type SignedAuditCheckpoint,
} from "./types.ts";

export function purgeDate(value: string): string {
	if (!/^\d{4}-\d\d-\d\d$/u.test(value)) {
		throw new Error("Expected a UTC date (YYYY-MM-DD)");
	}
	const cutoff = new Date(`${value}T00:00:00.000Z`);
	if (!Number.isFinite(cutoff.getTime()) || cutoff.toISOString().slice(0, 10) !== value) {
		throw new Error("Invalid UTC date");
	}
	return cutoff.toISOString();
}

export function purgeFrom(record: AuditRecord): AuditPurge {
	const p = record.purge;
	if (
		!p ||
		record.kind !== "delete" ||
		record.by?.kind !== "owner_device" ||
		record.outcome !== "done" ||
		!Number.isSafeInteger(p.throughSeq) ||
		p.throughSeq < 0 ||
		p.throughSeq >= record.seq ||
		!Number.isSafeInteger(p.segments) ||
		p.segments < 0 ||
		!/^[a-f0-9]{64}$/u.test(p.throughHash) ||
		(p.throughSeq === 0 && p.throughHash !== AUDIT_GENESIS_HASH)
	) {
		throw new Error("Invalid audit purge receipt");
	}
	purgeDate(p.before);
	return p;
}

const PURGE_ANCHOR_FILENAME = "purge-anchor.json";
const PURGE_ANCHOR_MAX_BYTES = 1024 * 1024;

const Hex64 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/u)));
const decodePurgeAnchor = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			version: Schema.Literal(1),
			seq: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
			prevHash: Hex64,
			hash: Hex64,
			record: Schema.String,
			signature: Schema.String,
			createdAt: Schema.String,
		}),
	),
);

export interface PurgeCandidate {
	readonly purge: AuditPurge;
	readonly checkpoint: SignedAuditCheckpoint;
	readonly byDevice?: string;
	readonly recordJson: string;
	readonly prevHash: string;
	readonly createdAt: string;
}

type PurgeAnchorInspection =
	| { readonly status: "absent" }
	| { readonly status: "valid"; readonly candidate: PurgeCandidate }
	| { readonly status: "invalid"; readonly error: AuditError };

const isNewerPurge = (candidate: PurgeCandidate, than: PurgeCandidate | undefined): boolean =>
	!than ||
	candidate.purge.throughSeq > than.purge.throughSeq ||
	(candidate.purge.throughSeq === than.purge.throughSeq &&
		candidate.checkpoint.seq > than.checkpoint.seq);

export function newestPurge(
	candidates: readonly (PurgeCandidate | undefined)[],
): PurgeCandidate | undefined {
	let best: PurgeCandidate | undefined;
	for (const candidate of candidates) {
		if (candidate && isNewerPurge(candidate, best)) best = candidate;
	}
	return best;
}

export function purgeCandidate(
	row: { readonly seq: number; readonly at: string; readonly record: string },
	prevHash: string,
	hash: string,
	signature: Uint8Array | null | undefined,
): PurgeCandidate {
	const record = JSON.parse(row.record) as AuditRecord;
	if (record.seq !== row.seq) {
		throw new AuditFault(row.seq, "Invalid audit purge checkpoint");
	}
	if (!signature || signature.byteLength < AUDIT_MIN_SIGNATURE_BYTES) {
		throw new AuditError({
			code: "verification_failed",
			seq: row.seq,
			message: "Audit purge checkpoint signature is missing or below minimum cryptographic length",
		});
	}
	return {
		purge: purgeFrom(record),
		checkpoint: { host: record.host, seq: row.seq, hash, signature: base64UrlEncode(signature) },
		...(record.by?.id !== undefined ? { byDevice: record.by.id } : {}),
		recordJson: row.record,
		prevHash,
		createdAt: row.at,
	};
}

function readPurgeAnchorSync(anchorPath: string, expectedHost?: string): PurgeCandidate {
	const fd = openPrivateFileSync(anchorPath, fsConstants.O_RDONLY);
	let text: string;
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (stat.nlink !== 1n) {
			throw new AuditFault(1, "Persisted audit purge anchor must not have multiple hard links");
		}
		if (stat.size > BigInt(PURGE_ANCHOR_MAX_BYTES)) {
			throw new AuditFault(1, "Persisted audit purge anchor exceeds maximum allowed size");
		}
		text = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	let anchor: ReturnType<typeof decodePurgeAnchor>;
	try {
		anchor = decodePurgeAnchor(text);
	} catch {
		throw new AuditFault(1, "Invalid persisted audit purge anchor");
	}
	const record = JSON.parse(anchor.record) as AuditRecord;
	if (
		typeof record.host !== "string" ||
		record.host.length === 0 ||
		canonicalJson(record) !== anchor.record ||
		record.seq !== anchor.seq ||
		record.prevHash !== anchor.prevHash ||
		record.kind !== "delete" ||
		hexEncode(computeAuditChainHash(anchor.prevHash, anchor.record)) !== anchor.hash
	) {
		throw new AuditFault(anchor.seq, "Persisted audit purge anchor hash mismatch");
	}
	if (expectedHost !== undefined && record.host !== expectedHost) {
		throw new AuditError({
			code: "host_mismatch",
			seq: anchor.seq,
			message: "Persisted audit purge anchor host mismatch",
		});
	}
	return purgeCandidate(
		{ seq: anchor.seq, at: anchor.createdAt, record: anchor.record },
		anchor.prevHash,
		anchor.hash,
		base64UrlDecode(anchor.signature),
	);
}

export function inspectPurgeAnchorSync(home: string, expectedHost?: string): PurgeAnchorInspection {
	const anchorPath = join(home, "audit", PURGE_ANCHOR_FILENAME);
	if (!lstatSync(anchorPath, { throwIfNoEntry: false })) return { status: "absent" };
	try {
		return { status: "valid", candidate: readPurgeAnchorSync(anchorPath, expectedHost) };
	} catch (error) {
		if (chainHas(error, hasCode("ENOENT"))) return { status: "absent" };
		return { status: "invalid", error: toAuditError(error, "corrupt") };
	}
}

export function setAsideInvalidPurgeAnchorSync(home: string): void {
	const auditDir = join(home, "audit");
	const auditDirStat = lstatSync(auditDir, { throwIfNoEntry: false });
	if (!auditDirStat?.isDirectory() || auditDirStat.isSymbolicLink()) return;
	const anchorPath = join(auditDir, PURGE_ANCHOR_FILENAME);
	if (!lstatSync(anchorPath, { throwIfNoEntry: false })) return;
	renameSync(anchorPath, join(auditDir, `purge-anchor.invalid-${mintUuidv7Sync()}.json`));
	syncDirectorySync(auditDir);
}

export function writePurgeAnchorSync(
	home: string,
	candidate: PurgeCandidate | undefined,
	host: string,
): void {
	if (!candidate || candidate.checkpoint.host !== host) return;
	const auditDir = join(home, "audit");
	ensurePrivateDirectorySync(auditDir, { recursive: true });
	const existing = inspectPurgeAnchorSync(home, host);
	if (existing.status === "valid" && isNewerPurge(existing.candidate, candidate)) return;
	if (existing.status === "invalid") setAsideInvalidPurgeAnchorSync(home);
	atomicPublishSync(
		join(auditDir, PURGE_ANCHOR_FILENAME),
		JSON.stringify({
			version: 1,
			seq: candidate.checkpoint.seq,
			prevHash: candidate.prevHash,
			hash: candidate.checkpoint.hash,
			record: candidate.recordJson,
			signature: candidate.checkpoint.signature,
			createdAt: candidate.createdAt,
		}),
	);
}

export function newestPurgeCandidateSync(
	db: SyncReadDb,
	segment?: AuditSegment,
): PurgeCandidate | undefined {
	const row = db.get<{
		seq: number;
		prev_hash: Uint8Array;
		hash: Uint8Array;
		at: string;
		record: string;
		signature: Uint8Array | null;
	}>(
		"SELECT a.seq, a.prev_hash, a.hash, a.at, a.record, c.signature FROM audit_records a LEFT JOIN audit_checkpoints c ON c.seq = a.seq AND c.hash = a.hash WHERE a.kind = 'delete' AND json_type(a.record, '$.purge') IS NOT NULL ORDER BY a.seq DESC LIMIT 1",
	);
	if (!row) return undefined;
	if (segment !== undefined && (row.seq < segment.first || row.seq > segment.last)) {
		throw new AuditFault(row.seq, "Invalid audit purge checkpoint");
	}
	return purgeCandidate(row, hexEncode(row.prev_hash), hexEncode(row.hash), row.signature);
}

export const newestSegmentPurge = (
	files: readonly AuditSegment[],
): Effect.Effect<PurgeCandidate | undefined, AuditError> =>
	Effect.gen(function* () {
		for (const segment of [...files].reverse()) {
			const found = yield* readDb(segment.path, true, (db) =>
				newestPurgeCandidateSync(db, segment),
			);
			if (found) return found;
		}
		return undefined;
	});

export interface VerifiedPurgeBoundary {
	readonly tip: AuditTip;
	readonly purgeSignatureVerified?: boolean;
	readonly candidate?: PurgeCandidate;
}

export const GENESIS_BOUNDARY: VerifiedPurgeBoundary = {
	tip: { seq: 0, hash: AUDIT_GENESIS_HASH },
};

export const checkSignature = (
	point: SignedAuditCheckpoint,
	verifier: AuditSignatureVerifier,
): Effect.Effect<boolean> =>
	invoke((signal) => verifier(point, signal)).pipe(
		Effect.map((valid) => valid === true),
		Effect.orElseSucceed(() => false),
	);

export function verifyPurgeSignature(
	candidate: PurgeCandidate | undefined,
	verifier: AuditSignatureVerifier | undefined,
	requireCryptographicVerifier: boolean,
): Effect.Effect<VerifiedPurgeBoundary, AuditError> {
	return Effect.gen(function* () {
		if (!candidate) return GENESIS_BOUNDARY;
		const tip = { seq: candidate.purge.throughSeq, hash: candidate.purge.throughHash };
		if (!verifier) {
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): fail closed on destructive purge/deletion paths when no cryptographic verifier is supplied; read-only verification records purgeSignatureVerified: false.
			if (requireCryptographicVerifier) {
				return yield* Effect.fail(
					new AuditError({
						code: "verification_failed",
						seq: candidate.checkpoint.seq,
						message: "Audit purge checkpoint requires a cryptographic signature verifier",
					}),
				);
			}
			return { tip, purgeSignatureVerified: false, candidate };
		}
		if (!(yield* checkSignature(candidate.checkpoint, verifier))) {
			return yield* Effect.fail(
				new AuditError({
					code: "verification_failed",
					seq: candidate.checkpoint.seq,
					message: "Audit purge checkpoint failed cryptographic signature verification",
				}),
			);
		}
		return { tip, purgeSignatureVerified: true, candidate };
	});
}

export function purgeBoundary(
	files: readonly AuditSegment[],
	live: PurgeCandidate | undefined,
	verifier: AuditSignatureVerifier | undefined,
	requireCryptographicVerifier: boolean,
	fallbackAnchor?: PurgeCandidate,
): Effect.Effect<VerifiedPurgeBoundary, AuditError> {
	return Effect.gen(function* () {
		const ledgerCandidate = newestPurge([live, yield* newestSegmentPurge(files)]);
		if (ledgerCandidate) {
			return yield* verifyPurgeSignature(ledgerCandidate, verifier, requireCryptographicVerifier);
		}
		return yield* verifyPurgeSignature(fallbackAnchor, verifier, true);
	});
}

export function eligiblePrefix(
	files: readonly AuditSegment[],
	prior: AuditTip,
	before: string,
): Effect.Effect<AuditPurge, AuditError> {
	return Effect.gen(function* () {
		let tip = prior;
		let count = 0;
		const cutoff = purgeDate(before);
		for (const file of files) {
			if (file.last <= prior.seq) continue;
			if (file.first !== tip.seq + 1) {
				return yield* Effect.fail(
					new AuditError({
						code: "storage_failed",
						message: "Missing audit segment before purge boundary",
					}),
				);
			}
			const hashBytes = yield* readDb(file.path, true, (db) =>
				db.get(
					"SELECT 1 FROM audit_records WHERE julianday(at) IS NULL OR julianday(at) >= julianday(?) LIMIT 1",
					cutoff,
				)
					? undefined
					: db.get<{ hash: Uint8Array }>(
							"SELECT hash FROM audit_checkpoints WHERE seq = ? AND length(signature) >= ?",
							file.last,
							AUDIT_MIN_SIGNATURE_BYTES,
						)?.hash,
			);
			if (!hashBytes) break;
			tip = { seq: file.last, hash: hexEncode(hashBytes) };
			count += 1;
		}
		return { before, segments: count, throughSeq: tip.seq, throughHash: tip.hash };
	});
}
