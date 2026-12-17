import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hexDecode,
	hexEncode,
	hmacSha256,
	sha256,
} from "@hudson/protocol/crypto";
import type { SqlValue } from "@hudson/shared/sql";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { homeMoveTables } from "./move-tables.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	captureSpacesSnapshotsSync,
	invalidateDeletionWatermark,
	migrateStagedHome,
	PROJECT_BACKUP_MODE,
	ProjectStorageError,
	persistDeletionWatermark,
	restoreSpacesSnapshotsSync,
	runSyncSavepointOutcome,
} from "./storage.ts";

const SNAPSHOT_MAC_DOMAIN = "hudson-move-snapshot-v1\n";
const RELEASE_MAC_DOMAIN = "hudson-move-release-v1\n";
const utf8Encoder = new TextEncoder();

function moveIdentity(tx: SqliteReadSyncTx) {
	const account =
		tx.get<{ value: string }>("SELECT value FROM schema_meta WHERE key='schema_kind'")?.value ===
		"account";
	return account
		? {
				account,
				table: "account_meta",
				id: "account_id",
				host: "chief_host_id",
				read: "SELECT account_id AS id,status,chief_host_id AS home_host_id,home_epoch,op_seq,NULL AS deleted_at FROM account_meta LIMIT 1",
			}
		: {
				account,
				table: "project_meta",
				id: "id",
				host: "home_host_id",
				read: "SELECT id,status,home_host_id,home_epoch,op_seq,deleted_at FROM project_meta LIMIT 1",
			};
}
export function readHomeMeta(conn: SqliteConnection) {
	return conn.readQueryOnly((tx) =>
		tx.get<{
			readonly id: string;
			readonly status: string;
			readonly home_host_id: string;
			readonly home_epoch: number;
			readonly op_seq: number;
		}>(moveIdentity(tx).read),
	);
}
const MIGRATABLE_FTS_TABLES: readonly {
	readonly table: string;
	readonly columns: readonly string[];
}[] = [
	{ table: "mem_entry_fts", columns: ["entry_id", "scope", "subject", "text", "tags"] },
	{ table: "mem_entry_fts_trigram", columns: ["entry_id", "scope", "subject", "text"] },
	{
		table: "mem_page_fts",
		columns: ["page_id", "scope", "slug", "title", "summary", "compiled"],
	},
	{ table: "mem_page_fts_trigram", columns: ["page_id", "scope", "title", "summary", "compiled"] },
];
const Rows = Schema.Array(Schema.Unknown);
export const HomeMoveSnapshot = Schema.Struct({
	migrationId: Schema.String,
	projectId: Schema.String,
	sourceHostId: Schema.String,
	sourceEpoch: Schema.Int,
	sourceSeq: Schema.Int,
	destinationHostId: Schema.String,
	previousStatus: Schema.String,
	openBatches: Rows,
	openDecisions: Rows,
	pendingOutbox: Rows,
	membershipCursors: Rows,
	databaseSnapshotBase64: Schema.String,
	spacesSnapshots: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	snapshotDigest: Schema.String,
	snapshotMac: Schema.String,
});
export type HomeMoveSnapshot = typeof HomeMoveSnapshot.Type;

type ReleaseSigningKey = Uint8Array | CryptoKey;
type ReleaseVerifyKey = Uint8Array | CryptoKey;

export const SourceReleaseReceipt = Schema.Struct({
	migrationId: Schema.String,
	projectId: Schema.String,
	sourceHostId: Schema.String,
	sourceEpoch: Schema.Int,
	releasedEpoch: Schema.Int,
	destinationHostId: Schema.String,
	snapshotDigest: Schema.String,
	releasedAt: Schema.Int,
	signatureAlgorithm: Schema.optionalKey(Schema.Literals(["hmac-sha256", "ed25519"])),
	receiptMac: Schema.String,
});
export type SourceReleaseReceipt = typeof SourceReleaseReceipt.Type;

function assertValidMoveKey(moveKey: Uint8Array | undefined): Uint8Array {
	if (!moveKey || moveKey.byteLength < 16) {
		throw new RefusalSignal("invalid_grant", {
			detail: "Authenticated home move requires a move key of at least 16 bytes.",
		});
	}
	return moveKey;
}

function assertValidReleaseSigningKey(key: ReleaseSigningKey | undefined): ReleaseSigningKey {
	if (key instanceof Uint8Array) {
		return assertValidMoveKey(key);
	}
	if (
		key !== undefined &&
		typeof key === "object" &&
		"type" in key &&
		"algorithm" in key &&
		key.type === "private" &&
		key.algorithm.name === "Ed25519"
	) {
		return key;
	}
	throw new RefusalSignal("invalid_grant", {
		detail:
			"Source release signing requires either a >=16-byte symmetric key or an Ed25519 private CryptoKey.",
	});
}

function assertValidReleaseVerifyKey(key: ReleaseVerifyKey | undefined): ReleaseVerifyKey {
	if (key instanceof Uint8Array) {
		return assertValidMoveKey(key);
	}
	if (
		key !== undefined &&
		typeof key === "object" &&
		"type" in key &&
		"algorithm" in key &&
		key.type === "public" &&
		key.algorithm.name === "Ed25519"
	) {
		return key;
	}
	throw new RefusalSignal("invalid_grant", {
		detail:
			"Source release verification requires either a >=16-byte symmetric key or an Ed25519 public CryptoKey.",
	});
}

