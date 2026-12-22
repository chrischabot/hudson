import {
	createPrivateKey,
	createPublicKey,
	KeyObject,
	sign as nodeSign,
	verify as nodeVerify,
} from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	readSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import type { Transform } from "node:stream";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	createSha256,
	hexDecode,
	hexEncode,
	type P256PublicJwk,
	p256Sign,
	p256Verify,
	randomBytes,
	zeroize,
} from "@hudson/protocol/crypto";
import {
	type ByteSource,
	type HpkeAeadAlgorithm,
	type HpkeKemAlgorithm,
	hpkeOpen,
	hpkeSeal,
	openChunkedStream,
	sealChunkedStream,
} from "@hudson/protocol/hpke";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { hasArchivedSegmentsSync, rehydrateStagedArchiveFileSync } from "./entry-archive.ts";
import { IsolatedReaderError, type StorageFailure, StoreError } from "./errors.ts";
import {
	assertPrivateDirectorySync,
	ensurePrivateDirectorySync,
	type FileIdentity,
	openPrivateFileSync,
	syncDirectorySync,
	writeAllSync,
} from "./fs.ts";
import type { ThreadMetaRow } from "./journal.ts";
import {
	type IsolatedReaderService,
	makeIsolatedReaderService,
	type SnapshotReply,
} from "./reader-child.ts";
import type { SchemaCapabilityRow, SchemaComponentRow } from "./schema-v1.ts";
import type { SqliteConnection } from "./sqlite.ts";
import { capturePathAnchorSync, requireFreeSpaceSync, verifyNoDriftSync } from "./volume.ts";

export const SNAPSHOT_CONTAINER_MAGIC = new TextEncoder().encode("STWDSNAP1\0");
export const THREAD_ARCHIVE_MAGIC = new TextEncoder().encode("HUDSON-THREAD-ARCHIVE/1\n");
export const OWNER_DIRECT_MAX_TOTAL_BYTES = 1_099_511_627_776;

const MAX_PARTS = 100_000;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_SEAL_CHUNK_BYTES = 8 * 1024 * 1024;
const SEAL_CHUNK_BYTES = 256 * 1024;
const IO_CHUNK_BYTES = 256 * 1024;
const SNAPSHOT_DEK_WRAP_INFO = "hudson.snapshot-container/1:dek-wrap";
const ED25519_PKCS8_PREFIX = hexDecode("302e020100300506032b657004220420");
const ED25519_SPKI_PREFIX = hexDecode("302a300506032b6570032100");
const CREATE_EXCLUSIVE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const WRAPPED_KEY_ALGORITHMS = [
	"HPKE-P256-HKDF-SHA256-AES256GCM",
	"HPKE-P256-HKDF-SHA256-CHACHA20POLY1305",
	"HPKE-X25519-HKDF-SHA256-AES256GCM",
	"HPKE-X25519-HKDF-SHA256-CHACHA20POLY1305",
] as const;

const Count = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
const Positive = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));
const Id = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const Sha256 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/u)));

const MemberSchema = Schema.Struct({
	name: Schema.String,
	kind: Schema.optionalKey(Schema.Literals(["database", "blob", "metadata"])),
	bytes: Count,
	sha256: Sha256,
	mediaType: Schema.optionalKey(Schema.String),
});

const WrappedKeySchema = Schema.Struct({
	recipientId: Id,
	algorithm: Schema.Literals(WRAPPED_KEY_ALGORITHMS),
	keyEpoch: Count,
	encapsulatedKey: Schema.String,
	ciphertext: Schema.String,
});

const SignatureSchema = Schema.Struct({
	signerId: Id,
	algorithm: Schema.Literals(["Ed25519", "ES256"]),
	signature: Schema.String,
	signedAtMs: Count,
	payloadSha256: Sha256,
});

const SealingSchema = Schema.Struct({
	compression: Schema.Literal("zstd"),
	aead: Schema.Literals(["aes-256-gcm", "chacha20-poly1305"]),
	chunkSize: Positive,
	plaintextBytes: Count,
	plaintextSha256: Sha256,
	compressedBytes: Count,
	compressedSha256: Sha256,
	sealedBytes: Positive,
	sealedSha256: Sha256,
});

const envelopeFields = {
	members: Schema.Array(MemberSchema),
	wrappedKeys: Schema.optionalKey(Schema.Array(WrappedKeySchema)),
	oldReceipt: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	sourceSignature: Schema.optionalKey(SignatureSchema),
	statusSignature: Schema.optionalKey(SignatureSchema),
};

const SnapshotManifestSchema = Schema.Struct({
	format: Schema.Literal("hudson.snapshot-container/1"),
	threadId: Id,
	placementEpoch: Count,
	writerEpoch: Count,
	createdMs: Count,
	sealing: Schema.optionalKey(SealingSchema),
	...envelopeFields,
});

const ArchiveManifestSchema = Schema.Struct({
	format: Schema.Literal("hudson.thread-archive/1"),
	threadId: Id,
	accountId: Schema.NullOr(Schema.String),
	migrationId: Id,
	createdMs: Count,
	from: Schema.Struct({ hostId: Id, placementEpoch: Count, writerEpoch: Count }),
	to: Schema.optionalKey(Schema.Struct({ hostId: Schema.String })),
	schemaFloors: Schema.Array(
		Schema.Struct({ component: Schema.String, version: Positive, min_reader_version: Positive }),
	),
	capabilities: Schema.Array(Schema.Struct({ name: Schema.String, min_version: Positive })),
	...envelopeFields,
});

export type ContainerSignatureAlgorithm = "Ed25519" | "ES256";
export type ContainerWrappedKeyAlgorithm = (typeof WRAPPED_KEY_ALGORITHMS)[number];
export type ContainerMemberDescriptor = typeof MemberSchema.Type;
export type WrappedKeyRecord = typeof WrappedKeySchema.Type;
export type SignedEnvelopeMetadata = typeof SignatureSchema.Type;
export type ContainerSealingMetadata = typeof SealingSchema.Type;
export type SnapshotContainerManifest = typeof SnapshotManifestSchema.Type;
export type ThreadArchiveManifest = typeof ArchiveManifestSchema.Type;
type Manifest = SnapshotContainerManifest | ThreadArchiveManifest;
type SignatureRole = "sourceSignature" | "statusSignature";

export interface QuiesceParkedTask {
	readonly taskId: number;
	readonly conversationId: number;
	readonly ownerTaskId: number | null;
	readonly kind: string;
	readonly status: "parked" | "sleeping";
	readonly phase: string;
	readonly wakeAtMs: number | null;
	readonly wakeKey: string | null;
}

export interface QuiesceRunningTask {
	readonly taskId: number;
	readonly conversationId: number;
	readonly kind: string;
	readonly status: "queued" | "running";
	readonly phase: string;
}

export interface QuiesceLeftBehindCommand {
	readonly cmdId: string;
	readonly callId: string;
	readonly conversationId: number;
	readonly taskId: number;
	readonly state: "admitted" | "running" | "unknown";
	readonly hostId: string;
	readonly bootId: string | null;
	readonly startedMs: number;
}

export interface QuiesceOutstandingEffects {
	readonly openInteractions: readonly {
		readonly id: string;
		readonly conversationId: number;
		readonly kind: string;
		readonly taskId: number;
		readonly toolCallId: string;
		readonly expiresMs: number | null;
	}[];
	readonly openSubmissions: readonly {
		readonly id: number;
		readonly conversationId: number;
		readonly requestId: string;
		readonly kind: string;
		readonly status: string;
	}[];
	readonly unappliedCarry: readonly {
		readonly seq: number;
		readonly deliveryId: string;
		readonly kind: string;
		readonly migrationId: string;
	}[];
	readonly pendingRequests: readonly {
		readonly requestId: string;
		readonly digest: string;
		readonly createdMs: number;
	}[];
}

export interface QuiesceWorkspaceRow {
	readonly conversationId: number;
	readonly kind: string;
	readonly hostPath: string | null;
	readonly repoUrl: string | null;
	readonly repoCommit: string | null;
	readonly repoBranch: string | null;
	readonly workspaceRef: string | null;
}

export interface QuiesceBlobRow {
	readonly sha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly origin: string;
	readonly expiresMs: number | null;
}

