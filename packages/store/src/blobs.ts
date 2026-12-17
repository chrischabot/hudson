import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { createSha256, hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { BLOB_SIZE_LIMITS } from "@hudson/protocol/limits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	FenceSupersededError,
	type PlacementState,
	PrivatePathError,
	type StorageFailure,
	StoreError,
} from "./errors.ts";
import {
	assertPrivateDirectorySync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	publishContentAddressedSync,
	syncDirectorySync,
	writeAllSync,
} from "./fs.ts";
import { ThreadJournal, type ThreadJournalService } from "./journal.ts";
import type { FenceCheckFn, SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "./sqlite.ts";
import { requireFreeSpaceSync } from "./volume.ts";

const MAX_BLOB_BYTES = BLOB_SIZE_LIMITS.directMessageBytes;
const DEFAULT_UNREFERENCED_RETENTION_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_TOOL_OUTPUT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const BUCKET_RE = /^[a-f0-9]{2}$/u;
const STAGED_UPLOAD_RE = /^upload-[a-zA-Z0-9_-]+$/u;
const BLOB_URI_RE = /^blob:([a-f0-9]{64})$/u;
const CHUNK_BYTES = 64 * 1_024;
const TEXT_MEDIA_TYPE = "text/plain; charset=utf-8";
const textEncoder = new TextEncoder();
const OUTPUT_ROLES: ReadonlySet<string> = new Set(["full_output", "command_output"]);
const INSERT_REF_SQL =
	"INSERT INTO thread_blob_refs(entry_id, sha256, role) VALUES (?, ?, ?) ON CONFLICT(entry_id, sha256, role) DO NOTHING";
const SELECT_BLOB_SQL = "SELECT * FROM thread_blobs WHERE sha256 = ?";
const LIVE_PAYLOAD_QUERIES = [
	"SELECT payload_json FROM thread_carry WHERE applied_ms IS NULL",
	"SELECT payload_json FROM thread_submissions WHERE status IN ('queued', 'placed')",
	`SELECT r.payload_json FROM thread_documents d
	 JOIN thread_doc_revisions r ON r.document_id = d.id
	 WHERE d.retired_seq IS NULL AND d.kind IN ('hudson.inbox', 'hudson.patch-journal')`,
] as const;
const COLLECTIBLE_BLOBS_SQL = `SELECT b.sha256 FROM thread_blobs b
	 WHERE (
	   (b.expires_ms IS NOT NULL AND b.expires_ms <= ?)
	   OR (
	     b.created_ms <= ?
	     AND NOT EXISTS (SELECT 1 FROM thread_blob_refs r WHERE r.sha256 = b.sha256)
	     AND NOT EXISTS (SELECT 1 FROM thread_commands c WHERE c.out_sha256 = b.sha256)
	   )
	 )
	 ORDER BY b.sha256 ASC`;

interface HeldPermit {
	readonly ownerFiberId: number | undefined;
	active: boolean;
}

const HeldAdmissionPermits = Context.Reference<ReadonlyMap<symbol, HeldPermit>>(
	"@hudson/store/BlobStore/HeldAdmissionPermits",
	{ defaultValue: () => new Map<symbol, HeldPermit>() },
);

export type BlobOrigin = "upload" | "derived" | "tool_output" | "tool_file";
export type BlobRole =
	| "attachment"
	| "image_original"
	| "image_fitted"
	| "full_output"
	| "transcript"
	| "command_output";

export interface BlobMetadata {
	readonly mediaType: string;
	readonly origin: BlobOrigin;
	readonly name?: string;
	readonly width?: number;
	readonly height?: number;
	readonly expiresMs?: number;
}

export interface RegisteredBlob extends BlobMetadata {
	readonly sha256: string;
	readonly bytes: number;
}

export interface StagedUpload {
	readonly uploadPath: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly name?: string;
	readonly width?: number;
	readonly height?: number;
}

export type BlobSource = Uint8Array | AsyncIterable<Uint8Array> | string;

export type BlobReadResult =
	| {
			readonly status: "available";
			readonly ref: RegisteredBlob;
			readonly bytes: Uint8Array<ArrayBuffer>;
	  }
	| { readonly status: "unavailable" | "expired"; readonly detail: string };

export type CommandOutputReadResult =
	| {
			readonly status: "available";
			readonly cmdId: string;
			readonly callId: string;
			readonly ref: RegisteredBlob;
			readonly bytes: Uint8Array<ArrayBuffer>;
	  }
	| {
			readonly status: "running" | "left_behind" | "expired" | "unavailable";
			readonly cmdId: string;
			readonly detail: string;
	  };

export interface BlobRepairWarning {
	readonly entryId: number;
	readonly sha256?: string;
	readonly role?: string;
	readonly code: string;
	readonly message: string;
}

export interface BlobRepairReport {
	readonly scannedEntries: number;
	readonly repairedRefs: number;
	readonly retainedEntries: readonly number[];
	readonly warnings: readonly BlobRepairWarning[];
}

export interface BlobCollectionReport {
	readonly deletedHashes: readonly string[];
	readonly unlinkedOrphans: readonly string[];
	readonly repairedRefs: number;
	readonly repairWarnings: readonly BlobRepairWarning[];
}

export interface BlobStoreOptions {
	readonly threadDir: string;
	readonly connection: SqliteConnection;
	readonly journal: ThreadJournalService;
	readonly maxBlobBytes?: number;
	readonly unreferencedRetentionMs?: number;
	readonly toolOutputRetentionMs?: number;
}

interface RefOptions {
	readonly entryId?: number;
	readonly role?: BlobRole;
}

export interface BlobStoreService {
	readonly threadDir: string;
	readonly put: (
		source: BlobSource,
		metadata: BlobMetadata,
		options?: RefOptions,
	) => Effect.Effect<RegisteredBlob, StorageFailure>;
	readonly adopt: (
		upload: StagedUpload,
		options?: RefOptions,
	) => Effect.Effect<RegisteredBlob, StorageFailure>;
	readonly register: (
		refs: readonly RegisteredBlob[],
	) => Effect.Effect<readonly RegisteredBlob[], StorageFailure>;
	readonly attachRef: (
		entryId: number,
		sha256: string,
		role: BlobRole,
	) => Effect.Effect<void, StorageFailure>;
	readonly retainCommandOutput: (input: {
		readonly cmdId: string;
		readonly source: BlobSource;
		readonly mediaType?: string;
		readonly entryId?: number;
		readonly expiresMs?: number;
	}) => Effect.Effect<RegisteredBlob, StorageFailure>;
	readonly retainFullOutputs: (
		entryId: number,
		details: unknown,
	) => Effect.Effect<readonly string[], StorageFailure>;
	readonly retainTranscriptText: (
		entryId: number,
		model: unknown,
	) => Effect.Effect<readonly string[], StorageFailure>;
	readonly stat: (sha256: string) => Effect.Effect<RegisteredBlob | null, StorageFailure>;
	readonly read: (sha256: string) => Effect.Effect<BlobReadResult, StorageFailure>;
	readonly readCommandOutput: (
		conversationId: number,
		cmdId: string,
	) => Effect.Effect<CommandOutputReadResult, StorageFailure>;
	readonly repairReferencesOnReopen: (
		entryIds?: readonly number[],
	) => Effect.Effect<BlobRepairReport, never>;
	readonly collectIdle: (options?: {
		readonly liveHashes?: ReadonlySet<string>;
	}) => Effect.Effect<BlobCollectionReport, StorageFailure>;
	readonly withAdmissionPermit: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | StoreError, R>;
}

export class BlobStore extends Context.Service<BlobStore, BlobStoreService>()(
	"@hudson/store/BlobStore",
) {}

interface BlobRow {
	readonly sha256: string;
	readonly bytes: number;
	readonly media_type: string;
	readonly name: string | null;
	readonly origin: BlobOrigin;
	readonly width: number | null;
	readonly height: number | null;
	readonly created_ms: number;
	readonly expires_ms: number | null;
}

interface CommandRow {
	readonly cmd_id: string;
	readonly call_id: string;
	readonly state: "admitted" | "running" | "exited" | "interrupted" | "unknown";
	readonly out_sha256: string | null;
}

interface BlobRef {
	readonly entryId: number;
	readonly sha256: string;
	readonly role: string;
	readonly fromPayload: boolean;
}

type BlobFileStatus = "ok" | "missing" | "corrupt";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
	if (error instanceof PrivatePathError) return isErrno(error.cause, code);
	return error instanceof Error && "code" in error && error.code === code;
}

