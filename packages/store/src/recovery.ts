import { Database, constants as sqliteConstants } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { createSha256, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { publishThreadMirrorSync, type ThreadMirrorSummary, type WorkspaceSpec } from "./copy.ts";
import {
	FenceSupersededError,
	LockHeldError,
	type PlacementState,
	type StorageFailure,
	StoreError,
} from "./errors.ts";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	type FileIdentity,
	openPrivateFileSync,
	syncDirectorySync,
} from "./fs.ts";
import type {
	ThreadConversationRow,
	ThreadEntryRow,
	ThreadJournalService,
	ThreadMetaRow,
} from "./journal.ts";
import { acquireThreadLock, type RunnerLockIdentity, tryAcquireFileLockSync } from "./lock.ts";
import {
	type IsolatedReaderService,
	makeIsolatedReaderService,
	type QuickCheckReply,
} from "./reader-child.ts";
import {
	type DurabilityProfile,
	isDatabaseOpenInProcess,
	openSqliteDatabase,
	type SqliteConnection,
	type SqliteReadSyncTx,
} from "./sqlite.ts";
import { capturePathAnchorSync, requireFreeSpaceSync, verifyNoDriftSync } from "./volume.ts";

export const MAX_SALVAGE_OUTPUT_BYTES = 1024 * 1024 * 1024;
export const QUARANTINE_EVIDENCE_FILENAME = "quarantine-evidence.json";
export const ACTIVATION_INTENT_FILENAME = "activation-intent.json";
const QUARANTINE_COMPANIONS = ["", "-wal", "-shm", "-journal"] as const;
const IMPORT_FORBIDDEN_SIDECARS = ["-wal", "-shm", "-journal"] as const;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SALVAGE_ENTRY_PAGE_SIZE = 500;
const DEFAULT_SALVAGE_TIMEOUT_MS = 30_000;
const THREAD_FTS_REBUILD_SQL = `CREATE VIRTUAL TABLE thread_fts USING fts5(
  search_text,
  content='thread_entries',
  content_rowid='id',
  tokenize='unicode61'
)`;
const MEM_FTS_REBUILD_SQL = `CREATE VIRTUAL TABLE mem_fts USING fts5(
  entry_id UNINDEXED,
  scope UNINDEXED,
  subject,
  text,
  why,
  extra,
  tokenize='porter unicode61'
)`;
const MEM_PAGE_FTS_REBUILD_SQL = `CREATE VIRTUAL TABLE mem_page_fts USING fts5(
  page_id UNINDEXED,
  scope UNINDEXED,
  slug,
  title,
  summary,
  compiled,
  tags,
  lines,
  tokenize='porter unicode61'
)`;

export type RecoveryEventKind =
	| "lost"
	| "turnover"
	| "released"
	| "arrive"
	| "activate"
	| "restore"
	| "recover";

export interface RecoveryWriterFence {
	readonly expectedWriterEpoch: number;
	readonly expectedPlacementEpoch?: number;
	readonly expectedPlacementState?: PlacementState;
	readonly expectedHostId?: string;
}

export interface SourceReservation {
	readonly migrationId: string;
	readonly peerHostId: string;
	readonly placementEpoch: number;
	readonly expectedSnapshotDigest: string | null;
	readonly restoredHeadEntryId: number | null;
	readonly reservedAtMs: number;
}

export interface PersistSourceReservationRequest {
	readonly connection: SqliteConnection;
	readonly journal?: ThreadJournalService;
	readonly writerFence?: RecoveryWriterFence;
	readonly hostId: string;
	readonly placementEpoch: number;
	readonly migrationId: string;
	readonly peerHostId: string;
	readonly expectedSnapshotDigest?: string | null;
	readonly restoredHeadEntryId?: number | null;
}

export interface RecheckSourceReservationRequest {
	readonly connection: SqliteConnection;
	readonly hostId: string;
	readonly placementEpoch: number;
	readonly migrationId: string;
	readonly peerHostId: string;
	readonly expectedSnapshotDigest?: string | null;
	readonly restoredHeadEntryId?: number | null;
}

export interface VerifyStagedImportRequest {
	readonly databasePath: string;
	readonly expectedThreadId: string;
	readonly expectedSourceHostId?: string;
	readonly expectedSourcePlacementEpoch?: number;
	readonly expectedSnapshotDigest?: string;
	readonly expectedRestoredHeadEntryId?: number | null;
	readonly signal?: AbortSignal;
}

export interface VerifiedStagedImport {
	readonly databasePath: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly threadId: string;
	readonly placementEpoch: number;
	readonly writerEpoch: number;
	readonly placementState: string;
	readonly cleanClose: boolean;
	readonly activeConversationId: number;
	readonly fileIdentity: FileIdentity;
}

export interface ActivateImportedThreadRequest {
	readonly directory: string;
	readonly runner: RunnerLockIdentity;
	readonly expectedThreadId?: string;
	readonly sourceHostId: string;
	readonly targetPlacementEpoch: number;
	readonly migrationId: string;
	readonly activationIntent: string;
	readonly expectedSnapshotDigest: string;
	readonly restoredHeadEntryId?: number | null;
	readonly inferenceProfileId?: string;
	readonly workspace?: WorkspaceSpec;
	readonly profile?: DurabilityProfile;
	readonly signal?: AbortSignal;
}

export interface ActivateImportedThreadResult {
	readonly threadId: string;
	readonly activated: boolean;
	readonly duplicate: boolean;
	readonly placementEpoch: number;
	readonly writerEpoch: number;
	readonly summary: ThreadMirrorSummary;
}

export interface ReleaseOwnedPlacementRequest {
	readonly connection: SqliteConnection;
	readonly journal?: ThreadJournalService;
	readonly writerFence?: RecoveryWriterFence;
	readonly hostId: string;
	readonly placementEpoch: number;
	readonly migrationId: string;
	readonly expectedSnapshotDigest: string;
	readonly peerHostId?: string | null;
}

export interface ReleaseOwnedPlacementResult {
	readonly released: boolean;
	readonly duplicate: boolean;
	readonly placementEpoch: number;
	readonly migrationId: string;
	readonly expectedSnapshotDigest: string;
}

export interface RecoveryNoticeEvidence {
	readonly kind: "salvaged";
	readonly threadId: string;
	readonly quarantinedAtMs: number;
	readonly salvagedAtMs: number;
	readonly reason: string;
	readonly recoveredEntries: number;
	readonly recoveredConversations: number;
	readonly headEntryId: number | null;
	readonly quarantineDir: string;
	readonly evidencePath: string;
	readonly damagedOriginalPreserved: true;
}

export interface QuarantinedFileRecord {
	readonly name: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly mode: number;
}

export interface QuarantineReport {
	readonly threadId: string;
	readonly sourceDirectory: string;
	readonly quarantineDirectory: string;
	readonly evidencePath: string;
	readonly quarantinedAtMs: number;
	readonly reason: string;
	readonly files: readonly QuarantinedFileRecord[];
}

export interface SalvageReport {
	readonly threadId: string;
	readonly inspectionDatabasePath: string;
	readonly inspectionDatabaseSha256: string;
	readonly readOnly: true;
	readonly method: "direct_copy" | "sqlite_recover";
	readonly quickCheckBefore: QuickCheckReply;
	readonly quickCheckAfter: QuickCheckReply;
	readonly salvagedMeta: ThreadMetaRow | undefined;
	readonly salvagedConversations: readonly ThreadConversationRow[];
	readonly salvagedEntries: readonly ThreadEntryRow[];
	readonly recoveryNotice: RecoveryNoticeEvidence;
}

export interface RecoveryServiceContract {
	readonly persistSourceReservation: (request: PersistSourceReservationRequest) => Effect.Effect<
		{
			readonly reserved: boolean;
			readonly duplicate: boolean;
			readonly reservation: SourceReservation;
		},
		StorageFailure
	>;
	readonly recheckSourceReservation: (
		request: RecheckSourceReservationRequest,
	) => Effect.Effect<SourceReservation, StoreError>;
	readonly verifyStagedImport: (
		request: VerifyStagedImportRequest,
	) => Effect.Effect<VerifiedStagedImport, StorageFailure>;
	readonly activateImportedThread: (
		request: ActivateImportedThreadRequest,
	) => Effect.Effect<ActivateImportedThreadResult, StorageFailure>;
	readonly releaseOwnedPlacement: (
		request: ReleaseOwnedPlacementRequest,
	) => Effect.Effect<ReleaseOwnedPlacementResult, StorageFailure>;
	readonly recordRecoveryEvent: (
		connection: SqliteConnection,
		kind: RecoveryEventKind,
		detail: Readonly<Record<string, unknown>>,
		options?: {
			readonly journal?: ThreadJournalService;
			readonly writerFence?: RecoveryWriterFence;
		},
	) => Effect.Effect<{ readonly eventId: number; readonly commitSeq: number }, StorageFailure>;
	readonly quarantineDamagedThread: (
		threadDirectory: string,
		quarantineRoot: string,
		options: { readonly threadId?: string; readonly reason: string },
	) => Effect.Effect<QuarantineReport, StorageFailure>;
	readonly salvageQuarantinedThread: (
		quarantineDirectory: string,
		outputParent: string,
		options: {
			readonly expectedThreadId?: string;
			readonly maxOutputBytes?: number;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
		},
	) => Effect.Effect<SalvageReport, StorageFailure>;
}

export class RecoveryService extends Context.Service<RecoveryService, RecoveryServiceContract>()(
	"@hudson/store/RecoveryService",
) {}

function readMetaInTx(tx: {
	readonly get: <T extends object>(sql: string) => T | undefined;
}): ThreadMetaRow {
	const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
	if (!meta) {
		throw new StoreError({
			code: "missing_thread_meta",
			message: "thread_meta singleton row is missing",
		});
	}
	return meta;
}

function assertSafeThreadId(threadId: string, label: string): void {
	if (!SAFE_THREAD_ID_RE.test(threadId) || threadId === "." || threadId === "..") {
		throw new StoreError({
			code: "invalid_thread_id",
			message: `Invalid ${label}: "${threadId}"`,
		});
	}
}

function hasActiveJournalSidecarsSync(databasePath: string): boolean {
	return IMPORT_FORBIDDEN_SIDECARS.some(
		(suffix) => lstatSync(`${databasePath}${suffix}`, { throwIfNoEntry: false }) !== undefined,
	);
}

function assertNoImportSidecarsSync(databasePath: string): void {
	for (const suffix of IMPORT_FORBIDDEN_SIDECARS) {
		const sidecarPath = `${databasePath}${suffix}`;
		if (lstatSync(sidecarPath, { throwIfNoEntry: false }) !== undefined) {
			throw new StoreError({
				code: "smuggled_sidecar",
				message: `Refusing staged import because unverified SQLite sidecar exists: ${sidecarPath}`,
			});
		}
	}
}

function buildRecoveryFenceCheck(
	fence: RecoveryWriterFence | undefined,
	allowReleased = false,
): (tx: SqliteReadSyncTx) => void {
	if (!fence) {
		// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): fail closed when neither a ThreadJournal nor an explicit writerFence is supplied for recovery writes.
		return (tx) => {
			const meta = readMetaInTx(tx);
			throw new StoreError({
				code: "fence_required",
				message: `Recovery write on thread ${meta.thread_id} requires an active ThreadJournal or explicit writerFence`,
			});
		};
	}

	return (tx) => {
		const meta = readMetaInTx(tx);
		const expectedPlacementEpoch = fence.expectedPlacementEpoch ?? meta.placement_epoch;
		if (
			meta.writer_epoch !== fence.expectedWriterEpoch ||
			meta.placement_epoch !== expectedPlacementEpoch ||
			(fence.expectedHostId !== undefined && meta.host_id !== fence.expectedHostId) ||
			(fence.expectedPlacementState !== undefined &&
				meta.placement_state !== fence.expectedPlacementState) ||
			(!allowReleased && meta.placement_state === "released")
		) {
			throw new FenceSupersededError({
				expectedWriterEpoch: fence.expectedWriterEpoch,
				actualWriterEpoch: meta.writer_epoch,
				expectedPlacementEpoch,
				actualPlacementEpoch: meta.placement_epoch,
				placementState: meta.placement_state,
				message: `Recovery writer fence superseded for ${meta.thread_id} (expected writer=${fence.expectedWriterEpoch}/placement=${expectedPlacementEpoch}, observed writer=${meta.writer_epoch}/placement=${meta.placement_epoch}/state=${meta.placement_state})`,
			});
		}
	};
}