export interface QuiesceInventory {
	readonly assignment: {
		readonly threadId: string;
		readonly accountId: string | null;
		readonly hostId: string;
		readonly placementEpoch: number;
		readonly writerEpoch: number;
		readonly placementState: string;
		readonly migrationId: string | null;
		readonly peerHostId: string | null;
		readonly projectId: string | null;
		readonly staffId: string | null;
		readonly role: string;
		readonly activeConversationId: number;
		readonly cleanClose: boolean;
	};
	readonly schemaFloors: readonly SchemaComponentRow[];
	readonly capabilities: readonly SchemaCapabilityRow[];
	readonly parkedTasks: readonly QuiesceParkedTask[];
	readonly runningTasks: readonly QuiesceRunningTask[];
	readonly leftBehindCommands: readonly QuiesceLeftBehindCommand[];
	readonly outstandingEffects: QuiesceOutstandingEffects;
	readonly workspaces: readonly QuiesceWorkspaceRow[];
	readonly blobs: readonly QuiesceBlobRow[];
	readonly totalBlobBytes: number;
	readonly counts: {
		readonly conversations: number;
		readonly entries: number;
		readonly tasks: number;
		readonly submissions: number;
		readonly newestEntryId: number;
		readonly nextCommitSeq: number;
	};
}

export interface ContainerRecipientKey {
	readonly recipientId: string;
	readonly publicKey: CryptoKey | Uint8Array;
	readonly keyEpoch: number;
	readonly kem?: HpkeKemAlgorithm;
	readonly aead?: HpkeAeadAlgorithm;
}

export interface ContainerSigningKey {
	readonly signerId: string;
	readonly algorithm: ContainerSignatureAlgorithm;
	readonly privateKey: KeyObject | Uint8Array | string;
	readonly signedAtMs?: number;
}

export interface ContainerVerifyKey {
	readonly signerId?: string;
	readonly algorithm: ContainerSignatureAlgorithm;
	readonly publicKey: KeyObject | Uint8Array | string | P256PublicJwk;
}

export interface ContainerSignOptions {
	readonly sourceSigner?: ContainerSigningKey;
	readonly statusSigner?: ContainerSigningKey;
}

export interface ContainerVerifyOptions {
	readonly verifySourceSigner?: ContainerVerifyKey;
	readonly verifyStatusSigner?: ContainerVerifyKey;
	readonly requireSourceSignature?: boolean;
	readonly requireStatusSignature?: boolean;
}

export interface SnapshotContainerSealOptions extends ContainerSignOptions {
	readonly streamKey?: Uint8Array | CryptoKey;
	readonly recipients?: readonly ContainerRecipientKey[];
	readonly aead?: HpkeAeadAlgorithm;
	readonly chunkSize?: number;
}

export interface SnapshotContainerOpenOptions extends ContainerVerifyOptions {
	readonly streamKey?: Uint8Array | CryptoKey;
	readonly recipientKey?: {
		readonly recipientId?: string;
		readonly privateKey: CryptoKeyPair | CryptoKey | Uint8Array;
		readonly kem?: HpkeKemAlgorithm;
		readonly aead?: HpkeAeadAlgorithm;
	};
}

export interface DecodedContainer<M> {
	readonly manifest: M;
	readonly manifestSha256: string;
	readonly manifestBytes: number;
	readonly totalBytes: number;
	readonly members: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
}

export interface ExtractedContainer<M> {
	readonly manifest: M;
	readonly manifestSha256: string;
	readonly totalBytes: number;
	readonly outputDir: string;
	readonly memberPaths: ReadonlyMap<string, string>;
}

export interface WrittenContainer {
	readonly path: string;
	readonly bytes: number;
	readonly manifestSha256: string;
}

export interface LiveSnapshotRequest {
	readonly databasePath: string;
	readonly outputPath: string;
	readonly rehydrateArchive?: boolean;
}

export interface ColdCopyRequest {
	readonly databasePath: string;
	readonly outputPath: string;
	readonly rehydrateArchive?: boolean;
}

export interface ColdCopyResult {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly sourceIdentity: FileIdentity;
}

export interface MoveExportServiceContract {
	readonly collectQuiesceInventory: (
		connection: SqliteConnection,
	) => Effect.Effect<QuiesceInventory, StoreError>;
	readonly createLiveSnapshot: (
		request: LiveSnapshotRequest,
	) => Effect.Effect<SnapshotReply & { readonly path: string }, StorageFailure>;
	readonly createColdCopy: (
		request: ColdCopyRequest,
	) => Effect.Effect<ColdCopyResult, StorageFailure>;
	readonly encodeSnapshotContainer: (
		manifest: SnapshotContainerManifest,
		memberData: ReadonlyMap<string, Uint8Array>,
		options?: SnapshotContainerSealOptions,
	) => Effect.Effect<Uint8Array<ArrayBuffer>, StoreError>;
	readonly decodeSnapshotContainer: (
		bytes: Uint8Array,
		options?: SnapshotContainerOpenOptions,
	) => Effect.Effect<DecodedContainer<SnapshotContainerManifest>, StoreError>;
	readonly encodeThreadArchive: (
		manifest: ThreadArchiveManifest,
		memberData: ReadonlyMap<string, Uint8Array>,
		options?: ContainerSignOptions,
	) => Effect.Effect<Uint8Array<ArrayBuffer>, StoreError>;
	readonly decodeThreadArchive: (
		bytes: Uint8Array,
		options?: ContainerVerifyOptions,
	) => Effect.Effect<DecodedContainer<ThreadArchiveManifest>, StoreError>;
	readonly writeSnapshotContainerFile: (
		destinationPath: string,
		manifest: SnapshotContainerManifest,
		memberPaths: ReadonlyMap<string, string>,
		options?: SnapshotContainerSealOptions,
	) => Effect.Effect<WrittenContainer, StorageFailure>;
	readonly extractSnapshotContainerFile: (
		containerPath: string,
		outputDir: string,
		options?: SnapshotContainerOpenOptions,
	) => Effect.Effect<ExtractedContainer<SnapshotContainerManifest>, StorageFailure>;
	readonly writeThreadArchiveFile: (
		destinationPath: string,
		manifest: ThreadArchiveManifest,
		memberPaths: ReadonlyMap<string, string>,
		options?: ContainerSignOptions,
	) => Effect.Effect<WrittenContainer, StorageFailure>;
	readonly extractThreadArchiveFile: (
		archivePath: string,
		outputDir: string,
		options?: ContainerVerifyOptions,
	) => Effect.Effect<ExtractedContainer<ThreadArchiveManifest>, StorageFailure>;
}

export class MoveExportService extends Context.Service<
	MoveExportService,
	MoveExportServiceContract
>()("@hudson/store/MoveExportService") {}

interface ContainerFormat<M extends Manifest> {
	readonly magic: Uint8Array;
	readonly decode: (input: unknown) => M;
	readonly bodyBytes: (manifest: M) => number;
}

const SNAPSHOT: ContainerFormat<SnapshotContainerManifest> = {
	magic: SNAPSHOT_CONTAINER_MAGIC,
	decode: Schema.decodeUnknownSync(SnapshotManifestSchema),
	bodyBytes: (manifest) => requireSealing(manifest).sealedBytes,
};

const ARCHIVE: ContainerFormat<ThreadArchiveManifest> = {
	magic: THREAD_ARCHIVE_MAGIC,
	decode: Schema.decodeUnknownSync(ArchiveManifestSchema),
	bodyBytes: (manifest) => memberBytes(manifest.members),
};

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const fault = (code: string, message: string, cause?: unknown) =>
	new StoreError(cause === undefined ? { code, message } : { code, message, cause });

const asStoreError = (cause: unknown, code: string, message: string) =>
	cause instanceof StoreError ? cause : fault(code, `${message}: ${describe(cause)}`, cause);

const attempt = <A>(code: string, message: string, run: () => A) =>
	Effect.try({ try: run, catch: (cause) => asStoreError(cause, code, message) });

const attemptAsync = <A>(code: string, message: string, run: () => Promise<A>) =>
	Effect.tryPromise({ try: run, catch: (cause) => asStoreError(cause, code, message) });

function invalidOn<A>(message: string, run: () => A): A {
	try {
		return run();
	} catch (cause) {
		throw asStoreError(cause, "invalid_container", message);
	}
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return Buffer.compare(left, right) === 0;
}

function memberBytes(members: readonly ContainerMemberDescriptor[]): number {
	return members.reduce((sum, member) => sum + member.bytes, 0);
}

function requireSealing(manifest: SnapshotContainerManifest): ContainerSealingMetadata {
	const { sealing } = manifest;
	if (sealing === undefined) {
		throw fault("invalid_container", "STWDSNAP1 snapshot container is missing sealing metadata");
	}
	if (sealing.plaintextBytes !== memberBytes(manifest.members)) {
		throw fault("invalid_container", "Snapshot sealing plaintextBytes disagrees with members");
	}
	return sealing;
}