export function computeMoveSnapshotDigest(
	payload: Omit<HomeMoveSnapshot, "snapshotDigest" | "snapshotMac">,
): string {
	return hexEncode(sha256(utf8Encoder.encode(canonicalJson(payload))));
}

function computeMoveSnapshotMac(moveKey: Uint8Array, snapshotDigest: string): string {
	return hexEncode(
		hmacSha256(moveKey, utf8Encoder.encode(`${SNAPSHOT_MAC_DOMAIN}${snapshotDigest}`)),
	);
}

function releaseReceiptSigningBytes(
	payload: Omit<SourceReleaseReceipt, "receiptMac" | "signatureAlgorithm">,
): Uint8Array<ArrayBuffer> {
	const encoded = utf8Encoder.encode(`${RELEASE_MAC_DOMAIN}${canonicalJson(payload)}`);
	const owned = new Uint8Array(encoded.byteLength);
	owned.set(encoded);
	return owned;
}

export function computeReleaseReceiptMac(
	moveKey: Uint8Array,
	payload: Omit<SourceReleaseReceipt, "receiptMac" | "signatureAlgorithm">,
): string {
	return hexEncode(hmacSha256(moveKey, releaseReceiptSigningBytes(payload)));
}

async function signReleaseReceipt(
	signingKey: ReleaseSigningKey,
	payload: Omit<SourceReleaseReceipt, "receiptMac" | "signatureAlgorithm">,
): Promise<{
	readonly receiptMac: string;
	readonly signatureAlgorithm: "hmac-sha256" | "ed25519";
}> {
	if (signingKey instanceof Uint8Array) {
		return {
			receiptMac: computeReleaseReceiptMac(signingKey, payload),
			signatureAlgorithm: "hmac-sha256",
		};
	}
	const sig = await crypto.subtle.sign("Ed25519", signingKey, releaseReceiptSigningBytes(payload));
	return {
		receiptMac: hexEncode(new Uint8Array(sig)),
		signatureAlgorithm: "ed25519",
	};
}

async function verifyReleaseReceipt(
	verifyKey: ReleaseVerifyKey,
	receipt: SourceReleaseReceipt,
): Promise<boolean> {
	const { receiptMac, signatureAlgorithm, ...payload } = receipt;
	if (verifyKey instanceof Uint8Array) {
		if (signatureAlgorithm !== undefined && signatureAlgorithm !== "hmac-sha256") {
			return false;
		}
		const expected = computeReleaseReceiptMac(verifyKey, payload);
		return verifyHexMac(receiptMac, expected);
	}
	if (signatureAlgorithm !== "ed25519") {
		return false;
	}
	try {
		const sigBytes = hexDecode(receiptMac);
		return await crypto.subtle.verify(
			"Ed25519",
			verifyKey,
			sigBytes,
			releaseReceiptSigningBytes(payload),
		);
	} catch {
		return false;
	}
}

function verifyHexMac(actualHex: string, expectedHex: string): boolean {
	try {
		const a = hexDecode(actualHex);
		const b = hexDecode(expectedHex);
		return constantTimeEqual(a, b);
	} catch {
		return false;
	}
}

function captureSqliteSnapshotBytes(conn: SqliteConnection): Uint8Array {
	const stageDir = mkdtempSync(join(tmpdir(), "hudson-move-snap-"));
	chmodSync(stageDir, 0o700);
	const snapPath = join(stageDir, "snapshot.sqlite");
	try {
		const escaped = snapPath.replaceAll("'", "''");
		if (conn.path !== ":memory:") {
			const reader = new Database(conn.path, { readonly: true });
			try {
				reader.exec(`VACUUM INTO '${escaped}'`);
			} finally {
				reader.close();
			}
		} else {
			conn.rawDatabase.exec(`VACUUM INTO '${escaped}'`);
		}
		chmodSync(snapPath, PROJECT_BACKUP_MODE);
		return new Uint8Array(readFileSync(snapPath));
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
	}
}