function hashFileSync(
	path: string,
	signal?: AbortSignal,
): { readonly sha256: string; readonly bytes: number } {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const buf = Buffer.allocUnsafe(256 * 1024);
		const hasher = createSha256();
		let bytes = 0;
		for (;;) {
			if (signal?.aborted) {
				throw new StoreError({
					code: "aborted",
					message: "Recovery operation aborted",
					cause: signal.reason,
				});
			}
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hasher.update(buf.subarray(0, n));
			bytes += n;
		}
		return { sha256: hexEncode(hasher.digest()), bytes };
	} finally {
		closeSync(fd);
	}
}

function resolveSqliteBinary(): string | undefined {
	return (
		Bun.which("sqlite3", { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" }) ?? undefined
	);
}

function metaToSummary(meta: ThreadMetaRow, nowMs: number): ThreadMirrorSummary {
	return {
		schemaVersion: 1,
		threadId: meta.thread_id,
		accountId: meta.account_id,
		kind: meta.kind,
		lifecycle: meta.lifecycle,
		title: meta.title,
		titleSource: meta.title_source,
		activeConversationId: meta.active_conversation_id,
		projectId: meta.project_id,
		staffId: meta.staff_id,
		role: meta.role,
		compactionProfile: meta.compaction_profile,
		pinned: meta.pinned === 1,
		pinOrderKey: meta.pin_order_key,
		writerEpoch: meta.writer_epoch,
		placementEpoch: meta.placement_epoch,
		hostId: meta.host_id,
		placementState: meta.placement_state,
		cleanClose: meta.clean_close === 1,
		nextCommitSeq: meta.next_commit_seq,
		updatedMs: meta.updated_ms,
		mirroredAtMs: nowMs,
	};
}

function readSalvagedDataReadOnly(databasePath: string): {
	readonly meta: ThreadMetaRow | undefined;
	readonly conversations: readonly ThreadConversationRow[];
	readonly entries: readonly ThreadEntryRow[];
} {
	const uri = pathToFileURL(databasePath);
	uri.searchParams.set("immutable", "1");
	const db = new Database(
		uri.href,
		sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
	);
	try {
		db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA query_only = ON");
		let meta: ThreadMetaRow | undefined;
		try {
			meta =
				db.query<ThreadMetaRow, []>("SELECT * FROM thread_meta WHERE singleton = 1").get() ??
				undefined;
		} catch {
			meta = undefined;
		}
		let conversations: ThreadConversationRow[] = [];
		try {
			conversations = db
				.query<ThreadConversationRow, []>("SELECT * FROM thread_conversations ORDER BY id ASC")
				.all();
		} catch {
			conversations = [];
		}
		const entries: ThreadEntryRow[] = [];
		try {
			const pageStmt = db.prepare<ThreadEntryRow, [number, number]>(
				"SELECT * FROM thread_entries WHERE id > ? ORDER BY id ASC LIMIT ?",
			);
			let lastId = 0;
			for (;;) {
				const page = pageStmt.all(lastId, SALVAGE_ENTRY_PAGE_SIZE);
				if (page.length === 0) break;
				for (const row of page) {
					entries.push(row);
					lastId = row.id;
				}
				if (page.length < SALVAGE_ENTRY_PAGE_SIZE) break;
			}
			pageStmt.finalize();
		} catch {
			// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): keep any entries paged before encountering unreadable rows during read-only inspection.
		}
		return { meta, conversations, entries };
	} finally {
		db.close();
	}
}

interface StagedImportPreflightInfo {
	readonly meta: {
		readonly thread_id: string;
		readonly host_id: string;
		readonly placement_epoch: number;
		readonly placement_state: PlacementState;
		readonly migration_id: string | null;
		readonly peer_host_id: string | null;
		readonly writer_epoch: number;
		readonly clean_close: number;
	} | null;
	readonly restoredHeadExists: boolean;
	readonly priorActivation: {
		readonly intent: string | null;
		readonly fingerprint: string | null;
	} | null;
}

function inspectStagedImportReadOnlySync(
	databasePath: string,
	options: {
		readonly restoredHeadEntryId?: number | null;
		readonly checkPriorActivation?: {
			readonly hostId: string;
			readonly placementEpoch: number;
		};
	} = {},
): StagedImportPreflightInfo {
	const uri = pathToFileURL(databasePath);
	uri.searchParams.set("immutable", "1");
	const db = new Database(
		uri.href,
		sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
	);
	try {
		db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA query_only = ON");
		const meta = db
			.query<
				{
					readonly thread_id: string;
					readonly host_id: string;
					readonly placement_epoch: number;
					readonly placement_state: PlacementState;
					readonly migration_id: string | null;
					readonly peer_host_id: string | null;
					readonly writer_epoch: number;
					readonly clean_close: number;
				},
				[]
			>(
				`SELECT thread_id, host_id, placement_epoch, placement_state, migration_id, peer_host_id, writer_epoch, clean_close
				 FROM thread_meta WHERE singleton = 1`,
			)
			.get();
		let restoredHeadExists = true;
		if (options.restoredHeadEntryId !== undefined && options.restoredHeadEntryId !== null) {
			const row = db
				.query<{ readonly id: number }, [number]>(
					"SELECT id FROM thread_entries WHERE id = ? LIMIT 1",
				)
				.get(options.restoredHeadEntryId);
			restoredHeadExists = row !== null;
		}
		let priorActivation: {
			readonly intent: string | null;
			readonly fingerprint: string | null;
		} | null = null;
		if (options.checkPriorActivation) {
			priorActivation = db
				.query<
					{ readonly intent: string | null; readonly fingerprint: string | null },
					[string, number]
				>(
					`SELECT
						json_extract(detail_json, '$.activationIntent') AS intent,
						json_extract(detail_json, '$.activationFingerprint') AS fingerprint
					 FROM thread_events
					 WHERE kind = 'activate' AND host_id = ? AND placement_epoch = ?
					 ORDER BY id DESC LIMIT 1`,
				)
				.get(options.checkPriorActivation.hostId, options.checkPriorActivation.placementEpoch);
		}
		return { meta, restoredHeadExists, priorActivation };
	} finally {
		db.close();
	}
}

interface ActivationIntentRecord {
	readonly schemaVersion: 1;
	readonly threadId: string;
	readonly expectedSnapshotDigest: string;
	readonly activationIntent: string;
	readonly activationFingerprint: string;
	readonly migrationId: string;
	readonly sourceHostId: string;
	readonly targetHostId: string;
	readonly targetPlacementEpoch: number;
	readonly restoredHeadEntryId: number | null;
	readonly workspace: Readonly<Record<string, unknown>> | null;
	readonly dbDev: string;
	readonly dbIno: string;
	readonly createdMs: number;
}

function readActivationIntentSync(canonicalDir: string): ActivationIntentRecord | null {
	const intentPath = join(canonicalDir, ACTIVATION_INTENT_FILENAME);
	const st = lstatSync(intentPath, { throwIfNoEntry: false });
	if (!st) return null;
	if (!st.isFile() || st.isSymbolicLink()) {
		throw new StoreError({
			code: "invalid_activation_intent",
			message: `Activation intent at ${intentPath} is not a regular file`,
		});
	}
	const fd = openPrivateFileSync(intentPath, constants.O_RDONLY, canonicalDir);
	try {
		const fdStat = fstatSync(fd);
		const buf = Buffer.alloc(fdStat.size);
		if (fdStat.size > 0) {
			readSync(fd, buf, 0, fdStat.size, 0);
		}
		const parsed = JSON.parse(buf.toString("utf8")) as Partial<ActivationIntentRecord>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			parsed.schemaVersion !== 1 ||
			typeof parsed.threadId !== "string" ||
			typeof parsed.expectedSnapshotDigest !== "string" ||
			typeof parsed.activationIntent !== "string" ||
			typeof parsed.activationFingerprint !== "string" ||
			typeof parsed.migrationId !== "string" ||
			typeof parsed.sourceHostId !== "string" ||
			typeof parsed.targetHostId !== "string" ||
			typeof parsed.targetPlacementEpoch !== "number" ||
			typeof parsed.dbDev !== "string" ||
			typeof parsed.dbIno !== "string"
		) {
			throw new StoreError({
				code: "invalid_activation_intent",
				message: `Activation intent at ${intentPath} failed schema validation`,
			});
		}
		return parsed as ActivationIntentRecord;
	} catch (error) {
		if (error instanceof StoreError) throw error;
		throw new StoreError({
			code: "invalid_activation_intent",
			message: `Activation intent JSON at ${intentPath} is corrupt`,
			cause: error,
		});
	} finally {
		closeSync(fd);
	}
}

function activationIntentMatchesRequest(
	intent: ActivationIntentRecord,
	expectedThreadId: string,
	activationFingerprint: string,
	request: ActivateImportedThreadRequest,
	dbStat: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean {
	return (
		intent.threadId === expectedThreadId &&
		intent.expectedSnapshotDigest === request.expectedSnapshotDigest &&
		intent.activationIntent === request.activationIntent &&
		intent.activationFingerprint === activationFingerprint &&
		intent.migrationId === request.migrationId &&
		intent.sourceHostId === request.sourceHostId &&
		intent.targetHostId === request.runner.hostId &&
		intent.targetPlacementEpoch === request.targetPlacementEpoch &&
		intent.restoredHeadEntryId === (request.restoredHeadEntryId ?? null) &&
		intent.dbDev === String(dbStat.dev) &&
		intent.dbIno === String(dbStat.ino)
	);
}

function tryRepairFtsOnWorkingCopySync(databasePath: string): boolean {
	let db: Database | undefined;
	try {
		db = new Database(databasePath, sqliteConstants.SQLITE_OPEN_READWRITE);
		db.exec("PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF;");
		const tableExists = (name: string): boolean =>
			db
				?.query<{ readonly name: string }, [string]>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
				)
				.get(name) !== null;
		const hasEntries = tableExists("thread_entries");
		if (!hasEntries) return false;
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec("DROP TABLE IF EXISTS thread_fts");
			db.exec(THREAD_FTS_REBUILD_SQL);
			db.exec("INSERT INTO thread_fts(thread_fts) VALUES ('rebuild')");
			db.exec("INSERT INTO thread_fts(thread_fts) VALUES ('integrity-check')");

			if (tableExists("mem_entry")) {
				db.exec("DROP TABLE IF EXISTS mem_fts");
				db.exec(MEM_FTS_REBUILD_SQL);
				db.exec(
					`INSERT INTO mem_fts(entry_id, scope, subject, text, why, extra)
					 SELECT
					   id,
					   scope,
					   subject,
					   text,
					   coalesce(why, ''),
					   trim(
					     coalesce(how_to_apply, '') || ' ' ||
					     coalesce(applies_when, '') || ' ' ||
					     coalesce(avoid, '') || ' ' ||
					     coalesce(area, '') || ' ' ||
					     coalesce(tags_json, '')
					   )
					 FROM mem_entry
					 WHERE status = 'active'`,
				);
				db.exec("INSERT INTO mem_fts(mem_fts) VALUES ('integrity-check')");
			}

			if (tableExists("mem_page")) {
				db.exec("DROP TABLE IF EXISTS mem_page_fts");
				db.exec(MEM_PAGE_FTS_REBUILD_SQL);
				db.exec(
					`INSERT INTO mem_page_fts(page_id, scope, slug, title, summary, compiled, tags, lines)
					 SELECT
					   p.id,
					   p.scope,
					   coalesce(p.slug, ''),
					   p.title,
					   p.summary,
					   p.compiled,
					   p.tags_json,
					   coalesce((SELECT group_concat(l.text, ' ') FROM mem_page_line l WHERE l.page_id = p.id), '')
					 FROM mem_page p`,
				);
				db.exec("INSERT INTO mem_page_fts(mem_page_fts) VALUES ('integrity-check')");
			}

			db.exec("COMMIT");
			return true;
		} catch {
			if (db.inTransaction) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): fall through to .recover if FTS repair rollback also fails.
				}
			}
			return false;
		}
	} catch {
		return false;
	} finally {
		db?.close();
	}
}