interface Tally {
	readonly bytes: () => number;
	readonly add: (chunk: Uint8Array) => void;
	readonly hex: () => string;
}

function tally(): Tally {
	const hasher = createSha256();
	let bytes = 0;
	return {
		bytes: () => bytes,
		add: (chunk) => {
			hasher.update(chunk);
			bytes += chunk.byteLength;
		},
		hex: () => hexEncode(hasher.digest()),
	};
}

async function* tap(source: ByteSource, see: (chunk: Uint8Array) => void) {
	for await (const chunk of source) {
		see(chunk);
		yield chunk;
	}
}

function* chain(...sources: readonly Iterable<Uint8Array>[]): Generator<Uint8Array> {
	for (const source of sources) yield* source;
}

function* fileChunks(path: string, start = 0, stopAt?: string): Generator<Uint8Array> {
	const fd = openPrivateFileSync(path, constants.O_RDONLY, stopAt);
	try {
		for (let position = start; ; ) {
			const chunk = Buffer.allocUnsafe(IO_CHUNK_BYTES);
			const read = readSync(fd, chunk, 0, chunk.byteLength, position);
			if (read === 0) return;
			position += read;
			yield chunk.subarray(0, read);
		}
	} finally {
		closeSync(fd);
	}
}

function writeChunksSync(path: string, chunks: Iterable<Uint8Array>, stopAt: string): void {
	const fd = openPrivateFileSync(path, CREATE_EXCLUSIVE, stopAt);
	try {
		for (const chunk of chunks) writeAllSync(fd, chunk, path);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

const fromMemory =
	(data: ReadonlyMap<string, Uint8Array>) =>
	(member: ContainerMemberDescriptor): Iterable<Uint8Array> => {
		const bytes = data.get(member.name);
		if (bytes === undefined) {
			throw fault("invalid_container", `Missing bytes for container member "${member.name}"`);
		}
		return [bytes];
	};

const fromFiles =
	(paths: ReadonlyMap<string, string>) =>
	(member: ContainerMemberDescriptor): Iterable<Uint8Array> => {
		const path = paths.get(member.name);
		if (path === undefined) {
			throw fault("invalid_container", `Missing source path for container member "${member.name}"`);
		}
		return fileChunks(path);
	};

function* joinMembers(
	members: readonly ContainerMemberDescriptor[],
	source: (member: ContainerMemberDescriptor) => Iterable<Uint8Array>,
): Generator<Uint8Array> {
	for (const member of members) {
		const digest = tally();
		for (const chunk of source(member)) {
			digest.add(chunk);
			if (digest.bytes() > member.bytes) break;
			yield chunk;
		}
		if (digest.bytes() !== member.bytes || digest.hex() !== member.sha256) {
			throw fault("integrity_mismatch", `Member "${member.name}" does not match its descriptor`);
		}
	}
}

interface MemberWriter {
	readonly write: (chunk: Uint8Array) => void;
	readonly end: () => void;
}

function memberSplitter(
	members: readonly ContainerMemberDescriptor[],
	open: (member: ContainerMemberDescriptor) => MemberWriter,
) {
	const whole = tally();
	let index = 0;
	let filled = 0;
	let current:
		| {
				readonly member: ContainerMemberDescriptor;
				readonly writer: MemberWriter;
				readonly digest: Tally;
		  }
		| undefined;
	const settle = () => {
		for (;;) {
			if (current !== undefined && filled === current.member.bytes) {
				current.writer.end();
				if (current.digest.hex() !== current.member.sha256) {
					throw fault(
						"integrity_mismatch",
						`Member "${current.member.name}" failed SHA-256 verification`,
					);
				}
				current = undefined;
				index += 1;
				continue;
			}
			const member = members[index];
			if (current !== undefined || member === undefined) return;
			current = { member, writer: open(member), digest: tally() };
			filled = 0;
		}
	};
	return {
		push: (chunk: Uint8Array) => {
			whole.add(chunk);
			for (let offset = 0; offset < chunk.byteLength; ) {
				settle();
				if (current === undefined) {
					throw fault("integrity_mismatch", "Container payload has unexpected trailing bytes");
				}
				const part = chunk.subarray(offset, offset + current.member.bytes - filled);
				current.digest.add(part);
				current.writer.write(part);
				filled += part.byteLength;
				offset += part.byteLength;
			}
		},
		finish: (): Tally => {
			settle();
			if (current !== undefined || index < members.length) {
				throw fault("integrity_mismatch", "Container payload ended before all members were read");
			}
			return whole;
		},
	};
}

function collectMembers(into: Map<string, Uint8Array<ArrayBuffer>>) {
	return (member: ContainerMemberDescriptor): MemberWriter => {
		const data = new Uint8Array(member.bytes);
		let at = 0;
		return {
			write: (chunk) => {
				data.set(chunk, at);
				at += chunk.byteLength;
			},
			end: () => into.set(member.name, data),
		};
	};
}

function stageMembers(stageDir: string) {
	const dirs = new Set<string>([stageDir]);
	let fd: number | undefined;
	const close = () => {
		if (fd !== undefined) closeSync(fd);
		fd = undefined;
	};
	return {
		open: (member: ContainerMemberDescriptor): MemberWriter => {
			const path = join(stageDir, member.name);
			dirs.add(
				ensurePrivateDirectorySync(dirname(path), { recursive: true, stopAt: stageDir })
					.canonicalPath,
			);
			const opened = openPrivateFileSync(path, CREATE_EXCLUSIVE, stageDir);
			fd = opened;
			return {
				write: (chunk) => writeAllSync(opened, chunk, path),
				end: () => {
					fsyncSync(opened);
					close();
				},
			};
		},
		close,
		syncDirs: () => {
			for (const dir of dirs) syncDirectorySync(dir);
		},
	};
}

async function zstdPipe(
	stream: Transform,
	source: ByteSource,
	sink: (chunk: Uint8Array) => void,
): Promise<void> {
	const drained = (async () => {
		for await (const chunk of stream) sink(chunk as Uint8Array);
	})();
	drained.catch(() => undefined);
	try {
		for await (const chunk of source) {
			if (!stream.write(chunk)) await Promise.race([once(stream, "drain"), drained]);
		}
		stream.end();
		await drained;
	} catch (error) {
		stream.destroy();
		await drained.catch(() => undefined);
		throw error;
	}
}

function isMemberName(name: string): boolean {
	return (
		name.length > 0 &&
		!name.startsWith("/") &&
		!name.includes("\\") &&
		!/\p{Cc}/u.test(name) &&
		posix.normalize(name) === name &&
		name.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
		// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): forbid SQLite WAL/SHM/journal sidecars and local host activation-intent files as archive or snapshot members.
		!/(?:-wal|-shm|-journal)$/iu.test(name) &&
		name.toLowerCase() !== "activation-intent.json"
	);
}

function checkManifestSync<M extends Manifest>(
	format: ContainerFormat<M>,
	manifest: M,
	manifestBytes: number,
	bodyBytes: number,
): number {
	const names = new Set<string>();
	let afterDatabase = false;
	for (const member of manifest.members) {
		if (!isMemberName(member.name)) {
			throw fault("invalid_member_name", `Invalid container member name: ${member.name}`);
		}
		const database =
			member.kind !== undefined ? member.kind === "database" : member.name === "thread.sqlite";
		if (database && afterDatabase) {
			throw fault(
				"invalid_member_order",
				`Database member "${member.name}" must precede blob and attachment members`,
			);
		}
		afterDatabase ||= !database;
		if (names.has(member.name)) {
			throw fault("invalid_container", `Duplicate container member: ${member.name}`);
		}
		names.add(member.name);
	}
	const recipients = new Set(manifest.wrappedKeys?.map((key) => key.recipientId));
	if (recipients.size !== (manifest.wrappedKeys?.length ?? 0)) {
		throw fault("invalid_container", "Duplicate wrapped key recipient");
	}
	const totalBytes = format.magic.byteLength + 4 + manifestBytes + bodyBytes;
	if (
		manifest.members.length + 1 > MAX_PARTS ||
		manifestBytes > MAX_MANIFEST_BYTES ||
		Math.max(totalBytes, memberBytes(manifest.members)) > OWNER_DIRECT_MAX_TOTAL_BYTES
	) {
		throw fault("export_limit_exceeded", "Container exceeds owner-direct export limits");
	}
	return totalBytes;
}

function frameSync<M extends Manifest>(format: ContainerFormat<M>, manifest: M, bodyBytes: number) {
	const manifestBytes = canonicalBytes(manifest);
	const totalBytes = checkManifestSync(format, manifest, manifestBytes.byteLength, bodyBytes);
	const header = new Uint8Array(format.magic.byteLength + 4);
	header.set(format.magic);
	new DataView(header.buffer).setUint32(format.magic.byteLength, manifestBytes.byteLength, false);
	return {
		prefix: concatBytes(header, manifestBytes),
		manifestSha256: sha256Hex(manifestBytes),
		totalBytes,
	};
}

function withoutSignatures(manifest: Manifest): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(manifest).filter(
			([key]) => key !== "sourceSignature" && key !== "statusSignature",
		),
	);
}

