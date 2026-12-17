import { Database, constants as sqliteConstants } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { createSha256, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
	FenceSupersededError,
	IsolatedReaderError,
	type PlacementState,
	type StorageFailure,
	StoreError,
} from "./errors.ts";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	readVersionedRecordSync,
	syncDirectorySync,
} from "./fs.ts";
import type { ThreadJournalService, ThreadMetaRow, ThreadRequestRow } from "./journal.ts";
import { acquireThreadLock, type RunnerLockIdentity } from "./lock.ts";
import { type IsolatedReaderService, makeIsolatedReaderService } from "./reader-child.ts";
import { migrateThreadExecutiveSchema } from "./schema-executive.ts";
import {
	initializeThreadDatabaseV1,
	type ThreadInitMeta,
	type ThreadLifecycle,
	type ThreadTitleSource,
} from "./schema-v1.ts";
import {
	type DurabilityProfile,
	type FenceCheckFn,
	isDatabaseOpenInProcess,
	openSqliteDatabase,
	type SqliteConnection,
	type SqliteSyncTx,
} from "./sqlite.ts";
import { isEntryVisibleInConversationSync, resolveConversationAncestrySync } from "./transcript.ts";
import { requireFreeSpaceSync } from "./volume.ts";

export const THREAD_MIRROR_FILENAME = "thread.summary.json";
export const THREAD_MIRROR_SCHEMA_VERSION = 1;

const SHA256_RE = /^[a-f0-9]{64}$/u;
const RESERVED_INTERACTION_ANSWER_PREFIX = "__hudson_interaction_answer__:";

function assertNotReservedRequestIdSync(requestId: string): void {
	if (requestId.startsWith(RESERVED_INTERACTION_ANSWER_PREFIX)) {
		throw new StoreError({
			code: "reserved_request_id",
			message: `Request ID "${requestId}" uses reserved internal prefix "${RESERVED_INTERACTION_ANSWER_PREFIX}"`,
		});
	}
}

const TITLE_PRECEDENCE: Readonly<Record<ThreadTitleSource, number>> = {
	auto: 1,
	project: 2,
	owner: 3,
};

const StoredForkMetaSchema = Schema.Struct({
	copiedDigest: Schema.optionalKey(Schema.String),
	parentConversationId: Schema.optionalKey(Schema.Number),
	headEntryId: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Null])),
	payloadDigest: Schema.optionalKey(Schema.String),
});

const StoredRewindResultSchema = Schema.Struct({
	conversationId: Schema.Number,
	commitSeq: Schema.Number,
});

const StoredPatchResultSchema = Schema.Struct({
	revision: Schema.optionalKey(Schema.Number),
	titleUpdated: Schema.optionalKey(Schema.Boolean),
});

const decodeStoredForkMeta = Schema.decodeUnknownSync(StoredForkMetaSchema);
const decodeStoredRewindResult = Schema.decodeUnknownSync(StoredRewindResultSchema);
const decodeStoredPatchResult = Schema.decodeUnknownSync(StoredPatchResultSchema);

export interface CopyWriterFence {
	readonly expectedWriterEpoch: number;
	readonly expectedPlacementEpoch: number;
	readonly expectedPlacementState?: PlacementState;
	readonly expectedHostId?: string;
}

export interface WorkerMembershipRecord {
	readonly threadId: string;
	readonly projectId: string;
	readonly kind: "worker" | "staff" | "chief";
	readonly revision: number;
	readonly hostId: string;
	readonly placementEpoch: number;
}

export interface WorkspaceSpec {
	readonly kind: string;
	readonly hostPath?: string | null;
	readonly repoUrl?: string | null;
	readonly repoCommit?: string | null;
	readonly repoBranch?: string | null;
	readonly workspaceRef?: string | null;
	readonly cwdRelative?: string | null;
}

export interface ThreadMirrorSummary {
	readonly schemaVersion: number;
	readonly threadId: string;
	readonly accountId: string | null;
	readonly kind: string;
	readonly lifecycle: ThreadLifecycle;
	readonly title: string | null;
	readonly titleSource: ThreadTitleSource | null;
	readonly activeConversationId: number;
	readonly projectId: string | null;
	readonly staffId: string | null;
	readonly role: string;
	readonly compactionProfile: string;
	readonly pinned: boolean;
	readonly pinOrderKey: string | null;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly hostId: string;
	readonly placementState: string;
	readonly cleanClose: boolean;
	readonly nextCommitSeq: number;
	readonly updatedMs: number;
	readonly mirroredAtMs: number;
}

export interface CreateThreadRequest {
	readonly directory: string;
	readonly requestId: string;
	readonly runner: RunnerLockIdentity;
	readonly init: ThreadInitMeta;
	readonly profile?: DurabilityProfile;
	readonly workspace?: WorkspaceSpec;
	readonly workerMembership?: WorkerMembershipRecord;
	readonly privacy?: "normal" | "owner_private";
	readonly signal?: AbortSignal;
}

export interface CreateThreadResult {
	readonly threadId: string;
	readonly directory: string;
	readonly created: boolean;
	readonly duplicate: boolean;
	readonly payloadDigest: string;
	readonly summary: ThreadMirrorSummary;
}

export interface ForkThreadRequest {
	readonly sourceDirectory: string;
	readonly targetDirectory: string;
	readonly sourceThreadId: string;
	readonly targetThreadId: string;
	readonly requestId: string;
	readonly runner: RunnerLockIdentity;
	readonly parentConversationId: number;
	readonly headEntryId: number | null;
	readonly expectedSourcePlacementEpoch?: number;
	readonly expectedCopiedDigest?: string;
	readonly targetPlacementEpoch?: number;
	readonly profile?: DurabilityProfile;
	readonly workspace?: WorkspaceSpec;
	readonly workerMembership?: WorkerMembershipRecord | null;
	readonly privacy?: "normal" | "owner_private";
	readonly compactionProfile?: string;
	readonly ownerArchive?: boolean;
	readonly shadowCommitSha?: string | null;
	readonly label?: string | null;
	readonly signal?: AbortSignal;
}

export interface ForkThreadResult {
	readonly sourceThreadId: string;
	readonly targetThreadId: string;
	readonly targetDirectory: string;
	readonly forked: boolean;
	readonly duplicate: boolean;
	readonly payloadDigest: string;
	readonly copiedDigest: string;
	readonly parentConversationId: number;
	readonly headEntryId: number | null;
	readonly activeConversationId: number;
	readonly summary: ThreadMirrorSummary;
}

export interface PristineWitness {
	readonly schemaOk: boolean;
	readonly dataOk: boolean;
	readonly countersOk: boolean;
	readonly mirrorOk: boolean;
	readonly cleanCloseWitness: boolean;
	readonly unchangedCreationOk: boolean;
}

export interface PristineClassification {
	readonly pristine: boolean;
	readonly reasons: readonly string[];
	readonly witness: PristineWitness;
}

export interface RewindUserEditDecision {
	readonly restoreWorkspace: boolean;
	readonly keepLocalEdits: boolean;
	readonly editedInputText?: string;
	readonly reason?: string;
}

export interface RewindBranchRequest {
	readonly connection: SqliteConnection;
	readonly journal?: ThreadJournalService;
	readonly writerFence?: CopyWriterFence;
	readonly parentConversationId: number;
	readonly targetEntryId: number;
	readonly shadowCommitSha: string | null;
	readonly label?: string | null;
	readonly userEditDecision: RewindUserEditDecision;
	readonly activate?: boolean;
	readonly requestId?: string;
}

export interface RewindBranchResult {
	readonly conversationId: number;
	readonly parentConversationId: number;
	readonly targetEntryId: number;
	readonly shadowCommitSha: string | null;
	readonly commitSeq: number;
	readonly duplicate: boolean;
}

export interface MetadataPatch {
	readonly title?: string | null;
	readonly titleSource?: ThreadTitleSource | null;
	readonly forceTitle?: boolean;
	readonly pinned?: boolean;
	readonly pinOrderKey?: string | null;
	readonly lifecycle?: ThreadLifecycle;
	readonly accessJson?: string;
	readonly compactionProfile?: string;
	readonly inferenceProfileId?: string | null;
	readonly lastVisitedMs?: number;
	readonly unread?: boolean;
	readonly allowArchiveWhileRunning?: boolean;
}

export interface PatchMetadataRequest {
	readonly connection: SqliteConnection;
	readonly journal?: ThreadJournalService;
	readonly writerFence?: CopyWriterFence;
	readonly threadDirectory?: string;
	readonly requestId: string;
	readonly patch: MetadataPatch;
	readonly liveWriter?: boolean;
}

export interface PatchMetadataResult {
	readonly applied: boolean;
	readonly duplicate: boolean;
	readonly payloadDigest: string;
	readonly revision: number;
	readonly titleUpdated: boolean;
	readonly summary: ThreadMirrorSummary;
	readonly mirrorWarning?: string;
}

export interface CopyServiceContract {
	readonly createThread: (
		request: CreateThreadRequest,
	) => Effect.Effect<CreateThreadResult, StorageFailure>;
	readonly forkThread: (
		request: ForkThreadRequest,
	) => Effect.Effect<ForkThreadResult, StorageFailure>;
	readonly classifyPristine: (
		directory: string,
		options?: { readonly signal?: AbortSignal },
	) => Effect.Effect<PristineClassification, StorageFailure>;
	readonly rewindBranch: (
		request: RewindBranchRequest,
	) => Effect.Effect<RewindBranchResult, StorageFailure>;
	readonly patchMetadata: (
		request: PatchMetadataRequest,
	) => Effect.Effect<PatchMetadataResult, StorageFailure>;
}

export class CopyService extends Context.Service<CopyService, CopyServiceContract>()(
	"@hudson/store/CopyService",
) {}

function titlePrecedenceOf(source: ThreadTitleSource | null): number {
	return source === null ? 0 : TITLE_PRECEDENCE[source];
}

export function shouldApplyTitleUpdate(
	currentSource: ThreadTitleSource | null,
	incomingSource: ThreadTitleSource | null,
	force = false,
): boolean {
	if (force) return true;
	return titlePrecedenceOf(incomingSource) >= titlePrecedenceOf(currentSource);
}

function metaToMirrorSummary(meta: ThreadMetaRow, mirroredAtMs: number): ThreadMirrorSummary {
	return {
		schemaVersion: THREAD_MIRROR_SCHEMA_VERSION,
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
		mirroredAtMs,
	};
}