function toFailure(error: unknown, message: string): StorageFailure {
	return error instanceof StoreError ||
		error instanceof PrivatePathError ||
		error instanceof FenceSupersededError
		? error
		: new StoreError({
				code: "blob_error",
				message: `${message}: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			});
}

function attempt<A>(run: () => A, message: string): Effect.Effect<A, StorageFailure> {
	return Effect.try({ try: run, catch: (error) => toFailure(error, message) });
}

function isExpired(row: { readonly expires_ms: number | null }, nowMs: number): boolean {
	return row.expires_ms !== null && row.expires_ms <= nowMs;
}

function assertSha256(sha256: string): void {
	if (!SHA256_RE.test(sha256)) {
		throw new StoreError({
			code: "invalid_blob_sha256",
			message: `Invalid blob SHA-256 digest: ${sha256}`,
		});
	}
}

function assertBlobSize(bytes: number, maxBytes: number): void {
	if (!Number.isSafeInteger(bytes) || bytes < 0) {
		throw new StoreError({ code: "invalid_blob_size", message: `Invalid blob size: ${bytes}` });
	}
	if (bytes > maxBytes) {
		throw new StoreError({
			code: "too_large",
			message: `Blob size ${bytes} exceeds maximum ${maxBytes} bytes`,
		});
	}
}

function assertMediaType(mediaType: string): void {
	if (mediaType.length === 0 || mediaType.length > 255 || /\p{Cc}/u.test(mediaType)) {
		throw new StoreError({
			code: "invalid_media_type",
			message: `Invalid blob media type: ${JSON.stringify(mediaType)}`,
		});
	}
}

function assertBlobRef(
	ref: {
		readonly sha256: string;
		readonly bytes: number;
		readonly mediaType: string;
		readonly expiresMs?: number;
	},
	maxBytes: number,
): void {
	assertSha256(ref.sha256);
	assertBlobSize(ref.bytes, maxBytes);
	assertMediaType(ref.mediaType);
	if (ref.expiresMs !== undefined && (!Number.isSafeInteger(ref.expiresMs) || ref.expiresMs < 0)) {
		throw new StoreError({
			code: "invalid_blob_expiry",
			message: `Invalid blob expiration timestamp: ${ref.expiresMs}`,
		});
	}
}

export function resolveBlobPath(threadDir: string, sha256: string): string {
	assertSha256(sha256);
	return join(threadDir, "blobs", sha256.slice(0, 2), sha256);
}

function extractFullOutputDigests(details: unknown): readonly string[] {
	if (!isObjectRecord(details)) return [];
	const candidates: unknown[] = [];
	if (isObjectRecord(details.truncation)) {
		candidates.push(details.truncation.reference);
		if (Array.isArray(details.truncation.references)) {
			candidates.push(...details.truncation.references);
		}
	}
	if (Array.isArray(details.savedOutputs)) {
		for (const saved of details.savedOutputs) {
			if (isObjectRecord(saved)) candidates.push(saved.reference);
		}
	}
	if (isObjectRecord(details.outputBlob) && typeof details.outputBlob.hash === "string") {
		candidates.push(`blob:${details.outputBlob.hash}`);
	}
	if (Array.isArray(details.media)) {
		for (const item of details.media) {
			if (isObjectRecord(item) && typeof item.sha256 === "string") {
				candidates.push(`blob:${item.sha256}`);
			}
		}
	}
	const digests = new Set<string>();
	for (const candidate of candidates) {
		const match = typeof candidate === "string" ? BLOB_URI_RE.exec(candidate) : null;
		if (match?.[1]) digests.add(match[1]);
	}
	return Array.from(digests);
}

function toolResultMessages(model: unknown): readonly Record<string, unknown>[] {
	if (!Array.isArray(model)) return [];
	return model.filter(
		(message): message is Record<string, unknown> =>
			isObjectRecord(message) && (message.role === "toolResult" || message.role === "tool_result"),
	);
}

function rowToRegisteredBlob(row: BlobRow): RegisteredBlob {
	return {
		sha256: row.sha256,
		bytes: row.bytes,
		mediaType: row.media_type,
		origin: row.origin,
		...(row.name !== null ? { name: row.name } : {}),
		...(row.width !== null ? { width: row.width } : {}),
		...(row.height !== null ? { height: row.height } : {}),
		...(row.expires_ms !== null ? { expiresMs: row.expires_ms } : {}),
	};
}

function blobFileLocationSync(threadDir: string, sha256: string): { root: string; file: string } {
	assertSha256(sha256);
	const root = assertPrivateDirectorySync(join(threadDir, "blobs")).canonicalPath;
	const bucket = join(root, sha256.slice(0, 2));
	assertPrivateDirectorySync(bucket, root);
	return { root, file: join(bucket, sha256) };
}

function openBlobFdSync(threadDir: string, sha256: string): number | undefined {
	try {
		const { root, file } = blobFileLocationSync(threadDir, sha256);
		return openPrivateFileSync(file, constants.O_RDONLY, root);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return undefined;
		throw error;
	}
}

function unlinkIfPresentSync(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
}

function removePublishedBlobSync(threadDir: string, sha256: string): void {
	try {
		unlinkIfPresentSync(blobFileLocationSync(threadDir, sha256).file);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
}

function readAndVerifyFdSync(
	fd: number,
	expected: { readonly sha256: string; readonly bytes: number },
): Uint8Array<ArrayBuffer> {
	const size = fstatSync(fd).size;
	if (size !== expected.bytes) {
		throw new StoreError({
			code: "blob_size_mismatch",
			message: `Blob ${expected.sha256} size ${size} disagrees with expected ${expected.bytes}`,
		});
	}
	const output = new Uint8Array(new ArrayBuffer(expected.bytes));
	let offset = 0;
	while (offset < expected.bytes) {
		const readBytes = readSync(
			fd,
			output,
			offset,
			Math.min(CHUNK_BYTES, expected.bytes - offset),
			offset,
		);
		if (readBytes <= 0) {
			throw new StoreError({
				code: "blob_truncated",
				message: `Blob ${expected.sha256} truncated at byte ${offset} of ${expected.bytes}`,
			});
		}
		offset += readBytes;
	}
	if (readSync(fd, Buffer.alloc(1), 0, 1, offset) > 0) {
		throw new StoreError({
			code: "blob_size_mismatch",
			message: `Blob ${expected.sha256} grew beyond expected ${expected.bytes} bytes`,
		});
	}
	const actualSha256 = hexEncode(sha256(output));
	if (actualSha256 !== expected.sha256) {
		throw new StoreError({
			code: "blob_digest_mismatch",
			message: `Blob ${expected.sha256} digest mismatch (computed ${actualSha256})`,
		});
	}
	return output;
}

function readVerifiedBlobSync(
	threadDir: string,
	expected: { readonly sha256: string; readonly bytes: number },
): Uint8Array<ArrayBuffer> | undefined {
	const fd = openBlobFdSync(threadDir, expected.sha256);
	if (fd === undefined) return undefined;
	try {
		return readAndVerifyFdSync(fd, expected);
	} finally {
		closeSync(fd);
	}
}

function blobFileStatusSync(
	threadDir: string,
	expected: { readonly sha256: string; readonly bytes: number },
	verifyDigest: boolean,
): BlobFileStatus {
	const fd = openBlobFdSync(threadDir, expected.sha256);
	if (fd === undefined) return "missing";
	try {
		if (!verifyDigest) return fstatSync(fd).size === expected.bytes ? "ok" : "missing";
		readAndVerifyFdSync(fd, expected);
		return "ok";
	} catch {
		return "corrupt";
	} finally {
		closeSync(fd);
	}
}

function publishStagedFileSync(
	blobsRoot: string,
	stagedPath: string,
	expected: { readonly sha256: string; readonly bytes: number },
): void {
	const bucket = ensurePrivateDirectorySync(join(blobsRoot, expected.sha256.slice(0, 2)), {
		stopAt: blobsRoot,
	}).canonicalPath;
	const finalPath = join(bucket, expected.sha256);
	try {
		linkSync(stagedPath, finalPath);
	} catch (error) {
		if (!isErrno(error, "EEXIST")) throw error;
		// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): on EEXIST reuse verify the full SHA-256 digest so corrupt existing blobs are never silently reused.
		const existing = openPrivateFileSync(finalPath, constants.O_RDONLY, blobsRoot);
		try {
			readAndVerifyFdSync(existing, expected);
		} finally {
			closeSync(existing);
		}
	}
	// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): fsync the bucket directory after publishing the content-addressed link and before recording DB references.
	syncDirectorySync(bucket);
}

function adoptStagedUploadSync(
	threadDir: string,
	upload: StagedUpload,
	maxBytes: number,
): RegisteredBlob {
	const thread = assertPrivateDirectorySync(threadDir).canonicalPath;
	const blobsRoot = ensurePrivateDirectorySync(join(thread, "blobs"), {
		stopAt: thread,
	}).canonicalPath;
	const tmp = assertPrivateDirectorySync(join(thread, "tmp"), thread).canonicalPath;
	const uploadName = basename(upload.uploadPath);
	const stagedPath = join(tmp, uploadName);
	if (
		!STAGED_UPLOAD_RE.test(uploadName) ||
		![stagedPath, join(resolve(threadDir, "tmp"), uploadName), uploadName].includes(
			upload.uploadPath,
		)
	) {
		throw new StoreError({
			code: "invalid_upload_path",
			message: `Staged upload path is outside the thread staging directory: ${upload.uploadPath}`,
		});
	}
	const blob: RegisteredBlob = {
		sha256: upload.sha256,
		bytes: upload.bytes,
		mediaType: upload.mediaType,
		origin: "upload",
		...(upload.name !== undefined ? { name: upload.name } : {}),
		...(upload.width !== undefined ? { width: upload.width } : {}),
		...(upload.height !== undefined ? { height: upload.height } : {}),
	};

	let fd: number | undefined;
	try {
		fd = openPrivateFileSync(stagedPath, constants.O_RDONLY, thread);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
	if (fd === undefined) {
		assertBlobRef(upload, maxBytes);
		if (readVerifiedBlobSync(thread, upload) === undefined) {
			throw new StoreError({
				code: "staged_upload_missing",
				message: `Staged upload file is missing: ${upload.uploadPath}`,
			});
		}
		return blob;
	}

	const staged = fstatSync(fd, { bigint: true });
	try {
		assertBlobRef(upload, maxBytes);
		try {
			readAndVerifyFdSync(fd, upload);
		} catch (error) {
			throw new StoreError({
				code: "upload_mismatch",
				message: `Staged upload verification failed for ${upload.sha256}: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			});
		}
		if (readVerifiedBlobSync(thread, upload) === undefined) {
			const current = lstatSync(stagedPath, { bigint: true, throwIfNoEntry: false });
			if (current?.dev !== staged.dev || current.ino !== staged.ino) {
				throw new StoreError({
					code: "upload_mismatch",
					message: `Staged upload inode was replaced before publish: ${upload.uploadPath}`,
				});
			}
			fsyncSync(fd);
			publishStagedFileSync(blobsRoot, stagedPath, upload);
		}
		return blob;
	} finally {
		closeSync(fd);
		// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): remove the staged upload from tmp/ on every path once it has been opened, but only while it is still the inode we verified.
		const current = lstatSync(stagedPath, { bigint: true, throwIfNoEntry: false });
		if (current?.dev === staged.dev && current.ino === staged.ino) unlinkIfPresentSync(stagedPath);
	}
}