function signaturePayload(manifest: Manifest, role: SignatureRole): Uint8Array {
	// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): bind every signature to a distinct format+role domain tag so sourceSignature and statusSignature are cryptographically non-interchangeable.
	const kind = manifest.format === "hudson.snapshot-container/1" ? "snapshot" : "archive";
	const tag = `hudson/${kind}-${role === "sourceSignature" ? "source" : "status"}/v1\0`;
	return concatBytes(textEncoder.encode(tag), canonicalBytes(withoutSignatures(manifest)));
}

function ed25519Key(
	key: KeyObject | Uint8Array | string | P256PublicJwk,
	type: "private" | "public",
): KeyObject {
	if (key instanceof KeyObject) return key;
	if (typeof key === "object" && !(key instanceof Uint8Array)) {
		throw new TypeError("Ed25519 keys cannot be P-256 JWKs");
	}
	if (type === "private") {
		return typeof key === "string"
			? createPrivateKey(key)
			: createPrivateKey({
					key: Buffer.from(key.byteLength === 32 ? concatBytes(ED25519_PKCS8_PREFIX, key) : key),
					format: "der",
					type: "pkcs8",
				});
	}
	return typeof key === "string"
		? createPublicKey(key)
		: createPublicKey({
				key: Buffer.from(key.byteLength === 32 ? concatBytes(ED25519_SPKI_PREFIX, key) : key),
				format: "der",
				type: "spki",
			});
}

function signSync(
	signer: ContainerSigningKey,
	payload: Uint8Array,
	signedAtMs: number,
): SignedEnvelopeMetadata {
	const raw = invalidOn(`Failed creating ${signer.algorithm} envelope signature`, () => {
		if (signer.algorithm === "Ed25519") {
			return new Uint8Array(nodeSign(null, payload, ed25519Key(signer.privateKey, "private")));
		}
		if (!(signer.privateKey instanceof Uint8Array)) {
			throw new TypeError("ES256 signing requires a 32-byte raw P-256 private key");
		}
		return p256Sign(signer.privateKey, payload, "raw");
	});
	return {
		signerId: signer.signerId,
		algorithm: signer.algorithm,
		signature: base64UrlEncode(raw),
		signedAtMs: signer.signedAtMs ?? signedAtMs,
		payloadSha256: sha256Hex(payload),
	};
}

function signManifestSync<M extends Manifest>(
	unsigned: M,
	original: M,
	options: ContainerSignOptions | undefined,
): M {
	const sign = (role: SignatureRole, signer: ContainerSigningKey | undefined) =>
		signer === undefined
			? original[role]
			: signSync(signer, signaturePayload(unsigned, role), unsigned.createdMs);
	const sourceSignature = sign("sourceSignature", options?.sourceSigner);
	const statusSignature = sign("statusSignature", options?.statusSigner);
	return {
		...unsigned,
		...(sourceSignature !== undefined ? { sourceSignature } : {}),
		...(statusSignature !== undefined ? { statusSignature } : {}),
	};
}

function verifySignatureSync(
	role: SignatureRole,
	manifest: Manifest,
	verifier: ContainerVerifyKey | undefined,
	required: boolean,
): void {
	const signature = manifest[role];
	if (signature === undefined) {
		// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): supplying a verification key always requires the corresponding signature so signature stripping is rejected even without an explicit boolean flag.
		if (required || verifier !== undefined) {
			throw fault("missing_signature", `Container manifest is missing required ${role}`);
		}
		return;
	}
	if (verifier === undefined) {
		throw fault(
			"invalid_signature",
			`Container carries ${role} but no verification key was provided`,
		);
	}
	const payload = signaturePayload(manifest, role);
	const problem =
		signature.payloadSha256 !== sha256Hex(payload)
			? "payload digest disagrees with the manifest"
			: verifier.signerId !== undefined && verifier.signerId !== signature.signerId
				? `signer "${signature.signerId}" is not "${verifier.signerId}"`
				: verifier.algorithm !== signature.algorithm
					? `algorithm ${signature.algorithm} is not ${verifier.algorithm}`
					: verifyRaw(signature, verifier, payload)
						? undefined
						: "cryptographic verification failed";
	if (problem !== undefined) throw fault("invalid_signature", `${role}: ${problem}`);
}

function verifyRaw(
	signature: SignedEnvelopeMetadata,
	verifier: ContainerVerifyKey,
	payload: Uint8Array,
): boolean {
	try {
		const raw = base64UrlDecode(signature.signature);
		if (raw.byteLength !== 64) return false;
		if (signature.algorithm === "Ed25519") {
			return nodeVerify(null, payload, ed25519Key(verifier.publicKey, "public"), raw);
		}
		const key = verifier.publicKey;
		return (
			(key instanceof Uint8Array || (typeof key === "object" && "kty" in key)) &&
			p256Verify(key, payload, raw, "raw")
		);
	} catch {
		return false;
	}
}

function decodeCanonicalSync<M extends Manifest>(format: ContainerFormat<M>, raw: Uint8Array): M {
	const { parsed, manifest } = invalidOn("Container manifest failed to decode", () => {
		const parsed: unknown = JSON.parse(textDecoder.decode(raw));
		return { parsed, manifest: format.decode(parsed) };
	});
	// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): signed manifests must be byte-canonical and carry no fields this version cannot re-encode.
	if (!sameBytes(canonicalBytes(parsed), raw)) {
		throw fault("invalid_container", "Container manifest JSON is not canonical");
	}
	if (!sameBytes(canonicalBytes(manifest), raw)) {
		throw fault("invalid_container", "Container manifest contains unknown fields");
	}
	return manifest;
}

function parseEnvelopeSync<M extends Manifest>(
	format: ContainerFormat<M>,
	size: number,
	readAt: (offset: number, length: number) => Uint8Array,
	options: ContainerVerifyOptions | undefined,
) {
	const headerBytes = format.magic.byteLength + 4;
	if (size < headerBytes) throw fault("invalid_container", "Container is shorter than its header");
	const header = readAt(0, headerBytes);
	if (!sameBytes(header.subarray(0, format.magic.byteLength), format.magic)) {
		throw fault("invalid_container", "Container magic header mismatch");
	}
	const manifestLength = new DataView(
		header.buffer,
		header.byteOffset,
		header.byteLength,
	).getUint32(format.magic.byteLength, false);
	if (
		manifestLength === 0 ||
		manifestLength > MAX_MANIFEST_BYTES ||
		headerBytes + manifestLength > size
	) {
		throw fault("invalid_container", `Invalid container manifest length: ${manifestLength}`);
	}
	const raw = readAt(headerBytes, manifestLength);
	const manifest = decodeCanonicalSync(format, raw);
	const total = checkManifestSync(format, manifest, manifestLength, format.bodyBytes(manifest));
	if (total !== size) {
		throw fault(
			"invalid_container",
			`Container size ${size} disagrees with manifest total ${total}`,
		);
	}
	verifySignatureSync(
		"sourceSignature",
		manifest,
		options?.verifySourceSigner,
		options?.requireSourceSignature === true,
	);
	verifySignatureSync(
		"statusSignature",
		manifest,
		options?.verifyStatusSigner,
		options?.requireStatusSignature === true,
	);
	return {
		manifest,
		manifestSha256: sha256Hex(raw),
		manifestLength,
		bodyOffset: headerBytes + manifestLength,
	};
}

function readEnvelopeFileSync<M extends Manifest>(
	format: ContainerFormat<M>,
	path: string,
	options: ContainerVerifyOptions | undefined,
) {
	const fd = openPrivateFileSync(path, constants.O_RDONLY);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile())
			throw fault("invalid_container", `Container is not a regular file: ${path}`);
		const envelope = parseEnvelopeSync(
			format,
			stat.size,
			(offset, length) => {
				const bytes = Buffer.alloc(length);
				if (readSync(fd, bytes, 0, length, offset) !== length) {
					throw fault("invalid_container", `Unexpected EOF reading ${path}`);
				}
				return bytes;
			},
			options,
		);
		return { ...envelope, totalBytes: stat.size };
	} finally {
		closeSync(fd);
	}
}