export function publishThreadMirrorSync(directory: string, summary: ThreadMirrorSummary): void {
	const dirId = assertPrivateDirectorySync(directory);
	const mirrorPath = join(dirId.canonicalPath, THREAD_MIRROR_FILENAME);
	atomicPublishSync(mirrorPath, `${JSON.stringify(summary)}\n`, dirId.canonicalPath);
}

function readMetaSync(tx: Pick<SqliteSyncTx, "get">): ThreadMetaRow {
	const row = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
	if (!row) {
		throw new StoreError({
			code: "missing_thread_meta",
			message: "thread_meta singleton row is missing",
		});
	}
	return row;
}

function buildCopyFenceCheck(
	journal: ThreadJournalService | undefined,
	writerFence: CopyWriterFence | undefined,
): FenceCheckFn {
	return (tx) => {
		const meta = readMetaSync(tx);
		if (journal) {
			const expectedWriterEpoch = journal.writerEpoch;
			const expectedPlacementEpoch = journal.placementEpoch();
			const expectedPlacementState = journal.placementState();
			if (
				meta.writer_epoch !== expectedWriterEpoch ||
				meta.placement_epoch !== expectedPlacementEpoch ||
				meta.placement_state !== expectedPlacementState ||
				meta.placement_state === "released"
			) {
				throw new FenceSupersededError({
					message: `Thread ${meta.thread_id} writer fence superseded`,
					expectedWriterEpoch,
					actualWriterEpoch: meta.writer_epoch,
					expectedPlacementEpoch,
					actualPlacementEpoch: meta.placement_epoch,
					placementState: meta.placement_state,
				});
			}
			return;
		}
		if (writerFence) {
			const stateOk =
				meta.placement_state !== "released" &&
				(writerFence.expectedPlacementState === undefined ||
					meta.placement_state === writerFence.expectedPlacementState);
			const hostOk =
				writerFence.expectedHostId === undefined || meta.host_id === writerFence.expectedHostId;
			if (
				meta.writer_epoch !== writerFence.expectedWriterEpoch ||
				meta.placement_epoch !== writerFence.expectedPlacementEpoch ||
				!stateOk ||
				!hostOk
			) {
				throw new FenceSupersededError({
					message: `Thread ${meta.thread_id} writer fence superseded`,
					expectedWriterEpoch: writerFence.expectedWriterEpoch,
					actualWriterEpoch: meta.writer_epoch,
					expectedPlacementEpoch: writerFence.expectedPlacementEpoch,
					actualPlacementEpoch: meta.placement_epoch,
					placementState: meta.placement_state,
				});
			}
			return;
		}
		// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): fail closed when neither a ThreadJournal nor an explicit writerFence is supplied for thread writes.
		throw new StoreError({
			code: "fence_required",
			message: `Write on thread ${meta.thread_id} requires an active ThreadJournal or explicit writerFence`,
		});
	};
}

function parseStoredJsonSync<A>(raw: string, decode: (u: unknown) => A, label: string): A {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new StoreError({
			code: "corrupt_stored_json",
			message: `Corrupt persisted JSON in ${label}`,
			cause: error,
		});
	}
	try {
		return decode(parsed);
	} catch (error) {
		throw new StoreError({
			code: "corrupt_stored_json",
			message: `Persisted JSON in ${label} failed schema validation`,
			cause: error,
		});
	}
}

function validateAccessJsonSync(accessJson: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(accessJson);
	} catch (error) {
		throw new StoreError({
			code: "invalid_access_json",
			message: "accessJson must be valid JSON",
			cause: error,
		});
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new StoreError({
			code: "invalid_access_json",
			message: "accessJson must be a JSON object",
		});
	}
}

const STALE_STAGING_DIR_PREFIXES = [".create-stage-", ".fork-stage-"] as const;

function reapStaleStagingDirsSync(canonicalThreadDir: string): void {
	const tmpDir = join(canonicalThreadDir, "tmp");
	for (const parentDir of [canonicalThreadDir, tmpDir]) {
		const stat = lstatSync(parentDir, { throwIfNoEntry: false });
		if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
		const dirId = assertPrivateDirectorySync(parentDir, canonicalThreadDir);
		for (const entry of readdirSync(dirId.canonicalPath)) {
			if (!STALE_STAGING_DIR_PREFIXES.some((prefix) => entry.startsWith(prefix))) continue;
			const entryPath = join(dirId.canonicalPath, entry);
			const entryStat = lstatSync(entryPath, { throwIfNoEntry: false });
			if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
			rmSync(entryPath, { recursive: true, force: true });
		}
	}
}

function acquireStagingDir(
	parentDir: string,
	prefix: string,
): Effect.Effect<string, StoreError, Scope.Scope> {
	// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): acquire staging directories via Effect.acquireRelease so cleanup runs on success, typed failure, defect, and interruption.
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				const dir = mkdtempSync(join(parentDir, prefix));
				chmodSync(dir, 0o700);
				return dir;
			},
			catch: (error) =>
				new StoreError({
					code: "staging_dir_failed",
					message: `Failed creating staging directory under ${parentDir}`,
					cause: error,
				}),
		}),
		(dir) =>
			Effect.sync(() => {
				rmSync(dir, { recursive: true, force: true });
			}),
	);
}

function shouldUseImmutableReaderSync(dbPath: string): boolean {
	const wal = lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false });
	const shm = lstatSync(`${dbPath}-shm`, { throwIfNoEntry: false });
	const journal = lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false });
	return !wal && !shm && !journal;
}

function assertNoDestinationSidecarsSync(dbPath: string): void {
	if (!shouldUseImmutableReaderSync(dbPath)) {
		throw new StoreError({
			code: "stale_destination_sidecar",
			message: `Refusing to publish database at ${dbPath}: stale WAL/SHM/journal sidecar already exists`,
		});
	}
}

interface ImmutableFileStamp {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
}

function captureImmutableStampSync(dbPath: string): ImmutableFileStamp {
	const st = lstatSync(dbPath);
	return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
}

function assertImmutableSnapshotStableSync(dbPath: string, before: ImmutableFileStamp): void {
	if (!shouldUseImmutableReaderSync(dbPath)) {
		throw new StoreError({
			code: "concurrent_writer_during_immutable_snapshot",
			message: `Journal sidecar appeared at ${dbPath} during immutable snapshot`,
		});
	}
	const after = lstatSync(dbPath, { throwIfNoEntry: false });
	if (
		!after ||
		after.dev !== before.dev ||
		after.ino !== before.ino ||
		after.size !== before.size ||
		after.mtimeMs !== before.mtimeMs
	) {
		throw new StoreError({
			code: "concurrent_writer_during_immutable_snapshot",
			message: `Database ${dbPath} changed during immutable snapshot`,
		});
	}
}

function hashPrivateFileSync(
	filePath: string,
	stopAt?: string,
): { readonly sha256: string; readonly bytes: number } {
	const fd = openPrivateFileSync(filePath, constants.O_RDONLY, stopAt);
	try {
		const stat = fstatSync(fd);
		const buf = Buffer.allocUnsafe(256 * 1024);
		const hasher = createSha256();
		let bytes = 0;
		for (;;) {
			const count = readSync(fd, buf, 0, buf.length, null);
			if (count <= 0) break;
			hasher.update(buf.subarray(0, count));
			bytes += count;
		}
		if (bytes !== stat.size) {
			throw new StoreError({
				code: "blob_size_mismatch",
				message: `File size changed while hashing ${filePath}`,
			});
		}
		return { sha256: hexEncode(hasher.digest()), bytes };
	} finally {
		closeSync(fd);
	}
}

function prepareThreadSubdirsSync(directory: string): string {
	const dirId = ensurePrivateDirectorySync(directory, { recursive: true });
	for (const sub of ["blobs", "commands", "tmp"]) {
		ensurePrivateDirectorySync(join(dirId.canonicalPath, sub), {
			stopAt: dirId.canonicalPath,
		});
	}
	return dirId.canonicalPath;
}