export function reserveHomeMove(
	sourceConn: SqliteConnection,
	input: {
		readonly migrationId: string;
		readonly expectedSourceHostId: string;
		readonly expectedSourceEpoch: number;
		readonly expectedSourceSeq?: number;
		readonly destinationHostId: string;
		readonly moveKey: Uint8Array;
		readonly nowMs: number;
	},
): Effect.Effect<HomeMoveSnapshot, ProjectStorageError | RefusalSignal> {
	return Effect.gen(function* () {
		const moveKey = yield* Effect.try({
			try: () => assertValidMoveKey(input.moveKey),
			catch: (err) =>
				err instanceof RefusalSignal
					? err
					: new RefusalSignal("invalid_grant", { detail: String(err) }),
		});

		const reserved = yield* runSyncSavepointOutcome(sourceConn, "move_reserve", (tx) => {
			const identity = moveIdentity(tx);
			const meta = tx.get<{
				readonly id: string;
				readonly status: string;
				readonly home_host_id: string;
				readonly home_epoch: number;
				readonly op_seq: number;
				readonly deleted_at: number | null;
			}>(identity.read);
			if (!meta) {
				throw new RefusalSignal("unknown_project");
			}
			if (meta.deleted_at !== null || meta.status === "deleted") {
				throw new RefusalSignal("project_deleted");
			}
			if (meta.status === "moved") {
				throw new RefusalSignal("wrong_home", {
					detail: "Source project home has already moved.",
					current: { homeHostId: meta.home_host_id, homeEpoch: meta.home_epoch },
				});
			}
			// invariant(AD-26/Move): without an expected sequence the reservation freezes the head it reads, so concurrent home writes before the freeze never fail the move
			const sourceSeq = input.expectedSourceSeq ?? meta.op_seq;
			const prior = tx.get<{ previous: string }>(
				"SELECT previous FROM home_move_exports WHERE id=? AND destination=? AND epoch=? AND sequence=?",
				input.migrationId,
				input.destinationHostId,
				input.expectedSourceEpoch,
				sourceSeq,
			);
			if (meta.status === "migrating" && !prior) {
				throw new RefusalSignal("conflict", {
					detail: "A home move is already reserved for this project.",
					current: { homeHostId: meta.home_host_id, homeEpoch: meta.home_epoch },
				});
			}
			if (
				meta.home_host_id !== input.expectedSourceHostId ||
				meta.home_epoch !== input.expectedSourceEpoch
			) {
				throw new RefusalSignal("wrong_home", {
					current: { homeHostId: meta.home_host_id, homeEpoch: meta.home_epoch },
				});
			}
			if (meta.op_seq !== sourceSeq) {
				throw new RefusalSignal("invalid_sequence", {
					detail: "Source sequence changed.",
					current: { opSeq: meta.op_seq },
				});
			}
			if (tx.get("SELECT 1 FROM prompt_publications UNION ALL SELECT 1 FROM seat_changes LIMIT 1"))
				throw new RefusalSignal("conflict", {
					detail: "Home authority is settling a publication or seat change.",
				});
			const previousStatus = prior?.previous ?? meta.status;
			tx.run(
				"INSERT OR IGNORE INTO home_move_exports VALUES(?,?,?,?,?,NULL)",
				input.migrationId,
				input.destinationHostId,
				input.expectedSourceEpoch,
				sourceSeq,
				previousStatus,
			);
			// invariant(AD-26/Move): freeze source home in 'migrating' state immediately upon reservation so no further mutations can commit on source.
			tx.run(
				`UPDATE ${identity.table} SET status = 'migrating', updated_at = ? WHERE ${identity.id} = ?`,
				input.nowMs,
				meta.id,
			);
			const projectRows = (sql: string) =>
				identity.account ? [] : tx.all<Record<string, unknown>>(sql);
			const openBatches = projectRows(
				"SELECT * FROM wake_batches WHERE state NOT IN ('done', 'stopped') ORDER BY batch_id",
			);
			const openDecisions = projectRows("SELECT * FROM decisions WHERE state = 'open' ORDER BY id");
			const pendingOutbox = projectRows(
				"SELECT * FROM outbox WHERE state IN ('pending', 'dispatched', 'unknown') ORDER BY op_seq, rowid",
			);
			const membershipCursors = projectRows("SELECT * FROM thread_affiliations ORDER BY thread_id");
			return {
				projectId: meta.id,
				sourceHostId: meta.home_host_id,
				sourceEpoch: meta.home_epoch,
				sourceSeq: meta.op_seq,
				previousStatus,
				openBatches,
				openDecisions,
				pendingOutbox,
				membershipCursors,
			};
		});

		if (!reserved.ok) {
			return yield* Effect.fail(
				new RefusalSignal(reserved.refusal.code, {
					detail: reserved.refusal.detail,
					...(reserved.refusal.current !== undefined ? { current: reserved.refusal.current } : {}),
				}),
			);
		}

		const rollbackReservation = runSyncSavepointOutcome(
			sourceConn,
			"move_reserve_rollback",
			(tx) => {
				const identity = moveIdentity(tx);
				tx.run(
					`UPDATE ${identity.table} SET status = ?, updated_at = ? WHERE ${identity.id} = ? AND status = 'migrating'`,
					reserved.value.previousStatus,
					input.nowMs,
					reserved.value.projectId,
				);
				tx.run(
					"DELETE FROM move_migrations WHERE migration_id = ? AND state = 'reserved'",
					input.migrationId,
				);
			},
		).pipe(Effect.ignore);

		// invariant(AD-26/Move): roll project_meta back from 'migrating' if snapshot capture or migration recording fails so source never permanently wedges.
		return yield* Effect.gen(function* () {
			const snapshotBytes = yield* Effect.try({
				try: () => captureSqliteSnapshotBytes(sourceConn),
				catch: (err) =>
					new ProjectStorageError({
						code: "backup_failed",
						message: err instanceof Error ? err.message : String(err),
						path: sourceConn.path,
					}),
			});
			const spacesSnapshots = yield* Effect.try({
				try: () =>
					reserved.value.projectId.startsWith("acct_")
						? {}
						: captureSpacesSnapshotsSync(sourceConn.path),
				catch: (err) =>
					new ProjectStorageError({
						code: "backup_failed",
						message: err instanceof Error ? err.message : String(err),
						path: sourceConn.path,
					}),
			});

			const base = {
				migrationId: input.migrationId,
				projectId: reserved.value.projectId,
				sourceHostId: reserved.value.sourceHostId,
				sourceEpoch: reserved.value.sourceEpoch,
				sourceSeq: reserved.value.sourceSeq,
				destinationHostId: input.destinationHostId,
				previousStatus: reserved.value.previousStatus,
				openBatches: reserved.value.openBatches,
				openDecisions: reserved.value.openDecisions,
				pendingOutbox: reserved.value.pendingOutbox,
				membershipCursors: reserved.value.membershipCursors,
				databaseSnapshotBase64: base64UrlEncode(snapshotBytes),
				...(Object.keys(spacesSnapshots).length > 0 ? { spacesSnapshots } : {}),
			};
			const snapshotDigest = computeMoveSnapshotDigest(base);
			const snapshotMac = computeMoveSnapshotMac(moveKey, snapshotDigest);

			const recorded = yield* runSyncSavepointOutcome(sourceConn, "move_reserve_record", (tx) => {
				tx.run(
					`INSERT INTO move_migrations(
						migration_id, source_host_id, source_epoch, source_seq,
						destination_host_id, adopted_epoch, state, snapshot_digest, created_at, updated_at
					) VALUES(?, ?, ?, ?, ?, NULL, 'reserved', ?, ?, ?)
					ON CONFLICT(migration_id) DO UPDATE SET
						snapshot_digest = excluded.snapshot_digest,
						updated_at = excluded.updated_at`,
					input.migrationId,
					base.sourceHostId,
					base.sourceEpoch,
					base.sourceSeq,
					input.destinationHostId,
					snapshotDigest,
					input.nowMs,
					input.nowMs,
				);
				tx.run(
					"UPDATE home_move_exports SET snapshot=? WHERE id=?",
					canonicalJson({ ...base, snapshotDigest, snapshotMac }),
					input.migrationId,
				);
			});
			if (!recorded.ok) {
				return yield* Effect.fail(
					new RefusalSignal(recorded.refusal.code, { detail: recorded.refusal.detail }),
				);
			}

			return { ...base, snapshotDigest, snapshotMac };
		}).pipe(Effect.onError(() => rollbackReservation));
	});
}