export function inspectThreadArchiveFileSync(
	path: string,
	options?: ContainerVerifyOptions,
): {
	readonly manifest: ThreadArchiveManifest;
	readonly manifestSha256: string;
	readonly totalBytes: number;
} {
	const { manifest, manifestSha256, totalBytes } = readEnvelopeFileSync(ARCHIVE, path, options);
	return { manifest, manifestSha256, totalBytes };
}

function sealingAad(
	manifest: SnapshotContainerManifest,
	sealing: Omit<ContainerSealingMetadata, "sealedBytes" | "sealedSha256">,
	wrappedKeys: readonly WrappedKeyRecord[] | undefined,
): Uint8Array {
	return canonicalBytes({
		format: manifest.format,
		threadId: manifest.threadId,
		placementEpoch: manifest.placementEpoch,
		writerEpoch: manifest.writerEpoch,
		createdMs: manifest.createdMs,
		members: manifest.members,
		sealing: {
			compression: sealing.compression,
			aead: sealing.aead,
			chunkSize: sealing.chunkSize,
			plaintextBytes: sealing.plaintextBytes,
			plaintextSha256: sealing.plaintextSha256,
			compressedBytes: sealing.compressedBytes,
			compressedSha256: sealing.compressedSha256,
		},
		wrappedKeys: wrappedKeys ?? null,
		oldReceipt: manifest.oldReceipt ?? null,
	});
}

function dekWrapAad(
	manifest: SnapshotContainerManifest,
	recipientId: string,
	keyEpoch: number,
): Uint8Array {
	return canonicalBytes({
		format: manifest.format,
		threadId: manifest.threadId,
		placementEpoch: manifest.placementEpoch,
		writerEpoch: manifest.writerEpoch,
		recipientId,
		keyEpoch,
	});
}

function wrappedKeyAlgorithm(kem: HpkeKemAlgorithm, aead: HpkeAeadAlgorithm) {
	return `HPKE-${kem === "p256" ? "P256" : "X25519"}-HKDF-SHA256-${
		aead === "aes-256-gcm" ? "AES256GCM" : "CHACHA20POLY1305"
	}` as ContainerWrappedKeyAlgorithm;
}

function wrappedKeyParams(algorithm: ContainerWrappedKeyAlgorithm) {
	return {
		kem: (algorithm.includes("X25519") ? "x25519" : "p256") as HpkeKemAlgorithm,
		aead: (algorithm.endsWith("AES256GCM")
			? "aes-256-gcm"
			: "chacha20-poly1305") as HpkeAeadAlgorithm,
	};
}

interface Spool {
	readonly write: (chunk: Uint8Array) => void;
	readonly read: () => Iterable<Uint8Array>;
}

function sealSnapshot(
	input: SnapshotContainerManifest,
	options: SnapshotContainerSealOptions | undefined,
	source: (member: ContainerMemberDescriptor) => Iterable<Uint8Array>,
	spool: Spool,
	emit: (chunk: Uint8Array) => void,
): Effect.Effect<SnapshotContainerManifest, StoreError> {
	return Effect.gen(function* () {
		const decoded = yield* attempt(
			"invalid_container",
			"Invalid snapshot container manifest",
			() => {
				const manifest = SNAPSHOT.decode(input);
				checkManifestSync(SNAPSHOT, manifest, 1, 0);
				return manifest;
			},
		);
		const recipients = options?.recipients ?? [];
		const streamKey = options?.streamKey;
		const aead = options?.aead ?? "aes-256-gcm";
		const chunkSize = options?.chunkSize ?? SEAL_CHUNK_BYTES;
		if (streamKey === undefined && recipients.length === 0) {
			return yield* fault(
				"missing_seal_key",
				"Snapshot containers require a streamKey or HPKE recipients",
			);
		}
		if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_SEAL_CHUNK_BYTES) {
			return yield* fault("invalid_container", `Invalid seal chunkSize: ${chunkSize}`);
		}

		const plain = tally();
		const packed = tally();
		yield* attemptAsync("snapshot_seal_failed", "Failed compressing snapshot members", () =>
			zstdPipe(
				createZstdCompress(),
				tap(joinMembers(decoded.members, source), plain.add),
				(chunk) => {
					packed.add(chunk);
					spool.write(chunk);
				},
			),
		);

		const generated = streamKey === undefined ? randomBytes(32) : undefined;
		const key = streamKey ?? generated;
		return yield* Effect.gen(function* () {
			if (key === undefined) return yield* fault("missing_seal_key", "No snapshot seal key");
			if (recipients.length > 0 && (!(key instanceof Uint8Array) || key.byteLength !== 32)) {
				return yield* fault("invalid_seal_key", "HPKE recipients require a raw 32-byte stream key");
			}
			const wrappedKeys =
				recipients.length === 0
					? decoded.wrappedKeys
					: yield* Effect.forEach(recipients, (recipient) => {
							const kem = recipient.kem ?? "p256";
							const recipientAead = recipient.aead ?? aead;
							return hpkeSeal({
								recipientPublicKey: recipient.publicKey,
								info: SNAPSHOT_DEK_WRAP_INFO,
								aad: dekWrapAad(decoded, recipient.recipientId, recipient.keyEpoch),
								plaintext: key as Uint8Array,
								kem,
								aead: recipientAead,
							}).pipe(
								Effect.mapError((error) =>
									fault(
										"snapshot_seal_failed",
										`HPKE wrap for ${recipient.recipientId} failed`,
										error,
									),
								),
								Effect.map(
									(box): WrappedKeyRecord => ({
										recipientId: recipient.recipientId,
										algorithm: wrappedKeyAlgorithm(kem, recipientAead),
										keyEpoch: recipient.keyEpoch,
										encapsulatedKey: base64UrlEncode(box.enc),
										ciphertext: base64UrlEncode(box.ciphertext),
									}),
								),
							);
						});
			const base = {
				compression: "zstd" as const,
				aead,
				chunkSize,
				plaintextBytes: plain.bytes(),
				plaintextSha256: plain.hex(),
				compressedBytes: packed.bytes(),
				compressedSha256: packed.hex(),
			};
			const sealed = tally();
			yield* attemptAsync("snapshot_seal_failed", "Failed sealing snapshot payload", async () => {
				for await (const chunk of sealChunkedStream(
					key,
					{ chunkSize, aead, baseAad: sealingAad(decoded, base, wrappedKeys) },
					spool.read(),
				)) {
					sealed.add(chunk);
					emit(chunk);
				}
			});
			const unsigned: SnapshotContainerManifest = {
				...withoutSignaturesTyped(decoded),
				sealing: { ...base, sealedBytes: sealed.bytes(), sealedSha256: sealed.hex() },
				...(wrappedKeys !== undefined ? { wrappedKeys } : {}),
			};
			return yield* attempt("invalid_container", "Failed signing snapshot manifest", () =>
				signManifestSync(unsigned, decoded, options),
			);
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					if (generated !== undefined) zeroize(generated);
				}),
			),
		);
	});
}

function withoutSignaturesTyped<M extends Manifest>(manifest: M): M {
	return withoutSignatures(manifest) as M;
}

function openSnapshot(
	manifest: SnapshotContainerManifest,
	options: SnapshotContainerOpenOptions | undefined,
	sealedSource: ByteSource,
	open: (member: ContainerMemberDescriptor) => MemberWriter,
): Effect.Effect<void, StoreError> {
	return Effect.gen(function* () {
		const sealing = requireSealing(manifest);
		const unwrapped = yield* unwrapKey(manifest, options);
		const key = options?.streamKey ?? unwrapped;
		if (key === undefined) {
			return yield* fault(
				"missing_seal_key",
				"Opening a snapshot container requires streamKey or recipientKey",
			);
		}
		yield* attemptAsync("integrity_mismatch", "Failed opening snapshot payload", async () => {
			const sealed = tally();
			const split = memberSplitter(manifest.members, open);
			await zstdPipe(
				createZstdDecompress(),
				openChunkedStream(
					key,
					{
						chunkSize: sealing.chunkSize,
						aead: sealing.aead,
						baseAad: sealingAad(manifest, sealing, manifest.wrappedKeys),
						expectedPlaintextBytes: sealing.compressedBytes,
						expectedPlaintextSha256: hexDecode(sealing.compressedSha256),
					},
					tap(sealedSource, sealed.add),
				),
				split.push,
			);
			const plain = split.finish();
			if (
				sealed.bytes() !== sealing.sealedBytes ||
				sealed.hex() !== sealing.sealedSha256 ||
				plain.hex() !== sealing.plaintextSha256
			) {
				throw fault("integrity_mismatch", "Snapshot payload digests disagree with the manifest");
			}
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					if (unwrapped !== undefined) zeroize(unwrapped);
				}),
			),
		);
	});
}