function copyAndVerifyDirectoryBlobsSync(
	sourceDir: string,
	targetDir: string,
	blobs: readonly { readonly sha256: string; readonly bytes: number }[],
): void {
	if (blobs.length === 0) return;
	const srcBlobs = assertPrivateDirectorySync(join(sourceDir, "blobs"), sourceDir);
	const dstBlobs = ensurePrivateDirectorySync(join(targetDir, "blobs"), { stopAt: targetDir });
	const syncedBuckets = new Set<string>();

	for (const blob of blobs) {
		if (!SHA256_RE.test(blob.sha256)) {
			throw new StoreError({
				code: "invalid_blob_sha256",
				message: `Invalid blob digest in source database: ${blob.sha256}`,
			});
		}
		const prefix = blob.sha256.slice(0, 2);
		const srcBucket = assertPrivateDirectorySync(
			join(srcBlobs.canonicalPath, prefix),
			srcBlobs.canonicalPath,
		);
		const srcPath = join(srcBucket.canonicalPath, blob.sha256);
		const srcStat = lstatSync(srcPath, { throwIfNoEntry: false });
		if (!srcStat?.isFile()) {
			throw new StoreError({
				code: "missing_source_blob",
				message: `Required source blob ${blob.sha256} is missing at ${srcPath}`,
			});
		}
		const srcVerified = hashPrivateFileSync(srcPath, srcBlobs.canonicalPath);
		if (srcVerified.bytes !== blob.bytes || srcVerified.sha256 !== blob.sha256) {
			throw new StoreError({
				code: "corrupt_source_blob",
				message: `Source blob ${blob.sha256} failed integrity verification (size=${srcVerified.bytes}/${blob.bytes}, sha=${srcVerified.sha256})`,
			});
		}

		const dstBucket = ensurePrivateDirectorySync(join(dstBlobs.canonicalPath, prefix), {
			stopAt: dstBlobs.canonicalPath,
		});
		const dstPath = join(dstBucket.canonicalPath, blob.sha256);
		const existing = lstatSync(dstPath, { throwIfNoEntry: false });
		if (existing) {
			if (existing.isFile()) {
				try {
					const existingVerified = hashPrivateFileSync(dstPath, dstBlobs.canonicalPath);
					if (existingVerified.bytes === blob.bytes && existingVerified.sha256 === blob.sha256) {
						continue;
					}
				} catch {
					// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): replace corrupt or partial existing destination blob atomically from the verified source rather than wedging fork retries.
				}
			} else {
				throw new StoreError({
					code: "corrupt_destination_blob",
					message: `Existing destination blob path ${dstPath} is not a regular file`,
				});
			}
		}
		const stagedBlobPath = join(
			dstBucket.canonicalPath,
			`.fork-blob-${hexEncode(randomBytes(8))}.tmp`,
		);
		try {
			copyFileSync(srcPath, stagedBlobPath, constants.COPYFILE_EXCL);
			chmodSync(stagedBlobPath, 0o600);
			const dstVerified = hashPrivateFileSync(stagedBlobPath, dstBlobs.canonicalPath);
			if (dstVerified.bytes !== blob.bytes || dstVerified.sha256 !== blob.sha256) {
				throw new StoreError({
					code: "corrupt_copied_blob",
					message: `Copied destination blob ${blob.sha256} failed SHA-256 verification`,
				});
			}
			const fd = openPrivateFileSync(stagedBlobPath, constants.O_RDONLY, dstBlobs.canonicalPath);
			try {
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			renameSync(stagedBlobPath, dstPath);
		} catch (error) {
			rmSync(stagedBlobPath, { force: true });
			throw error;
		}
		syncedBuckets.add(dstBucket.canonicalPath);
	}

	for (const bucketPath of syncedBuckets) {
		syncDirectorySync(bucketPath);
	}
	syncDirectorySync(dstBlobs.canonicalPath);
}

function readExistingRequestSync(
	tx: Pick<SqliteSyncTx, "get">,
	requestId: string,
): ThreadRequestRow | undefined {
	return tx.get<ThreadRequestRow>(
		"SELECT request_id, digest, state, result_json, created_ms FROM thread_requests WHERE request_id = ?",
		requestId,
	);
}

function parseAccessWithPrivacy(
	accessJson: string | undefined,
	privacy?: "normal" | "owner_private",
): string {
	const base = accessJson ?? "{}";
	validateAccessJsonSync(base);
	if (privacy === undefined) return base;
	const parsed = JSON.parse(base) as Record<string, unknown>;
	return canonicalJson({ ...parsed, privacy });
}

function normalizeWorkspaceForDigest(
	workspace: WorkspaceSpec | undefined,
): Readonly<Record<string, unknown>> | null {
	if (!workspace) return null;
	return {
		kind: workspace.kind,
		hostPath: workspace.hostPath ?? null,
		repoUrl: workspace.repoUrl ?? null,
		repoCommit: workspace.repoCommit ?? null,
		repoBranch: workspace.repoBranch ?? null,
		workspaceRef: workspace.workspaceRef ?? null,
		cwdRelative: workspace.cwdRelative ?? null,
	};
}

function normalizeWorkerMembershipForDigest(
	membership: WorkerMembershipRecord | null | undefined,
): Readonly<Record<string, unknown>> | null {
	if (!membership) return null;
	return {
		threadId: membership.threadId,
		projectId: membership.projectId,
		kind: membership.kind,
		revision: membership.revision,
		hostId: membership.hostId,
		placementEpoch: membership.placementEpoch,
	};
}

function normalizeUserEditDecisionForDigest(
	decision: RewindUserEditDecision,
): Readonly<Record<string, unknown>> {
	return {
		restoreWorkspace: decision.restoreWorkspace,
		keepLocalEdits: decision.keepLocalEdits,
		editedInputText: decision.editedInputText ?? null,
		reason: decision.reason ?? null,
	};
}

function computeCreatePayloadDigest(request: CreateThreadRequest): string {
	const init = request.init;
	return sha256Hex(
		canonicalJson({
			op: "create_thread",
			threadId: init.threadId,
			accountId: init.accountId ?? null,
			kind: init.kind,
			lifecycle: init.lifecycle ?? "active",
			title: init.title ?? null,
			titleSource: init.titleSource ?? null,
			projectId: init.projectId ?? null,
			staffId: init.staffId ?? null,
			role: init.role,
			inferenceProfileId: init.inferenceProfileId ?? null,
			compactionProfile: init.compactionProfile,
			workKind: init.workKind ?? null,
			accessJson: init.accessJson ?? "{}",
			pinned: init.pinned === true,
			pinOrderKey: init.pinOrderKey ?? null,
			hostId: init.hostId,
			placementEpoch: init.placementEpoch ?? 0,
			placementState: init.placementState ?? "active",
			migrationId: init.migrationId ?? null,
			peerHostId: init.peerHostId ?? null,
			forkJson: init.forkJson ?? null,
			capabilities: init.capabilities ?? null,
			workspace: normalizeWorkspaceForDigest(request.workspace),
			workerMembership: normalizeWorkerMembershipForDigest(request.workerMembership),
			privacy: request.privacy ?? null,
		}),
	);
}

function computeForkPayloadDigest(request: ForkThreadRequest, copiedDigest: string): string {
	return sha256Hex(
		canonicalJson({
			op: "fork_thread",
			requestId: request.requestId,
			sourceThreadId: request.sourceThreadId,
			targetThreadId: request.targetThreadId,
			parentConversationId: request.parentConversationId,
			headEntryId: request.headEntryId,
			copiedDigest,
			expectedSourcePlacementEpoch: request.expectedSourcePlacementEpoch ?? null,
			targetPlacementEpoch: request.targetPlacementEpoch ?? 1,
			runnerHostId: request.runner.hostId,
			label: request.label ?? null,
			workspace: normalizeWorkspaceForDigest(request.workspace),
			workerMembership: normalizeWorkerMembershipForDigest(request.workerMembership),
			privacy: request.privacy ?? null,
			compactionProfile: request.compactionProfile ?? null,
			ownerArchive: request.ownerArchive === true,
			shadowCommitSha: request.shadowCommitSha ?? null,
		}),
	);
}

function inspectSnapshotPristineReadOnlySync(snapshotPath: string): {
	readonly meta: ThreadMetaRow | undefined;
	readonly maxConv: number;
	readonly maxEntry: number;
	readonly maxTask: number;
	readonly maxSub: number;
	readonly maxDoc: number;
	readonly maxEntrySeq: number;
	readonly maxDocSeq: number;
	readonly entryCount: number;
	readonly taskCount: number;
	readonly submissionCount: number;
	readonly conversationCount: number;
	readonly blobCount: number;
	readonly blobRefCount: number;
	readonly memCount: number;
	readonly runningTasks: number;
	readonly unappliedCarry: number;
	readonly activeConvExists: number;
	readonly hasCreateEvent: number;
} {
	const uri = pathToFileURL(snapshotPath);
	uri.searchParams.set("immutable", "1");
	const db = new Database(
		uri.href,
		sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
	);
	try {
		db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA query_only = ON");
		const meta =
			db.query<ThreadMetaRow, []>("SELECT * FROM thread_meta WHERE singleton = 1").get() ??
			undefined;
		const stats = db
			.query<
				{
					readonly maxConv: number;
					readonly maxEntry: number;
					readonly maxTask: number;
					readonly maxSub: number;
					readonly maxDoc: number;
					readonly maxEntrySeq: number;
					readonly maxDocSeq: number;
					readonly entryCount: number;
					readonly taskCount: number;
					readonly submissionCount: number;
					readonly conversationCount: number;
					readonly blobCount: number;
					readonly blobRefCount: number;
					readonly memCount: number;
					readonly runningTasks: number;
					readonly unappliedCarry: number;
					readonly activeConvExists: number;
					readonly hasCreateEvent: number;
				},
				[number]
			>(
				`SELECT
					coalesce((SELECT max(id) FROM thread_conversations), 0) AS maxConv,
					coalesce((SELECT max(id) FROM thread_entries), 0) AS maxEntry,
					coalesce((SELECT max(id) FROM thread_tasks), 0) AS maxTask,
					coalesce((SELECT max(id) FROM thread_submissions), 0) AS maxSub,
					coalesce((SELECT max(id) FROM thread_documents), 0) AS maxDoc,
					coalesce((SELECT max(commit_seq) FROM thread_entries), 0) AS maxEntrySeq,
					coalesce((SELECT max(seq) FROM thread_doc_revisions), 0) AS maxDocSeq,
					(SELECT count(*) FROM thread_entries) AS entryCount,
					(SELECT count(*) FROM thread_tasks) AS taskCount,
					(SELECT count(*) FROM thread_submissions) AS submissionCount,
					(SELECT count(*) FROM thread_conversations) AS conversationCount,
					(SELECT count(*) FROM thread_blobs) AS blobCount,
					(SELECT count(*) FROM thread_blob_refs) AS blobRefCount,
					(
						(SELECT count(*) FROM mem_entry)
						+ (SELECT count(*) FROM mem_page)
						+ (SELECT count(*) FROM mem_op)
						+ (SELECT count(*) FROM mem_dream_briefing)
					) AS memCount,
					(SELECT count(*) FROM thread_tasks WHERE status = 'running') AS runningTasks,
					(SELECT count(*) FROM thread_carry WHERE applied_ms IS NULL) AS unappliedCarry,
					EXISTS(SELECT 1 FROM thread_conversations WHERE id = ?) AS activeConvExists,
					EXISTS(SELECT 1 FROM thread_events WHERE kind IN ('create', 'fork')) AS hasCreateEvent`,
			)
			.get(meta?.active_conversation_id ?? 1);
		if (!stats) {
			throw new StoreError({
				code: "missing_counter_query",
				message: "Failed querying pristine counters on isolated snapshot",
			});
		}
		return { meta, ...stats };
	} finally {
		db.close();
	}
}

function hasNonEmptySidecarForCopySync(dbPath: string): boolean {
	const walStat = lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false });
	if (walStat !== undefined && walStat.size > 0) return true;
	const journalStat = lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false });
	return journalStat !== undefined && journalStat.size > 0;
}

function isWalHeaderForCopySync(dbPath: string): boolean {
	let fd: number | undefined;
	try {
		fd = openPrivateFileSync(dbPath, constants.O_RDONLY);
		const header = Buffer.allocUnsafe(20);
		const bytesRead = readSync(fd, header, 0, 20, 0);
		return bytesRead >= 20 && (header[18] === 2 || header[19] === 2);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): ignore close failure after reading SQLite header bytes.
			}
		}
	}
}

function sqliteErrorCodeForCopy(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error && typeof error.code === "string") {
		if (/^SQLITE_[A-Z_]+$/u.test(error.code)) return error.code;
	}
	return undefined;
}