function upsertBlobRowSync(tx: SqliteSyncTx, ref: RegisteredBlob, nowMs: number): RegisteredBlob {
	tx.run(
		`INSERT INTO thread_blobs(sha256, bytes, media_type, name, origin, width, height, created_ms, expires_ms)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(sha256) DO UPDATE SET
		   expires_ms = excluded.expires_ms,
		   origin = CASE WHEN excluded.expires_ms IS NULL THEN excluded.origin ELSE thread_blobs.origin END
		 WHERE thread_blobs.bytes = excluded.bytes
		   AND thread_blobs.expires_ms IS NOT NULL
		   AND (
		     excluded.expires_ms IS NULL
		     OR (thread_blobs.expires_ms <= excluded.created_ms AND excluded.expires_ms > thread_blobs.expires_ms)
		   )`,
		ref.sha256,
		ref.bytes,
		ref.mediaType,
		ref.name ?? null,
		ref.origin,
		ref.width ?? null,
		ref.height ?? null,
		nowMs,
		ref.expiresMs ?? null,
	);
	const stored = tx.get<BlobRow>(SELECT_BLOB_SQL, ref.sha256);
	if (stored?.bytes !== ref.bytes) {
		throw new StoreError({
			code: "blob_size_mismatch",
			message: `Registered blob size mismatch for ${ref.sha256}: expected ${ref.bytes}, stored ${stored?.bytes}`,
		});
	}
	return rowToRegisteredBlob(stored);
}