function unwrapKey(
	manifest: SnapshotContainerManifest,
	options: SnapshotContainerOpenOptions | undefined,
): Effect.Effect<Uint8Array<ArrayBuffer> | undefined, StoreError> {
	return Effect.gen(function* () {
		const recipientKey = options?.recipientKey;
		if (options?.streamKey !== undefined || recipientKey === undefined) return undefined;
		let lastError: unknown;
		for (const candidate of manifest.wrappedKeys ?? []) {
			const params = wrappedKeyParams(candidate.algorithm);
			if (
				(recipientKey.recipientId !== undefined &&
					recipientKey.recipientId !== candidate.recipientId) ||
				(recipientKey.kem !== undefined && recipientKey.kem !== params.kem) ||
				(recipientKey.aead !== undefined && recipientKey.aead !== params.aead)
			) {
				continue;
			}
			const opened = yield* Effect.result(
				Effect.try({
					try: () => ({
						enc: base64UrlDecode(candidate.encapsulatedKey),
						ciphertext: base64UrlDecode(candidate.ciphertext),
					}),
					catch: (cause) => cause,
				}).pipe(
					Effect.flatMap((box) =>
						hpkeOpen({
							recipientKey: recipientKey.privateKey,
							info: SNAPSHOT_DEK_WRAP_INFO,
							aad: dekWrapAad(manifest, candidate.recipientId, candidate.keyEpoch),
							box,
							...params,
						}),
					),
				),
			);
			if (opened._tag === "Success") return opened.success;
			lastError = opened.failure;
		}
		return yield* fault(
			"hpke_unwrap_failed",
			"No wrapped key opened with the provided recipientKey",
			lastError,
		);
	});
}

function acquireStagingDir(parent: string, prefix: string) {
	return Effect.acquireRelease(
		attempt("staging_dir_failed", `Failed creating staging directory in ${parent}`, () => {
			const dir = mkdtempSync(join(parent, prefix));
			chmodSync(dir, 0o700);
			return dir;
		}),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);
}

function destinationSync(path: string): { readonly parent: string; readonly path: string } {
	const resolved = resolve(path);
	const parent = assertPrivateDirectorySync(dirname(resolved)).canonicalPath;
	const target = join(parent, basename(resolved));
	if (lstatSync(target, { throwIfNoEntry: false })) {
		throw fault("EEXIST", `Export destination already exists: ${target}`);
	}
	return { parent, path: target };
}

function publishSync(staged: string, target: { readonly parent: string; readonly path: string }) {
	linkSync(staged, target.path);
	syncDirectorySync(target.parent);
}

function outputParentSync(outputDir: string) {
	const target = resolve(outputDir);
	return {
		target,
		parent: ensurePrivateDirectorySync(dirname(target), { recursive: true }).canonicalPath,
	};
}

function publishMembersSync(
	stageDir: string,
	output: { readonly target: string; readonly parent: string },
	members: readonly ContainerMemberDescriptor[],
) {
	let root = join(output.parent, basename(output.target));
	if (!lstatSync(root, { throwIfNoEntry: false })) {
		// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): publish verified extraction atomically via directory rename so partial or unverified extractions never appear at outputDir.
		renameSync(stageDir, root);
		syncDirectorySync(output.parent);
	} else {
		root = assertPrivateDirectorySync(root).canonicalPath;
		for (const member of members) {
			if (lstatSync(join(root, member.name), { throwIfNoEntry: false })) {
				throw fault("EEXIST", `Extraction destination member already exists: ${member.name}`);
			}
		}
		const dirs = new Set<string>([root]);
		for (const member of members) {
			const finalPath = join(root, member.name);
			ensurePrivateDirectorySync(dirname(finalPath), { recursive: true, stopAt: root });
			renameSync(join(stageDir, member.name), finalPath);
			dirs.add(dirname(finalPath));
		}
		for (const dir of dirs) syncDirectorySync(dir);
	}
	return {
		outputDir: root,
		memberPaths: new Map(members.map((member) => [member.name, join(root, member.name)])),
	};
}

function extractMembers<M extends Manifest>(
	path: string,
	outputDir: string,
	envelope: { readonly manifest: M; readonly manifestSha256: string; readonly totalBytes: number },
	freeBytes: number,
	fill: (
		open: (member: ContainerMemberDescriptor) => MemberWriter,
	) => Effect.Effect<void, StoreError>,
): Effect.Effect<ExtractedContainer<M>, StoreError> {
	return Effect.scoped(
		Effect.gen(function* () {
			const output = yield* attempt(
				"extract_failed",
				`Invalid extraction directory ${outputDir}`,
				() => outputParentSync(outputDir),
			);
			const stageDir = yield* acquireStagingDir(output.parent, ".extract-");
			yield* attempt("extract_failed", `Cannot extract ${path}`, () =>
				requireFreeSpaceSync(output.parent, freeBytes),
			);
			const staged = yield* Effect.acquireRelease(
				Effect.sync(() => stageMembers(stageDir)),
				(writers) => Effect.sync(writers.close),
			);
			yield* fill(staged.open);
			const published = yield* attempt("extract_failed", `Failed publishing ${path}`, () => {
				staged.syncDirs();
				return publishMembersSync(stageDir, output, envelope.manifest.members);
			});
			return {
				manifest: envelope.manifest,
				manifestSha256: envelope.manifestSha256,
				totalBytes: envelope.totalBytes,
				...published,
			};
		}),
	);
}

function stagingFor(parent: string, stagedFile: string) {
	return (estimatedBytes: bigint) =>
		Effect.try({
			try: () => {
				requireFreeSpaceSync(parent, estimatedBytes);
				return stagedFile;
			},
			catch: (cause) =>
				new IsolatedReaderError({
					operation: "snapshot",
					code: "unavailable",
					message: describe(cause),
					cause,
				}),
		});
}

function hasJournalSidecarsSync(databasePath: string): boolean {
	return ["-wal", "-shm", "-journal"].some(
		(suffix) => lstatSync(`${databasePath}${suffix}`, { throwIfNoEntry: false }) !== undefined,
	);
}