function isRecoverableReadOnlyCopyProbeError(error: unknown): boolean {
	const code = sqliteErrorCodeForCopy(error);
	if (!code) return false;
	return (
		code === "SQLITE_CANTOPEN" ||
		code === "SQLITE_READONLY" ||
		code.startsWith("SQLITE_READONLY_") ||
		code.startsWith("SQLITE_CORRUPT") ||
		code === "SQLITE_NOTADB" ||
		code.startsWith("SQLITE_IOERR")
	);
}

type ExistingCopyDbProbeResult =
	| {
			readonly kind: "ok";
			readonly req: ThreadRequestRow | undefined;
			readonly meta: ThreadMetaRow;
	  }
	| { readonly kind: "defer_to_open" };

function inspectExistingThreadRequestReadOnlySync(
	dbPath: string,
	requestId: string,
): ExistingCopyDbProbeResult {
	const stat = lstatSync(dbPath, { throwIfNoEntry: false });
	if (
		!stat ||
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o7777) !== 0o600
	) {
		return { kind: "defer_to_open" };
	}
	if (isDatabaseOpenInProcess(dbPath)) {
		return { kind: "defer_to_open" };
	}

	const queryReadOnly = (immutable: boolean): ExistingCopyDbProbeResult => {
		let db: Database | undefined;
		try {
			if (immutable) {
				const uri = pathToFileURL(dbPath);
				uri.searchParams.set("immutable", "1");
				db = new Database(
					uri.href,
					sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
				);
			} else {
				db = new Database(dbPath, { readonly: true, strict: true });
			}
			db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA query_only = ON");
			const req =
				db
					.query<ThreadRequestRow, [string]>(
						"SELECT request_id, digest, state, result_json, created_ms FROM thread_requests WHERE request_id = ?",
					)
					.get(requestId) ?? undefined;
			const meta = db
				.query<ThreadMetaRow, []>("SELECT * FROM thread_meta WHERE singleton = 1")
				.get();
			if (!meta) {
				throw new StoreError({
					code: "missing_thread_meta",
					message: "thread_meta singleton row is missing",
				});
			}
			return { kind: "ok", req, meta };
		} finally {
			db?.close();
		}
	};

	try {
		return queryReadOnly(false);
	} catch (error) {
		if (error instanceof StoreError) throw error;
		if (
			sqliteErrorCodeForCopy(error) === "SQLITE_CANTOPEN" &&
			!hasNonEmptySidecarForCopySync(dbPath)
		) {
			try {
				return queryReadOnly(true);
			} catch (immutableError) {
				if (immutableError instanceof StoreError) throw immutableError;
				if (isRecoverableReadOnlyCopyProbeError(immutableError)) {
					return { kind: "defer_to_open" };
				}
				throw immutableError;
			}
		}
		if (isRecoverableReadOnlyCopyProbeError(error)) {
			return { kind: "defer_to_open" };
		}
		throw error;
	}
}

function readExistingThreadStateForCopy(
	dbPath: string,
	requestId: string,
	profile: DurabilityProfile,
): Effect.Effect<
	{ readonly req: ThreadRequestRow | undefined; readonly meta: ThreadMetaRow },
	StorageFailure,
	Scope.Scope