export function abortHomeMove(
	sourceConn: SqliteConnection,
	input: {
		readonly migrationId: string;
		readonly expectedEpoch: number;
		readonly restoreStatus?: string;
		readonly nowMs: number;
	},
): Effect.Effect<
	{
		readonly migrationId: string;
		readonly restoredStatus: string;
		readonly homeEpoch: number;
	},
	ProjectStorageError | RefusalSignal
> {
	return Effect.gen(function* () {
		const outcome = yield* runSyncSavepointOutcome(sourceConn, "move_abort", (tx) => {
			const identity = moveIdentity(tx);
			const meta = tx.get<{
				readonly id: string;
				readonly home_epoch: number;
				readonly status: string;
			}>(identity.read);
			if (!meta) {
				throw new RefusalSignal("unknown_project");
			}
			const mig = tx.get<{
				readonly migration_id: string;
				readonly source_epoch: number;
				readonly state: string;
			}>(
				"SELECT migration_id, source_epoch, state FROM move_migrations WHERE migration_id = ?",
				input.migrationId,
			);
			if (!mig) {
				throw new RefusalSignal("not_found", { detail: `Unknown migration ${input.migrationId}.` });
			}
			if (mig.state !== "reserved" || meta.status !== "migrating") {
				throw new RefusalSignal("stale_state", {
					detail: `Cannot abort migration '${input.migrationId}' in state '${mig.state}' with home status '${meta.status}'.`,
					current: { state: mig.state, status: meta.status, homeEpoch: meta.home_epoch },
				});
			}
			if (mig.source_epoch !== input.expectedEpoch || meta.home_epoch !== input.expectedEpoch) {
				throw new RefusalSignal("stale_state", {
					detail: `Epoch fence rejected abort at epoch ${input.expectedEpoch}; home is at epoch ${meta.home_epoch}.`,
					current: { sourceEpoch: mig.source_epoch, homeEpoch: meta.home_epoch },
				});
			}
			const restoredStatus =
				input.restoreStatus !== undefined &&
				input.restoreStatus !== "migrating" &&
				input.restoreStatus !== "moved" &&
				input.restoreStatus !== "released"
					? input.restoreStatus
					: "active";
			tx.run(
				`UPDATE ${identity.table} SET status = ?, updated_at = ? WHERE ${identity.id} = ? AND status = 'migrating' AND home_epoch = ?`,
				restoredStatus,
				input.nowMs,
				meta.id,
				input.expectedEpoch,
			);
			tx.run(
				"UPDATE move_migrations SET state = 'aborted', updated_at = ? WHERE migration_id = ?",
				input.nowMs,
				input.migrationId,
			);
			return {
				migrationId: input.migrationId,
				restoredStatus,
				homeEpoch: meta.home_epoch,
			};
		});
		if (!outcome.ok) {
			return yield* Effect.fail(
				new RefusalSignal(outcome.refusal.code, {
					detail: outcome.refusal.detail,
					...(outcome.refusal.current !== undefined ? { current: outcome.refusal.current } : {}),
				}),
			);
		}
		return outcome.value;
	});
}