function payloadBlobRefs(
	payloadJson: string,
): readonly { readonly sha256: string; readonly role: BlobRole }[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(payloadJson);
	} catch {
		return undefined;
	}
	if (!isObjectRecord(parsed)) return undefined;
	const refs: { readonly sha256: string; readonly role: BlobRole }[] = [];
	const add = (sha256: unknown, role: BlobRole) => {
		if (typeof sha256 === "string" && SHA256_RE.test(sha256)) refs.push({ sha256, role });
	};
	const data = isObjectRecord(parsed.data) ? parsed.data : parsed;
	if (Array.isArray(data.attachmentRefs)) {
		for (const item of data.attachmentRefs) {
			if (!isObjectRecord(item)) continue;
			const role =
				item.role === "image_original" || item.role === "image_fitted" ? item.role : "attachment";
			add(item.sha256, role);
		}
	}
	if (Array.isArray(data.attachments)) {
		for (const item of data.attachments) {
			if (isObjectRecord(item)) add(item.sha256, "attachment");
		}
	}
	for (const message of toolResultMessages(parsed.messages ?? parsed.model)) {
		for (const digest of extractFullOutputDigests(message.details)) add(digest, "full_output");
	}
	return refs;
}

function gatherBlobRefsSync(
	tx: SqliteReadSyncTx,
	entryIds: readonly number[] | undefined,
): {
	readonly scanned: number;
	readonly malformed: readonly number[];
	readonly refs: readonly BlobRef[];
} {
	type EntryRow = { readonly id: number; readonly payload_json: string };
	const entries =
		entryIds === undefined
			? tx.all<EntryRow>("SELECT id, payload_json FROM thread_entries ORDER BY id ASC")
			: Array.from(new Set(entryIds)).flatMap(
					(id) =>
						tx.get<EntryRow>("SELECT id, payload_json FROM thread_entries WHERE id = ?", id) ?? [],
				);
	const refs = new Map<string, BlobRef>();
	const malformed: number[] = [];
	for (const entry of entries) {
		const extracted = payloadBlobRefs(entry.payload_json);
		if (!extracted) {
			malformed.push(entry.id);
			continue;
		}
		for (const ref of extracted) {
			refs.set(`${entry.id}:${ref.sha256}:${ref.role}`, {
				entryId: entry.id,
				...ref,
				fromPayload: true,
			});
		}
	}
	for (const row of tx.all<{
		readonly entry_id: number;
		readonly sha256: string;
		readonly role: string;
	}>("SELECT entry_id, sha256, role FROM thread_blob_refs ORDER BY entry_id ASC, sha256 ASC")) {
		const key = `${row.entry_id}:${row.sha256}:${row.role}`;
		if (!refs.has(key)) {
			refs.set(key, {
				entryId: row.entry_id,
				sha256: row.sha256,
				role: row.role,
				fromPayload: false,
			});
		}
	}
	return { scanned: entries.length, malformed, refs: Array.from(refs.values()) };
}

function repairRefsSync(
	tx: SqliteSyncTx,
	entryIds: readonly number[] | undefined,
	nowMs: number,
	fileStatus: (row: BlobRow) => BlobFileStatus,
): BlobRepairReport {
	const { scanned, malformed, refs } = gatherBlobRefsSync(tx, entryIds);
	const warnings: BlobRepairWarning[] = malformed.map((entryId) => ({
		entryId,
		code: "malformed_entry_payload",
		message: `Retained entry ${entryId} despite malformed payload during blob reference repair`,
	}));
	const warn = (ref: BlobRef, code: string, problem: string) =>
		warnings.push({
			entryId: ref.entryId,
			sha256: ref.sha256,
			role: ref.role,
			code,
			message: `Retained entry ${ref.entryId}: ${problem}`,
		});
	let repairedRefs = 0;
	for (const ref of refs) {
		const row = tx.get<BlobRow>(SELECT_BLOB_SQL, ref.sha256);
		if (!row) {
			if (!OUTPUT_ROLES.has(ref.role)) {
				warn(ref, "missing_blob_row", `referenced blob ${ref.sha256} is missing from thread_blobs`);
			}
			continue;
		}
		if (!isExpired(row, nowMs)) {
			const status = fileStatus(row);
			if (status === "missing") {
				warn(ref, "missing_blob_file", `blob file ${ref.sha256} is unavailable on disk`);
			} else if (status === "corrupt") {
				warn(ref, "corrupt_blob_file", `blob file ${ref.sha256} failed SHA-256 verification`);
			}
		}
		if (ref.fromPayload)
			repairedRefs += tx.run(INSERT_REF_SQL, ref.entryId, ref.sha256, ref.role).changes;
	}
	return {
		scannedEntries: scanned,
		repairedRefs,
		retainedEntries: Array.from(new Set(warnings.map((warning) => warning.entryId))),
		warnings,
	};
}