> {
	return Effect.gen(function* () {
		// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): inspect existing thread_meta and thread_requests read-only before any writable open so wrong-host or duplicate refusals never convert a rollback-mode DB to WAL or modify its bytes.
		const probed = yield* Effect.try({
			try: () => inspectExistingThreadRequestReadOnlySync(dbPath, requestId),
			catch: (error) =>
				error instanceof StoreError
					? error
					: new StoreError({
							code: "read_failed",
							message: `Failed read-only inspection of existing thread database ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
							cause: error,
						}),
		});
		if (probed.kind === "ok") {
			return { req: probed.req, meta: probed.meta };
		}
		const journalStat = lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false });
		const walStat = lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false });
		const effectiveProfile: DurabilityProfile =
			journalStat !== undefined &&
			journalStat.size > 0 &&
			(walStat === undefined || walStat.size === 0) &&
			!isWalHeaderForCopySync(dbPath)
				? "rollback"
				: profile;
		const conn = yield* openSqliteDatabase(dbPath, effectiveProfile, { create: false });
		const existing = yield* conn.readQueryOnly((tx) => {
			const req = readExistingRequestSync(tx, requestId);
			const meta = readMetaSync(tx);
			return { req, meta };
		});
		yield* conn.close;
		return existing;
	});
}

export function makeCopyService(options?: {
	readonly reader?: IsolatedReaderService;
}): CopyServiceContract {
	const reader = options?.reader ?? makeIsolatedReaderService();

	const createThread: CopyServiceContract["createThread"] = (request) =>
		Effect.scoped(
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				yield* Effect.try({
					try: () => assertNotReservedRequestIdSync(request.requestId),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "reserved_request_id",
									message: `Invalid requestId "${request.requestId}"`,
									cause: error,
								}),
				});
				if (request.init.hostId !== request.runner.hostId) {
					const placementEpoch = request.init.placementEpoch ?? 0;
					const placementState = request.init.placementState ?? "active";
					return yield* Effect.fail(
						new FenceSupersededError({
							message: `Cannot create thread ${request.init.threadId} for host "${request.init.hostId}" using runner on host "${request.runner.hostId}"`,
							expectedWriterEpoch: 0,
							actualWriterEpoch: 0,
							expectedPlacementEpoch: placementEpoch,
							actualPlacementEpoch: placementEpoch,
							placementState,
						}),
					);
				}
				const canonicalDir = yield* Effect.try({
					try: () => prepareThreadSubdirsSync(request.directory),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "prepare_directory_failed",
									message: `Failed preparing thread directory ${request.directory}`,
									cause: error,
								}),
				});

				const effectiveAccessJson = yield* Effect.try({
					try: () => parseAccessWithPrivacy(request.init.accessJson, request.privacy),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_access_json",
									message: "Invalid accessJson in createThread request",
									cause: error,
								}),
				});

				const payloadDigest = computeCreatePayloadDigest(request);

				yield* acquireThreadLock(canonicalDir, request.runner);
				yield* Effect.try({
					try: () => reapStaleStagingDirsSync(canonicalDir),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "staging_reap_failed",
									message: `Failed reaping stale staging directories in ${canonicalDir}`,
									cause: error,
								}),
				});
				const dbPath = join(canonicalDir, "thread.sqlite");
				const exists = lstatSync(dbPath, { throwIfNoEntry: false }) !== undefined;
				const profile = request.profile ?? "safe";

				if (exists) {
					const existing = yield* readExistingThreadStateForCopy(
						dbPath,
						request.requestId,
						profile,
					);
					if (existing.meta.host_id !== request.runner.hostId) {
						return yield* Effect.fail(
							new FenceSupersededError({
								message: `Cannot open existing thread ${existing.meta.thread_id} on host "${request.runner.hostId}" (owned by "${existing.meta.host_id}")`,
								expectedWriterEpoch: existing.meta.writer_epoch,
								actualWriterEpoch: existing.meta.writer_epoch,
								expectedPlacementEpoch: existing.meta.placement_epoch,
								actualPlacementEpoch: existing.meta.placement_epoch,
								placementState: existing.meta.placement_state,
							}),
						);
					}
					if (!existing.req) {
						return yield* Effect.fail(
							new StoreError({
								code: "thread_already_exists",
								message: `Thread database already exists at ${dbPath} for another request`,
							}),
						);
					}
					if (existing.req.digest !== payloadDigest) {
						return yield* Effect.fail(
							new StoreError({
								code: "idempotency_conflict",
								message: `Create request "${request.requestId}" conflicts with existing payload digest`,
							}),
						);
					}
					const summary = metaToMirrorSummary(existing.meta, nowMs);
					yield* Effect.try({
						try: () => {
							publishThreadMirrorSync(canonicalDir, summary);
						},
						catch: (error) =>
							new StoreError({
								code: "mirror_publish_failed",
								message: `Failed republishing thread mirror in ${canonicalDir}`,
								cause: error,
							}),
					});
					return {
						threadId: existing.meta.thread_id,
						directory: canonicalDir,
						created: false,
						duplicate: true,
						payloadDigest,
						summary,
					};
				}

				// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): initialize thread.sqlite, write creation receipt, and cleanly close inside a scoped staging directory before atomically renaming into place.
				const stageDir = yield* acquireStagingDir(join(canonicalDir, "tmp"), ".create-stage-");
				const stagedDbPath = join(stageDir, "thread.sqlite");

				const summary = yield* Effect.scoped(
					Effect.gen(function* () {
						const stageConn = yield* openSqliteDatabase(stagedDbPath, profile, { create: true });
						yield* Effect.try({
							try: () => {
								initializeThreadDatabaseV1(stageConn.rawDatabase, {
									...request.init,
									accessJson: effectiveAccessJson,
									createdMs: request.init.createdMs ?? nowMs,
									updatedMs: request.init.updatedMs ?? nowMs,
								});
							},
							catch: (error) =>
								error instanceof StoreError
									? error
									: new StoreError({
											code: "thread_init_failed",
											message: `Failed initializing staged thread database at ${stagedDbPath}`,
											cause: error,
										}),
						});

						const mirror = yield* stageConn.writeImmediate((tx) => {
							migrateThreadExecutiveSchema(tx);
							if (request.workspace) {
								tx.run(
									`INSERT INTO thread_workspaces(
										conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref, updated_ms
									) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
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
								`INSERT INTO thread_branches(conversation_id, parent_conversation_id, parent_entry_id, label, shadow_commit_sha, created_ms)
								 VALUES (1, NULL, NULL, 'main', NULL, ?)`,
								nowMs,
							);

							const meta = readMetaSync(tx);
							tx.run(
								`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
								 VALUES (?, 'create', ?, ?, ?, ?, ?)`,
								nowMs,
								meta.host_id,
								meta.placement_epoch,
								meta.writer_epoch,
								meta.next_commit_seq,
								canonicalJson({
									requestId: request.requestId,
									payloadDigest,
									privacy: request.privacy ?? "normal",
									...(request.workerMembership ? { membership: request.workerMembership } : {}),
								}),
							);

							if (request.workerMembership) {
								tx.run(
									`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
									 VALUES (?, 'project.affiliation', ?, ?, ?, ?, ?)`,
									nowMs,
									meta.host_id,
									meta.placement_epoch,
									meta.writer_epoch,
									meta.next_commit_seq,
									canonicalJson({
										membership: request.workerMembership,
										source: "create",
									}),
								);
							}

							const built = metaToMirrorSummary(meta, nowMs);
							tx.run(
								`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
								 VALUES (?, ?, 'committed', ?, ?)`,
								request.requestId,
								payloadDigest,
								canonicalJson({ threadId: meta.thread_id, payloadDigest }),
								nowMs,
							);
							return built;
						});

						yield* stageConn.close;
						return mirror;
					}),
				);

				yield* Effect.try({
					try: () => {
						const fd = openPrivateFileSync(stagedDbPath, constants.O_RDONLY, canonicalDir);
						try {
							fsyncSync(fd);
						} finally {
							closeSync(fd);
						}
						assertNoDestinationSidecarsSync(dbPath);
						renameSync(stagedDbPath, dbPath);
						syncDirectorySync(canonicalDir);
						publishThreadMirrorSync(canonicalDir, summary);
					},
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "thread_publish_failed",
									message: `Failed publishing created thread database at ${dbPath}`,
									cause: error,
								}),
				});

				return {
					threadId: summary.threadId,
					directory: canonicalDir,
					created: true,
					duplicate: false,
					payloadDigest,
					summary,
				};
			}),
		);

	const forkThread: CopyServiceContract["forkThread"] = (request) =>
		Effect.scoped(
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				yield* Effect.try({
					try: () => assertNotReservedRequestIdSync(request.requestId),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "reserved_request_id",
									message: `Invalid requestId "${request.requestId}"`,
									cause: error,
								}),
				});
				if (request.sourceThreadId === request.targetThreadId) {
					return yield* Effect.fail(
						new StoreError({
							code: "invalid_fork_identity",
							message: "Fork targetThreadId must differ from sourceThreadId",
						}),
					);
				}
				if (
					request.expectedCopiedDigest !== undefined &&
					!SHA256_RE.test(request.expectedCopiedDigest)
				) {
					return yield* Effect.fail(
						new StoreError({
							code: "invalid_copied_digest",
							message: `Invalid expectedCopiedDigest: ${request.expectedCopiedDigest}`,
						}),
					);
				}

				const targetCanonicalDir = yield* Effect.try({
					try: () => prepareThreadSubdirsSync(request.targetDirectory),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "prepare_directory_failed",
									message: `Failed preparing fork target directory ${request.targetDirectory}`,
									cause: error,
								}),
				});

				yield* acquireThreadLock(targetCanonicalDir, request.runner);
				yield* Effect.try({
					try: () => reapStaleStagingDirsSync(targetCanonicalDir),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "staging_reap_failed",
									message: `Failed reaping stale staging directories in ${targetCanonicalDir}`,
									cause: error,
								}),
				});
				const targetDbPath = join(targetCanonicalDir, "thread.sqlite");
				const targetExists = lstatSync(targetDbPath, { throwIfNoEntry: false }) !== undefined;
				const profile = request.profile ?? "safe";

				if (targetExists) {
					const existingState = yield* readExistingThreadStateForCopy(
						targetDbPath,
						request.requestId,
						profile,
					);

					if (existingState.meta.host_id !== request.runner.hostId) {
						return yield* Effect.fail(
							new FenceSupersededError({
								message: `Cannot fork into existing thread ${existingState.meta.thread_id} on host "${request.runner.hostId}" (owned by "${existingState.meta.host_id}")`,
								expectedWriterEpoch: existingState.meta.writer_epoch,
								actualWriterEpoch: existingState.meta.writer_epoch,
								expectedPlacementEpoch: existingState.meta.placement_epoch,
								actualPlacementEpoch: existingState.meta.placement_epoch,
								placementState: existingState.meta.placement_state,
							}),
						);
					}

					if (!existingState.req) {
						return yield* Effect.fail(
							new StoreError({
								code: "thread_already_exists",
								message: `Fork target already exists at ${targetDbPath} without matching requestId`,
							}),
						);
					}
					const forkMeta =
						existingState.meta.fork_json !== null
							? yield* Effect.try({
									try: () =>
										parseStoredJsonSync(
											existingState.meta.fork_json as string,
											decodeStoredForkMeta,
											"thread_meta.fork_json",
										),
									catch: (error) =>
										error instanceof StoreError
											? error
											: new StoreError({
													code: "corrupt_stored_json",
													message: "Corrupt fork_json in existing fork target",
													cause: error,
												}),
								})
							: undefined;
					const existingCopiedDigest = forkMeta?.copiedDigest ?? "";
					const expectedPayloadDigest = computeForkPayloadDigest(
						request,
						request.expectedCopiedDigest ?? existingCopiedDigest,
					);
					if (
						existingState.req.digest !== expectedPayloadDigest ||
						(request.expectedCopiedDigest !== undefined &&
							existingCopiedDigest !== request.expectedCopiedDigest) ||
						forkMeta?.parentConversationId !== request.parentConversationId ||
						forkMeta?.headEntryId !== request.headEntryId
					) {
						return yield* Effect.fail(
							new StoreError({
								code: "idempotency_conflict",
								message: `Fork request "${request.requestId}" conflicts with existing fork binding`,
							}),
						);
					}
					const summary = metaToMirrorSummary(existingState.meta, nowMs);
					yield* Effect.try({
						try: () => {
							publishThreadMirrorSync(targetCanonicalDir, summary);
						},
						catch: (error) =>
							new StoreError({
								code: "mirror_publish_failed",
								message: `Failed republishing fork mirror summary in ${targetCanonicalDir}`,
								cause: error,
							}),
					});
					return {
						sourceThreadId: request.sourceThreadId,
						targetThreadId: existingState.meta.thread_id,
						targetDirectory: targetCanonicalDir,
						forked: false,
						duplicate: true,
						payloadDigest: existingState.req.digest,
						copiedDigest: existingCopiedDigest,
						parentConversationId: request.parentConversationId,
						headEntryId: request.headEntryId,
						activeConversationId: existingState.meta.active_conversation_id,
						summary,
					};
				}

				const sourceCanonicalDir = yield* Effect.try({
					try: () => assertPrivateDirectorySync(request.sourceDirectory).canonicalPath,
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_source_directory",
									message: `Source directory check failed: ${request.sourceDirectory}`,
									cause: error,
								}),
				});
				const sourceDbPath = join(sourceCanonicalDir, "thread.sqlite");
				const stageDir = yield* acquireStagingDir(join(targetCanonicalDir, "tmp"), ".fork-stage-");
				const stagedDbPath = join(stageDir, "thread.sqlite");
				const immutable = shouldUseImmutableReaderSync(sourceDbPath);
				const immutableBeforeStamp = immutable
					? yield* Effect.try({
							try: () => captureImmutableStampSync(sourceDbPath),
							catch: (error) =>
								new StoreError({
									code: "source_db_stat_failed",
									message: `Failed statting source database ${sourceDbPath}`,
									cause: error,
								}),
						})
					: undefined;

				// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): take fork snapshot via IsolatedReader child process (using immutable=true on cleanly closed DBs for Apple SQLite WAL compatibility) so source writer PID never opens a second fd to thread.sqlite.
				const snapshot = yield* reader.snapshot({
					databasePath: sourceDbPath,
					durable: true,
					immutable,
					prepareStaging: (estimatedBytes) =>
						Effect.try({
							try: () => {
								requireFreeSpaceSync(targetCanonicalDir, estimatedBytes);
								return stagedDbPath;
							},
							catch: (error) =>
								new IsolatedReaderError({
									operation: "snapshot",
									code: "unavailable",
									message:
										error instanceof Error
											? error.message
											: `Insufficient space for fork snapshot: ${String(error)}`,
									cause: error,
								}),
						}),
					...(request.signal !== undefined ? { signal: request.signal } : {}),
				});

				if (immutableBeforeStamp !== undefined) {
					yield* Effect.try({
						try: () => assertImmutableSnapshotStableSync(sourceDbPath, immutableBeforeStamp),
						catch: (error) =>
							error instanceof StoreError
								? error
								: new StoreError({
										code: "concurrent_writer_during_immutable_snapshot",
										message: `Source database ${sourceDbPath} changed during immutable fork snapshot`,
										cause: error,
									}),
					});
				}

				if (
					request.expectedCopiedDigest !== undefined &&
					snapshot.sha256 !== request.expectedCopiedDigest
				) {
					return yield* Effect.fail(
						new StoreError({
							code: "copied_digest_mismatch",
							message: `Fork copied digest ${snapshot.sha256} disagrees with expected ${request.expectedCopiedDigest}`,
						}),
					);
				}

				const copiedDigest = snapshot.sha256;
				const payloadDigest = computeForkPayloadDigest(request, copiedDigest);

				// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): validate, sanitize, close, and fsync the fork database completely INSIDE staging before publishing to targetDbPath so a failing fork never leaves an unsanitized clone at thread.sqlite.
				const stagedResult = yield* Effect.scoped(
					Effect.gen(function* () {
						const stageConn = yield* openSqliteDatabase(stagedDbPath, profile, { create: false });
						const blobsToCopy = yield* stageConn.readQueryOnly((tx) =>
							tx.all<{ readonly sha256: string; readonly bytes: number }>(
								"SELECT sha256, bytes FROM thread_blobs ORDER BY sha256 ASC",
							),
						);

						const outcome = yield* stageConn.writeImmediate((tx) => {
							const sourceMeta = readMetaSync(tx);
							if (sourceMeta.thread_id !== request.sourceThreadId) {
								throw new StoreError({
									code: "fork_source_mismatch",
									message: `Fork copy belongs to ${sourceMeta.thread_id}, expected ${request.sourceThreadId}`,
								});
							}
							if (
								request.expectedSourcePlacementEpoch !== undefined &&
								sourceMeta.placement_epoch !== request.expectedSourcePlacementEpoch
							) {
								throw new StoreError({
									code: "fork_epoch_mismatch",
									message: `Fork source placement epoch ${sourceMeta.placement_epoch} differs from expected ${request.expectedSourcePlacementEpoch}`,
								});
							}

							resolveConversationAncestrySync(tx, request.parentConversationId);
							if (request.headEntryId !== null) {
								const visible = isEntryVisibleInConversationSync(
									tx,
									request.parentConversationId,
									request.headEntryId,
								);
								if (!visible) {
									throw new StoreError({
										code: "invalid_head_entry",
										message: `Fork head_entry_id ${request.headEntryId} is not visible in conversation ${request.parentConversationId} ancestry`,
									});
								}
							}

							if (request.ownerArchive) {
								if (request.workspace) {
									throw new StoreError({
										code: "owner_archive_workspace_disallowed",
										message: "Owner archive fork cannot bind a host workspace",
									});
								}
								tx.run("DELETE FROM thread_workspaces");
							} else if (request.workspace) {
								tx.run(
									`UPDATE thread_workspaces
									 SET kind = ?, host_path = ?, repo_url = ?, repo_commit = ?, repo_branch = ?, workspace_ref = ?, updated_ms = ?
									 WHERE kind <> 'none'`,
									request.workspace.kind,
									request.workspace.hostPath ?? null,
									request.workspace.repoUrl ?? null,
									request.workspace.repoCommit ?? null,
									request.workspace.repoBranch ?? null,
									request.workspace.workspaceRef ?? null,
									nowMs,
								);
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
									request.parentConversationId,
									request.workspace.kind,
									request.workspace.hostPath ?? null,
									request.workspace.repoUrl ?? null,
									request.workspace.repoCommit ?? null,
									request.workspace.repoBranch ?? null,
									request.workspace.workspaceRef ?? null,
									nowMs,
								);
							} else {
								const bound = tx.get<{ readonly conversation_id: number }>(
									"SELECT conversation_id FROM thread_workspaces WHERE kind <> 'none' LIMIT 1",
								);
								if (bound) {
									throw new StoreError({
										code: "workspace_required_for_fork",
										message: "Forking a workspace-bound thread requires a destination workspace",
									});
								}
							}

							// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): isolate fork sanitation strictly to the staged target DB so live source tasks, commands, interactions, and carry items are never modified.
							tx.run(
								`UPDATE thread_tasks
								 SET status = 'aborted', abort_requested = 1, updated_ms = ?
								 WHERE status IN ('queued', 'running', 'sleeping', 'parked')`,
								nowMs,
							);
							tx.run(
								"UPDATE thread_interactions SET status = 'cancelled', resolved_ms = ? WHERE status = 'open'",
								nowMs,
							);
							tx.run(
								"UPDATE thread_commands SET state = 'unknown', ended_ms = ? WHERE state IN ('admitted', 'running')",
								nowMs,
							);
							tx.run(
								"UPDATE thread_submissions SET status = 'aborted', settled_ms = ? WHERE status IN ('queued', 'placed')",
								nowMs,
							);
							migrateThreadExecutiveSchema(tx);
							tx.run("DELETE FROM thread_compaction_checkpoints");
							tx.run("DELETE FROM thread_prefix_epochs");
							tx.run("UPDATE thread_context SET prefix_epoch = prefix_epoch + 1");
							tx.run("DELETE FROM thread_carry");
							// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): preserve internal interaction-answer receipt rows on fork so replaying an already-answered interaction returns its persisted unparkedTaskId.
							tx.run(
								"DELETE FROM thread_requests WHERE request_id NOT GLOB '__hudson_interaction_answer__:*'",
							);

							let activeConversationId = request.parentConversationId;
							let nextRecordId = sourceMeta.next_record_id;
							if (request.headEntryId !== null) {
								activeConversationId = nextRecordId;
								nextRecordId += 1;
								tx.run(
									`INSERT INTO thread_conversations(id, parent_conversation_id, parent_entry_id, owner_conversation_id, owner_task_id, created_ms)
									 VALUES (?, ?, ?, NULL, NULL, ?)`,
									activeConversationId,
									request.parentConversationId,
									request.headEntryId,
									nowMs,
								);
								tx.run(
									`INSERT INTO thread_branches(conversation_id, parent_conversation_id, parent_entry_id, label, shadow_commit_sha, created_ms)
									 VALUES (?, ?, ?, ?, ?, ?)`,
									activeConversationId,
									request.parentConversationId,
									request.headEntryId,
									request.label ?? "fork",
									request.shadowCommitSha ?? null,
									nowMs,
								);
								tx.run(
									`INSERT INTO thread_context(conversation_id, prefix_epoch)
									 VALUES (?, 1)
									 ON CONFLICT(conversation_id) DO NOTHING`,
									activeConversationId,
								);
								if (request.workspace) {
									tx.run(
										`INSERT INTO thread_workspaces(
											conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref, updated_ms
										) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
										activeConversationId,
										request.workspace.kind,
										request.workspace.hostPath ?? null,
										request.workspace.repoUrl ?? null,
										request.workspace.repoCommit ?? null,
										request.workspace.repoBranch ?? null,
										request.workspace.workspaceRef ?? null,
										nowMs,
									);
								}
							}

							const targetPlacementEpoch = request.targetPlacementEpoch ?? 1;
							const nextCompactionProfile =
								request.compactionProfile ?? sourceMeta.compaction_profile;
							const nextAccessJson = parseAccessWithPrivacy(
								sourceMeta.access_json,
								request.privacy,
							);
							const isOrgRoleThread = sourceMeta.kind === "chief" || sourceMeta.kind === "project";
							const nextKind = isOrgRoleThread ? "direct" : sourceMeta.kind;

							const nextProjectId =
								request.workerMembership === null
									? null
									: request.workerMembership !== undefined
										? request.workerMembership.projectId
										: isOrgRoleThread
											? null
											: sourceMeta.project_id;
							const nextStaffId =
								request.workerMembership === null
									? null
									: isOrgRoleThread
										? null
										: sourceMeta.staff_id;
							const nextRole =
								request.workerMembership === null
									? ""
									: isOrgRoleThread && request.workerMembership === undefined
										? ""
										: sourceMeta.role;

							const forkJson = canonicalJson({
								fromThreadId: request.sourceThreadId,
								parentConversationId: request.parentConversationId,
								headEntryId: request.headEntryId,
								copiedDigest,
								sourcePlacementEpoch: sourceMeta.placement_epoch,
								requestId: request.requestId,
								payloadDigest,
								ownerArchive: request.ownerArchive === true,
								...(request.workspace?.cwdRelative
									? { workspaceCwdRelative: request.workspace.cwdRelative }
									: {}),
							});

							tx.run(
								`UPDATE thread_meta SET
									thread_id = ?,
									kind = ?,
									lifecycle = 'active',
									active_conversation_id = ?,
									project_id = ?,
									staff_id = ?,
									role = ?,
									compaction_profile = ?,
									access_json = ?,
									next_record_id = ?,
									writer_epoch = 0,
									placement_epoch = ?,
									host_id = ?,
									placement_state = 'active',
									migration_id = NULL,
									peer_host_id = NULL,
									clean_close = 1,
									open_count = 0,
									created_ms = ?,
									updated_ms = ?,
									archived_ms = NULL,
									last_visited_ms = NULL,
									fork_json = ?
								 WHERE singleton = 1`,
								request.targetThreadId,
								nextKind,
								activeConversationId,
								nextProjectId,
								nextStaffId,
								nextRole,
								nextCompactionProfile,
								nextAccessJson,
								nextRecordId,
								targetPlacementEpoch,
								request.runner.hostId,
								nowMs,
								nowMs,
								forkJson,
							);

							const updatedMeta = readMetaSync(tx);
							tx.run(
								`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
								 VALUES (?, 'fork', ?, ?, ?, ?, ?)`,
								nowMs,
								updatedMeta.host_id,
								updatedMeta.placement_epoch,
								updatedMeta.writer_epoch,
								updatedMeta.next_commit_seq,
								canonicalJson({
									sourceThreadId: request.sourceThreadId,
									destinationThreadId: request.targetThreadId,
									parentConversationId: request.parentConversationId,
									headEntryId: request.headEntryId,
									copiedDigest,
									requestId: request.requestId,
									...(request.workspace?.cwdRelative
										? { workspaceCwdRelative: request.workspace.cwdRelative }
										: {}),
									...(request.workerMembership ? { membership: request.workerMembership } : {}),
								}),
							);

							tx.run(
								`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
								 VALUES (?, ?, 'committed', ?, ?)`,
								request.requestId,
								payloadDigest,
								canonicalJson({
									targetThreadId: request.targetThreadId,
									copiedDigest,
									activeConversationId,
								}),
								nowMs,
							);

							return {
								activeConversationId,
								summary: metaToMirrorSummary(updatedMeta, nowMs),
							};
						});

						yield* stageConn.close;
						return { ...outcome, blobsToCopy };
					}),
				);

				yield* Effect.try({
					try: () => {
						copyAndVerifyDirectoryBlobsSync(
							sourceCanonicalDir,
							targetCanonicalDir,
							stagedResult.blobsToCopy,
						);
						const fd = openPrivateFileSync(stagedDbPath, constants.O_RDONLY, targetCanonicalDir);
						try {
							fsyncSync(fd);
						} finally {
							closeSync(fd);
						}
						assertNoDestinationSidecarsSync(targetDbPath);
						renameSync(stagedDbPath, targetDbPath);
						syncDirectorySync(targetCanonicalDir);
						publishThreadMirrorSync(targetCanonicalDir, stagedResult.summary);
					},
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "fork_publish_failed",
									message: `Failed finalizing fork at ${targetDbPath}`,
									cause: error,
								}),
				});

				return {
					sourceThreadId: request.sourceThreadId,
					targetThreadId: request.targetThreadId,
					targetDirectory: targetCanonicalDir,
					forked: true,
					duplicate: false,
					payloadDigest,
					copiedDigest,
					parentConversationId: request.parentConversationId,
					headEntryId: request.headEntryId,
					activeConversationId: stagedResult.activeConversationId,
					summary: stagedResult.summary,
				};
			}),
		);

	const classifyPristine: CopyServiceContract["classifyPristine"] = (directory, callOptions) =>
		Effect.scoped(
			Effect.gen(function* () {
				const canonicalDir = yield* Effect.try({
					try: () => assertPrivateDirectorySync(directory).canonicalPath,
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_directory",
									message: `Directory check failed for ${directory}`,
									cause: error,
								}),
				});

				const dbPath = join(canonicalDir, "thread.sqlite");
				const reasons: string[] = [];

				const walSize = lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
				const shmExists = lstatSync(`${dbPath}-shm`, { throwIfNoEntry: false }) !== undefined;
				const journalSize = lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false })?.size ?? 0;
				const immutable = walSize === 0 && !shmExists && journalSize === 0;

				const schemaInspect = yield* reader.inspectSchema({
					databasePath: dbPath,
					immutable,
					...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {}),
				});

				let schemaOk = false;
				if (!schemaInspect.ok) {
					reasons.push(`schema_invalid:${schemaInspect.reason}:${schemaInspect.message}`);
				} else if (!schemaInspect.meta) {
					reasons.push("missing_thread_meta");
				} else {
					schemaOk = true;
				}

				const quick = yield* reader.quickCheck({
					databasePath: dbPath,
					immutable,
					...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {}),
				});
				let dataOk = quick.kind === "ok";
				if (quick.kind !== "ok") {
					reasons.push(`quick_check_${quick.kind}:${quick.code}`);
				}

				let cleanCloseWitness = false;
				if (schemaInspect.ok && schemaInspect.meta) {
					if (!schemaInspect.meta.cleanClose) {
						reasons.push("clean_close_not_set");
					} else if (walSize > 0 || journalSize > 0) {
						reasons.push(`uncheckpointed_journal:wal=${walSize},journal=${journalSize}`);
					} else {
						cleanCloseWitness = true;
					}
				} else {
					reasons.push("clean_close_unverified");
				}

				let countersOk = false;
				let mirrorOk = false;
				let unchangedCreationOk = false;

				if (schemaInspect.ok && schemaInspect.meta) {
					const metaSummary = schemaInspect.meta;
					const tmpDir = yield* Effect.try({
						try: () =>
							ensurePrivateDirectorySync(join(canonicalDir, "tmp"), {
								stopAt: canonicalDir,
							}).canonicalPath,
						catch: (error) =>
							new StoreError({
								code: "pristine_stage_failed",
								message: `Failed ensuring tmp directory for pristine inspection`,
								cause: error,
							}),
					});
					const stageDir = yield* acquireStagingDir(tmpDir, ".pristine-check-");
					const snapPath = join(stageDir, "check.sqlite");

					// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): classifyPristine reads strictly via IsolatedReader without opening thread.sqlite writable or checkpointing a dirty WAL.
					const snap = yield* reader.snapshot({
						databasePath: dbPath,
						stagedPath: snapPath,
						durable: false,
						immutable,
						...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {}),
					});

					const details = yield* Effect.try({
						try: () => inspectSnapshotPristineReadOnlySync(snap.stagedPath),
						catch: (error) =>
							error instanceof StoreError
								? error
								: new StoreError({
										code: "pristine_read_failed",
										message: "Failed reading isolated snapshot during pristine check",
										cause: error,
									}),
					});

					if (!details.meta) {
						reasons.push("missing_thread_meta");
					} else {
						const maxRecord = Math.max(
							details.maxConv,
							details.maxEntry,
							details.maxTask,
							details.maxSub,
							details.maxDoc,
						);
						const maxSeq = Math.max(details.maxEntrySeq, details.maxDocSeq);
						const recordCounterValid = details.meta.next_record_id > maxRecord;
						const seqCounterValid = details.meta.next_commit_seq > maxSeq;
						countersOk = recordCounterValid && seqCounterValid;
						if (!recordCounterValid) {
							reasons.push(
								`counter_next_record_id_stale:${details.meta.next_record_id}<=${maxRecord}`,
							);
						}
						if (!seqCounterValid) {
							reasons.push(
								`counter_next_commit_seq_stale:${details.meta.next_commit_seq}<=${maxSeq}`,
							);
						}
						if (details.runningTasks > 0) {
							dataOk = false;
							reasons.push(`running_tasks_present:${details.runningTasks}`);
						}
						if (details.unappliedCarry > 0) {
							dataOk = false;
							reasons.push(`unapplied_carry_present:${details.unappliedCarry}`);
						}
						if (details.activeConvExists !== 1) {
							dataOk = false;
							reasons.push(`missing_active_conversation:${details.meta.active_conversation_id}`);
						}

						const ownerTitleSet = details.meta.title_source === "owner";
						const noHistory =
							details.entryCount === 0 &&
							details.taskCount === 0 &&
							details.submissionCount === 0 &&
							details.conversationCount === 1 &&
							details.blobCount === 0 &&
							details.blobRefCount === 0 &&
							details.memCount === 0 &&
							!ownerTitleSet &&
							details.hasCreateEvent === 1;
						if (noHistory) {
							unchangedCreationOk = true;
						} else {
							if (details.entryCount > 0)
								reasons.push(`history_entries_present:${details.entryCount}`);
							if (details.taskCount > 0) reasons.push(`history_tasks_present:${details.taskCount}`);
							if (details.submissionCount > 0) {
								reasons.push(`history_submissions_present:${details.submissionCount}`);
							}
							if (details.conversationCount !== 1) {
								reasons.push(`extra_conversations_present:${details.conversationCount}`);
							}
							if (details.blobCount > 0 || details.blobRefCount > 0) {
								reasons.push(`blobs_present:${details.blobCount}:${details.blobRefCount}`);
							}
							if (details.memCount > 0) {
								reasons.push(`memory_rows_present:${details.memCount}`);
							}
							if (ownerTitleSet) {
								reasons.push("owner_title_set");
							}
							if (details.hasCreateEvent !== 1) reasons.push("missing_creation_witness");
						}
					}

					const mirrorPath = join(canonicalDir, THREAD_MIRROR_FILENAME);
					try {
						const mirror = readVersionedRecordSync(mirrorPath, canonicalDir);
						const matches =
							mirror.threadId === metaSummary.threadId &&
							mirror.writerEpoch === metaSummary.writerEpoch &&
							mirror.placementEpoch === metaSummary.placementEpoch &&
							mirror.placementState === metaSummary.placementState &&
							mirror.activeConversationId === metaSummary.activeConversationId &&
							mirror.cleanClose === true &&
							mirror.nextCommitSeq === metaSummary.nextCommitSeq;
						if (matches) {
							mirrorOk = true;
						} else {
							reasons.push("mirror_diverges_from_db");
						}
					} catch {
						reasons.push("mirror_missing_or_invalid");
					}
				}

				const witness: PristineWitness = {
					schemaOk,
					dataOk,
					countersOk,
					mirrorOk,
					cleanCloseWitness,
					unchangedCreationOk,
				};
				const pristine =
					witness.schemaOk &&
					witness.dataOk &&
					witness.countersOk &&
					witness.mirrorOk &&
					witness.cleanCloseWitness &&
					witness.unchangedCreationOk;

				return { pristine, reasons, witness };
			}),
		);

	const rewindBranch: CopyServiceContract["rewindBranch"] = (request) =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();
			if (request.requestId !== undefined) {
				yield* Effect.try({
					try: () => assertNotReservedRequestIdSync(request.requestId as string),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "reserved_request_id",
									message: `Invalid requestId "${request.requestId}"`,
									cause: error,
								}),
				});
			}
			const checkFence = buildCopyFenceCheck(request.journal, request.writerFence);
			const normalizedDecision = normalizeUserEditDecisionForDigest(request.userEditDecision);
			const payloadDigest = sha256Hex(
				canonicalJson({
					op: "rewind_branch",
					parentConversationId: request.parentConversationId,
					targetEntryId: request.targetEntryId,
					shadowCommitSha: request.shadowCommitSha ?? null,
					label: request.label ?? null,
					userEditDecision: normalizedDecision,
					activate: request.activate !== false,
				}),
			);

			return yield* request.connection.writeImmediate(
				(tx) => {
					if (request.requestId !== undefined) {
						const existing = readExistingRequestSync(tx, request.requestId);
						if (existing) {
							if (existing.digest !== payloadDigest) {
								throw new StoreError({
									code: "idempotency_conflict",
									message: `Rewind request "${request.requestId}" conflicts with existing rewind digest`,
								});
							}
							if (existing.result_json) {
								const prior = parseStoredJsonSync(
									existing.result_json,
									decodeStoredRewindResult,
									"thread_requests.result_json",
								);
								return {
									conversationId: prior.conversationId,
									parentConversationId: request.parentConversationId,
									targetEntryId: request.targetEntryId,
									shadowCommitSha: request.shadowCommitSha,
									commitSeq: prior.commitSeq,
									duplicate: true,
								};
							}
						}
					}

					resolveConversationAncestrySync(tx, request.parentConversationId);
					const visible = isEntryVisibleInConversationSync(
						tx,
						request.parentConversationId,
						request.targetEntryId,
					);
					if (!visible) {
						throw new StoreError({
							code: "invalid_rewind_target",
							message: `Entry ${request.targetEntryId} is not visible in ancestry of conversation ${request.parentConversationId}`,
						});
					}

					const activeTask = tx.get<{ readonly id: number; readonly status: string }>(
						`SELECT id, status FROM thread_tasks
						 WHERE conversation_id = ? AND status IN ('running', 'queued', 'parked', 'sleeping')
						 LIMIT 1`,
						request.parentConversationId,
					);
					if (activeTask) {
						throw new StoreError({
							code: "active_tasks_present",
							message: `Cannot rewind conversation ${request.parentConversationId} while task ${activeTask.id} is ${activeTask.status}`,
						});
					}

					const meta = readMetaSync(tx);
					const conversationId = meta.next_record_id;
					const commitSeq = meta.next_commit_seq;

					tx.run(
						`INSERT INTO thread_conversations(id, parent_conversation_id, parent_entry_id, owner_conversation_id, owner_task_id, created_ms)
						 VALUES (?, ?, ?, NULL, NULL, ?)`,
						conversationId,
						request.parentConversationId,
						request.targetEntryId,
						nowMs,
					);

					tx.run(
						`INSERT INTO thread_branches(conversation_id, parent_conversation_id, parent_entry_id, label, shadow_commit_sha, created_ms)
						 VALUES (?, ?, ?, ?, ?, ?)`,
						conversationId,
						request.parentConversationId,
						request.targetEntryId,
						request.label ?? null,
						request.shadowCommitSha,
						nowMs,
					);

					tx.run(
						`INSERT INTO thread_context(conversation_id, prefix_epoch)
						 VALUES (?, 1)`,
						conversationId,
					);

					const parentWorkspace = tx.get<{
						readonly kind: string;
						readonly host_path: string | null;
						readonly repo_url: string | null;
						readonly repo_commit: string | null;
						readonly repo_branch: string | null;
						readonly workspace_ref: string | null;
					}>(
						"SELECT kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref FROM thread_workspaces WHERE conversation_id = ?",
						request.parentConversationId,
					);
					if (parentWorkspace) {
						// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): preserve repo_commit on rewindBranch distinct from shadow_commit_sha stored in thread_branches.
						tx.run(
							`INSERT INTO thread_workspaces(conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref, updated_ms)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
							conversationId,
							parentWorkspace.kind,
							parentWorkspace.host_path,
							parentWorkspace.repo_url,
							parentWorkspace.repo_commit,
							parentWorkspace.repo_branch,
							parentWorkspace.workspace_ref,
							nowMs,
						);
					}

					const activate = request.activate !== false;
					tx.run(
						`UPDATE thread_meta SET
							active_conversation_id = CASE WHEN ? = 1 THEN ? ELSE active_conversation_id END,
							next_record_id = ?,
							next_commit_seq = ?,
							updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						activate ? 1 : 0,
						conversationId,
						conversationId + 1,
						commitSeq + 1,
						nowMs,
					);

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'rewind', ?, ?, ?, ?, ?)`,
						nowMs,
						meta.host_id,
						meta.placement_epoch,
						meta.writer_epoch,
						commitSeq,
						canonicalJson({
							conversationId,
							parentConversationId: request.parentConversationId,
							targetEntryId: request.targetEntryId,
							shadowCommitSha: request.shadowCommitSha ?? null,
							userEditDecision: normalizedDecision,
						}),
					);

					if (request.requestId !== undefined) {
						tx.run(
							`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
							 VALUES (?, ?, 'committed', ?, ?)`,
							request.requestId,
							payloadDigest,
							canonicalJson({ conversationId, commitSeq }),
							nowMs,
						);
					}

					return {
						conversationId,
						parentConversationId: request.parentConversationId,
						targetEntryId: request.targetEntryId,
						shadowCommitSha: request.shadowCommitSha,
						commitSeq,
						duplicate: false,
					};
				},
				{ checkFence },
			);
		});

	const patchMetadata: CopyServiceContract["patchMetadata"] = (request) =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMs = clock.currentTimeMillisUnsafe();
			yield* Effect.try({
				try: () => assertNotReservedRequestIdSync(request.requestId),
				catch: (error) =>
					error instanceof StoreError
						? error
						: new StoreError({
								code: "reserved_request_id",
								message: `Invalid requestId "${request.requestId}"`,
								cause: error,
							}),
			});
			const checkFence = buildCopyFenceCheck(request.journal, request.writerFence);

			if (request.patch.accessJson !== undefined) {
				yield* Effect.try({
					try: () => validateAccessJsonSync(request.patch.accessJson as string),
					catch: (error) =>
						error instanceof StoreError
							? error
							: new StoreError({
									code: "invalid_access_json",
									message: "Invalid accessJson in metadata patch",
									cause: error,
								}),
				});
			}

			const filteredPatch = Object.fromEntries(
				Object.entries(request.patch).filter(([, v]) => v !== undefined),
			);
			const payloadDigest = sha256Hex(canonicalJson(filteredPatch));

			const outcome = yield* request.connection.writeImmediate(
				(tx) => {
					const existing = readExistingRequestSync(tx, request.requestId);
					if (existing) {
						if (existing.digest !== payloadDigest) {
							throw new StoreError({
								code: "idempotency_conflict",
								message: `Metadata patch request "${request.requestId}" conflicts with prior payload digest`,
							});
						}
						const meta = readMetaSync(tx);
						const priorResult = existing.result_json
							? parseStoredJsonSync(
									existing.result_json,
									decodeStoredPatchResult,
									"thread_requests.result_json",
								)
							: undefined;
						return {
							applied: false,
							duplicate: true,
							revision: priorResult?.revision ?? meta.next_commit_seq,
							titleUpdated: priorResult?.titleUpdated ?? false,
							summary: metaToMirrorSummary(meta, nowMs),
						};
					}

					const patch = request.patch;
					const meta = readMetaSync(tx);

					if (
						meta.lifecycle === "erased" &&
						patch.lifecycle !== undefined &&
						patch.lifecycle !== "erased"
					) {
						throw new StoreError({
							code: "thread_erased",
							message: `Refusing to transition erased thread ${meta.thread_id} to "${patch.lifecycle}"`,
						});
					}

					if (
						request.liveWriter &&
						patch.lifecycle === "archived" &&
						!patch.allowArchiveWhileRunning
					) {
						const running = tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_tasks WHERE status IN ('queued', 'running') LIMIT 1",
						);
						if (running) {
							throw new StoreError({
								code: "running_archive_conflict",
								message: "Interrupt running tasks before archiving this thread",
							});
						}
					}

					let titleUpdated = false;
					let nextTitle = meta.title;
					let nextTitleSource = meta.title_source;
					if (patch.title !== undefined) {
						const incomingSource: ThreadTitleSource | null =
							patch.titleSource !== undefined ? patch.titleSource : "owner";
						// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): enforce title precedence owner > project > auto and preserve title_source='owner' even when owner clears title to null.
						if (
							shouldApplyTitleUpdate(meta.title_source, incomingSource, patch.forceTitle === true)
						) {
							nextTitle = patch.title;
							nextTitleSource =
								patch.title === null && incomingSource !== "owner" ? null : incomingSource;
							titleUpdated = true;
						}
					}

					let nextPinned = meta.pinned;
					let nextPinOrderKey = meta.pin_order_key;
					if (patch.pinned !== undefined) {
						nextPinned = patch.pinned ? 1 : 0;
						nextPinOrderKey = patch.pinned ? (patch.pinOrderKey ?? meta.pin_order_key) : null;
					} else if (patch.pinOrderKey !== undefined && meta.pinned === 1) {
						nextPinOrderKey = patch.pinOrderKey;
					}

					let nextLifecycle = meta.lifecycle;
					let nextArchivedMs = meta.archived_ms;
					if (patch.lifecycle !== undefined) {
						nextLifecycle = patch.lifecycle;
						nextArchivedMs = patch.lifecycle === "archived" ? nowMs : null;
					}

					let nextLastVisitedMs = meta.last_visited_ms;
					if (patch.unread === true && patch.lastVisitedMs !== undefined) {
						throw new StoreError({
							code: "invalid_visit_patch",
							message: "Cannot set both unread=true and lastVisitedMs in one metadata patch",
						});
					}
					if (patch.unread === true || patch.lastVisitedMs !== undefined) {
						const lastVisitEvent = tx.get<{ readonly orderKey: string | null }>(
							`SELECT json_extract(detail_json, '$.visitOrderKey') AS orderKey
							 FROM thread_events
							 WHERE kind = 'visit_order'
							 ORDER BY id DESC
							 LIMIT 1`,
						);
						const incomingOrderKey = request.requestId.toLowerCase();
						const isNewestVisit =
							!lastVisitEvent?.orderKey || incomingOrderKey > lastVisitEvent.orderKey;
						if (patch.unread === true && !isNewestVisit) {
							throw new StoreError({
								code: "stale_visit_order",
								message: `Out-of-order unread request "${request.requestId}" precedes latest visit order "${String(lastVisitEvent?.orderKey)}"`,
							});
						}
						if (isNewestVisit) {
							tx.run(
								`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
								 VALUES (?, 'visit_order', ?, ?, ?, ?, ?)`,
								nowMs,
								meta.host_id,
								meta.placement_epoch,
								meta.writer_epoch,
								meta.next_commit_seq,
								canonicalJson({ visitOrderKey: incomingOrderKey }),
							);
							if (patch.unread === true) {
								const latestEntry = tx.get<{ readonly created_ms: number }>(
									"SELECT created_ms FROM thread_entries ORDER BY id DESC LIMIT 1",
								);
								if (latestEntry) {
									nextLastVisitedMs = Math.max(0, latestEntry.created_ms - 1);
								}
							} else if (patch.lastVisitedMs !== undefined) {
								nextLastVisitedMs = Math.max(
									meta.last_visited_ms ?? patch.lastVisitedMs,
									patch.lastVisitedMs,
								);
							}
						}
					}

					const nextRevision = meta.next_commit_seq;
					tx.run(
						`UPDATE thread_meta SET
							title = ?,
							title_source = ?,
							pinned = ?,
							pin_order_key = ?,
							lifecycle = ?,
							archived_ms = ?,
							access_json = ?,
							compaction_profile = ?,
							inference_profile_id = ?,
							last_visited_ms = ?,
							next_commit_seq = ?,
							updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						nextTitle,
						nextTitleSource,
						nextPinned,
						nextPinOrderKey,
						nextLifecycle,
						nextArchivedMs,
						patch.accessJson ?? meta.access_json,
						patch.compactionProfile ?? meta.compaction_profile,
						patch.inferenceProfileId !== undefined
							? patch.inferenceProfileId
							: meta.inference_profile_id,
						nextLastVisitedMs,
						nextRevision + 1,
						nowMs,
					);

					const eventKind =
						patch.lifecycle === "archived"
							? "archive"
							: patch.lifecycle === "active" && meta.lifecycle === "archived"
								? "unarchive"
								: "patch";
					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, ?, ?, ?, ?, ?, ?)`,
						nowMs,
						eventKind,
						meta.host_id,
						meta.placement_epoch,
						meta.writer_epoch,
						nextRevision,
						canonicalJson({
							requestId: request.requestId,
							payloadDigest,
							revision: nextRevision,
							titleUpdated,
						}),
					);

					tx.run(
						`INSERT INTO thread_requests(request_id, digest, state, result_json, created_ms)
						 VALUES (?, ?, 'committed', ?, ?)`,
						request.requestId,
						payloadDigest,
						canonicalJson({ revision: nextRevision, titleUpdated }),
						nowMs,
					);

					const updatedMeta = readMetaSync(tx);
					return {
						applied: true,
						duplicate: false,
						revision: nextRevision,
						titleUpdated,
						summary: metaToMirrorSummary(updatedMeta, nowMs),
					};
				},
				{ checkFence },
			);

			let mirrorWarning: string | undefined;
			if (request.threadDirectory !== undefined) {
				try {
					publishThreadMirrorSync(resolve(request.threadDirectory), outcome.summary);
				} catch (error) {
					// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): never report a committed metadata patch as failed when only best-effort mirror publication fails; surface mirrorWarning cleanly.
					mirrorWarning = error instanceof Error ? error.message : String(error);
				}
			}

			return {
				applied: outcome.applied,
				duplicate: outcome.duplicate,
				payloadDigest,
				revision: outcome.revision,
				titleUpdated: outcome.titleUpdated,
				summary: outcome.summary,
				...(mirrorWarning !== undefined ? { mirrorWarning } : {}),
			};
		});

	return {
		createThread,
		forkThread,
		classifyPristine,
		rewindBranch,
		patchMetadata,
	};
}

export function makeCopyServiceLayer(options?: {
	readonly reader?: IsolatedReaderService;
}): Layer.Layer<CopyService> {
	return Layer.succeed(CopyService, makeCopyService(options));
}

export const CopyServiceLive: Layer.Layer<CopyService> = makeCopyServiceLayer();