export function releaseSourceHome(
	sourceConn: SqliteConnection,
	input: {
		readonly migrationId: string;
		readonly expectedEpoch: number;
		readonly moveKey?: Uint8Array;
		readonly releaseSigningKey?: ReleaseSigningKey;
		readonly nowMs: number;
	},
): Effect.Effect<
	{
		readonly releasedEpoch: number;
		readonly destinationHostId: string;
		readonly receipt: SourceReleaseReceipt;
	},
	ProjectStorageError | RefusalSignal
> {
	return Effect.gen(function* () {
		const signingKey = yield* Effect.try({
			try: () => assertValidReleaseSigningKey(input.releaseSigningKey ?? input.moveKey),
			catch: (err) =>
				err instanceof RefusalSignal
					? err
					: new RefusalSignal("invalid_grant", { detail: String(err) }),
		});

		const outcome = yield* runSyncSavepointOutcome(sourceConn, "move_release", (tx) => {
			const identity = moveIdentity(tx);
			const meta = tx.get<{
				readonly id: string;
				readonly home_host_id: string;
				readonly home_epoch: number;
				readonly status: string;
			}>(identity.read);
			if (!meta) {
				throw new RefusalSignal("unknown_project");
			}
			const mig = tx.get<{
				readonly migration_id: string;
				readonly source_host_id: string;
				readonly source_epoch: number;
				readonly destination_host_id: string;
				readonly state: string;
				readonly updated_at: number;
				readonly snapshot_digest: string;
			}>(
				"SELECT migration_id, source_host_id, source_epoch, destination_host_id, state, updated_at, snapshot_digest FROM move_migrations WHERE migration_id = ?",
				input.migrationId,
			);
			if (!mig) {
				throw new RefusalSignal("not_found", { detail: `Unknown migration ${input.migrationId}.` });
			}
			// invariant(AD-26/Move): monotonic epoch fence; reject late or replayed release at an older epoch and never roll back home_epoch.
			if (
				mig.state === "released" &&
				meta.status === "moved" &&
				mig.source_epoch === input.expectedEpoch &&
				meta.home_epoch === mig.source_epoch + 1 &&
				meta.home_host_id === mig.destination_host_id &&
				tx.get("SELECT 1 FROM home_move_exports WHERE id=?", mig.migration_id)
			)
				return {
					releasedEpoch: meta.home_epoch,
					destinationHostId: mig.destination_host_id,
					receiptPayload: {
						migrationId: mig.migration_id,
						projectId: meta.id,
						sourceHostId: mig.source_host_id,
						sourceEpoch: mig.source_epoch,
						releasedEpoch: meta.home_epoch,
						destinationHostId: mig.destination_host_id,
						snapshotDigest: mig.snapshot_digest,
						releasedAt: mig.updated_at,
					},
				};
			if (mig.state !== "reserved") {
				throw new RefusalSignal("stale_state", {
					detail: `Migration '${input.migrationId}' is in state '${mig.state}', expected 'reserved'.`,
					current: { state: mig.state, homeEpoch: meta.home_epoch },
				});
			}
			if (mig.source_epoch !== input.expectedEpoch || meta.home_epoch !== input.expectedEpoch) {
				throw new RefusalSignal("stale_state", {
					detail: `Epoch fence rejected release at epoch ${input.expectedEpoch}; home is at epoch ${meta.home_epoch}.`,
					current: { sourceEpoch: mig.source_epoch, homeEpoch: meta.home_epoch },
				});
			}
			const adoptedEpoch = mig.source_epoch + 1;
			if (meta.home_epoch >= adoptedEpoch) {
				throw new RefusalSignal("stale_state", {
					current: { homeEpoch: meta.home_epoch, adoptedEpoch },
				});
			}
			const upd = tx.run(
				`UPDATE ${identity.table} SET ${identity.host} = ?, home_epoch = ?, status = 'moved', updated_at = ? WHERE home_epoch = ?`,
				mig.destination_host_id,
				adoptedEpoch,
				input.nowMs,
				input.expectedEpoch,
			);
			if (upd.changes !== 1) {
				throw new RefusalSignal("stale_state", { current: { homeEpoch: meta.home_epoch } });
			}
			tx.run(
				"UPDATE move_migrations SET state = 'released', adopted_epoch = ?, updated_at = ? WHERE migration_id = ?",
				adoptedEpoch,
				input.nowMs,
				input.migrationId,
			);
			invalidateDeletionWatermark(sourceConn);
			const receiptPayload: Omit<SourceReleaseReceipt, "receiptMac" | "signatureAlgorithm"> = {
				migrationId: mig.migration_id,
				projectId: meta.id,
				sourceHostId: mig.source_host_id,
				sourceEpoch: mig.source_epoch,
				releasedEpoch: adoptedEpoch,
				destinationHostId: mig.destination_host_id,
				snapshotDigest: mig.snapshot_digest,
				releasedAt: input.nowMs,
			};
			return {
				releasedEpoch: adoptedEpoch,
				destinationHostId: mig.destination_host_id,
				receiptPayload,
			};
		});

		if (!outcome.ok) {
			return yield* Effect.fail(
				new RefusalSignal(outcome.refusal.code, {
					detail: outcome.refusal.detail,
					...(outcome.refusal.current !== undefined ? { current: outcome.refusal.current } : {}),
				}),
			);
		}
		const signed = yield* Effect.tryPromise({
			try: () => signReleaseReceipt(signingKey, outcome.value.receiptPayload),
			catch: (err) =>
				new RefusalSignal("invalid_grant", {
					detail: err instanceof Error ? err.message : String(err),
				}),
		});
		const receipt: SourceReleaseReceipt = {
			...outcome.value.receiptPayload,
			signatureAlgorithm: signed.signatureAlgorithm,
			receiptMac: signed.receiptMac,
		};
		return {
			releasedEpoch: outcome.value.releasedEpoch,
			destinationHostId: outcome.value.destinationHostId,
			receipt,
		};
	});
}