function collectHashes(value: unknown, out: Set<string>): void {
	if (typeof value === "string") {
		const hash = SHA256_RE.test(value) ? value : BLOB_URI_RE.exec(value)?.[1];
		if (hash) out.add(hash);
	} else if (Array.isArray(value)) {
		for (const item of value) collectHashes(item, out);
	} else if (isObjectRecord(value)) {
		for (const [key, item] of Object.entries(value)) {
			if ((key === "sha256" || key === "hash" || key === "outSha256") && typeof item === "string") {
				if (SHA256_RE.test(item)) out.add(item);
			} else {
				collectHashes(item, out);
			}
		}
	}
}

function liveReferencedHashesSync(tx: SqliteSyncTx, callerLive: ReadonlySet<string>): Set<string> {
	const live = new Set(callerLive);
	for (const row of tx.all<{ readonly out_sha256: string }>(
		"SELECT out_sha256 FROM thread_commands WHERE out_sha256 IS NOT NULL AND state IN ('admitted', 'running', 'unknown')",
	)) {
		if (SHA256_RE.test(row.out_sha256)) live.add(row.out_sha256);
	}
	for (const sql of LIVE_PAYLOAD_QUERIES) {
		for (const row of tx.all<{ readonly payload_json: string }>(sql)) {
			try {
				collectHashes(JSON.parse(row.payload_json), live);
			} catch {
				// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): an unparseable pending payload contributes no live hashes; its own owner reports the corruption.
			}
		}
	}
	return live;
}

function orphanBlobFilesSync(
	threadDir: string,
	isProtected: (sha256: string) => boolean,
	cutoffMs: number,
): readonly string[] {
	const blobsDir = join(threadDir, "blobs");
	if (!lstatSync(blobsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
	const root = assertPrivateDirectorySync(blobsDir).canonicalPath;
	const orphans: string[] = [];
	for (const bucket of readdirSync(root)) {
		if (!BUCKET_RE.test(bucket)) continue;
		const bucketPath = join(root, bucket);
		assertPrivateDirectorySync(bucketPath, root);
		for (const sha256 of readdirSync(bucketPath)) {
			if (!SHA256_RE.test(sha256) || !sha256.startsWith(bucket) || isProtected(sha256)) continue;
			const stat = lstatSync(join(bucketPath, sha256), { throwIfNoEntry: false });
			if (stat?.isFile() && stat.mtimeMs <= cutoffMs) orphans.push(sha256);
		}
	}
	return orphans;
}

function makeFenceCheck(journal: ThreadJournalService): FenceCheckFn {
	return (tx) => {
		const meta = tx.get<{
			readonly thread_id: string;
			readonly writer_epoch: number;
			readonly placement_epoch: number;
			readonly placement_state: PlacementState;
		}>(
			"SELECT thread_id, writer_epoch, placement_epoch, placement_state FROM thread_meta WHERE singleton = 1",
		);
		if (!meta) {
			throw new StoreError({
				code: "missing_thread_meta",
				message: "thread_meta singleton row is missing during blob fence check",
			});
		}
		const expectedWriterEpoch = journal.writerEpoch;
		const expectedPlacementEpoch = journal.placementEpoch();
		if (
			meta.writer_epoch !== expectedWriterEpoch ||
			meta.placement_epoch !== expectedPlacementEpoch ||
			meta.placement_state !== journal.placementState() ||
			meta.placement_state === "released"
		) {
			throw new FenceSupersededError({
				message: `Thread ${meta.thread_id} writer fence superseded during blob write`,
				expectedWriterEpoch,
				actualWriterEpoch: meta.writer_epoch,
				expectedPlacementEpoch,
				actualPlacementEpoch: meta.placement_epoch,
				placementState: meta.placement_state,
			});
		}
	};
}

interface ChunkReader {
	readonly sizeHint: number;
	readonly next: Effect.Effect<Uint8Array | undefined, StorageFailure>;
}

function fileChunkReader(
	path: string,
	maxBytes: number,
): Effect.Effect<ChunkReader, StorageFailure, Scope.Scope> {
	return Effect.acquireRelease(
		attempt(() => {
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile()) {
					throw new StoreError({
						code: "invalid_blob_source",
						message: `Blob source is not a regular file: ${path}`,
					});
				}
				assertBlobSize(stat.size, maxBytes);
				return { fd, size: stat.size };
			} catch (error) {
				closeSync(fd);
				throw error;
			}
		}, "Failed to open blob source file"),
		({ fd }) => Effect.sync(() => closeSync(fd)),
	).pipe(
		Effect.map(({ fd, size }) => {
			const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
			return {
				sizeHint: size,
				next: attempt(() => {
					const n = readSync(fd, buffer, 0, buffer.length, null);
					return n === 0 ? undefined : buffer.subarray(0, n);
				}, "Failed to read blob source file"),
			};
		}),
	);
}

function iterableChunkReader(
	source: AsyncIterable<Uint8Array>,
): Effect.Effect<ChunkReader, never, Scope.Scope> {
	const iterator = source[Symbol.asyncIterator]();
	return Effect.acquireRelease(
		Effect.succeed<ChunkReader>({
			sizeHint: 0,
			next: Effect.tryPromise({
				try: () => iterator.next(),
				catch: (error) => toFailure(error, "Blob source stream failed"),
			}).pipe(Effect.map((result) => (result.done ? undefined : result.value))),
		}),
		(_, exit) =>
			Exit.isSuccess(exit)
				? Effect.void
				: Effect.sync(() => {
						iterator.return?.().catch(() => undefined);
					}),
	);
}