function hasUncheckpointedJournalSync(databasePath: string): boolean {
	const size = (suffix: string) =>
		lstatSync(`${databasePath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0;
	return (
		size("-wal") > 0 ||
		size("-journal") > 0 ||
		lstatSync(`${databasePath}-shm`, { throwIfNoEntry: false }) !== undefined
	);
}

function stampSync(databasePath: string): string {
	const stat = lstatSync(databasePath, { bigint: true });
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function makeMoveExportService(options?: {
	readonly reader?: IsolatedReaderService;
}): MoveExportServiceContract {
	const reader = options?.reader ?? makeIsolatedReaderService();

	const collectQuiesceInventory: MoveExportServiceContract["collectQuiesceInventory"] = (
		connection,
	) =>
		connection.readQueryOnly((tx) => {
			const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
			if (!meta) {
				throw new StoreError({
					code: "missing_thread_meta",
					message: "thread_meta singleton row is missing",
				});
			}

			const schemaFloors = tx.all<SchemaComponentRow>(
				"SELECT component, version, min_reader_version FROM hudson_schema ORDER BY component ASC",
			);
			const capabilities = tx.all<SchemaCapabilityRow>(
				"SELECT name, min_version FROM thread_capabilities ORDER BY name ASC",
			);

			const parkedTasks = tx.all<QuiesceParkedTask>(
				`SELECT
					id AS taskId,
					conversation_id AS conversationId,
					owner_task_id AS ownerTaskId,
					kind,
					status,
					phase,
					wake_at_ms AS wakeAtMs,
					wake_key AS wakeKey
				 FROM thread_tasks
				 WHERE status IN ('parked', 'sleeping')
				 ORDER BY id ASC`,
			);

			const runningTasks = tx.all<QuiesceRunningTask>(
				`SELECT
					id AS taskId,
					conversation_id AS conversationId,
					kind,
					status,
					phase
				 FROM thread_tasks
				 WHERE status IN ('queued', 'running')
				 ORDER BY id ASC`,
			);

			const leftBehindCommands = tx.all<QuiesceLeftBehindCommand>(
				"SELECT cmd_id AS cmdId, call_id AS callId, conversation_id AS conversationId, task_id AS taskId, state, host_id AS hostId, boot_id AS bootId, started_ms AS startedMs FROM thread_commands WHERE state IN ('admitted','running','unknown') ORDER BY started_ms ASC, cmd_id ASC",
			);
			const openInteractions = tx.all<QuiesceOutstandingEffects["openInteractions"][number]>(
				"SELECT id, conversation_id AS conversationId, kind, task_id AS taskId, tool_call_id AS toolCallId, expires_ms AS expiresMs FROM thread_interactions WHERE status = 'open' ORDER BY created_ms ASC, id ASC",
			);
			const openSubmissions = tx.all<QuiesceOutstandingEffects["openSubmissions"][number]>(
				"SELECT id, conversation_id AS conversationId, request_id AS requestId, kind, status FROM thread_submissions WHERE status IN ('queued','placed') ORDER BY id ASC",
			);
			const unappliedCarry = tx.all<QuiesceOutstandingEffects["unappliedCarry"][number]>(
				"SELECT seq, delivery_id AS deliveryId, kind, migration_id AS migrationId FROM thread_carry WHERE applied_ms IS NULL ORDER BY seq ASC",
			);
			const pendingRequests = tx.all<QuiesceOutstandingEffects["pendingRequests"][number]>(
				"SELECT request_id AS requestId, digest, created_ms AS createdMs FROM thread_requests WHERE state = 'pending' ORDER BY created_ms ASC, request_id ASC",
			);
			const workspaces = tx.all<QuiesceWorkspaceRow>(
				"SELECT conversation_id AS conversationId, kind, host_path AS hostPath, repo_url AS repoUrl, repo_commit AS repoCommit, repo_branch AS repoBranch, workspace_ref AS workspaceRef FROM thread_workspaces ORDER BY conversation_id ASC",
			);
			const blobs = tx.all<QuiesceBlobRow>(
				"SELECT sha256, bytes, media_type AS mediaType, origin, expires_ms AS expiresMs FROM thread_blobs ORDER BY sha256 ASC",
			);
			const totalBlobBytes = blobs.reduce((sum, item) => sum + item.bytes, 0);

			const archivedEntries = hasArchivedSegmentsSync(tx)
				? (tx.get<{ readonly n: number }>(
						"SELECT coalesce(sum(row_count), 0) AS n FROM thread_entry_archive_segments",
					)?.n ?? 0)
				: 0;
			const counts = tx.get<QuiesceInventory["counts"]>(
				"SELECT (SELECT count(*) FROM thread_conversations) AS conversations, ((SELECT count(*) FROM thread_entries) + ?) AS entries, (SELECT count(*) FROM thread_tasks) AS tasks, (SELECT count(*) FROM thread_submissions) AS submissions, coalesce((SELECT max(id) FROM thread_entries), 0) AS newestEntryId, ? AS nextCommitSeq",
				archivedEntries,
				meta.next_commit_seq,
			);
			if (!counts) {
				throw new StoreError({
					code: "missing_counts",
					message: "Failed to read quiesce inventory counts",
				});
			}

			return {
				assignment: {
					threadId: meta.thread_id,
					accountId: meta.account_id,
					hostId: meta.host_id,
					placementEpoch: meta.placement_epoch,
					writerEpoch: meta.writer_epoch,
					placementState: meta.placement_state,
					migrationId: meta.migration_id,
					peerHostId: meta.peer_host_id,
					projectId: meta.project_id,
					staffId: meta.staff_id,
					role: meta.role,
					activeConversationId: meta.active_conversation_id,
					cleanClose: meta.clean_close === 1,
				},
				schemaFloors,
				capabilities,
				parkedTasks,
				runningTasks,
				leftBehindCommands,
				outstandingEffects: {
					openInteractions,
					openSubmissions,
					unappliedCarry,
					pendingRequests,
				},
				workspaces,
				blobs,
				totalBlobBytes,
				counts,
			};
		});

	const rehydrateStagedSnapshot = (
		reply: SnapshotReply,
		rehydrateArchive?: boolean,
	): SnapshotReply => {
		if (
			!rehydrateArchive ||
			rehydrateStagedArchiveFileSync(reply.stagedPath).segmentsRehydrated === 0
		)
			return reply;
		const hasher = createSha256();
		let bytes = 0;
		for (const chunk of fileChunks(reply.stagedPath)) {
			hasher.update(chunk);
			bytes += chunk.byteLength;
		}
		return { ...reply, bytes, sha256: hexEncode(hasher.digest()) };
	};

	const createLiveSnapshot: MoveExportServiceContract["createLiveSnapshot"] = (request) =>
		Effect.scoped(
			Effect.gen(function* () {
				const databasePath = resolve(request.databasePath);
				const target = yield* attempt("snapshot_failed", "Invalid snapshot destination", () =>
					destinationSync(request.outputPath),
				);
				const stageDir = yield* acquireStagingDir(target.parent, ".hudson-snapshot-");
				// external(https://www.sqlite.org/wal.html#read_only_databases): cleanly closed WAL databases without -wal/-shm sidecars require immutable=1 on read-only opens.
				const immutable = !hasJournalSidecarsSync(databasePath);
				const before = immutable
					? yield* attempt("snapshot_failed", `Failed statting ${databasePath}`, () =>
							stampSync(databasePath),
						)
					: undefined;
				// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): execute live VACUUM INTO strictly via IsolatedReader child OS process so writer PID never opens a second descriptor to thread.sqlite.
				const rawReply = yield* reader.snapshot({
					databasePath,
					durable: true,
					immutable,
					prepareStaging: stagingFor(target.parent, join(stageDir, "snapshot.sqlite")),
				});
				const reply = yield* attempt("snapshot_failed", "Failed rehydrating snapshot archive", () =>
					rehydrateStagedSnapshot(rawReply, request.rehydrateArchive),
				);
				yield* attempt("snapshot_failed", `Failed publishing snapshot of ${databasePath}`, () => {
					if (
						before !== undefined &&
						(hasJournalSidecarsSync(databasePath) || stampSync(databasePath) !== before)
					)
						throw fault(
							"source_mutated",
							`Database ${databasePath} changed during immutable snapshot`,
						);
					publishSync(reply.stagedPath, target);
				});
				return { ...reply, path: target.path };
			}),
		);

	const createColdCopy: MoveExportServiceContract["createColdCopy"] = (request) =>
		Effect.scoped(
			Effect.gen(function* () {
				const databasePath = resolve(request.databasePath);
				const pinned = yield* attempt("cold_copy_failed", `Cannot pin ${databasePath}`, () => {
					const anchor = capturePathAnchorSync(databasePath);
					if (anchor.fileIdentity === undefined)
						throw fault("missing_database", `Cold copy source does not exist: ${databasePath}`);
					const path = anchor.fileIdentity.canonicalPath;
					if (hasUncheckpointedJournalSync(path))
						throw fault(
							"wal_not_checkpointed",
							`Cold copy source has an uncheckpointed journal: ${path}`,
						);
					return { anchor, identity: anchor.fileIdentity, path, stamp: stampSync(path) };
				});
				// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): never open or read thread.sqlite inside the writer PID (Linux POSIX close drops SQLite locks); pin stat metadata (dev, ino, size, mtimeNs, ctimeNs) and run schema/copy strictly via IsolatedReader child process.
				const inspected = yield* reader.inspectSchema({
					databasePath: pinned.path,
					immutable: true,
				});
				if (!inspected.ok)
					return yield* fault(
						"cold_copy_failed",
						`Cold copy schema verification failed (${inspected.reason}): ${inspected.message}`,
					);
				if (!inspected.meta?.cleanClose)
					return yield* fault(
						"dirty_close",
						`Cold copy requires clean_close = 1 on ${databasePath}`,
					);
				const target = yield* attempt("cold_copy_failed", "Invalid cold copy destination", () =>
					destinationSync(request.outputPath),
				);
				const stageDir = yield* acquireStagingDir(target.parent, ".hudson-cold-");
				const rawReply = yield* reader.snapshot({
					databasePath: pinned.path,
					durable: true,
					immutable: true,
					prepareStaging: stagingFor(target.parent, join(stageDir, "cold.sqlite")),
				});
				const reply = yield* attempt(
					"cold_copy_failed",
					"Failed rehydrating cold copy archive",
					() => rehydrateStagedSnapshot(rawReply, request.rehydrateArchive),
				);
				// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): re-verify pinned file identity, journal absence, and kernel stat timestamps (size, mtimeNs, ctimeNs) after immutable copy without opening thread.sqlite in the writer PID.
				const sourceIdentity = yield* attempt(
					"source_mutated",
					`Cold copy source changed: ${databasePath}`,
					() => {
						const verified = verifyNoDriftSync(pinned.anchor).fileIdentity;
						if (
							verified === undefined ||
							verified.size !== pinned.identity.size ||
							hasUncheckpointedJournalSync(pinned.path) ||
							stampSync(pinned.path) !== pinned.stamp
						)
							throw fault(
								"source_mutated",
								`Cold copy source changed during copy: ${databasePath}`,
							);
						publishSync(reply.stagedPath, target);
						return verified;
					},
				);
				return { path: target.path, bytes: reply.bytes, sha256: reply.sha256, sourceIdentity };
			}),
		);

	const encodeSnapshotContainer: MoveExportServiceContract["encodeSnapshotContainer"] = (
		input,
		memberData,
		sealOptions,
	) =>
		Effect.gen(function* () {
			const compressed: Uint8Array[] = [];
			const sealed: Uint8Array[] = [];
			const manifest = yield* sealSnapshot(
				input,
				sealOptions,
				fromMemory(memberData),
				{ write: (chunk) => compressed.push(chunk), read: () => compressed },
				(chunk) => sealed.push(chunk),
			);
			const body = concatBytes(...sealed);
			const frame = yield* attempt("invalid_container", "Snapshot container exceeds limits", () =>
				frameSync(SNAPSHOT, manifest, body.byteLength),
			);
			return concatBytes(frame.prefix, body);
		});

	const decodeSnapshotContainer: MoveExportServiceContract["decodeSnapshotContainer"] = (
		bytes,
		openOptions,
	) =>
		Effect.gen(function* () {
			const envelope = yield* attempt("invalid_container", "Invalid snapshot container", () =>
				parseEnvelopeSync(
					SNAPSHOT,
					bytes.byteLength,
					(at, length) => bytes.subarray(at, at + length),
					openOptions,
				),
			);
			const members = new Map<string, Uint8Array<ArrayBuffer>>();
			yield* openSnapshot(
				envelope.manifest,
				openOptions,
				[bytes.subarray(envelope.bodyOffset)],
				collectMembers(members),
			);
			return {
				manifest: envelope.manifest,
				manifestSha256: envelope.manifestSha256,
				manifestBytes: envelope.manifestLength,
				totalBytes: bytes.byteLength,
				members,
			};
		});

	const signArchive = (
		input: ThreadArchiveManifest,
		signOptions: ContainerSignOptions | undefined,
	) => {
		const decoded = invalidOn("Invalid thread archive manifest", () => ARCHIVE.decode(input));
		const manifest = signManifestSync(withoutSignaturesTyped(decoded), decoded, signOptions);
		return { manifest, frame: frameSync(ARCHIVE, manifest, memberBytes(manifest.members)) };
	};

	const encodeThreadArchive: MoveExportServiceContract["encodeThreadArchive"] = (
		input,
		memberData,
		signOptions,
	) =>
		attempt("invalid_container", "Failed encoding thread archive", () => {
			const { manifest, frame } = signArchive(input, signOptions);
			return concatBytes(frame.prefix, ...joinMembers(manifest.members, fromMemory(memberData)));
		});

	const decodeThreadArchive: MoveExportServiceContract["decodeThreadArchive"] = (
		bytes,
		verifyOptions,
	) =>
		attempt("invalid_container", "Invalid thread archive", () => {
			const envelope = parseEnvelopeSync(
				ARCHIVE,
				bytes.byteLength,
				(at, length) => bytes.subarray(at, at + length),
				verifyOptions,
			);
			const members = new Map<string, Uint8Array<ArrayBuffer>>();
			const split = memberSplitter(envelope.manifest.members, collectMembers(members));
			split.push(bytes.subarray(envelope.bodyOffset));
			split.finish();
			return {
				manifest: envelope.manifest,
				manifestSha256: envelope.manifestSha256,
				manifestBytes: envelope.manifestLength,
				totalBytes: bytes.byteLength,
				members,
			};
		});

	const writeSnapshotContainerFile: MoveExportServiceContract["writeSnapshotContainerFile"] = (
		destinationPath,
		input,
		memberPaths,
		sealOptions,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const target = yield* attempt("export_failed", "Invalid snapshot destination", () =>
					destinationSync(destinationPath),
				);
				const stageDir = yield* acquireStagingDir(target.parent, ".snap-write-");
				const compressedPath = join(stageDir, "compressed.zst");
				const sealedPath = join(stageDir, "sealed.bin");
				const withFile = <A>(path: string, use: (fd: number) => Effect.Effect<A, StoreError>) =>
					Effect.acquireUseRelease(
						attempt("export_failed", `Failed creating ${path}`, () =>
							openPrivateFileSync(path, CREATE_EXCLUSIVE, stageDir),
						),
						use,
						(fd) => Effect.sync(() => closeSync(fd)),
					);
				// invariant(01-effect-v4-core-layers-protocol-store §MoveExportLive): stream-compress and stream-seal snapshot files through bounded buffers so large snapshots never materialize full payloads in RAM.
				const manifest = yield* withFile(compressedPath, (compressedFd) =>
					withFile(sealedPath, (sealedFd) =>
						sealSnapshot(
							input,
							sealOptions,
							fromFiles(memberPaths),
							{
								write: (chunk) => writeAllSync(compressedFd, chunk, compressedPath),
								read: () => fileChunks(compressedPath, 0, stageDir),
							},
							(chunk) => writeAllSync(sealedFd, chunk, sealedPath),
						),
					),
				);
				return yield* attempt("export_failed", `Failed writing ${destinationPath}`, () => {
					rmSync(compressedPath, { force: true });
					const frame = frameSync(SNAPSHOT, manifest, requireSealing(manifest).sealedBytes);
					requireFreeSpaceSync(target.parent, frame.totalBytes);
					const containerPath = join(stageDir, "container.snap");
					writeChunksSync(
						containerPath,
						chain([frame.prefix], fileChunks(sealedPath, 0, stageDir)),
						stageDir,
					);
					publishSync(containerPath, target);
					return {
						path: target.path,
						bytes: frame.totalBytes,
						manifestSha256: frame.manifestSha256,
					};
				});
			}),
		);

	const extractSnapshotContainerFile: MoveExportServiceContract["extractSnapshotContainerFile"] = (
		containerPath,
		outputDir,
		openOptions,
	) =>
		Effect.gen(function* () {
			const envelope = yield* attempt(
				"invalid_container",
				`Invalid snapshot container ${containerPath}`,
				() => readEnvelopeFileSync(SNAPSHOT, containerPath, openOptions),
			);
			return yield* extractMembers(
				containerPath,
				outputDir,
				envelope,
				memberBytes(envelope.manifest.members),
				(open) =>
					openSnapshot(
						envelope.manifest,
						openOptions,
						fileChunks(containerPath, envelope.bodyOffset),
						open,
					),
			);
		});

	const writeThreadArchiveFile: MoveExportServiceContract["writeThreadArchiveFile"] = (
		destinationPath,
		input,
		memberPaths,
		signOptions,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const target = yield* attempt("export_failed", "Invalid archive destination", () =>
					destinationSync(destinationPath),
				);
				const stageDir = yield* acquireStagingDir(target.parent, ".archive-write-");
				return yield* attempt("export_failed", `Failed writing ${destinationPath}`, () => {
					const { manifest, frame } = signArchive(input, signOptions);
					requireFreeSpaceSync(target.parent, frame.totalBytes);
					const archivePath = join(stageDir, "archive");
					writeChunksSync(
						archivePath,
						chain([frame.prefix], joinMembers(manifest.members, fromFiles(memberPaths))),
						stageDir,
					);
					publishSync(archivePath, target);
					return {
						path: target.path,
						bytes: frame.totalBytes,
						manifestSha256: frame.manifestSha256,
					};
				});
			}),
		);

	const extractThreadArchiveFile: MoveExportServiceContract["extractThreadArchiveFile"] = (
		archivePath,
		outputDir,
		verifyOptions,
	) =>
		Effect.gen(function* () {
			const envelope = yield* attempt(
				"invalid_container",
				`Invalid thread archive ${archivePath}`,
				() => readEnvelopeFileSync(ARCHIVE, archivePath, verifyOptions),
			);
			return yield* extractMembers(archivePath, outputDir, envelope, envelope.totalBytes, (open) =>
				attempt("integrity_mismatch", `Failed extracting ${archivePath}`, () => {
					const split = memberSplitter(envelope.manifest.members, open);
					for (const chunk of fileChunks(archivePath, envelope.bodyOffset)) split.push(chunk);
					split.finish();
				}),
			);
		});

	return {
		collectQuiesceInventory,
		createLiveSnapshot,
		createColdCopy,
		encodeSnapshotContainer,
		decodeSnapshotContainer,
		encodeThreadArchive,
		decodeThreadArchive,
		writeSnapshotContainerFile,
		extractSnapshotContainerFile,
		writeThreadArchiveFile,
		extractThreadArchiveFile,
	};
}