export function activateDestinationHome(
	destConn: SqliteConnection,
	snapshot: HomeMoveSnapshot,
	options: {
		readonly nowMs: number;
		readonly moveKey: Uint8Array;
		readonly releaseVerifyKey?: ReleaseVerifyKey;
		readonly releaseReceipt: SourceReleaseReceipt;
		readonly afterEpochCommit?: Effect.Effect<void>;
		readonly recipientReceipts?: ReadonlyMap<
			string,
			{ readonly confirmed: boolean; readonly receiptJson?: string }
		>;
	},
): Effect.Effect<
	{
		readonly adoptedEpoch: number;
		readonly reconciledOutbox: number;
		readonly preservedOpenBatches: number;
	},
	ProjectStorageError | RefusalSignal
> {
	return Effect.gen(function* () {
		const moveKey = yield* Effect.try({
			try: () => assertValidMoveKey(options.moveKey),
			catch: (err) =>
				err instanceof RefusalSignal
					? err
					: new RefusalSignal("invalid_grant", { detail: String(err) }),
		});
		const releaseVerifyKey = yield* Effect.try({
			try: () => assertValidReleaseVerifyKey(options.releaseVerifyKey ?? moveKey),
			catch: (err) =>
				err instanceof RefusalSignal
					? err
					: new RefusalSignal("invalid_grant", { detail: String(err) }),
		});

		const { snapshotDigest, snapshotMac, ...rest } = snapshot;
		const expectedDigest = computeMoveSnapshotDigest(rest);
		if (expectedDigest !== snapshotDigest) {
			return yield* Effect.fail(
				new RefusalSignal("invalid_grant", {
					detail: "Home move snapshot digest verification failed.",
				}),
			);
		}
		const expectedSnapMac = computeMoveSnapshotMac(moveKey, snapshotDigest);
		if (!verifyHexMac(snapshotMac, expectedSnapMac)) {
			return yield* Effect.fail(
				new RefusalSignal("invalid_grant", {
					detail: "Home move snapshot MAC authentication failed.",
				}),
			);
		}

		const receipt = options.releaseReceipt;
		if (!receipt || typeof receipt !== "object") {
			return yield* Effect.fail(
				new RefusalSignal("invalid_grant", {
					detail: "Destination activation requires a verified source release receipt.",
				}),
			);
		}
		const receiptValid = yield* Effect.tryPromise({
			try: () => verifyReleaseReceipt(releaseVerifyKey, receipt),
			catch: () =>
				new RefusalSignal("invalid_grant", {
					detail: "Source release receipt authentication failed.",
				}),
		});
		if (!receiptValid) {
			return yield* Effect.fail(
				new RefusalSignal("invalid_grant", {
					detail: "Source release receipt authentication failed.",
				}),
			);
		}
		const adoptedEpoch = snapshot.sourceEpoch + 1;
		if (
			receipt.migrationId !== snapshot.migrationId ||
			receipt.projectId !== snapshot.projectId ||
			receipt.sourceHostId !== snapshot.sourceHostId ||
			receipt.sourceEpoch !== snapshot.sourceEpoch ||
			receipt.releasedEpoch !== adoptedEpoch ||
			receipt.destinationHostId !== snapshot.destinationHostId ||
			receipt.snapshotDigest !== snapshot.snapshotDigest
		) {
			return yield* Effect.fail(
				new RefusalSignal("invalid_grant", {
					detail: "Source release receipt does not match home move snapshot.",
				}),
			);
		}

		// invariant(ADR-E11): manage staged snapshot directory and SQLite handle with Effect.acquireRelease so zero files or handles leak on failure, defect, or interrupt.
		return yield* Effect.scoped(
			Effect.gen(function* () {
				const stageDir = yield* Effect.acquireRelease(
					Effect.try({
						try: () => {
							const dir = mkdtempSync(join(tmpdir(), "hudson-move-activate-"));
							chmodSync(dir, 0o700);
							return dir;
						},
						catch: (err) =>
							new ProjectStorageError({
								code: "restore_failed",
								message: err instanceof Error ? err.message : String(err),
								path: destConn.path,
							}),
					}),
					(dir) =>
						Effect.sync(() => {
							rmSync(dir, { recursive: true, force: true });
						}),
				);
				const snapPath = join(stageDir, "snapshot.sqlite");
				const snapBytes = yield* Effect.try({
					try: () => base64UrlDecode(snapshot.databaseSnapshotBase64),
					catch: () =>
						new RefusalSignal("invalid_args", {
							detail: "Invalid base64url encoding in databaseSnapshotBase64.",
						}),
				});
				yield* Effect.try({
					try: () => {
						writeFileSync(snapPath, snapBytes, { mode: PROJECT_BACKUP_MODE });
						chmodSync(snapPath, PROJECT_BACKUP_MODE);
					},
					catch: (err) =>
						new ProjectStorageError({
							code: "restore_failed",
							message: err instanceof Error ? err.message : String(err),
							path: snapPath,
						}),
				});

				const snapDb = yield* Effect.acquireRelease(
					Effect.try({
						try: () => new Database(snapPath),
						catch: (err) =>
							new RefusalSignal("invalid_args", {
								detail: err instanceof Error ? err.message : String(err),
							}),
					}),
					(db) =>
						Effect.sync(() => {
							try {
								db.close();
							} catch {
								// invariant(ADR-E11): best-effort handle close in acquireRelease finalizer.
							}
						}),
				);

				const checkRow = yield* Effect.try({
					try: () =>
						snapDb.query("PRAGMA integrity_check").get() as
							| { readonly integrity_check?: string }
							| undefined,
					catch: (err) =>
						new RefusalSignal("invalid_args", {
							detail: err instanceof Error ? err.message : String(err),
						}),
				});
				if (checkRow?.integrity_check !== "ok") {
					return yield* Effect.fail(
						new RefusalSignal("invalid_args", {
							detail: "Snapshot SQLite integrity check failed.",
						}),
					);
				}

				yield* Effect.try({
					try: () => snapDb.transaction(() => migrateStagedHome(snapDb))(),
					catch: () =>
						new RefusalSignal("invalid_args", { detail: "Unsupported staged Home schema." }),
				});
				const outcome = yield* runSyncSavepointOutcome(destConn, "move_activate", (tx) => {
					const identity = moveIdentity(tx);
					const currentMeta = tx.get<{
						readonly id: string;
						readonly home_epoch: number;
						readonly op_seq: number;
					}>(identity.read);
					// invariant(AD-26/Move): late observer or older release cannot overwrite a newer adopted epoch.
					if (currentMeta && currentMeta.id !== snapshot.projectId) {
						throw new RefusalSignal("out_of_scope", {
							detail: `Destination owns project '${currentMeta.id}', snapshot is for '${snapshot.projectId}'.`,
						});
					}
					if (
						currentMeta?.home_epoch === adoptedEpoch &&
						tx.get(
							"SELECT 1 FROM move_migrations WHERE migration_id=? AND state='activating' AND adopted_epoch=? AND snapshot_digest=?",
							snapshot.migrationId,
							adoptedEpoch,
							snapshot.snapshotDigest,
						)
					)
						return { adoptedEpoch, reconciledOutbox: 0, preservedOpenBatches: 0 };
					if (currentMeta && currentMeta.home_epoch >= adoptedEpoch) {
						throw new RefusalSignal("stale_state", {
							detail: `Destination already at epoch ${currentMeta.home_epoch} >= ${adoptedEpoch}.`,
							current: { homeEpoch: currentMeta.home_epoch },
						});
					}

					const snapTableSet = new Set(
						(
							snapDb
								.query("SELECT name FROM sqlite_master WHERE type = 'table'")
								.all() as readonly { readonly name: string }[]
						).map((r) => r.name),
					);

					const tables = homeMoveTables(identity.account);
					if (identity.account !== snapshot.projectId.startsWith("acct_"))
						throw new RefusalSignal("out_of_scope");
					for (const table of [...tables].reverse()) tx.run(`DELETE FROM ${table}`);
					for (const table of tables) {
						if (!snapTableSet.has(table)) continue;
						const rows = snapDb.query(`SELECT * FROM ${table}`).all() as readonly Record<
							string,
							SqlValue
						>[];
						const [firstRow] = rows;
						if (!firstRow) continue;
						const columns = Object.keys(firstRow);
						const placeholders = columns.map(() => "?").join(", ");
						const insertSql = `INSERT ${table === "executive_question_window" ? "OR REPLACE " : ""}INTO ${table}(${columns.join(", ")}) VALUES(${placeholders})`;
						for (const row of rows) {
							tx.run(insertSql, ...columns.map((c) => row[c] ?? null));
						}
					}

					for (const fts of MIGRATABLE_FTS_TABLES) {
						tx.run(`DELETE FROM ${fts.table}`);
						if (!snapTableSet.has(fts.table)) continue;
						const cols = fts.columns.join(", ");
						const rows = snapDb.query(`SELECT ${cols} FROM ${fts.table}`).all() as readonly Record<
							string,
							SqlValue
						>[];
						if (rows.length === 0) continue;
						const placeholders = fts.columns.map(() => "?").join(", ");
						const insertSql = `INSERT INTO ${fts.table}(${cols}) VALUES(${placeholders})`;
						for (const row of rows) {
							tx.run(insertSql, ...fts.columns.map((c) => row[c] ?? null));
						}
					}

					tx.run("INSERT OR IGNORE INTO executive_room_settings(id) VALUES(1)");
					tx.run("INSERT OR IGNORE INTO executive_sweep_clock(id) VALUES(1)");
					const migratedMeta = tx.get<{ readonly id: string }>(identity.read);
					if (!migratedMeta || migratedMeta.id !== snapshot.projectId) {
						throw new RefusalSignal("invalid_args", {
							detail: "Snapshot missing real project_meta row for target projectId.",
						});
					}

					if (identity.account)
						tx.run("UPDATE account_meta SET op_seq=max(op_seq,?)+1", currentMeta?.op_seq ?? 0);
					tx.run(
						`UPDATE ${identity.table} SET ${identity.host} = ?, home_epoch = ?, status = ?, updated_at = ?`,
						snapshot.destinationHostId,
						adoptedEpoch,
						"migrating",
						options.nowMs,
					);

					tx.run(
						"UPDATE mission_outbox SET state='ready',lease_id=NULL,lease_until_ms=0,due_ms=? WHERE state IN ('ready','leased')",
						options.nowMs,
					);
					let reconciledOutbox = 0;
					const outboxRows = identity.account
						? []
						: tx.all<{ readonly id: string; readonly state: string }>(
								"SELECT id, state FROM outbox WHERE state IN ('pending', 'dispatched', 'unknown')",
							);
					for (const row of outboxRows) {
						const knownReceipt = options.recipientReceipts?.get(row.id);
						if (knownReceipt?.confirmed === true) {
							reconciledOutbox += 1;
							tx.run(
								"UPDATE outbox SET state = 'confirmed', receipt = ?, updated_at = ? WHERE id = ?",
								knownReceipt.receiptJson ?? null,
								options.nowMs,
								row.id,
							);
						} else if (row.state === "dispatched") {
							tx.run(
								"UPDATE outbox SET state = 'unknown', updated_at = ? WHERE id = ?",
								options.nowMs,
								row.id,
							);
						}
					}

					tx.run(
						`INSERT OR REPLACE INTO move_migrations(
							migration_id, source_host_id, source_epoch, source_seq,
							destination_host_id, adopted_epoch, state, snapshot_digest, created_at, updated_at
						) VALUES(?, ?, ?, ?, ?, ?, 'activating', ?, ?, ?)`,
						snapshot.migrationId,
						snapshot.sourceHostId,
						snapshot.sourceEpoch,
						snapshot.sourceSeq,
						snapshot.destinationHostId,
						adoptedEpoch,
						snapshot.snapshotDigest,
						options.nowMs,
						options.nowMs,
					);

					const openBatchCount = identity.account
						? 0
						: (tx.get<{ readonly cnt: number }>(
								"SELECT COUNT(*) AS cnt FROM wake_batches WHERE state NOT IN ('done', 'stopped')",
							)?.cnt ?? 0);

					return {
						adoptedEpoch,
						reconciledOutbox,
						preservedOpenBatches: openBatchCount,
					};
				});

				if (!outcome.ok) {
					return yield* Effect.fail(
						new RefusalSignal(outcome.refusal.code, {
							detail: outcome.refusal.detail,
							...(outcome.refusal.current !== undefined
								? { current: outcome.refusal.current }
								: {}),
						}),
					);
				}
				if (options.afterEpochCommit) yield* options.afterEpochCommit;
				yield* Effect.try({
					try: () => persistDeletionWatermark(destConn, true),
					catch: (e) =>
						new ProjectStorageError({
							code: "restore_failed",
							message: String(e),
							path: destConn.path,
						}),
				});
				if (!snapshot.projectId.startsWith("acct_") && snapshot.spacesSnapshots) {
					yield* Effect.try({
						try: () => restoreSpacesSnapshotsSync(destConn.path, snapshot.spacesSnapshots),
						catch: (err) =>
							new ProjectStorageError({
								code: "restore_failed",
								message: err instanceof Error ? err.message : String(err),
								path: destConn.path,
							}),
					});
				}
				const restoredStatus =
					snapshot.previousStatus === "migrating" ||
					snapshot.previousStatus === "moved" ||
					snapshot.previousStatus === "released"
						? "active"
						: snapshot.previousStatus;
				yield* destConn
					.writeImmediate((tx) => {
						const table = snapshot.projectId.startsWith("acct_") ? "account_meta" : "project_meta";
						if (
							!tx.run(
								"UPDATE move_migrations SET state='activated' WHERE migration_id=? AND state='activating' AND adopted_epoch=?",
								snapshot.migrationId,
								adoptedEpoch,
							).changes
						)
							throw new Error("Activation journal changed");
						tx.run(`UPDATE ${table} SET status=? WHERE home_epoch=?`, restoredStatus, adoptedEpoch);
					})
					.pipe(
						Effect.mapError(
							(err) =>
								new ProjectStorageError({
									code: "restore_failed",
									message: err.message,
									path: destConn.path,
								}),
						),
					);
				return outcome.value;
			}),
		);
	});
}