export function makeBlobStore(options: BlobStoreOptions): Effect.Effect<BlobStoreService> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): serialize idle garbage collection with blob staging, upload adoption, and input admission via a re-entrant fiber-scoped Semaphore.
		const semaphore = yield* Semaphore.make(1);
		const permitToken = Symbol("BlobStoreAdmissionPermit");
		const maxBytes = options.maxBlobBytes ?? MAX_BLOB_BYTES;
		const unreferencedRetentionMs =
			options.unreferencedRetentionMs ?? DEFAULT_UNREFERENCED_RETENTION_MS;
		const toolOutputRetentionMs = options.toolOutputRetentionMs ?? DEFAULT_TOOL_OUTPUT_RETENTION_MS;
		const { threadDir, connection } = options;
		const checkFence = makeFenceCheck(options.journal);
		const now = () => clock.currentTimeMillisUnsafe();

		const withPermit = <A, E, R>(
			effect: Effect.Effect<A, E, R>,
		): Effect.Effect<A, E | StoreError, R> =>
			Effect.gen(function* () {
				const fiberId = Fiber.getCurrent()?.id;
				const held = yield* HeldAdmissionPermits;
				const inherited = held.get(permitToken);
				// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): the holder fiber may re-enter; a child fiber that inherits an active permit fails fast instead of deadlocking on the semaphore, and once the parent releases normal acquisition resumes.
				if (inherited?.active) {
					if (inherited.ownerFiberId === fiberId) return yield* effect;
					return yield* new StoreError({
						code: "reentrant_call_from_child_fiber",
						message:
							"BlobStore admission permit cannot be re-entered from a child fiber while the parent fiber holds it",
					});
				}
				const permit: HeldPermit = { ownerFiberId: fiberId, active: true };
				return yield* semaphore.withPermit(
					effect.pipe(
						Effect.provideService(HeldAdmissionPermits, new Map(held).set(permitToken, permit)),
						Effect.ensuring(
							Effect.sync(() => {
								permit.active = false;
							}),
						),
					),
				);
			});

		const write = <A>(fn: (tx: SqliteSyncTx) => A) => connection.writeImmediate(fn, { checkFence });

		const stage = (
			source: BlobSource,
		): Effect.Effect<{ sha256: string; bytes: number }, StorageFailure> =>
			Effect.scoped(
				Effect.gen(function* () {
					const dirs = yield* attempt(() => {
						const thread = assertPrivateDirectorySync(threadDir).canonicalPath;
						return {
							thread,
							blobs: ensurePrivateDirectorySync(join(thread, "blobs"), { stopAt: thread })
								.canonicalPath,
							tmp: ensurePrivateDirectorySync(join(thread, "tmp"), { stopAt: thread })
								.canonicalPath,
						};
					}, "Failed to prepare blob staging directories");
					if (source instanceof Uint8Array) {
						return yield* attempt(() => {
							assertBlobSize(source.byteLength, maxBytes);
							requireFreeSpaceSync(dirs.tmp, source.byteLength, { marginBytes: 0n });
							const published = publishContentAddressedSync(dirs.blobs, source);
							return { sha256: published.sha256, bytes: published.size };
						}, "Failed to stage content-addressed blob");
					}
					const reader =
						typeof source === "string"
							? yield* fileChunkReader(source, maxBytes)
							: yield* iterableChunkReader(source);
					// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): the staging descriptor and .stage-*.tmp file are scope-owned, so failure or interruption of a stalled source always closes and unlinks them.
					const temp = yield* Effect.acquireRelease(
						attempt(() => {
							requireFreeSpaceSync(dirs.tmp, reader.sizeHint, { marginBytes: 0n });
							const path = join(dirs.tmp, `.stage-${hexEncode(randomBytes(10))}.tmp`);
							const fd = openPrivateFileSync(
								path,
								constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
								dirs.thread,
							);
							return { path, fd, open: true };
						}, "Failed to create blob staging file"),
						(temp) =>
							Effect.sync(() => {
								if (temp.open) closeSync(temp.fd);
								unlinkIfPresentSync(temp.path);
							}),
					);
					const hasher = createSha256();
					let bytes = 0;
					for (;;) {
						const chunk = yield* reader.next;
						if (chunk === undefined) break;
						bytes += chunk.byteLength;
						yield* attempt(() => {
							assertBlobSize(bytes, maxBytes);
							hasher.update(chunk);
							writeAllSync(temp.fd, chunk, temp.path);
						}, "Failed to write blob staging file");
					}
					return yield* attempt(() => {
						fsyncSync(temp.fd);
						closeSync(temp.fd);
						temp.open = false;
						const sha256 = hexEncode(hasher.digest());
						publishStagedFileSync(dirs.blobs, temp.path, { sha256, bytes });
						return { sha256, bytes };
					}, "Failed to publish staged blob");
				}),
			);

		const commitBlob = (ref: RegisteredBlob, attach?: RefOptions) =>
			write((tx) => {
				const committed = upsertBlobRowSync(tx, ref, now());
				if (attach?.entryId !== undefined) {
					tx.run(INSERT_REF_SQL, attach.entryId, committed.sha256, attach.role ?? "attachment");
				}
				return committed;
			});

		const put: BlobStoreService["put"] = (source, metadata, refOptions) =>
			withPermit(
				Effect.gen(function* () {
					yield* attempt(() => assertMediaType(metadata.mediaType), "Invalid blob metadata");
					// invariant(01-effect-v4-core-layers-protocol-store §PrivateFsLive): stage content-addressed bytes durably on disk BEFORE inserting DB rows.
					const staged = yield* stage(source);
					const expiresMs =
						metadata.expiresMs ??
						(metadata.origin === "tool_output" ? now() + toolOutputRetentionMs : undefined);
					const ref: RegisteredBlob = {
						...metadata,
						...staged,
						...(expiresMs !== undefined ? { expiresMs } : {}),
					};
					yield* attempt(() => assertBlobRef(ref, maxBytes), "Invalid blob metadata");
					return yield* commitBlob(ref, refOptions);
				}),
			);

		const adopt: BlobStoreService["adopt"] = (upload, refOptions) =>
			withPermit(
				attempt(
					() => adoptStagedUploadSync(threadDir, upload, maxBytes),
					"Failed to adopt staged upload",
				).pipe(Effect.flatMap((blob) => commitBlob(blob, refOptions))),
			);

		const register: BlobStoreService["register"] = (refs) =>
			withPermit(
				Effect.gen(function* () {
					yield* attempt(() => {
						for (const ref of refs) {
							assertBlobRef(ref, maxBytes);
							if (blobFileStatusSync(threadDir, ref, false) !== "ok") {
								throw new StoreError({
									code: "blob_file_missing",
									message: `Staged blob file must exist on disk before DB registration: ${ref.sha256}`,
								});
							}
						}
					}, "Blob pre-registration verification failed");
					return yield* write((tx) => refs.map((ref) => upsertBlobRowSync(tx, ref, now())));
				}),
			);

		const attachRef: BlobStoreService["attachRef"] = (entryId, sha256, role) =>
			withPermit(
				attempt(() => assertSha256(sha256), "Invalid blob reference").pipe(
					Effect.andThen(
						write((tx) => {
							const row = tx.get<BlobRow>(SELECT_BLOB_SQL, sha256);
							if (!row) {
								throw new StoreError({
									code: "missing_blob",
									message: `Cannot attach missing blob ${sha256} to entry ${entryId}`,
								});
							}
							if (blobFileStatusSync(threadDir, row, false) !== "ok") {
								throw new StoreError({
									code: "blob_file_missing",
									message: `Blob file ${sha256} is unavailable on disk`,
								});
							}
							tx.run(INSERT_REF_SQL, entryId, sha256, role);
						}),
					),
				),
			);

		const retainCommandOutput: BlobStoreService["retainCommandOutput"] = (input) =>
			withPermit(
				Effect.gen(function* () {
					const mediaType = input.mediaType ?? TEXT_MEDIA_TYPE;
					yield* attempt(() => assertMediaType(mediaType), "Invalid command output metadata");
					const staged = yield* stage(input.source);
					return yield* write((tx) => {
						const committed = upsertBlobRowSync(
							tx,
							{
								...staged,
								mediaType,
								origin: "tool_output",
								expiresMs: input.expiresMs ?? now() + toolOutputRetentionMs,
							},
							now(),
						);
						const updated = tx.run(
							"UPDATE thread_commands SET out_bytes = ?, out_sha256 = ? WHERE cmd_id = ?",
							committed.bytes,
							committed.sha256,
							input.cmdId,
						);
						if (updated.changes === 0) {
							throw new StoreError({
								code: "missing_command",
								message: `Cannot retain output for unknown command "${input.cmdId}"`,
							});
						}
						if (input.entryId !== undefined) {
							tx.run(INSERT_REF_SQL, input.entryId, committed.sha256, "command_output");
						}
						return committed;
					});
				}),
			);

		const attachExistingFullOutputs = (
			tx: SqliteSyncTx,
			entryId: number,
			digests: Iterable<string>,
		): string[] => {
			const retained: string[] = [];
			for (const digest of digests) {
				if (!tx.get<BlobRow>(SELECT_BLOB_SQL, digest)) continue;
				tx.run(INSERT_REF_SQL, entryId, digest, "full_output");
				retained.push(digest);
			}
			return retained;
		};

		const retainFullOutputs: BlobStoreService["retainFullOutputs"] = (entryId, details) => {
			const digests = extractFullOutputDigests(details);
			return digests.length === 0
				? Effect.succeed([])
				: withPermit(write((tx) => attachExistingFullOutputs(tx, entryId, digests)));
		};

		const retainTranscriptText: BlobStoreService["retainTranscriptText"] = (entryId, model) =>
			withPermit(
				Effect.gen(function* () {
					const messages = toolResultMessages(model);
					const fullDigests = new Set(
						messages.flatMap((message) => extractFullOutputDigests(message.details)),
					);
					const staged: { readonly sha256: string; readonly bytes: number }[] = [];
					for (const message of messages) {
						if (!Array.isArray(message.content)) continue;
						for (const part of message.content) {
							if (!isObjectRecord(part) || part.type !== "text" || typeof part.text !== "string")
								continue;
							const encoded = textEncoder.encode(part.text);
							if (encoded.byteLength === 0 || encoded.byteLength > maxBytes) continue;
							staged.push(yield* stage(encoded));
						}
					}
					return yield* write((tx) => {
						const hashes = new Set(attachExistingFullOutputs(tx, entryId, fullDigests));
						for (const item of staged) {
							upsertBlobRowSync(
								tx,
								{ ...item, mediaType: TEXT_MEDIA_TYPE, origin: "derived" },
								now(),
							);
							tx.run(INSERT_REF_SQL, entryId, item.sha256, "transcript");
							hashes.add(item.sha256);
						}
						return Array.from(hashes);
					});
				}),
			);

		const stat: BlobStoreService["stat"] = (sha256) =>
			attempt(() => assertSha256(sha256), "Invalid blob stat query").pipe(
				Effect.andThen(
					connection.readQueryOnly((tx) => {
						const row = tx.get<BlobRow>(SELECT_BLOB_SQL, sha256);
						return row &&
							!isExpired(row, now()) &&
							blobFileStatusSync(threadDir, row, false) === "ok"
							? rowToRegisteredBlob(row)
							: null;
					}),
				),
			);

		const read: BlobStoreService["read"] = (sha256) =>
			Effect.gen(function* () {
				yield* attempt(() => assertSha256(sha256), "Invalid blob read query");
				const row = yield* connection.readQueryOnly((tx) =>
					tx.get<BlobRow>(SELECT_BLOB_SQL, sha256),
				);
				if (!row) return { status: "unavailable", detail: "Blob is no longer registered" } as const;
				if (isExpired(row, now()))
					return { status: "expired", detail: "Blob has expired" } as const;
				const bytes = yield* attempt(
					() => readVerifiedBlobSync(threadDir, row),
					`Failed to read blob ${sha256}`,
				);
				return bytes === undefined
					? ({ status: "unavailable", detail: "Blob file is unavailable" } as const)
					: ({ status: "available", ref: rowToRegisteredBlob(row), bytes } as const);
			});

		const readCommandOutput: BlobStoreService["readCommandOutput"] = (conversationId, cmdId) =>
			Effect.gen(function* () {
				const found = yield* connection.readQueryOnly((tx) => {
					const cmd = tx.get<CommandRow>(
						"SELECT cmd_id, call_id, state, out_sha256 FROM thread_commands WHERE cmd_id = ? AND conversation_id = ?",
						cmdId,
						conversationId,
					);
					if (!cmd) return undefined;
					const blob =
						cmd.out_sha256 !== null && SHA256_RE.test(cmd.out_sha256)
							? tx.get<BlobRow>(SELECT_BLOB_SQL, cmd.out_sha256)
							: undefined;
					return { cmd, blob };
				});
				const unavailable = (
					status: "running" | "left_behind" | "expired" | "unavailable",
					detail: string,
				) => ({ status, cmdId, detail }) as const;
				if (!found) return unavailable("unavailable", "Command output record not found");
				const { cmd, blob } = found;
				if (cmd.state === "admitted" || cmd.state === "running") {
					return unavailable("running", "Command is still running");
				}
				if (cmd.state === "unknown") {
					return unavailable(
						"left_behind",
						"Command was left behind on an earlier process or host",
					);
				}
				if (!blob) return unavailable("unavailable", "Command output blob is unavailable");
				if (isExpired(blob, now()))
					return unavailable("expired", "Command output blob has expired");
				const bytes = yield* attempt(
					() => readVerifiedBlobSync(threadDir, blob),
					`Failed to read command output ${cmdId}`,
				);
				return bytes === undefined
					? unavailable("unavailable", "Command output blob file is missing on disk")
					: ({
							status: "available",
							cmdId: cmd.cmd_id,
							callId: cmd.call_id,
							ref: rowToRegisteredBlob(blob),
							bytes,
						} as const);
			});

		const repairReferencesOnReopen: BlobStoreService["repairReferencesOnReopen"] = (entryIds) =>
			withPermit(
				Effect.gen(function* () {
					const nowMs = now();
					// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): hash candidate blob files OUTSIDE BEGIN IMMEDIATE so large blob stores never stall concurrent writers.
					const candidates = yield* connection.readQueryOnly((tx) => {
						const rows = new Map<string, BlobRow>();
						for (const ref of gatherBlobRefsSync(tx, entryIds).refs) {
							const row = tx.get<BlobRow>(SELECT_BLOB_SQL, ref.sha256);
							if (row && !isExpired(row, nowMs)) rows.set(row.sha256, row);
						}
						return Array.from(rows.values());
					});
					const verified = new Map<string, BlobFileStatus>();
					for (const row of candidates) {
						verified.set(
							row.sha256,
							yield* attempt(
								() => blobFileStatusSync(threadDir, row, true),
								`Failed verifying blob ${row.sha256}`,
							),
						);
						yield* Effect.yieldNow;
					}
					return yield* write((tx) => {
						const report = repairRefsSync(
							tx,
							entryIds,
							nowMs,
							(row) => verified.get(row.sha256) ?? blobFileStatusSync(threadDir, row, true),
						);
						if (report.warnings.length > 0) recordRepairWarningSync(tx, report, nowMs);
						return report;
					});
				}),
			).pipe(
				// invariant(01-effect-v4-core-layers-protocol-store §PrivateFsLive): if post-commit blob reference repair fails, retain the entry and surface an explicit repair warning instead of failing open or discarding history.
				Effect.catch((error) =>
					Effect.succeed<BlobRepairReport>({
						scannedEntries: entryIds?.length ?? 0,
						repairedRefs: 0,
						retainedEntries: entryIds ? Array.from(new Set(entryIds)) : [],
						warnings: [
							{
								entryId: entryIds?.[0] ?? 0,
								code: "repair_transaction_failed",
								message: `Post-commit blob reference repair failed; entry retained: ${error.message}`,
							},
						],
					}),
				),
			);

		const collectIdle: BlobStoreService["collectIdle"] = (gcOptions) =>
			withPermit(
				Effect.gen(function* () {
					const callerLive = gcOptions?.liveHashes ?? new Set<string>();
					const nowMs = now();
					const cutoffMs = nowMs - unreferencedRetentionMs;
					// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): delete DB rows and commit BEFORE unlinking blob files so a rolled-back transaction never leaves dangling thread_blobs references.
					const plan = yield* write((tx) => {
						const collectible = () =>
							tx.all<{ readonly sha256: string }>(COLLECTIBLE_BLOBS_SQL, nowMs, cutoffMs);
						let candidates = collectible();
						let repair: BlobRepairReport | undefined;
						if (candidates.some(({ sha256 }) => !callerLive.has(sha256))) {
							repair = repairRefsSync(tx, undefined, nowMs, (row) =>
								blobFileStatusSync(threadDir, row, false),
							);
							candidates = collectible();
						}
						// invariant(01-effect-v4-core-layers-protocol-store §BlobStoreLive): hashes held by active commands, unapplied carry, open submissions and open doc revisions stay live even though they have no thread_blob_refs row.
						const live = liveReferencedHashesSync(tx, callerLive);
						const deletedHashes: string[] = [];
						for (const { sha256 } of candidates) {
							if (live.has(sha256)) continue;
							tx.run("DELETE FROM thread_blob_refs WHERE sha256 = ?", sha256);
							tx.run("DELETE FROM thread_blobs WHERE sha256 = ?", sha256);
							deletedHashes.push(sha256);
						}
						const deleted = new Set(deletedHashes);
						for (const row of tx.all<{ readonly sha256: string }>(
							"SELECT DISTINCT sha256 FROM thread_blob_refs",
						)) {
							live.add(row.sha256);
						}
						const unlinkedOrphans = orphanBlobFilesSync(
							threadDir,
							(sha256) =>
								live.has(sha256) ||
								deleted.has(sha256) ||
								tx.get<BlobRow>(SELECT_BLOB_SQL, sha256) !== undefined,
							cutoffMs,
						);
						return {
							deletedHashes,
							unlinkedOrphans,
							repairedRefs: repair?.repairedRefs ?? 0,
							repairWarnings: repair?.warnings ?? [],
						};
					});
					yield* attempt(() => {
						for (const sha256 of [...plan.deletedHashes, ...plan.unlinkedOrphans]) {
							removePublishedBlobSync(threadDir, sha256);
						}
					}, "Failed unlinking collected blob files");
					return plan;
				}),
			);

		return {
			threadDir,
			put,
			adopt,
			register,
			attachRef,
			retainCommandOutput,
			retainFullOutputs,
			retainTranscriptText,
			stat,
			read,
			readCommandOutput,
			repairReferencesOnReopen,
			collectIdle,
			withAdmissionPermit: withPermit,
		};
	});
}

function recordRepairWarningSync(tx: SqliteSyncTx, report: BlobRepairReport, nowMs: number): void {
	const evidence = { retainedEntries: report.retainedEntries, warnings: report.warnings };
	const warningDigest = sha256Hex(canonicalJson(evidence));
	const prior = tx.get<{ readonly warningDigest: string | null }>(
		`SELECT json_extract(detail_json, '$.warningDigest') AS warningDigest
		 FROM thread_events WHERE kind = 'blob_repair_warning' ORDER BY id DESC LIMIT 1`,
	);
	if (prior?.warningDigest === warningDigest) return;
	tx.run(
		`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
		 SELECT ?, 'blob_repair_warning', host_id, placement_epoch, writer_epoch, next_commit_seq, ?
		 FROM thread_meta WHERE singleton = 1`,
		nowMs,
		canonicalJson({ warningDigest, ...evidence }),
	);
}

export const BlobStoreLive: Layer.Layer<BlobStore, never, ThreadJournal> = Layer.effect(
	BlobStore,
	Effect.gen(function* () {
		const journal = yield* ThreadJournal;
		return yield* makeBlobStore({
			threadDir: dirname(journal.connection.path),
			connection: journal.connection,
			journal,
		});
	}),
);