function computeActivationFingerprint(request: ActivateImportedThreadRequest): string {
	return sha256Hex(
		canonicalBytes({
			activationIntent: request.activationIntent,
			...(request.inferenceProfileId ? { inferenceProfileId: request.inferenceProfileId } : {}),
			expectedSnapshotDigest: request.expectedSnapshotDigest,
			migrationId: request.migrationId,
			sourceHostId: request.sourceHostId,
			restoredHeadEntryId: request.restoredHeadEntryId ?? null,
			workspace: request.workspace
				? {
						kind: request.workspace.kind,
						hostPath: request.workspace.hostPath ?? null,
						repoUrl: request.workspace.repoUrl ?? null,
						repoCommit: request.workspace.repoCommit ?? null,
						repoBranch: request.workspace.repoBranch ?? null,
						workspaceRef: request.workspace.workspaceRef ?? null,
					}
				: null,
		}),
	);
}

function abortSubprocessEffect(
	signal: AbortSignal,
	label: string,
): Effect.Effect<never, StoreError> {
	return Effect.callback<never, StoreError>((resume) => {
		if (signal.aborted) {
			resume(
				Effect.fail(
					new StoreError({
						code: "aborted",
						message: `${label} aborted`,
						cause: signal.reason,
					}),
				),
			);
			return;
		}
		const onAbort = () => {
			resume(
				Effect.fail(
					new StoreError({
						code: "aborted",
						message: `${label} aborted`,
						cause: signal.reason,
					}),
				),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

function runBoundedSubprocess(
	cmd: string[],
	options: {
		readonly cwd: string;
		readonly env: Record<string, string>;
		readonly stdin: "ignore" | number;
		readonly stdout: "ignore" | number;
		readonly timeoutMs: number;
		readonly signal?: AbortSignal;
		readonly label: string;
	},
): Effect.Effect<void, StoreError> {
	if (options.signal?.aborted) {
		return Effect.fail(
			new StoreError({
				code: "aborted",
				message: `${options.label} aborted before start`,
				cause: options.signal.reason,
			}),
		);
	}

	return Effect.scoped(
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const proc = yield* Effect.acquireRelease(
				Effect.try({
					try: () =>
						Bun.spawn(cmd, {
							cwd: options.cwd,
							env: options.env,
							stdin: options.stdin,
							stdout: options.stdout,
							stderr: "ignore",
						}),
					catch: (error) =>
						new StoreError({
							code: "salvage_recover_failed",
							message: `SQLite bounded recovery failed: ${error instanceof Error ? error.message : String(error)}`,
							cause: error,
						}),
				}),
				(child) =>
					Effect.promise(async () => {
						if (child.exitCode === null) {
							try {
								child.kill("SIGKILL");
							} catch {
								// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): ignore ESRCH when bounded salvage subprocess already exited.
							}
						}
						await child.exited;
					}),
			);

			const waitExit = Effect.tryPromise({
				try: async () => {
					const exitCode = await proc.exited;
					if (exitCode !== 0) {
						throw new StoreError({
							code: "salvage_recover_failed",
							message: `SQLite bounded recovery failed: ${options.label} exited with code ${exitCode}`,
						});
					}
				},
				catch: (error) =>
					error instanceof StoreError
						? error
						: new StoreError({
								code: "salvage_recover_failed",
								message: `SQLite bounded recovery failed: ${error instanceof Error ? error.message : String(error)}`,
								cause: error,
							}),
			});

			const timeoutEffect: Effect.Effect<never, StoreError> = clock
				.sleep(Duration.millis(options.timeoutMs))
				.pipe(
					Effect.flatMap(() =>
						Effect.fail(
							new StoreError({
								code: "salvage_timeout",
								message: `${options.label} timed out after ${options.timeoutMs}ms`,
							}),
						),
					),
				);

			let raced: Effect.Effect<void, StoreError> = Effect.raceFirst(waitExit, timeoutEffect);
			if (options.signal) {
				raced = Effect.raceFirst(raced, abortSubprocessEffect(options.signal, options.label));
			}
			return yield* raced;
		}),
	);
}

export function makeRecoveryService(options?: {
	readonly reader?: IsolatedReaderService;
}): RecoveryServiceContract {
	const reader = options?.reader ?? makeIsolatedReaderService();

	const persistSourceReservation: RecoveryServiceContract["persistSourceReservation"] = (request) =>
		Effect.gen(function* () {
			if (request.peerHostId === request.hostId) {
				return yield* Effect.fail(
					new StoreError({
						code: "invalid_reservation",
						message: "Source reservation peerHostId cannot equal source hostId",
					}),
				);
			}
			if (
				request.expectedSnapshotDigest !== undefined &&
				request.expectedSnapshotDigest !== null &&
				!SHA256_RE.test(request.expectedSnapshotDigest)
			) {
				return yield* Effect.fail(
					new StoreError({
						code: "invalid_snapshot_digest",
						message: `Invalid expectedSnapshotDigest: ${request.expectedSnapshotDigest}`,
					}),
				);
			}
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();
			const expectedDigest = request.expectedSnapshotDigest ?? null;
			const restoredHead = request.restoredHeadEntryId ?? null;

			const evaluateReservationState = (
				tx: SqliteReadSyncTx,
			):
				| {
						readonly kind: "duplicate";
						readonly reservation: SourceReservation;
				  }
				| {
						readonly kind: "reserve";
						readonly meta: ThreadMetaRow;
						readonly reservation: SourceReservation;
				  } => {
				const meta = readMetaInTx(tx);
				if (meta.host_id !== request.hostId || meta.placement_epoch !== request.placementEpoch) {
					throw new StoreError({
						code: "placement_mismatch",
						message: `Source reservation expected ${request.hostId}/${request.placementEpoch}, observed ${meta.host_id}/${meta.placement_epoch}`,
					});
				}
				if (restoredHead !== null) {
					const headRow = tx.get<{ readonly id: number }>(
						"SELECT id FROM thread_entries WHERE id = ?",
						restoredHead,
					);
					if (!headRow) {
						throw new StoreError({
							code: "missing_restored_head",
							message: `Source reservation restoredHeadEntryId ${restoredHead} does not exist in thread_entries`,
						});
					}
				}

				const latestReservation = tx.get<{ readonly detail_json: string; readonly at_ms: number }>(
					`SELECT detail_json, at_ms FROM thread_events
					 WHERE kind = 'recover' AND host_id = ? AND placement_epoch = ?
					   AND json_extract(detail_json, '$.sourceReservation.migrationId') IS NOT NULL
					 ORDER BY id DESC LIMIT 1`,
					request.hostId,
					request.placementEpoch,
				);
				const parsedPrior = latestReservation
					? (
							JSON.parse(latestReservation.detail_json) as {
								sourceReservation?: SourceReservation;
							}
						).sourceReservation
					: undefined;

				if (meta.placement_state === "migrating") {
					if (
						meta.migration_id === request.migrationId &&
						meta.peer_host_id === request.peerHostId &&
						(!parsedPrior ||
							(parsedPrior.migrationId === request.migrationId &&
								parsedPrior.peerHostId === request.peerHostId &&
								parsedPrior.expectedSnapshotDigest === expectedDigest &&
								parsedPrior.restoredHeadEntryId === restoredHead))
					) {
						return {
							kind: "duplicate",
							reservation: parsedPrior ?? {
								migrationId: request.migrationId,
								peerHostId: request.peerHostId,
								placementEpoch: request.placementEpoch,
								expectedSnapshotDigest: expectedDigest,
								restoredHeadEntryId: restoredHead,
								reservedAtMs: latestReservation?.at_ms ?? nowMs,
							},
						};
					}
					throw new StoreError({
						code: "reservation_conflict",
						message: `Source placement is already reserved by migration ${String(meta.migration_id)}`,
					});
				}

				if (
					meta.placement_state === "quiescing" &&
					meta.migration_id !== null &&
					meta.migration_id !== request.migrationId
				) {
					throw new StoreError({
						code: "reservation_conflict",
						message: `Source placement is already quiescing for migration ${meta.migration_id}`,
					});
				}

				if (meta.placement_state !== "active" && meta.placement_state !== "quiescing") {
					throw new StoreError({
						code: "invalid_placement_state",
						message: `Cannot reserve source placement in state "${meta.placement_state}"`,
					});
				}

				return {
					kind: "reserve",
					meta,
					reservation: {
						migrationId: request.migrationId,
						peerHostId: request.peerHostId,
						placementEpoch: request.placementEpoch,
						expectedSnapshotDigest: expectedDigest,
						restoredHeadEntryId: restoredHead,
						reservedAtMs: nowMs,
					},
				};
			};

			if (request.journal) {
				const journal = request.journal;
				const precheck = yield* journal.connection.readQueryOnly((tx) => {
					const fenceCheck = buildRecoveryFenceCheck(
						request.writerFence ?? {
							expectedWriterEpoch: journal.writerEpoch,
							expectedPlacementEpoch: journal.placementEpoch(),
							expectedPlacementState: journal.placementState(),
							expectedHostId: request.hostId,
						},
					);
					fenceCheck?.(tx);
					return evaluateReservationState(tx);
				});

				if (precheck.kind === "duplicate") {
					return {
						reserved: false,
						duplicate: true,
						reservation: precheck.reservation,
					};
				}

				// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): route live-journal source reservations through journal.commitBatch so the live writer's expectedPlacementState transitions to 'migrating' without self-fencing subsequent commits.
				const batch = yield* journal.commitBatch(
					[
						{
							_tag: "UpdateMeta",
							placementState: "migrating",
							migrationId: request.migrationId,
							peerHostId: request.peerHostId,
							updatedMs: nowMs,
						},
						{
							_tag: "RecordEvent",
							atMs: nowMs,
							kind: "recover",
							hostId: request.hostId,
							detailJson: canonicalJson({
								reason: "source_reservation",
								sourceReservation: precheck.reservation,
							}),
						},
					],
					() => precheck.reservation,
				);
				if (batch._tag !== "Committed") {
					return yield* Effect.fail(
						new StoreError({
							code: "reservation_refused",
							message: `Source reservation refused: ${batch.reason.message}`,
						}),
					);
				}
				return {
					reserved: true,
					duplicate: false,
					reservation: batch.value,
				};
			}

			const checkFence = buildRecoveryFenceCheck(request.writerFence);
			return yield* request.connection.withDurableCommit(
				(tx) => {
					const decision = evaluateReservationState(tx);
					if (decision.kind === "duplicate") {
						return {
							reserved: false,
							duplicate: true,
							reservation: decision.reservation,
						};
					}

					tx.run(
						`UPDATE thread_meta SET
							placement_state = 'migrating',
							migration_id = ?,
							peer_host_id = ?,
							next_commit_seq = next_commit_seq + 1,
							updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						request.migrationId,
						request.peerHostId,
						nowMs,
					);

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'recover', ?, ?, ?, ?, ?)`,
						nowMs,
						decision.meta.host_id,
						decision.meta.placement_epoch,
						decision.meta.writer_epoch,
						decision.meta.next_commit_seq,
						canonicalJson({
							reason: "source_reservation",
							sourceReservation: decision.reservation,
						}),
					);

					return {
						reserved: true,
						duplicate: false,
						reservation: decision.reservation,
					};
				},
				{ checkFence },
			);
		});

	const recheckSourceReservation: RecoveryServiceContract["recheckSourceReservation"] = (request) =>
		request.connection.readQueryOnly((tx) => {
			const meta = readMetaInTx(tx);
			if (
				meta.host_id !== request.hostId ||
				meta.placement_epoch !== request.placementEpoch ||
				meta.placement_state !== "migrating" ||
				meta.migration_id !== request.migrationId ||
				meta.peer_host_id !== request.peerHostId
			) {
				throw new StoreError({
					code: "reservation_mismatch",
					message: `Source reservation disagrees with current placement (${meta.host_id}/${meta.placement_epoch}/${meta.placement_state}/${String(meta.migration_id)})`,
				});
			}

			const event = tx.get<{ readonly detail_json: string }>(
				`SELECT detail_json FROM thread_events
				 WHERE kind = 'recover' AND host_id = ? AND placement_epoch = ?
				   AND json_extract(detail_json, '$.sourceReservation.migrationId') = ?
				 ORDER BY id DESC LIMIT 1`,
				request.hostId,
				request.placementEpoch,
				request.migrationId,
			);
			if (!event) {
				throw new StoreError({
					code: "reservation_missing",
					message: `Missing durable source reservation event for migration ${request.migrationId}`,
				});
			}
			const parsed = (JSON.parse(event.detail_json) as { sourceReservation?: SourceReservation })
				.sourceReservation;
			if (!parsed) {
				throw new StoreError({
					code: "reservation_malformed",
					message: `Malformed source reservation event for migration ${request.migrationId}`,
				});
			}

			if (
				request.expectedSnapshotDigest !== undefined &&
				parsed.expectedSnapshotDigest !== request.expectedSnapshotDigest
			) {
				throw new StoreError({
					code: "reservation_digest_mismatch",
					message: `Expected snapshot digest ${String(request.expectedSnapshotDigest)}, reservation holds ${String(parsed.expectedSnapshotDigest)}`,
				});
			}
			if (
				request.restoredHeadEntryId !== undefined &&
				parsed.restoredHeadEntryId !== request.restoredHeadEntryId
			) {
				throw new StoreError({
					code: "reservation_restored_head_mismatch",
					message: `Expected restored head ${String(request.restoredHeadEntryId)}, reservation holds ${String(parsed.restoredHeadEntryId)}`,
				});
			}

			return parsed;
		});

	const verifyStagedImport: RecoveryServiceContract["verifyStagedImport"] = (request) =>
		Effect.gen(function* () {
			const dbPath = resolve(request.databasePath);
			const { anchor, fileIdentity, fileCheck } = yield* Effect.try({
				try: () => {
					assertNoImportSidecarsSync(dbPath);
					const pinned = capturePathAnchorSync(dbPath);
					if (!pinned.fileIdentity) {
						throw new StoreError({
							code: "missing_staged_import",
							message: `Staged import database does not exist: ${dbPath}`,
						});
					}
					assertNoImportSidecarsSync(pinned.fileIdentity.canonicalPath);
					const hashed = hashFileSync(pinned.fileIdentity.canonicalPath, request.signal);
					return { anchor: pinned, fileIdentity: pinned.fileIdentity, fileCheck: hashed };
				},
				catch: (error) =>
					error instanceof StoreError
						? error
						: new StoreError({
								code: "staged_import_read_failed",
								message: `Failed reading staged import database ${dbPath}`,
								cause: error,
							}),
			});

			if (
				request.expectedSnapshotDigest !== undefined &&
				fileCheck.sha256 !== request.expectedSnapshotDigest
			) {
				return yield* Effect.fail(
					new StoreError({
						code: "snapshot_digest_mismatch",
						message: `Staged import digest ${fileCheck.sha256} disagrees with expected ${request.expectedSnapshotDigest}`,
					}),
				);
			}

			const quick = yield* reader.quickCheck({
				databasePath: fileIdentity.canonicalPath,
				immutable: true,
				...(request.signal !== undefined ? { signal: request.signal } : {}),
			});
			if (quick.kind !== "ok") {
				return yield* Effect.fail(
					new StoreError({
						code: "staged_import_damaged",
						message: `Staged import failed quick_check (${quick.kind}:${quick.code})`,
					}),
				);
			}

			const schema = yield* reader.inspectSchema({
				databasePath: fileIdentity.canonicalPath,
				immutable: true,
				...(request.signal !== undefined ? { signal: request.signal } : {}),
			});
			if (!schema.ok || !schema.meta) {
				return yield* Effect.fail(
					new StoreError({
						code: "staged_import_incompatible",
						message: schema.ok
							? "Staged import missing thread_meta row"
							: `Staged import schema invalid (${schema.reason}): ${schema.message}`,
					}),
				);
			}

			const meta = schema.meta;
			if (meta.threadId !== request.expectedThreadId) {
				return yield* Effect.fail(
					new StoreError({
						code: "staged_import_thread_mismatch",
						message: `Staged import belongs to ${meta.threadId}, expected ${request.expectedThreadId}`,
					}),
				);
			}
			if (
				request.expectedSourcePlacementEpoch !== undefined &&
				meta.placementEpoch !== request.expectedSourcePlacementEpoch
			) {
				return yield* Effect.fail(
					new StoreError({
						code: "staged_import_epoch_mismatch",
						message: `Staged import epoch ${meta.placementEpoch} disagrees with expected ${request.expectedSourcePlacementEpoch}`,
					}),
				);
			}

			if (
				request.expectedSourceHostId !== undefined ||
				request.expectedRestoredHeadEntryId !== undefined
			) {
				const extra = yield* Effect.try({
					try: () =>
						inspectStagedImportReadOnlySync(fileIdentity.canonicalPath, {
							...(request.expectedRestoredHeadEntryId !== undefined
								? { restoredHeadEntryId: request.expectedRestoredHeadEntryId }
								: {}),
						}),
					catch: (error) =>
						new StoreError({
							code: "staged_import_inspect_failed",
							message: `Failed reading staged import metadata from ${dbPath}`,
							cause: error,
						}),
				});
				if (
					request.expectedSourceHostId !== undefined &&
					extra.meta?.host_id !== request.expectedSourceHostId
				) {
					return yield* Effect.fail(
						new StoreError({
							code: "staged_import_host_mismatch",
							message: `Staged import host ${String(extra.meta?.host_id)} disagrees with expected ${request.expectedSourceHostId}`,
						}),
					);
				}
				if (
					request.expectedRestoredHeadEntryId !== undefined &&
					request.expectedRestoredHeadEntryId !== null &&
					!extra.restoredHeadExists
				) {
					return yield* Effect.fail(
						new StoreError({
							code: "staged_import_missing_restored_head",
							message: `Staged import missing expected restored head entry ${request.expectedRestoredHeadEntryId}`,
						}),
					);
				}
			}

			// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): re-verify pinned file identity, sidecar absence, and SHA-256 after inspection so no TOCTOU swap or sidecar smuggling can slip between check and caller use.
			const verifiedAfter = yield* Effect.try({
				try: () => {
					verifyNoDriftSync(anchor);
					assertNoImportSidecarsSync(fileIdentity.canonicalPath);
					const rehash = hashFileSync(fileIdentity.canonicalPath, request.signal);
					if (rehash.sha256 !== fileCheck.sha256 || rehash.bytes !== fileCheck.bytes) {
						throw new StoreError({
							code: "staged_import_drifted",
							message: `Staged import file changed during verification: ${dbPath}`,
						});
					}
					return rehash;
				},
				catch: (error) =>
					error instanceof StoreError
						? error
						: new StoreError({
								code: "staged_import_drifted",
								message: `Staged import path drifted during verification: ${dbPath}`,
								cause: error,
							}),
			});

			return {
				databasePath: fileIdentity.canonicalPath,
				sha256: verifiedAfter.sha256,
				bytes: verifiedAfter.bytes,
				threadId: meta.threadId,
				placementEpoch: meta.placementEpoch,
				writerEpoch: meta.writerEpoch,
				placementState: meta.placementState,
				cleanClose: meta.cleanClose,
				activeConversationId: meta.activeConversationId,
				fileIdentity,
			};
		});

	const activateImportedThread: RecoveryServiceContract["activateImportedThread"] = (request) =>
		Effect.scoped(
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				if (request.runner.hostId === request.sourceHostId) {
					return yield* Effect.fail(
						new StoreError({
							code: "invalid_activation_host",
							message: "Destination hostId must differ from sourceHostId for move activation",
						}),
					);
				}
				if (
					typeof request.expectedSnapshotDigest !== "string" ||
					!SHA256_RE.test(request.expectedSnapshotDigest)
				) {
					return yield* Effect.fail(
						new StoreError({
							code: "missing_snapshot_digest",
							message: "Activation requires a valid SHA-256 expectedSnapshotDigest",
						}),
					);
				}

				const canonicalDir = yield* Effect.try({
					try: () => assertPrivateDirectorySync(request.directory).canonicalPath,
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_directory",
									message: `Invalid activation directory ${request.directory}`,
									cause: error,
								}),
				});

				const expectedThreadId = request.expectedThreadId ?? basename(canonicalDir);
				yield* Effect.try({
					try: () => assertSafeThreadId(expectedThreadId, "expectedThreadId"),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_thread_id",
									message: `Invalid expectedThreadId: ${expectedThreadId}`,
									cause: error,
								}),
				});

				yield* acquireThreadLock(canonicalDir, request.runner);
				const dbPath = join(canonicalDir, "thread.sqlite");
				const activationFingerprint = computeActivationFingerprint(request);

				const preflightState = yield* Effect.try({
					try: () => {
						const dbStat = lstatSync(dbPath, { bigint: true, throwIfNoEntry: false });
						if (!dbStat?.isFile() || dbStat.isSymbolicLink()) {
							throw new StoreError({
								code: "missing_database",
								message: `Staged import database does not exist as a regular file: ${dbPath}`,
							});
						}
						const intentPath = join(canonicalDir, ACTIVATION_INTENT_FILENAME);
						const existingIntent = readActivationIntentSync(canonicalDir);
						const hasSidecars = hasActiveJournalSidecarsSync(dbPath);
						if (existingIntent !== null) {
							const matches = activationIntentMatchesRequest(
								existingIntent,
								expectedThreadId,
								activationFingerprint,
								request,
								{ dev: dbStat.dev, ino: dbStat.ino },
							);
							if (matches) {
								// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): when a matching local activation-intent.json exists, allow both WAL (-wal/-shm) and hot rollback journal (-journal from SIGKILL during journal_mode=WAL) recovery.
								return { mode: "resume_local_intent" as const, dbStat };
							}
							if (hasSidecars) {
								if (
									existingIntent.dbDev !== String(dbStat.dev) ||
									existingIntent.dbIno !== String(dbStat.ino) ||
									existingIntent.expectedSnapshotDigest !== request.expectedSnapshotDigest
								) {
									throw new StoreError({
										code: "smuggled_sidecar",
										message: `Refusing activation with unverified SQLite sidecars and mismatched local activation intent at ${dbPath}`,
									});
								}
								throw new StoreError({
									code: "activation_conflict",
									message: `Conflicting activation parameters against local activation intent at ${canonicalDir}`,
								});
							}
							return { mode: "fresh_with_stale_intent" as const, dbStat, intentPath };
						}

						if (hasSidecars) {
							// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): when no local activation-intent.json exists and SQLite sidecars are present, inspect ONLY the base thread.sqlite file with immutable=1 (ignoring sidecars completely); allow replay ONLY if the base file itself already holds this exact committed activation, otherwise reject immediately as smuggled_sidecar.
							let baseAlreadyActivated = false;
							let baseConflict = false;
							try {
								const baseRo = inspectStagedImportReadOnlySync(dbPath, {
									checkPriorActivation: {
										hostId: request.runner.hostId,
										placementEpoch: request.targetPlacementEpoch,
									},
								});
								if (
									baseRo.meta &&
									baseRo.meta.thread_id === expectedThreadId &&
									baseRo.meta.host_id === request.runner.hostId &&
									baseRo.meta.placement_epoch === request.targetPlacementEpoch &&
									baseRo.meta.placement_state === "active"
								) {
									if (
										baseRo.priorActivation?.intent === request.activationIntent &&
										baseRo.priorActivation?.fingerprint === activationFingerprint
									) {
										baseAlreadyActivated = true;
									} else {
										baseConflict = true;
									}
								}
							} catch {
								baseAlreadyActivated = false;
							}
							if (baseConflict) {
								throw new StoreError({
									code: "activation_conflict",
									message: `Conflicting activation parameters at destination epoch ${request.targetPlacementEpoch}`,
								});
							}
							if (baseAlreadyActivated) {
								return { mode: "replay_live_activated" as const, dbStat };
							}
							throw new StoreError({
								code: "smuggled_sidecar",
								message: `Refusing staged import activation because SQLite sidecars exist without a matching local ${ACTIVATION_INTENT_FILENAME}: ${dbPath}`,
							});
						}
						return { mode: "fresh_no_sidecars" as const, dbStat };
					},
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "activation_preflight_failed",
									message: `Failed activation preflight at ${dbPath}`,
									cause: error,
								}),
				});

				if (
					preflightState.mode === "fresh_no_sidecars" ||
					preflightState.mode === "fresh_with_stale_intent"
				) {
					const preCheck = yield* reader.inspectSchema({
						databasePath: dbPath,
						immutable: true,
						...(request.signal !== undefined ? { signal: request.signal } : {}),
					});
					const alreadyActivated =
						preCheck.ok &&
						preCheck.meta?.threadId === expectedThreadId &&
						preCheck.meta.placementState === "active" &&
						preCheck.meta.placementEpoch === request.targetPlacementEpoch;

					if (!alreadyActivated) {
						if (preflightState.mode === "fresh_with_stale_intent") {
							yield* Effect.try({
								try: () => {
									rmSync(preflightState.intentPath, { force: true });
									syncDirectorySync(canonicalDir);
								},
								catch: (error) =>
									new StoreError({
										code: "activation_preflight_failed",
										message: `Failed discarding stale ${ACTIVATION_INTENT_FILENAME} in ${canonicalDir}`,
										cause: error,
									}),
							});
						}

						const verified = yield* verifyStagedImport({
							databasePath: dbPath,
							expectedThreadId,
							expectedSourceHostId: request.sourceHostId,
							expectedSourcePlacementEpoch: request.targetPlacementEpoch - 1,
							expectedSnapshotDigest: request.expectedSnapshotDigest,
							...(request.restoredHeadEntryId !== undefined
								? { expectedRestoredHeadEntryId: request.restoredHeadEntryId }
								: {}),
							...(request.signal !== undefined ? { signal: request.signal } : {}),
						});

						// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): run all placement, migrationId, peerHostId, and restoredHeadEntryId compatibility checks READ-ONLY before writing activation-intent.json or opening thread.sqlite writable so rejected attempts never convert the staged snapshot to WAL mode.
						yield* Effect.try({
							try: () => {
								const ro = inspectStagedImportReadOnlySync(verified.fileIdentity.canonicalPath, {
									...(request.restoredHeadEntryId !== undefined
										? { restoredHeadEntryId: request.restoredHeadEntryId }
										: {}),
								});
								const roMeta = ro.meta;
								if (!roMeta || roMeta.thread_id !== expectedThreadId) {
									throw new StoreError({
										code: "staged_import_thread_mismatch",
										message: `Database belongs to ${String(roMeta?.thread_id)}, expected ${expectedThreadId}`,
									});
								}
								if (
									roMeta.placement_state !== "migrating" ||
									roMeta.host_id !== request.sourceHostId ||
									roMeta.placement_epoch !== request.targetPlacementEpoch - 1 ||
									roMeta.migration_id !== request.migrationId ||
									(roMeta.peer_host_id !== null && roMeta.peer_host_id !== request.runner.hostId)
								) {
									throw new StoreError({
										code: "activation_incompatible",
										message: `Cannot activate placement ${roMeta.host_id}/${roMeta.placement_epoch}/${roMeta.placement_state} (migration ${String(roMeta.migration_id)}) on ${request.runner.hostId}/${request.targetPlacementEpoch}`,
									});
								}
								if (
									request.restoredHeadEntryId !== undefined &&
									request.restoredHeadEntryId !== null &&
									!ro.restoredHeadExists
								) {
									throw new StoreError({
										code: "missing_restored_head",
										message: `Activation restoredHeadEntryId ${request.restoredHeadEntryId} does not exist in thread_entries`,
									});
								}

								assertNoImportSidecarsSync(dbPath);
								const pinnedAnchor = capturePathAnchorSync(dbPath);
								if (
									!pinnedAnchor.fileIdentity ||
									pinnedAnchor.fileIdentity.dev !== verified.fileIdentity.dev ||
									pinnedAnchor.fileIdentity.ino !== verified.fileIdentity.ino
								) {
									throw new StoreError({
										code: "staged_import_drifted",
										message: `Staged import identity changed before activation: ${dbPath}`,
									});
								}
								verifyNoDriftSync(pinnedAnchor);
								const rehash = hashFileSync(dbPath, request.signal);
								if (rehash.sha256 !== verified.sha256) {
									throw new StoreError({
										code: "staged_import_drifted",
										message: `Staged import digest changed before opening for activation: ${dbPath}`,
									});
								}

								const intentRecord: ActivationIntentRecord = {
									schemaVersion: 1,
									threadId: expectedThreadId,
									expectedSnapshotDigest: request.expectedSnapshotDigest,
									activationIntent: request.activationIntent,
									activationFingerprint,
									migrationId: request.migrationId,
									sourceHostId: request.sourceHostId,
									targetHostId: request.runner.hostId,
									targetPlacementEpoch: request.targetPlacementEpoch,
									restoredHeadEntryId: request.restoredHeadEntryId ?? null,
									workspace: request.workspace
										? {
												kind: request.workspace.kind,
												hostPath: request.workspace.hostPath ?? null,
												repoUrl: request.workspace.repoUrl ?? null,
												repoCommit: request.workspace.repoCommit ?? null,
												repoBranch: request.workspace.repoBranch ?? null,
												workspaceRef: request.workspace.workspaceRef ?? null,
											}
										: null,
									dbDev: String(pinnedAnchor.fileIdentity.dev),
									dbIno: String(pinnedAnchor.fileIdentity.ino),
									createdMs: nowMs,
								};
								// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): durably publish local activation-intent.json BEFORE the first writable open of thread.sqlite so SIGKILL retries can distinguish our own WAL from smuggled sidecars.
								atomicPublishSync(
									join(canonicalDir, ACTIVATION_INTENT_FILENAME),
									`${canonicalJson(intentRecord)}\n`,
									canonicalDir,
								);
							},
							catch: (error) =>
								error instanceof StoreError
									? error
									: new StoreError({
											code: "activation_preflight_failed",
											message: `Failed read-only activation preflight at ${dbPath}`,
											cause: error,
										}),
						});
					} else {
						yield* Effect.try({
							try: () => {
								const ro = inspectStagedImportReadOnlySync(dbPath, {
									checkPriorActivation: {
										hostId: request.runner.hostId,
										placementEpoch: request.targetPlacementEpoch,
									},
								});
								if (
									ro.priorActivation?.intent !== request.activationIntent ||
									ro.priorActivation?.fingerprint !== activationFingerprint
								) {
									throw new StoreError({
										code: "activation_conflict",
										message: `Conflicting activation parameters at destination epoch ${request.targetPlacementEpoch}`,
									});
								}
							},
							catch: (error) =>
								error instanceof StoreError
									? error
									: new StoreError({
											code: "activation_preflight_failed",
											message: `Failed verifying prior activation at ${dbPath}`,
											cause: error,
										}),
						});
					}
				}

				const conn = yield* openSqliteDatabase(dbPath, request.profile ?? "safe", {
					create: false,
				});

				const outcome = yield* conn.withDurableCommit((tx) => {
					const meta = readMetaInTx(tx);
					if (meta.thread_id !== expectedThreadId) {
						throw new StoreError({
							code: "staged_import_thread_mismatch",
							message: `Database belongs to ${meta.thread_id}, expected ${expectedThreadId}`,
						});
					}

					const repeated =
						meta.placement_state === "active" &&
						meta.host_id === request.runner.hostId &&
						meta.placement_epoch === request.targetPlacementEpoch;

					if (repeated) {
						const prior = tx.get<{
							readonly intent: string | null;
							readonly fingerprint: string | null;
						}>(
							`SELECT
								json_extract(detail_json, '$.activationIntent') AS intent,
								json_extract(detail_json, '$.activationFingerprint') AS fingerprint
							 FROM thread_events
							 WHERE kind = 'activate' AND host_id = ? AND placement_epoch = ?
							 ORDER BY id DESC LIMIT 1`,
							request.runner.hostId,
							request.targetPlacementEpoch,
						);
						if (
							prior?.intent !== request.activationIntent ||
							prior?.fingerprint !== activationFingerprint
						) {
							throw new StoreError({
								code: "activation_conflict",
								message: `Conflicting activation parameters at destination epoch ${request.targetPlacementEpoch}`,
							});
						}
						return {
							threadId: meta.thread_id,
							activated: false,
							duplicate: true,
							placementEpoch: meta.placement_epoch,
							writerEpoch: meta.writer_epoch,
							summary: metaToSummary(meta, nowMs),
						};
					}

					if (
						meta.placement_state !== "migrating" ||
						meta.host_id !== request.sourceHostId ||
						meta.placement_epoch !== request.targetPlacementEpoch - 1 ||
						meta.migration_id !== request.migrationId ||
						(meta.peer_host_id !== null && meta.peer_host_id !== request.runner.hostId)
					) {
						throw new StoreError({
							code: "activation_incompatible",
							message: `Cannot activate placement ${meta.host_id}/${meta.placement_epoch}/${meta.placement_state} (migration ${String(meta.migration_id)}) on ${request.runner.hostId}/${request.targetPlacementEpoch}`,
						});
					}

					if (request.restoredHeadEntryId !== undefined && request.restoredHeadEntryId !== null) {
						const entryRow = tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_entries WHERE id = ?",
							request.restoredHeadEntryId,
						);
						if (!entryRow) {
							throw new StoreError({
								code: "missing_restored_head",
								message: `Activation restoredHeadEntryId ${request.restoredHeadEntryId} does not exist in thread_entries`,
							});
						}
					}

					const nextWriterEpoch = meta.writer_epoch + 1;
					const nextOpenCount = meta.open_count + 1;
					const arriveSeq = meta.next_commit_seq;
					const activateSeq = arriveSeq + 1;

					// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): preserve clean_close from the imported snapshot so an uncleanly closed import is never falsely stamped clean during activation.
					tx.run(
						`UPDATE thread_meta SET
							host_id = ?,
							inference_profile_id = COALESCE(?, inference_profile_id),
							placement_epoch = ?,
							placement_state = 'active',
							migration_id = NULL,
							peer_host_id = NULL,
							writer_epoch = ?,
							open_count = ?,
							clean_close = ?,
							next_commit_seq = ?,
							updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						request.runner.hostId,
						request.inferenceProfileId ?? null,
						request.targetPlacementEpoch,
						nextWriterEpoch,
						nextOpenCount,
						meta.clean_close,
						activateSeq + 1,
						nowMs,
					);

					if (request.workspace) {
						tx.run(
							`INSERT INTO thread_workspaces(
								conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref, updated_ms
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(conversation_id) DO UPDATE SET
								kind = excluded.kind,
								host_path = excluded.host_path,
								repo_url = excluded.repo_url,
								repo_commit = excluded.repo_commit,
								repo_branch = excluded.repo_branch,
								workspace_ref = excluded.workspace_ref,
								updated_ms = excluded.updated_ms`,
							meta.active_conversation_id,
							request.workspace.kind,
							request.workspace.hostPath ?? null,
							request.workspace.repoUrl ?? null,
							request.workspace.repoCommit ?? null,
							request.workspace.repoBranch ?? null,
							request.workspace.workspaceRef ?? null,
							nowMs,
						);
					}

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'arrive', ?, ?, ?, ?, ?)`,
						nowMs,
						request.runner.hostId,
						request.targetPlacementEpoch,
						nextWriterEpoch,
						arriveSeq,
						canonicalJson({
							sourceHostId: request.sourceHostId,
							migrationId: request.migrationId,
							snapshotDigest: request.expectedSnapshotDigest,
						}),
					);

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'activate', ?, ?, ?, ?, ?)`,
						nowMs,
						request.runner.hostId,
						request.targetPlacementEpoch,
						nextWriterEpoch,
						activateSeq,
						canonicalJson({
							sourceHostId: request.sourceHostId,
							migrationId: request.migrationId,
							activationIntent: request.activationIntent,
							activationFingerprint,
							snapshotDigest: request.expectedSnapshotDigest,
							...(request.restoredHeadEntryId !== undefined && request.restoredHeadEntryId !== null
								? { restoredHeadEntryId: request.restoredHeadEntryId }
								: {}),
						}),
					);

					if (request.restoredHeadEntryId !== undefined && request.restoredHeadEntryId !== null) {
						tx.run(
							`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
							 VALUES (?, 'restore', ?, ?, ?, ?, ?)`,
							nowMs,
							request.runner.hostId,
							request.targetPlacementEpoch,
							nextWriterEpoch,
							activateSeq,
							canonicalJson({
								at: nowMs,
								headEntryId: request.restoredHeadEntryId,
								migrationId: request.migrationId,
							}),
						);
					}

					const updated = readMetaInTx(tx);
					return {
						threadId: updated.thread_id,
						activated: true,
						duplicate: false,
						placementEpoch: updated.placement_epoch,
						writerEpoch: updated.writer_epoch,
						summary: metaToSummary(updated, nowMs),
					};
				});

				yield* conn.checkpoint("TRUNCATE").pipe(Effect.ignore);
				yield* conn.close;
				yield* Effect.try({
					try: () => {
						// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): retire local activation-intent.json durably after activation commits and checkpoints into the base file so return moves and re-staged snapshots never collide with prior intents.
						const intentPath = join(canonicalDir, ACTIVATION_INTENT_FILENAME);
						if (lstatSync(intentPath, { throwIfNoEntry: false }) !== undefined) {
							rmSync(intentPath, { force: true });
							syncDirectorySync(canonicalDir);
						}
						publishThreadMirrorSync(canonicalDir, outcome.summary);
					},
					catch: (error) =>
						new StoreError({
							code: "mirror_publish_failed",
							message: `Failed finalizing activation mirror/intent cleanup in ${canonicalDir}`,
							cause: error,
						}),
				});
				return outcome;
			}),
		);

	const releaseOwnedPlacement: RecoveryServiceContract["releaseOwnedPlacement"] = (request) =>
		Effect.gen(function* () {
			if (!SHA256_RE.test(request.expectedSnapshotDigest)) {
				return yield* Effect.fail(
					new StoreError({
						code: "invalid_snapshot_digest",
						message: `Invalid expectedSnapshotDigest: ${request.expectedSnapshotDigest}`,
					}),
				);
			}
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();

			const evaluateRelease = (
				tx: SqliteReadSyncTx,
			):
				| {
						readonly kind: "duplicate";
						readonly result: ReleaseOwnedPlacementResult;
				  }
				| {
						readonly kind: "release";
						readonly meta: ThreadMetaRow;
						readonly peerHostId: string | null;
				  } => {
				const meta = readMetaInTx(tx);
				if (
					meta.placement_state === "released" &&
					meta.host_id === request.hostId &&
					meta.placement_epoch === request.placementEpoch &&
					meta.migration_id === request.migrationId
				) {
					const prior = tx.get<{
						readonly digest: string | null;
						readonly peerHostId: string | null;
					}>(
						`SELECT
							json_extract(detail_json, '$.expectedSnapshotDigest') AS digest,
							json_extract(detail_json, '$.peerHostId') AS peerHostId
						 FROM thread_events
						 WHERE kind = 'released' AND host_id = ? AND placement_epoch = ?
						 ORDER BY id DESC LIMIT 1`,
						request.hostId,
						request.placementEpoch,
					);
					if (
						prior?.digest === request.expectedSnapshotDigest &&
						(request.peerHostId === undefined ||
							request.peerHostId === null ||
							prior.peerHostId === request.peerHostId)
					) {
						return {
							kind: "duplicate",
							result: {
								released: false,
								duplicate: true,
								placementEpoch: meta.placement_epoch,
								migrationId: request.migrationId,
								expectedSnapshotDigest: request.expectedSnapshotDigest,
							},
						};
					}
					throw new StoreError({
						code: "release_conflict",
						message: `Placement already released with different digest ${String(prior?.digest)} or peer ${String(prior?.peerHostId)}`,
					});
				}

				if (
					meta.host_id !== request.hostId ||
					meta.placement_epoch !== request.placementEpoch ||
					(meta.placement_state !== "migrating" && meta.placement_state !== "quiescing") ||
					meta.migration_id !== request.migrationId
				) {
					throw new StoreError({
						code: "release_incompatible",
						message: `Cannot release placement ${meta.host_id}/${meta.placement_epoch}/${meta.placement_state} for migration ${request.migrationId}`,
					});
				}

				if (
					request.peerHostId !== undefined &&
					request.peerHostId !== null &&
					meta.peer_host_id !== null &&
					meta.peer_host_id !== request.peerHostId
				) {
					throw new StoreError({
						code: "release_peer_mismatch",
						message: `Release peerHostId "${request.peerHostId}" disagrees with reserved peer "${meta.peer_host_id}"`,
					});
				}

				const reservationEvent = tx.get<{ readonly detail_json: string }>(
					`SELECT detail_json FROM thread_events
					 WHERE kind = 'recover' AND host_id = ? AND placement_epoch = ?
					   AND json_extract(detail_json, '$.sourceReservation.migrationId') = ?
					 ORDER BY id DESC LIMIT 1`,
					request.hostId,
					request.placementEpoch,
					request.migrationId,
				);
				const reserved = reservationEvent
					? (
							JSON.parse(reservationEvent.detail_json) as {
								sourceReservation?: SourceReservation;
							}
						).sourceReservation
					: undefined;

				if (reserved) {
					if (
						reserved.expectedSnapshotDigest !== null &&
						reserved.expectedSnapshotDigest !== request.expectedSnapshotDigest
					) {
						throw new StoreError({
							code: "release_digest_mismatch",
							message: `Release snapshot digest ${request.expectedSnapshotDigest} disagrees with reserved digest ${reserved.expectedSnapshotDigest}`,
						});
					}
					if (
						request.peerHostId !== undefined &&
						request.peerHostId !== null &&
						reserved.peerHostId !== request.peerHostId
					) {
						throw new StoreError({
							code: "release_peer_mismatch",
							message: `Release peerHostId "${request.peerHostId}" disagrees with reserved peer "${reserved.peerHostId}"`,
						});
					}
					if (reserved.restoredHeadEntryId !== null) {
						const headRow = tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_entries WHERE id = ?",
							reserved.restoredHeadEntryId,
						);
						if (!headRow) {
							throw new StoreError({
								code: "missing_restored_head",
								message: `Reserved restoredHeadEntryId ${reserved.restoredHeadEntryId} is missing from thread_entries`,
							});
						}
					}
				}

				return {
					kind: "release",
					meta,
					peerHostId: request.peerHostId ?? reserved?.peerHostId ?? meta.peer_host_id,
				};
			};

			if (request.journal) {
				const journal = request.journal;
				const precheck = yield* journal.connection.readQueryOnly((tx) => {
					const fenceCheck = buildRecoveryFenceCheck(
						request.writerFence ?? {
							expectedWriterEpoch: journal.writerEpoch,
							expectedPlacementEpoch: journal.placementEpoch(),
							expectedPlacementState: journal.placementState(),
							expectedHostId: request.hostId,
						},
						true,
					);
					fenceCheck?.(tx);
					return evaluateRelease(tx);
				});

				if (precheck.kind === "duplicate") {
					return precheck.result;
				}

				// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): record the 'released' event before transitioning UpdateMeta.placementState='released' in the same journal batch so journal.commitBatch accepts both ops and transitions expectedPlacementState to 'released'.
				const batch = yield* journal.commitBatch(
					[
						{
							_tag: "RecordEvent",
							atMs: nowMs,
							kind: "released",
							hostId: request.hostId,
							detailJson: canonicalJson({
								migrationId: request.migrationId,
								peerHostId: precheck.peerHostId,
								expectedSnapshotDigest: request.expectedSnapshotDigest,
							}),
						},
						{
							_tag: "UpdateMeta",
							placementState: "released",
							updatedMs: nowMs,
						},
					],
					() => ({
						released: true,
						duplicate: false,
						placementEpoch: precheck.meta.placement_epoch,
						migrationId: request.migrationId,
						expectedSnapshotDigest: request.expectedSnapshotDigest,
					}),
				);
				if (batch._tag !== "Committed") {
					return yield* Effect.fail(
						new StoreError({
							code: "release_refused",
							message: `Placement release refused: ${batch.reason.message}`,
						}),
					);
				}
				return batch.value;
			}

			const checkFence = buildRecoveryFenceCheck(request.writerFence, true);
			return yield* request.connection.withDurableCommit(
				(tx) => {
					const decision = evaluateRelease(tx);
					if (decision.kind === "duplicate") {
						return decision.result;
					}

					tx.run(
						`UPDATE thread_meta SET
							placement_state = 'released',
							next_commit_seq = next_commit_seq + 1,
							updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						nowMs,
					);

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'released', ?, ?, ?, ?, ?)`,
						nowMs,
						decision.meta.host_id,
						decision.meta.placement_epoch,
						decision.meta.writer_epoch,
						decision.meta.next_commit_seq,
						canonicalJson({
							migrationId: request.migrationId,
							peerHostId: decision.peerHostId,
							expectedSnapshotDigest: request.expectedSnapshotDigest,
						}),
					);

					return {
						released: true,
						duplicate: false,
						placementEpoch: decision.meta.placement_epoch,
						migrationId: request.migrationId,
						expectedSnapshotDigest: request.expectedSnapshotDigest,
					};
				},
				{ checkFence },
			);
		});

	const recordRecoveryEvent: RecoveryServiceContract["recordRecoveryEvent"] = (
		connection,
		kind,
		detail,
		callOptions,
	) =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();

			if (callOptions?.journal) {
				const batch = yield* callOptions.journal.commitBatch(
					[
						{
							_tag: "RecordEvent",
							atMs: nowMs,
							kind,
							detailJson: canonicalJson(detail),
						},
					],
					({ batchSeq, outcomes }) => {
						const first = outcomes[0];
						const eventId = first && first._tag === "RecordEvent" ? first.eventId : 0;
						return { eventId, commitSeq: batchSeq };
					},
				);
				if (batch._tag !== "Committed") {
					return yield* Effect.fail(
						new StoreError({
							code: "recovery_event_refused",
							message: `Recording recovery event "${kind}" refused: ${batch.reason.message}`,
						}),
					);
				}
				return batch.value;
			}

			const checkFence = buildRecoveryFenceCheck(callOptions?.writerFence);
			return yield* connection.withDurableCommit(
				(tx) => {
					const meta = readMetaInTx(tx);
					const commitSeq = meta.next_commit_seq;
					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, ?, ?, ?, ?, ?, ?)`,
						nowMs,
						kind,
						meta.host_id,
						meta.placement_epoch,
						meta.writer_epoch,
						commitSeq,
						canonicalJson(detail),
					);
					tx.run(
						"UPDATE thread_meta SET next_commit_seq = ?, updated_ms = max(updated_ms, ?) WHERE singleton = 1",
						commitSeq + 1,
						nowMs,
					);
					const row = tx.get<{ readonly id: number }>(
						"SELECT id FROM thread_events ORDER BY id DESC LIMIT 1",
					);
					return {
						eventId: row?.id ?? 0,
						commitSeq,
					};
				},
				{ checkFence },
			);
		});

	const quarantineDamagedThread: RecoveryServiceContract["quarantineDamagedThread"] = (
		threadDirectory,
		quarantineRoot,
		opts,
	) =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();

			return yield* Effect.try({
				try: () => {
					const srcId = assertPrivateDirectorySync(threadDirectory);
					const threadId = opts.threadId ?? basename(srcId.canonicalPath);
					assertSafeThreadId(threadId, "threadId");

					const primaryDbPath = join(srcId.canonicalPath, "thread.sqlite");
					if (isDatabaseOpenInProcess(primaryDbPath)) {
						throw new StoreError({
							code: "database_open_in_process",
							message: `Refusing to quarantine ${primaryDbPath} while still open in this process`,
						});
					}

					const lockPath = join(srcId.canonicalPath, "thread.lock");
					const lockHandle = tryAcquireFileLockSync(lockPath, "exclusive");
					if (!lockHandle) {
						throw new LockHeldError({
							lockPath,
							message: `Refusing to quarantine ${srcId.canonicalPath} while thread.lock is held`,
						});
					}

					try {
						if (isDatabaseOpenInProcess(primaryDbPath)) {
							throw new StoreError({
								code: "database_open_in_process",
								message: `Refusing to quarantine ${primaryDbPath} while still open in this process`,
							});
						}

						const expectedUid = process.getuid?.();
						const preflightNames: string[] = [];
						for (const suffix of QUARANTINE_COMPANIONS) {
							const name = `thread.sqlite${suffix}`;
							const srcFile = join(srcId.canonicalPath, name);
							const stat = lstatSync(srcFile, { throwIfNoEntry: false });
							if (!stat) {
								if (suffix === "") {
									throw new StoreError({
										code: "missing_damaged_database",
										message: `Cannot quarantine missing database at ${srcFile}`,
									});
								}
								continue;
							}
							if (stat.isSymbolicLink() || !stat.isFile()) {
								throw new StoreError({
									code: "invalid_quarantine_file",
									message: `Refusing to quarantine non-regular file ${srcFile}`,
								});
							}
							if (stat.nlink !== 1) {
								throw new StoreError({
									code: "invalid_quarantine_file",
									message: `Refusing to quarantine hard-linked file (nlink=${stat.nlink}) ${srcFile}`,
								});
							}
							if (expectedUid !== undefined && stat.uid !== expectedUid) {
								throw new StoreError({
									code: "invalid_quarantine_file",
									message: `Refusing to quarantine file owned by uid ${stat.uid}: ${srcFile}`,
								});
							}
							if ((stat.mode & 0o022) !== 0) {
								throw new StoreError({
									code: "invalid_quarantine_file",
									message: `Refusing to quarantine group/world-writable file ${srcFile}`,
								});
							}
							preflightNames.push(name);
						}

						const rootId = ensurePrivateDirectorySync(quarantineRoot, { recursive: true });
						const qDirName = `${threadId}-${nowMs}-${hexEncode(randomBytes(6))}`;
						const qDirId = ensurePrivateDirectorySync(join(rootId.canonicalPath, qDirName), {
							stopAt: rootId.canonicalPath,
						});
						const evidencePath = join(qDirId.canonicalPath, QUARANTINE_EVIDENCE_FILENAME);

						atomicPublishSync(
							evidencePath,
							`${JSON.stringify({
								schemaVersion: 1,
								status: "in_progress",
								threadId,
								sourceDirectory: srcId.canonicalPath,
								quarantineDirectory: qDirId.canonicalPath,
								quarantinedAtMs: nowMs,
								reason: opts.reason,
								plannedFiles: preflightNames,
								files: [],
							})}\n`,
							qDirId.canonicalPath,
						);

						const movedPairs: Array<{
							readonly src: string;
							readonly dst: string;
							readonly name: string;
						}> = [];
						try {
							// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): move damaged thread.sqlite and all -wal/-shm/-journal companions atomically into quarantine without ever opening the quarantined original writable, rolling back already-moved companions on partial failure.
							for (const name of preflightNames) {
								const srcFile = join(srcId.canonicalPath, name);
								const dstFile = join(qDirId.canonicalPath, name);
								renameSync(srcFile, dstFile);
								movedPairs.push({ src: srcFile, dst: dstFile, name });
							}
						} catch (moveError) {
							for (let i = movedPairs.length - 1; i >= 0; i--) {
								const pair = movedPairs[i];
								if (!pair) continue;
								try {
									renameSync(pair.dst, pair.src);
								} catch {
									// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): best-effort rollback of already-moved companions; preserve original move error.
								}
							}
							rmSync(qDirId.canonicalPath, { recursive: true, force: true });
							throw moveError;
						}

						const movedFiles: QuarantinedFileRecord[] = [];
						for (const pair of movedPairs) {
							const { sha256, bytes } = hashFileSync(pair.dst);
							chmodSync(pair.dst, 0o400);
							movedFiles.push({ name: pair.name, bytes, sha256, mode: 0o400 });
						}

						syncDirectorySync(srcId.canonicalPath);
						syncDirectorySync(qDirId.canonicalPath);

						atomicPublishSync(
							evidencePath,
							`${JSON.stringify({
								schemaVersion: 1,
								status: "quarantined",
								threadId,
								sourceDirectory: srcId.canonicalPath,
								quarantineDirectory: qDirId.canonicalPath,
								quarantinedAtMs: nowMs,
								reason: opts.reason,
								plannedFiles: preflightNames,
								files: movedFiles,
							})}\n`,
							qDirId.canonicalPath,
						);

						return {
							threadId,
							sourceDirectory: srcId.canonicalPath,
							quarantineDirectory: qDirId.canonicalPath,
							evidencePath,
							quarantinedAtMs: nowMs,
							reason: opts.reason,
							files: movedFiles,
						};
					} finally {
						lockHandle.release();
					}
				},
				catch: (error) =>
					error instanceof StoreError || error instanceof LockHeldError
						? error
						: new StoreError({
								code: "quarantine_failed",
								message: `Failed quarantining damaged thread at ${threadDirectory}`,
								cause: error,
							}),
			});
		});

	const salvageQuarantinedThread: RecoveryServiceContract["salvageQuarantinedThread"] = (
		quarantineDirectory,
		outputParent,
		opts,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				if (opts.signal?.aborted) {
					return yield* Effect.fail(
						new StoreError({
							code: "aborted",
							message: "Salvage operation aborted before start",
							cause: opts.signal.reason,
						}),
					);
				}

				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				const timeoutMs = opts.timeoutMs ?? DEFAULT_SALVAGE_TIMEOUT_MS;

				const prep = yield* Effect.try({
					try: () => {
						const qId = assertPrivateDirectorySync(quarantineDirectory);
						const resolvedOutputParent = resolve(outputParent);
						const relFromQuarantine = relative(qId.canonicalPath, resolvedOutputParent);
						if (
							relFromQuarantine === "" ||
							(!relFromQuarantine.startsWith("..") && !relFromQuarantine.startsWith("/"))
						) {
							throw new StoreError({
								code: "invalid_salvage_destination",
								message: "Salvage output directory must be outside quarantine directory",
							});
						}
						const outId = ensurePrivateDirectorySync(resolvedOutputParent, { recursive: true });
						const relCanonical = relative(qId.canonicalPath, outId.canonicalPath);
						if (
							relCanonical === "" ||
							(!relCanonical.startsWith("..") && !relCanonical.startsWith("/"))
						) {
							throw new StoreError({
								code: "invalid_salvage_destination",
								message: "Salvage output directory must be separate from quarantine directory",
							});
						}

						let evidence: {
							readonly status?: string;
							readonly threadId?: string;
							readonly quarantinedAtMs?: number;
							readonly reason?: string;
							readonly plannedFiles?: readonly string[];
							readonly files?: readonly QuarantinedFileRecord[];
						};
						const evidencePath = join(qId.canonicalPath, QUARANTINE_EVIDENCE_FILENAME);
						const evidenceStat = lstatSync(evidencePath, { throwIfNoEntry: false });
						if (!evidenceStat?.isFile() || evidenceStat.isSymbolicLink()) {
							throw new StoreError({
								code: "missing_quarantine_evidence",
								message: `Quarantine directory ${qId.canonicalPath} is missing required ${QUARANTINE_EVIDENCE_FILENAME}`,
							});
						}
						const evidenceFd = openSync(evidencePath, constants.O_RDONLY | constants.O_NOFOLLOW);
						try {
							const st = fstatSync(evidenceFd);
							const buf = Buffer.alloc(st.size);
							if (st.size > 0) {
								readSync(evidenceFd, buf, 0, st.size, 0);
							}
							evidence = JSON.parse(buf.toString("utf8")) as typeof evidence;
						} catch (error) {
							throw new StoreError({
								code: "invalid_quarantine_evidence",
								message: `Quarantine evidence JSON is corrupt at ${evidencePath}`,
								cause: error,
							});
						} finally {
							closeSync(evidenceFd);
						}

						if (evidence.status !== "quarantined") {
							throw new StoreError({
								code: "incomplete_quarantine",
								message: `Refusing to salvage quarantine in status "${String(evidence.status)}" at ${qId.canonicalPath}`,
							});
						}
						if (!Array.isArray(evidence.files) || evidence.files.length === 0) {
							throw new StoreError({
								code: "invalid_quarantine_evidence",
								message: `Quarantine evidence at ${evidencePath} lists no quarantined files`,
							});
						}

						const expectedByName = new Map<string, QuarantinedFileRecord>();
						for (const rec of evidence.files) {
							expectedByName.set(rec.name, rec);
						}
						if (Array.isArray(evidence.plannedFiles)) {
							for (const plannedName of evidence.plannedFiles) {
								if (!expectedByName.has(plannedName)) {
									throw new StoreError({
										code: "quarantine_evidence_mismatch",
										message: `Planned quarantine file "${plannedName}" is missing from finalized evidence`,
									});
								}
							}
						}
						for (const expectedName of expectedByName.keys()) {
							const expectedPath = join(qId.canonicalPath, expectedName);
							const st = lstatSync(expectedPath, { throwIfNoEntry: false });
							if (!st?.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
								throw new StoreError({
									code: "quarantine_evidence_mismatch",
									message: `Quarantined file "${expectedName}" listed in evidence is missing or invalid`,
								});
							}
						}

						let totalInputBytes = 0;
						const present: string[] = [];
						for (const suffix of QUARANTINE_COMPANIONS) {
							const name = `thread.sqlite${suffix}`;
							const p = join(qId.canonicalPath, name);
							const st = lstatSync(p, { throwIfNoEntry: false });
							if (!st) {
								if (suffix === "") {
									throw new StoreError({
										code: "missing_quarantined_database",
										message: `Quarantined thread.sqlite missing in ${qId.canonicalPath}`,
									});
								}
								if (expectedByName.has(name)) {
									throw new StoreError({
										code: "quarantine_evidence_mismatch",
										message: `Quarantined companion ${name} listed in evidence is missing`,
									});
								}
								continue;
							}
							if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
								throw new StoreError({
									code: "invalid_quarantine_file",
									message: `Quarantined file ${p} is not an unlinked regular file`,
								});
							}
							const expectedRec = expectedByName.get(name);
							if (!expectedRec) {
								throw new StoreError({
									code: "quarantine_evidence_mismatch",
									message: `Unlisted file "${name}" found in quarantine directory ${qId.canonicalPath}`,
								});
							}
							const actual = hashFileSync(p, opts.signal);
							if (actual.bytes !== expectedRec.bytes || actual.sha256 !== expectedRec.sha256) {
								throw new StoreError({
									code: "quarantine_evidence_mismatch",
									message: `Quarantined file ${name} digest/size disagrees with quarantine-evidence.json`,
								});
							}
							if (suffix !== "-shm") {
								totalInputBytes += st.size;
								present.push(name);
							}
						}

						const outputLimit = Math.min(
							opts.maxOutputBytes ?? MAX_SALVAGE_OUTPUT_BYTES,
							Math.max(8 * 1024 * 1024, totalInputBytes * 16),
						);
						// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): require space for copied inputs plus both recovery.sql dump and rebuilt inspection.sqlite.
						requireFreeSpaceSync(
							outId.canonicalPath,
							BigInt(totalInputBytes) + BigInt(outputLimit) * 2n,
							{ marginBytes: 0n },
						);

						return {
							qCanonical: qId.canonicalPath,
							outCanonical: outId.canonicalPath,
							present,
							outputLimit,
							evidenceRecord: evidence,
						};
					},
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "salvage_setup_failed",
									message: `Failed preparing bounded salvage copy from ${quarantineDirectory}`,
									cause: error,
								}),
				});

				let retainWorkDir = false;
				const workDir = yield* Effect.acquireRelease(
					Effect.try({
						try: () => {
							const work = mkdtempSync(join(prep.outCanonical, "salvage-"));
							chmodSync(work, 0o700);
							for (const name of prep.present) {
								const src = join(prep.qCanonical, name);
								const dst = join(work, name);
								copyFileSync(src, dst, constants.COPYFILE_EXCL);
								chmodSync(dst, 0o600);
							}
							return work;
						},
						catch: (error) =>
							new StoreError({
								code: "salvage_setup_failed",
								message: `Failed copying quarantined files into salvage workspace`,
								cause: error,
							}),
					}),
					(dir) =>
						Effect.sync(() => {
							if (!retainWorkDir) {
								rmSync(dir, { recursive: true, force: true });
							}
						}),
				);

				const workDb = join(workDir, "thread.sqlite");
				const hasSidecars = hasActiveJournalSidecarsSync(workDb);

				const quickBefore = yield* reader.quickCheck({
					databasePath: workDb,
					immutable: !hasSidecars,
					timeoutMs,
					...(opts.signal !== undefined ? { signal: opts.signal } : {}),
				});

				let inspectionDb = workDb;
				let method: "direct_copy" | "sqlite_recover" = "direct_copy";
				let quickAfter: QuickCheckReply = quickBefore;

				if (quickBefore.kind === "ok" && hasSidecars) {
					// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): fold any WAL/journal-committed frames into a clean standalone inspection.sqlite via IsolatedReader snapshot before removing sidecars so WAL entries are never discarded.
					const foldedPath = join(workDir, "inspection.sqlite");
					const folded = yield* reader.snapshot({
						databasePath: workDb,
						durable: true,
						immutable: false,
						prepareStaging: () => Effect.succeed(foldedPath),
						timeoutMs,
						...(opts.signal !== undefined ? { signal: opts.signal } : {}),
					});
					inspectionDb = folded.stagedPath;
				} else if (quickBefore.kind !== "ok") {
					// invariant(01-effect-v4-core-layers-protocol-store §RecoveryLive): always attempt FTS repair on a separate scratch copy so a failed repair never mutates workDb before sqlite3 .recover runs.
					const ftsScratchDir = join(workDir, "fts-repair-scratch");
					let ftsScratchDb: string | undefined;
					try {
						ensurePrivateDirectorySync(ftsScratchDir, { stopAt: workDir });
						for (const name of prep.present) {
							const src = join(workDir, name);
							const dst = join(ftsScratchDir, name);
							copyFileSync(src, dst, constants.COPYFILE_EXCL);
							chmodSync(dst, 0o600);
						}
						ftsScratchDb = join(ftsScratchDir, "thread.sqlite");
					} catch {
						rmSync(ftsScratchDir, { recursive: true, force: true });
						ftsScratchDb = undefined;
					}

					if (ftsScratchDb !== undefined) {
						const repairedFts = tryRepairFtsOnWorkingCopySync(ftsScratchDb);
						if (repairedFts) {
							const postFtsCheck = yield* reader.quickCheck({
								databasePath: ftsScratchDb,
								immutable: !hasActiveJournalSidecarsSync(ftsScratchDb),
								timeoutMs,
								...(opts.signal !== undefined ? { signal: opts.signal } : {}),
							});
							if (postFtsCheck.kind === "ok") {
								quickAfter = postFtsCheck;
								const foldedPath = join(workDir, "inspection.sqlite");
								if (hasActiveJournalSidecarsSync(ftsScratchDb)) {
									const folded = yield* reader.snapshot({
										databasePath: ftsScratchDb,
										durable: true,
										immutable: false,
										prepareStaging: () => Effect.succeed(foldedPath),
										timeoutMs,
										...(opts.signal !== undefined ? { signal: opts.signal } : {}),
									});
									inspectionDb = folded.stagedPath;
								} else {
									copyFileSync(ftsScratchDb, foldedPath, constants.COPYFILE_EXCL);
									chmodSync(foldedPath, 0o600);
									inspectionDb = foldedPath;
								}
							}
						}
						rmSync(ftsScratchDir, { recursive: true, force: true });
					}

					if (quickAfter.kind !== "ok") {
						const sqliteBin = resolveSqliteBinary();
						if (!sqliteBin) {
							return yield* Effect.fail(
								new StoreError({
									code: "sqlite3_unavailable",
									message:
										"Damaged database requires sqlite3 .recover, but sqlite3 binary was not found",
								}),
							);
						}

						const recoverySqlPath = join(workDir, "recovery.sql");
						const recoveredDbPath = join(workDir, "inspection.sqlite");
						const blocks = Math.max(1, Math.ceil(prep.outputLimit / 512));

						yield* Effect.acquireUseRelease(
							Effect.try({
								try: () =>
									openPrivateFileSync(
										recoverySqlPath,
										constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
										workDir,
									),
								catch: (error) =>
									new StoreError({
										code: "salvage_recover_failed",
										message: `SQLite bounded recovery failed: ${error instanceof Error ? error.message : String(error)}`,
										cause: error,
									}),
							}),
							(sqlFd) =>
								runBoundedSubprocess(
									[
										"/bin/sh",
										"-c",
										'ulimit -f "$1" || exit; shift; exec "$@"',
										"hudson-salvage",
										String(blocks),
										sqliteBin,
										"-batch",
										"-bail",
										"-safe",
										"-init",
										"/dev/null",
										workDb,
										".recover",
									],
									{
										cwd: workDir,
										env: { LC_ALL: "C", HOME: workDir, SQLITE_TMPDIR: workDir },
										stdin: "ignore",
										stdout: sqlFd,
										timeoutMs,
										...(opts.signal !== undefined ? { signal: opts.signal } : {}),
										label: "sqlite3 .recover",
									},
								),
							(sqlFd) =>
								Effect.sync(() => {
									closeSync(sqlFd);
								}),
						);

						yield* Effect.acquireUseRelease(
							Effect.try({
								try: () => openPrivateFileSync(recoverySqlPath, constants.O_RDONLY, workDir),
								catch: (error) =>
									new StoreError({
										code: "salvage_recover_failed",
										message: `SQLite bounded recovery failed: ${error instanceof Error ? error.message : String(error)}`,
										cause: error,
									}),
							}),
							(inSqlFd) =>
								runBoundedSubprocess(
									[
										"/bin/sh",
										"-c",
										'ulimit -f "$1" || exit; shift; exec "$@"',
										"hudson-salvage",
										String(blocks),
										sqliteBin,
										"-batch",
										"-bail",
										"-safe",
										"-init",
										"/dev/null",
										recoveredDbPath,
									],
									{
										cwd: workDir,
										env: { LC_ALL: "C", HOME: workDir, SQLITE_TMPDIR: workDir },
										stdin: inSqlFd,
										stdout: "ignore",
										timeoutMs,
										...(opts.signal !== undefined ? { signal: opts.signal } : {}),
										label: "sqlite3 restore",
									},
								),
							(inSqlFd) =>
								Effect.sync(() => {
									closeSync(inSqlFd);
								}),
						);

						tryRepairFtsOnWorkingCopySync(recoveredDbPath);

						inspectionDb = recoveredDbPath;
						method = "sqlite_recover";
						quickAfter = yield* reader.quickCheck({
							databasePath: inspectionDb,
							immutable: !hasActiveJournalSidecarsSync(inspectionDb),
							timeoutMs,
							...(opts.signal !== undefined ? { signal: opts.signal } : {}),
						});
						if (quickAfter.kind !== "ok") {
							return yield* Effect.fail(
								new StoreError({
									code: "salvaged_copy_damaged",
									message: `Salvaged copy failed post-recovery quick_check (${quickAfter.kind}:${quickAfter.code})`,
								}),
							);
						}
					}
				}

				const finalized = yield* Effect.try({
					try: () => {
						const finalInspectionPath = join(workDir, "inspection.sqlite");
						if (inspectionDb !== finalInspectionPath) {
							renameSync(inspectionDb, finalInspectionPath);
						}
						for (const junk of [
							"thread.sqlite",
							"thread.sqlite-wal",
							"thread.sqlite-shm",
							"thread.sqlite-journal",
							"recovery.sql",
						]) {
							rmSync(join(workDir, junk), { force: true });
						}
						chmodSync(finalInspectionPath, 0o400);
						const salvaged = readSalvagedDataReadOnly(finalInspectionPath);
						if (!salvaged.meta || salvaged.meta.thread_id.length === 0) {
							throw new StoreError({
								code: "missing_thread_identity",
								message: `Salvaged database at ${finalInspectionPath} has no recoverable thread_meta identity`,
							});
						}
						const resolvedThreadId = salvaged.meta.thread_id;

						if (opts.expectedThreadId !== undefined && resolvedThreadId !== opts.expectedThreadId) {
							throw new StoreError({
								code: "salvaged_thread_mismatch",
								message: `Salvaged copy belongs to ${resolvedThreadId}, expected ${opts.expectedThreadId}`,
							});
						}

						const { sha256 } = hashFileSync(finalInspectionPath, opts.signal);
						const headEntryId =
							salvaged.entries.length > 0 ? (salvaged.entries.at(-1)?.id ?? null) : null;
						const evidencePath = join(prep.qCanonical, QUARANTINE_EVIDENCE_FILENAME);
						const recoveryNotice: RecoveryNoticeEvidence = {
							kind: "salvaged",
							threadId: resolvedThreadId,
							quarantinedAtMs: prep.evidenceRecord.quarantinedAtMs ?? nowMs,
							salvagedAtMs: nowMs,
							reason: prep.evidenceRecord.reason ?? "corruption_quarantine",
							recoveredEntries: salvaged.entries.length,
							recoveredConversations: salvaged.conversations.length,
							headEntryId,
							quarantineDir: prep.qCanonical,
							evidencePath,
							damagedOriginalPreserved: true,
						};
						return {
							threadId: resolvedThreadId,
							inspectionDatabasePath: finalInspectionPath,
							inspectionDatabaseSha256: sha256,
							readOnly: true as const,
							method,
							quickCheckBefore: quickBefore,
							quickCheckAfter: quickAfter,
							salvagedMeta: salvaged.meta,
							salvagedConversations: salvaged.conversations,
							salvagedEntries: salvaged.entries,
							recoveryNotice,
						};
					},
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "salvage_finalize_failed",
									message: "Failed finalizing salvage report",
									cause: error,
								}),
				});

				retainWorkDir = true;
				return finalized;
			}),
		);

	return {
		persistSourceReservation,
		recheckSourceReservation,
		verifyStagedImport,
		activateImportedThread,
		releaseOwnedPlacement,
		recordRecoveryEvent,
		quarantineDamagedThread,
		salvageQuarantinedThread,
	};
}

export function makeRecoveryServiceLayer(options?: {
	readonly reader?: IsolatedReaderService;
}): Layer.Layer<RecoveryService> {
	return Layer.succeed(RecoveryService, makeRecoveryService(options));
}

export const RecoveryServiceLive: Layer.Layer<RecoveryService> = makeRecoveryServiceLayer();
