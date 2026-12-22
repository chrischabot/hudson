import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { canonicalJson, signedBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	type P256PublicJwk,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import { makeCopyService } from "@hudson/store/copy";
import { PrivatePathError } from "@hudson/store/errors";
import {
	inspectThreadArchiveFileSync,
	makeMoveExportService,
	THREAD_ARCHIVE_MAGIC,
} from "@hudson/store/export";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	syncDirectorySync,
} from "@hudson/store/fs";
import { tryAcquireFileLockSync } from "@hudson/store/lock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { agentWorkRoot } from "./agent-folders.ts";
import { generateDaemonUlid } from "./call-support.ts";
import { verifyHostAdmission } from "./enrollment.ts";
import { revokeToolsTokensForThreadTx } from "./environments.ts";
import { HostCallError } from "./errors.ts";
import { type HostIdentityRecord, signHostPayload, verifyHostPayload } from "./identity.ts";
import { type HostLayout, helperSocketPath } from "./layout.ts";
import { withoutAgent } from "./mission-tools.ts";
import { type ErasureKeychainBackend, scrubAccountPhysicalStorage } from "./removal-scrub.ts";
import type { HostSchedulerService } from "./scheduler.ts";
import type { HostStoreWorkerService } from "./store.ts";
import {
	listTrash,
	purgeExpiredTrash,
	storeFailure,
	type ThreadPurgeReceipt,
	type TrashEntry,
} from "./trash.ts";
import type { HostEdgeUplinkService } from "./uplink.ts";

const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const ARCHIVE_AUDIT_DOMAIN = "hudson/export-audit/v1";
const OFFLINE_ERASURE_DOMAIN = "hudson/account-erasure/v1";
const INSTALLER_RECEIPT_DOMAIN = "hudson/installer-receipt/v1";
const INSTALLER_REMOVAL_DOMAIN = "hudson/installer-removal/v1";

export const THREAD_ARCHIVE_FILE = "thread.hudson-archive";
const THREAD_JSONL_FILE = "thread.jsonl";
const HOST_THREAD_MEMBER = "host-thread.json";

interface HostThreadMetadata {
	readonly title: string;
	readonly kind: string;
	readonly role: string;
	readonly harness: string;
	readonly modelId: string | null;
	readonly projectId: string | null;
	readonly activeConversationId: number;
	readonly runnerLaunch: unknown;
}

interface ThreadExportRequest {
	readonly threadId: string;
	readonly stage: string;
	readonly format: "archive" | "jsonl";
	readonly entriesJsonl: () => Effect.Effect<string, HostCallError>;
}

interface ThreadExportReceipt {
	readonly exportId: string;
	readonly threadId: string;
	readonly format: "archive" | "jsonl";
	readonly directory: string;
	readonly path: string;
	readonly bytes: number;
	readonly manifestSha256: string;
	readonly auditDigest: string;
	readonly signature: string;
	readonly hostId: string;
	readonly createdMs: number;
	readonly replayed: boolean;
}

interface ThreadImportRequest {
	readonly stage: string;
	readonly directory: string;
	readonly manifestSha256: string;
	readonly title: string;
}

interface ThreadImportReceipt {
	readonly stage: string;
	readonly task: string;
	readonly thread: string;
	readonly sourceThreadId: string;
	readonly sourceHostId: string;
	readonly manifestSha256: string;
	readonly signedBy: string;
	readonly title: string;
	readonly importedMs: number;
	readonly replayed: boolean;
}

interface AccountErasureReceipt {
	readonly erasureId: string;
	readonly accountId: string;
	readonly hostId: string;
	readonly erasedAtMs: number;
	readonly erasedThreads: readonly string[];
	readonly purgedThreads: readonly string[];
	readonly signature: string;
}

interface ThreadDeleteRequest {
	readonly requestId: string;
	readonly threadId: string;
	readonly expectedPlacementEpoch: number;
	readonly drainWriter?: () => Effect.Effect<void, HostCallError>;
	readonly publishTombstone?: (threadId: string, placementEpoch: number) => Effect.Effect<void>;
	readonly retentionMs?: number;
}

interface ThreadDeleteReceipt {
	readonly requestId: string;
	readonly threadId: string;
	readonly trashDir: string;
	readonly placementEpoch: number;
	readonly deletedAtMs: number;
	readonly purgeAfterMs: number;
	readonly replayed: boolean;
}

interface UninstallPlan {
	readonly dryRun: boolean;
	readonly liveThreadIds: readonly string[];
	readonly pathsToRemove: readonly string[];
	readonly executed: boolean;
}

interface InstallerReceiptPayload {
	readonly receiptId: string;
	readonly hostId: string;
	readonly version: string;
	readonly binarySha256: string;
	readonly serviceManager: string;
	readonly installedAtMs: number;
}

export interface SignedInstallerReceipt {
	readonly payload: InstallerReceiptPayload;
	readonly signature: string;
}

interface InstallerRemovalPayload {
	readonly removalId: string;
	readonly hostId: string;
	readonly previousReceiptId: string;
	readonly removedAtMs: number;
	readonly purgedData: boolean;
}

interface SignedInstallerRemoval {
	readonly payload: InstallerRemovalPayload;
	readonly signature: string;
}

export function signInstallerReceipt(
	payload: InstallerReceiptPayload,
	privateKeyPem: string,
): SignedInstallerReceipt {
	return {
		payload,
		signature: base64UrlEncode(signHostPayload(privateKeyPem, INSTALLER_RECEIPT_DOMAIN, payload)),
	};
}

export function verifyInstallerReceipt(
	receipt: SignedInstallerReceipt,
	publicKeyPem: string,
): boolean {
	try {
		return verifyHostPayload(
			publicKeyPem,
			INSTALLER_RECEIPT_DOMAIN,
			receipt.payload,
			base64UrlDecode(receipt.signature),
		);
	} catch {
		return false;
	}
}

const INSTALLER_RECEIPT_FILE = "installer-receipt.json";
const INSTALLER_REMOVAL_FILE = "installer-removal.json";

interface InstallerReceiptStatus {
	readonly receipt: SignedInstallerReceipt;
	readonly verified: boolean;
}

const installerFailure = (error: unknown) =>
	new HostCallError({
		code: "unavailable",
		message: error instanceof Error ? error.message : String(error),
	});

export function recordInstallerReceipt(
	layout: HostLayout,
	identity: HostIdentityRecord,
	input: { readonly version: string; readonly binary: Uint8Array; readonly serviceManager: string },
): Effect.Effect<SignedInstallerReceipt, HostCallError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const receipt = signInstallerReceipt(
			{
				receiptId: `rcpt_${generateDaemonUlid(nowMs)}`,
				hostId: identity.hostId,
				version: input.version,
				binarySha256: hexEncode(sha256(input.binary)),
				serviceManager: input.serviceManager,
				installedAtMs: nowMs,
			},
			identity.ed25519PrivateKeyPem,
		);
		yield* Effect.try({
			try: () => {
				atomicPublishSync(
					join(layout.home, INSTALLER_RECEIPT_FILE),
					canonicalJson(receipt),
					layout.home,
				);
				rmSync(join(layout.home, INSTALLER_REMOVAL_FILE), { force: true });
			},
			catch: installerFailure,
		});
		return receipt;
	});
}

export function readInstallerReceiptSync(
	layout: HostLayout,
	identity: Pick<HostIdentityRecord, "hostId" | "ed25519PublicKeyPem">,
): InstallerReceiptStatus | undefined {
	const path = join(layout.home, INSTALLER_RECEIPT_FILE);
	if (!existsSync(path)) return undefined;
	const receipt = JSON.parse(readFileSync(path, "utf8")) as SignedInstallerReceipt;
	return {
		receipt,
		verified:
			receipt.payload?.hostId === identity.hostId &&
			verifyInstallerReceipt(receipt, identity.ed25519PublicKeyPem),
	};
}

export function recordInstallerRemoval(
	layout: HostLayout,
	identity: HostIdentityRecord,
	input: { readonly purgedData: boolean },
): Effect.Effect<
	{
		readonly receipt: InstallerReceiptStatus | undefined;
		readonly removal: SignedInstallerRemoval | undefined;
	},
	HostCallError
> {
	return Effect.gen(function* () {
		const receipt = yield* Effect.try({
			try: () => readInstallerReceiptSync(layout, identity),
			catch: installerFailure,
		});
		if (receipt === undefined || !receipt.verified) return { receipt, removal: undefined };
		const nowMs = yield* Clock.currentTimeMillis;
		const removal = signInstallerRemoval(
			{
				removalId: `rmvl_${generateDaemonUlid(nowMs)}`,
				hostId: identity.hostId,
				previousReceiptId: receipt.receipt.payload.receiptId,
				removedAtMs: nowMs,
				purgedData: input.purgedData,
			},
			identity.ed25519PrivateKeyPem,
		);
		yield* Effect.try({
			try: () => {
				atomicPublishSync(
					join(layout.home, INSTALLER_REMOVAL_FILE),
					canonicalJson(removal),
					layout.home,
				);
				rmSync(join(layout.home, INSTALLER_RECEIPT_FILE), { force: true });
			},
			catch: installerFailure,
		});
		return { receipt, removal };
	});
}

export function signInstallerRemoval(
	payload: InstallerRemovalPayload,
	privateKeyPem: string,
): SignedInstallerRemoval {
	return {
		payload,
		signature: base64UrlEncode(signHostPayload(privateKeyPem, INSTALLER_REMOVAL_DOMAIN, payload)),
	};
}

export function verifyInstallerRemoval(
	removal: SignedInstallerRemoval,
	publicKeyPem: string,
): boolean {
	try {
		return verifyHostPayload(
			publicKeyPem,
			INSTALLER_REMOVAL_DOMAIN,
			removal.payload,
			base64UrlDecode(removal.signature),
		);
	} catch {
		return false;
	}
}

interface ThreadArchiveHeader {
	readonly threadId: string;
	readonly signerId: string | undefined;
	readonly manifestSha256: string;
}

export function readThreadArchiveHeaderSync(path: string): ThreadArchiveHeader {
	const fd = openSync(path, "r");
	try {
		const prefix = Buffer.alloc(THREAD_ARCHIVE_MAGIC.byteLength + 4);
		readSync(fd, prefix, 0, prefix.byteLength, 0);
		if (!prefix.subarray(0, THREAD_ARCHIVE_MAGIC.byteLength).equals(THREAD_ARCHIVE_MAGIC))
			throw new Error("That file is not a thread archive.");
		const length = prefix.readUInt32BE(THREAD_ARCHIVE_MAGIC.byteLength);
		const raw = Buffer.alloc(Math.min(length, 16 * 1024 * 1024));
		readSync(fd, raw, 0, raw.byteLength, prefix.byteLength);
		const manifest = JSON.parse(raw.toString("utf8")) as {
			readonly threadId?: unknown;
			readonly sourceSignature?: { readonly signerId?: unknown };
		};
		return {
			threadId: String(manifest.threadId ?? ""),
			signerId:
				typeof manifest.sourceSignature?.signerId === "string"
					? manifest.sourceSignature.signerId
					: undefined,
			manifestSha256: hexEncode(sha256(new Uint8Array(raw))),
		};
	} finally {
		closeSync(fd);
	}
}

interface AccountMembershipSource {
	readonly uplink: HostEdgeUplinkService;
	readonly accountId: string;
	readonly controlOrigin: string;
}

const peerHostSigningKey =
	(identity: HostIdentityRecord, account: () => AccountMembershipSource | undefined) =>
	(hostId: string): Effect.Effect<P256PublicJwk, HostCallError> =>
		Effect.gen(function* () {
			const source = account();
			if (source === undefined)
				return yield* new HostCallError({
					code: "not_authorised",
					message: `The archive is signed by host ${hostId}, and this host is not enrolled in an account whose membership could vouch for it.`,
				});
			const response = yield* source.uplink.authorizedFetch({
				method: "GET",
				path: `/v1/accounts/${encodeURIComponent(source.accountId)}/log`,
			});
			if (!response.ok)
				return yield* new HostCallError({
					code: "unavailable",
					message: `The control plane did not serve the membership log (HTTP ${response.status}).`,
				});
			const body = yield* Effect.tryPromise({
				try: () => response.json() as Promise<{ readonly entries?: unknown }>,
				catch: () =>
					new HostCallError({ code: "unavailable", message: "The membership log was malformed." }),
			});
			const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
			const state = yield* verifyHostAdmission(
				identity,
				source.accountId,
				source.controlOrigin,
				Array.isArray(body.entries) ? body.entries : [],
				nowSeconds,
			);
			const peer = [...state.principals.values()].find(
				({ record, revoked }) =>
					record.kind === "host" &&
					record.hostId === hostId &&
					revoked === undefined &&
					(record.notAfter === null || nowSeconds < record.notAfter),
			);
			if (peer === undefined)
				return yield* new HostCallError({
					code: "not_authorised",
					message: `Host ${hostId} is not an active member of account ${source.accountId}, so its archives cannot be imported here.`,
				});
			return peer.record.sig;
		});

const archiveFailure = (error: { readonly message: string }) =>
	new HostCallError({ code: "invalid", message: error.message });

const stageName = (stage: string) => stage.replaceAll(/[^0-9A-Za-z]/gu, "");

const fileDigest = (path: string) => {
	const bytes = new Uint8Array(readFileSync(path));
	return { bytes: bytes.byteLength, sha256: hexEncode(sha256(bytes)) };
};

function threadBlobFiles(threadDir: string): readonly (readonly [string, string])[] {
	const root = join(threadDir, "blobs");
	if (!existsSync(root)) return [];
	const files: (readonly [string, string])[] = [];
	for (const bucket of readdirSync(root, { withFileTypes: true })) {
		if (!bucket.isDirectory() || !/^[0-9a-f]{2}$/u.test(bucket.name)) continue;
		for (const blob of readdirSync(join(root, bucket.name), { withFileTypes: true })) {
			if (blob.isFile() && /^[0-9a-f]{64}$/u.test(blob.name))
				files.push([`blobs/${bucket.name}/${blob.name}`, join(root, bucket.name, blob.name)]);
		}
	}
	return files.sort(([a], [b]) => a.localeCompare(b));
}

export function exportThread(
	layout: HostLayout,
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
	request: ThreadExportRequest,
): Effect.Effect<ThreadExportReceipt, HostCallError> {
	return Effect.gen(function* () {
		const requestId = `export:${request.stage}`;
		const prior = yield* store
			.read((tx) =>
				tx.get<{ readonly receipt: string }>(
					`SELECT k.value_json AS receipt FROM export_receipts e JOIN kv k ON k.key = 'export_receipt:' || e.export_id WHERE e.request_id = ?`,
					requestId,
				),
			)
			.pipe(Effect.mapError(storeFailure));
		if (prior !== undefined) {
			const receipt = JSON.parse(prior.receipt) as ThreadExportReceipt;
			if (receipt.threadId !== request.threadId || receipt.format !== request.format)
				return yield* new HostCallError({
					code: "idempotency_conflict",
					message: `Export stage ${request.stage} was used for a different export`,
				});
			if (existsSync(receipt.path)) return { ...receipt, replayed: true };
		}
		const row = yield* store
			.read((tx) =>
				tx.get<Record<string, unknown>>(
					"SELECT t.*, k.value_json AS launch_json FROM threads t LEFT JOIN kv k ON k.key = 'runner_launch:' || t.thread_id WHERE t.thread_id = ? AND t.lifecycle NOT IN ('deleted', 'erasing')",
					request.threadId,
				),
			)
			.pipe(Effect.mapError(storeFailure));
		if (row === undefined)
			return yield* new HostCallError({
				code: "unknown_thread",
				message: `Thread ${request.threadId} not found`,
			});
		const nowMs = yield* Clock.currentTimeMillis;
		const name = stageName(request.stage);
		const directory = `.owner-thread-${name}`;
		const dir = join(layout.exportsDir, directory);
		ensurePrivateDirectorySync(dir, { recursive: true, stopAt: layout.home });
		const threadDir =
			typeof row.directory_path === "string" && row.directory_path.length > 0
				? row.directory_path
				: join(layout.threadsDir, request.threadId);
		let path: string;
		let manifestSha256: string;
		let bytes: number;
		if (request.format === "archive") {
			const work = join(dir, "members");
			rmSync(work, { recursive: true, force: true });
			ensurePrivateDirectorySync(work, { stopAt: layout.home });
			const archive = makeMoveExportService();
			const memberPaths = new Map<string, string>();
			const members: {
				name: string;
				kind: "database" | "blob" | "metadata";
				bytes: number;
				sha256: string;
			}[] = [];
			const snapshot = yield* archive
				.createLiveSnapshot({
					databasePath: join(threadDir, "thread.sqlite"),
					outputPath: join(work, "thread.sqlite"),
				})
				.pipe(Effect.mapError(archiveFailure));
			memberPaths.set("thread.sqlite", snapshot.path);
			members.push({ name: "thread.sqlite", kind: "database", ...fileDigest(snapshot.path) });
			const metadataPath = join(work, HOST_THREAD_MEMBER);
			const metadata: HostThreadMetadata = {
				title: typeof row.title === "string" ? row.title : "",
				kind: String(row.kind ?? "direct"),
				role: String(row.role ?? "assistant"),
				harness: String(row.harness ?? "native"),
				modelId: typeof row.model_id === "string" ? row.model_id : null,
				projectId: typeof row.project_id === "string" ? row.project_id : null,
				activeConversationId: Number(row.active_conversation_id ?? 1),
				runnerLaunch: typeof row.launch_json === "string" ? JSON.parse(row.launch_json) : null,
			};
			writeFileSync(metadataPath, canonicalJson(metadata), { mode: 0o600 });
			memberPaths.set(HOST_THREAD_MEMBER, metadataPath);
			members.push({ name: HOST_THREAD_MEMBER, kind: "metadata", ...fileDigest(metadataPath) });
			for (const [member, file] of threadBlobFiles(threadDir)) {
				memberPaths.set(member, file);
				members.push({ name: member, kind: "blob", ...fileDigest(file) });
			}
			const written = yield* archive
				.writeThreadArchiveFile(
					join(dir, THREAD_ARCHIVE_FILE),
					{
						format: "hudson.thread-archive/1",
						threadId: request.threadId,
						accountId: typeof row.account_id === "string" ? row.account_id : null,
						migrationId: `export-${name}`,
						createdMs: nowMs,
						from: {
							hostId: identity.hostId,
							placementEpoch: Number(row.placement_epoch ?? 1),
							writerEpoch: Number(row.writer_epoch ?? 0),
						},
						schemaFloors: [],
						capabilities: [],
						members,
					},
					memberPaths,
					{
						sourceSigner: {
							signerId: identity.hostId,
							algorithm: "ES256",
							privateKey: identity.signingPrivateKey,
							signedAtMs: nowMs,
						},
					},
				)
				.pipe(Effect.mapError(archiveFailure));
			rmSync(work, { recursive: true, force: true });
			path = written.path;
			manifestSha256 = written.manifestSha256;
			bytes = written.bytes;
		} else {
			const text = yield* request.entriesJsonl();
			path = join(dir, THREAD_JSONL_FILE);
			atomicPublishSync(path, text, layout.home);
			({ bytes, sha256: manifestSha256 } = fileDigest(path));
		}
		const exportId = `exp_${name}`;
		const audit = {
			exportId,
			scope: "thread",
			targetId: request.threadId,
			archiveDigest: manifestSha256,
			createdAtMs: nowMs,
		};
		const receipt: ThreadExportReceipt = {
			exportId,
			threadId: request.threadId,
			format: request.format,
			directory,
			path,
			bytes,
			manifestSha256,
			auditDigest: hexEncode(sha256(signedBytes(ARCHIVE_AUDIT_DOMAIN, audit))),
			signature: base64UrlEncode(
				signHostPayload(identity.ed25519PrivateKeyPem, ARCHIVE_AUDIT_DOMAIN, audit),
			),
			hostId: identity.hostId,
			createdMs: nowMs,
			replayed: false,
		};
		atomicPublishSync(join(dir, "receipt.json"), canonicalJson(receipt), layout.home);
		yield* store
			.write(
				(tx) => {
					tx.run(
						`INSERT OR REPLACE INTO export_receipts (
							export_id, scope, target_id, request_id, archive_path,
							archive_sha256, manifest_sha256, audit_digest, bytes, created_ms
						) VALUES (?, 'thread', ?, ?, ?, ?, ?, ?, ?, ?)`,
						exportId,
						request.threadId,
						requestId,
						path,
						hexEncode(sha256(new Uint8Array(readFileSync(path)))),
						manifestSha256,
						receipt.auditDigest,
						bytes,
						nowMs,
					);
					tx.run(
						"INSERT OR REPLACE INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)",
						`export_receipt:${exportId}`,
						canonicalJson(receipt),
						nowMs,
					);
				},
				{ priority: "priority" },
			)
			.pipe(Effect.mapError(storeFailure));
		return receipt;
	});
}

export function importThread(
	layout: HostLayout,
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
	version: string,
	request: ThreadImportRequest,
	peerSigningKey: (hostId: string) => Effect.Effect<P256PublicJwk, HostCallError>,
): Effect.Effect<ThreadImportReceipt, HostCallError> {
	return Effect.gen(function* () {
		const key = `import:${request.stage}`;
		const prior = yield* store
			.read((tx) =>
				tx.get<{ readonly value_json: string }>("SELECT value_json FROM kv WHERE key = ?", key),
			)
			.pipe(Effect.mapError(storeFailure));
		if (prior !== undefined) {
			const receipt = JSON.parse(prior.value_json) as ThreadImportReceipt;
			if (receipt.manifestSha256 !== request.manifestSha256)
				return yield* new HostCallError({
					code: "idempotency_conflict",
					message: `Import stage ${request.stage} was used for a different archive`,
				});
			return { ...receipt, replayed: true };
		}
		if (!/^\.hudson-import-[0-9A-Za-z]+$/u.test(request.directory))
			return yield* new HostCallError({
				code: "invalid",
				message: `Import directory ${request.directory} is not a staged import`,
			});
		const stagedDir = join(layout.exportsDir, request.directory);
		const archivePath = join(stagedDir, THREAD_ARCHIVE_FILE);
		const claimed = yield* Effect.try({
			try: () => readThreadArchiveHeaderSync(archivePath),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		if (claimed.signerId === undefined)
			return yield* new HostCallError({
				code: "invalid",
				message: "The archive carries no source signature, so its origin cannot be verified.",
			});
		const signerId = claimed.signerId;
		const publicKey =
			signerId === identity.hostId ? identity.signingPublicJwk : yield* peerSigningKey(signerId);
		const verify = {
			requireSourceSignature: true,
			verifySourceSigner: { signerId, algorithm: "ES256", publicKey },
		} as const;
		const header = yield* Effect.try({
			try: () => inspectThreadArchiveFileSync(archivePath, verify),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `The archive's signature by host ${signerId} did not verify: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (header.manifest.from.hostId !== signerId)
			return yield* new HostCallError({
				code: "invalid",
				message: `The archive claims to come from host ${header.manifest.from.hostId} but is signed by ${signerId}.`,
			});
		if (header.manifestSha256 !== request.manifestSha256)
			return yield* new HostCallError({
				code: "invalid",
				message: `The staged archive digest ${header.manifestSha256} does not match the confirmed ${request.manifestSha256}`,
			});
		const extracted = yield* makeMoveExportService()
			.extractThreadArchiveFile(archivePath, join(stagedDir, "extracted"), verify)
			.pipe(Effect.mapError(archiveFailure));
		const metadataPath = extracted.memberPaths.get(HOST_THREAD_MEMBER);
		const metadata: HostThreadMetadata | undefined =
			metadataPath && JSON.parse(readFileSync(metadataPath, "utf8"));
		const title = request.title || metadata?.title || "Imported thread";
		const nowMs = yield* Clock.currentTimeMillis;
		const threadId = `thr_${generateDaemonUlid(nowMs)}`;
		const threadDir = join(layout.threadsDir, threadId);
		const name = stageName(request.stage);
		const forked = yield* makeCopyService()
			.forkThread({
				sourceDirectory: extracted.outputDir,
				targetDirectory: threadDir,
				sourceThreadId: header.manifest.threadId,
				targetThreadId: threadId,
				requestId: `import-${name}`,
				runner: {
					hostId: identity.hostId,
					runnerInstanceId: `import-${name}`,
					runnerVersion: version,
				},
				parentConversationId: metadata?.activeConversationId ?? 1,
				headEntryId: null,
				ownerArchive: true,
				label: "import",
			})
			.pipe(Effect.mapError(archiveFailure));
		const receipt: ThreadImportReceipt = {
			stage: request.stage,
			task: key,
			thread: threadId,
			sourceThreadId: header.manifest.threadId,
			sourceHostId: header.manifest.from.hostId,
			manifestSha256: header.manifestSha256,
			signedBy: signerId,
			title,
			importedMs: nowMs,
			replayed: false,
		};
		yield* store
			.write(
				(tx) => {
					tx.run(
						`INSERT INTO threads (
							thread_id, account_id, project_id, staff_id, kind, lifecycle,
							title, title_source, role, harness, model_id, directory_path,
							placement_state, placement_epoch, writer_epoch, host_id,
							moved_to_host_id, active_conversation_id, last_entry_id,
							pinned, pin_order_key, summary_rev, published_rev,
							interactive_score, crash_count, crash_window_start_ms, retry_after_ms,
							summary_json, created_ms, updated_ms
						) VALUES (?, ?, ?, NULL, ?, 'live', ?, 'user', ?, ?, ?, ?, 'here', 1, 0, ?, NULL, ?, 0, 0, NULL, 1, 0, 0, 0, NULL, NULL, '{}', ?, ?)`,
						threadId,
						header.manifest.accountId,
						metadata?.projectId ?? null,
						metadata?.kind ?? "direct",
						title,
						metadata?.role ?? "assistant",
						metadata?.harness ?? "native",
						metadata?.modelId ?? null,
						forked.targetDirectory,
						identity.hostId,
						forked.activeConversationId,
						nowMs,
						nowMs,
					);
					tx.run(
						`INSERT INTO placements (
							thread_id, account_id, host_id, placement_epoch, writer_epoch,
							state, migration_id, peer_host_id, snapshot_digest, deadline_ms,
							arbiter_json, updated_ms
						) VALUES (?, ?, ?, 1, 0, 'settled', NULL, NULL, NULL, NULL, '{}', ?)`,
						threadId,
						header.manifest.accountId,
						identity.hostId,
						nowMs,
					);
					if (metadata?.runnerLaunch)
						tx.run(
							"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)",
							`runner_launch:${threadId}`,
							withoutAgent(canonicalJson(metadata.runnerLaunch)),
							nowMs,
						);
					tx.run(
						"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)",
						key,
						canonicalJson(receipt),
						nowMs,
					);
				},
				{ priority: "priority" },
			)
			.pipe(Effect.mapError(storeFailure));
		rmSync(stagedDir, { recursive: true, force: true });
		return receipt;
	});
}

function resolveCanonicalAllowMissingSync(targetPath: string): string {
	const absolute = resolve(targetPath);
	const missingSegments: string[] = [];
	let cursor = absolute;
	for (;;) {
		if (lstatSync(cursor, { throwIfNoEntry: false }) !== undefined) {
			return join(realpathSync(cursor), ...missingSegments);
		}
		const parent = dirname(cursor);
		if (parent === cursor) {
			return join(cursor, ...missingSegments);
		}
		missingSegments.unshift(basename(cursor));
		cursor = parent;
	}
}

function validateThreadLiveDirSync(layout: HostLayout, candidateDir: string): string {
	if (candidateDir.length === 0 || candidateDir.includes("\0") || !isAbsolute(candidateDir)) {
		throw new HostCallError({
			code: "invalid",
			message: "Invalid thread directory path",
		});
	}
	if (lstatSync(layout.threadsDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new HostCallError({
			code: "invalid",
			message: "Threads directory cannot be a symlink",
		});
	}
	const homeRoot = resolveCanonicalAllowMissingSync(layout.home);
	const threadsRoot = resolveCanonicalAllowMissingSync(layout.threadsDir);
	const raw = resolve(candidateDir);
	const resolvedCandidate = lstatSync(raw, { throwIfNoEntry: false })?.isSymbolicLink()
		? join(resolveCanonicalAllowMissingSync(dirname(raw)), basename(raw))
		: resolveCanonicalAllowMissingSync(raw);
	const threadsPrefix = threadsRoot.endsWith(sep) ? threadsRoot : `${threadsRoot}${sep}`;
	if (
		resolvedCandidate === homeRoot ||
		resolvedCandidate === threadsRoot ||
		!resolvedCandidate.startsWith(threadsPrefix)
	) {
		throw new HostCallError({
			code: "invalid",
			message: `Thread directory path escapes threads directory: ${candidateDir}`,
		});
	}
	return resolvedCandidate;
}

const privatePathFailure = (error: unknown): HostCallError => {
	if (error instanceof HostCallError) return error;
	if (error instanceof PrivatePathError) {
		return new HostCallError({
			code: error.code === "inode_changed" ? "busy" : "invalid",
			message: error.message,
		});
	}
	return new HostCallError({
		code: "unavailable",
		message: error instanceof Error ? error.message : String(error),
	});
};

export function deleteThreadWithRetention(
	layout: HostLayout,
	store: HostStoreWorkerService,
	request: ThreadDeleteRequest,
): Effect.Effect<ThreadDeleteReceipt, HostCallError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const retentionMs = request.retentionMs ?? TRASH_RETENTION_MS;
		const reqDigest = hexEncode(
			sha256(
				new TextEncoder().encode(
					canonicalJson({
						threadId: request.threadId,
						expectedPlacementEpoch: request.expectedPlacementEpoch,
					}),
				),
			),
		);

		const existing = yield* store
			.read((tx) => {
				return tx.get<{
					readonly removal_id: string;
					readonly target_id: string;
					readonly request_digest: string;
					readonly placement_epoch: number | null;
					readonly state: string;
					readonly trash_path: string | null;
					readonly created_ms: number;
					readonly purge_after_ms: number | null;
				}>(
					`SELECT removal_id, target_id, request_digest, placement_epoch, state, trash_path, created_ms, purge_after_ms
					 FROM removal_journal
					 WHERE request_id = ?`,
					request.requestId,
				);
			})
			.pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "unavailable",
							message: error.message,
						}),
				),
			);

		const deterministicTrashDir = join(
			layout.trashDir,
			`${request.threadId}-${hexEncode(sha256(new TextEncoder().encode(request.requestId))).slice(0, 12)}`,
		);

		if (existing !== undefined) {
			if (existing.request_digest !== reqDigest) {
				return yield* Effect.fail(
					new HostCallError({
						code: "idempotency_conflict",
						message: `Request ${request.requestId} already bound to a different deletion target`,
					}),
				);
			}
			if (existing.state === "trashed" && existing.trash_path !== null) {
				return {
					requestId: request.requestId,
					threadId: existing.target_id,
					trashDir: existing.trash_path,
					placementEpoch: existing.placement_epoch ?? request.expectedPlacementEpoch,
					deletedAtMs: existing.created_ms,
					purgeAfterMs: existing.purge_after_ms ?? existing.created_ms + retentionMs,
					replayed: true,
				};
			}
			if (existing.state === "purged") {
				return {
					requestId: request.requestId,
					threadId: existing.target_id,
					trashDir: existing.trash_path ?? deterministicTrashDir,
					placementEpoch: existing.placement_epoch ?? request.expectedPlacementEpoch,
					deletedAtMs: existing.created_ms,
					purgeAfterMs: existing.purge_after_ms ?? existing.created_ms + retentionMs,
					replayed: true,
				};
			}
		}

		// invariant(UJ-22): reserve deletion by requestId + placementEpoch before publishing tombstone or touching thread files.
		const effectiveNowMs = existing?.created_ms ?? nowMs;
		const effectivePurgeAfterMs = existing?.purge_after_ms ?? effectiveNowMs + retentionMs;
		const trashDir = existing?.trash_path ?? deterministicTrashDir;
		const removalId = `del-${request.threadId}-${effectiveNowMs}-${hexEncode(randomBytes(3))}`;

		const liveDir = yield* store
			.write(
				(tx) => {
					const thread = tx.get<{
						readonly placement_epoch: number;
						readonly directory_path: string | null;
					}>(
						"SELECT placement_epoch, directory_path FROM threads WHERE thread_id = ?",
						request.threadId,
					);
					if (thread === undefined) {
						throw new HostCallError({
							code: "not_found",
							message: `Thread ${request.threadId} not found`,
						});
					}
					if (thread.placement_epoch !== request.expectedPlacementEpoch) {
						throw new HostCallError({
							code: "stale_owner",
							message: `Expected placement epoch ${request.expectedPlacementEpoch}, found ${thread.placement_epoch}`,
						});
					}
					const candidateDir =
						thread.directory_path !== null && thread.directory_path.length > 0
							? thread.directory_path
							: join(layout.threadsDir, request.threadId);
					const resolvedLiveDir = validateThreadLiveDirSync(layout, candidateDir);
					tx.run(
						`INSERT OR IGNORE INTO removal_journal (
							removal_id, kind, target_id, request_id, request_digest, placement_epoch,
							state, trash_path, purge_after_ms, receipt_json, created_ms, updated_ms
						) VALUES (?, 'thread_delete', ?, ?, ?, ?, 'reserved', ?, ?, NULL, ?, ?)`,
						removalId,
						request.threadId,
						request.requestId,
						reqDigest,
						request.expectedPlacementEpoch,
						trashDir,
						effectivePurgeAfterMs,
						effectiveNowMs,
						nowMs,
					);
					tx.run(
						`UPDATE threads SET lifecycle = 'erasing', updated_ms = ? WHERE thread_id = ?`,
						nowMs,
						request.threadId,
					);
					revokeToolsTokensForThreadTx(tx, request.threadId);
					return resolvedLiveDir;
				},
				{ priority: "priority", durable: true },
			)
			.pipe(
				Effect.mapError((error) =>
					error.cause instanceof HostCallError
						? error.cause
						: new HostCallError({
								code: "unavailable",
								message: error.message,
							}),
				),
			);

		const beforeStat = lstatSync(liveDir, { throwIfNoEntry: false });
		const beforeId =
			beforeStat !== undefined
				? yield* Effect.try({
						try: () => assertPrivateDirectorySync(liveDir),
						catch: privatePathFailure,
					})
				: undefined;

		if (request.drainWriter) yield* request.drainWriter();
		yield* Effect.try({
			try: () => {
				ensurePrivateDirectorySync(layout.trashDir, { stopAt: layout.home });
				const helper = helperSocketPath(layout.runnerSock, request.threadId);
				if (lstatSync(helper, { throwIfNoEntry: false })?.isSocket())
					rmSync(helper, { force: true });
			},
			catch: privatePathFailure,
		});

		const afterStat = lstatSync(liveDir, { throwIfNoEntry: false });
		if (beforeId !== undefined) {
			if (afterStat === undefined) {
				return yield* Effect.fail(
					new HostCallError({
						code: "busy",
						message: `Thread directory vanished during deletion of ${request.threadId}`,
					}),
				);
			}
			const afterId = yield* Effect.try({
				try: () => assertPrivateDirectorySync(liveDir),
				catch: privatePathFailure,
			});
			if (beforeId.dev !== afterId.dev || beforeId.ino !== afterId.ino) {
				return yield* Effect.fail(
					new HostCallError({
						code: "busy",
						message: `Thread directory identity drifted during deletion of ${request.threadId}`,
					}),
				);
			}
			yield* Effect.try({
				try: () => {
					renameSync(liveDir, trashDir);
					syncDirectorySync(dirname(liveDir));
					syncDirectorySync(layout.trashDir);
				},
				catch: privatePathFailure,
			});
		} else {
			if (afterStat !== undefined) {
				return yield* Effect.fail(
					new HostCallError({
						code: "busy",
						message: `Thread directory appeared during deletion of ${request.threadId}`,
					}),
				);
			}
			const existingTrashStat = lstatSync(trashDir, { throwIfNoEntry: false });
			if (existingTrashStat !== undefined) {
				yield* Effect.try({
					try: () => assertPrivateDirectorySync(trashDir, layout.home),
					catch: privatePathFailure,
				});
			} else {
				yield* Effect.try({
					try: () => ensurePrivateDirectorySync(trashDir, { stopAt: layout.home }),
					catch: privatePathFailure,
				});
			}
		}

		yield* store
			.write(
				(tx) => {
					tx.run(
						`UPDATE removal_journal
						 SET state = 'trashed', trash_path = ?, purge_after_ms = ?, updated_ms = ?
						 WHERE request_id = ?`,
						trashDir,
						effectivePurgeAfterMs,
						nowMs,
						request.requestId,
					);
					tx.run(
						`UPDATE threads
						 SET lifecycle = 'deleted', updated_ms = ?
						 WHERE thread_id = ?`,
						nowMs,
						request.threadId,
					);
					tx.run(
						`UPDATE deliveries
						 SET state = 'withdrawn', updated_ms = ?
						 WHERE thread_id = ? AND state IN ('received', 'pending', 'held', 'handed')`,
						nowMs,
						request.threadId,
					);
				},
				{ priority: "priority", durable: true },
			)
			.pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "unavailable",
							message: error.message,
						}),
				),
			);

		if (request.publishTombstone !== undefined) {
			yield* request.publishTombstone(request.threadId, request.expectedPlacementEpoch);
		}

		return {
			requestId: request.requestId,
			threadId: request.threadId,
			trashDir,
			placementEpoch: request.expectedPlacementEpoch,
			deletedAtMs: effectiveNowMs,
			purgeAfterMs: effectivePurgeAfterMs,
			replayed: false,
		};
	});
}

export function eraseAccount(params: {
	readonly layout?: HostLayout;
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly accountId: string;
	readonly requestId: string;
	readonly keychainBackend?: ErasureKeychainBackend;
	readonly keychainService?: string;
	readonly deleteThread: (
		threadId: string,
		placementEpoch: number,
	) => Effect.Effect<ThreadDeleteReceipt, HostCallError>;
}): Effect.Effect<AccountErasureReceipt, HostCallError> {
	return Effect.gen(function* () {
		const requestId = `erase:${params.requestId}`;
		const prior = yield* params.store
			.read((tx) =>
				tx.get<{ readonly receipt_json: string | null }>(
					"SELECT receipt_json FROM removal_journal WHERE request_id = ? AND state = 'completed'",
					requestId,
				),
			)
			.pipe(Effect.mapError(storeFailure));
		if (prior?.receipt_json) return JSON.parse(prior.receipt_json) as AccountErasureReceipt;
		const threads = yield* params.store
			.read((tx) =>
				tx.all<{
					readonly thread_id: string;
					readonly placement_epoch: number;
					readonly lifecycle: string;
				}>(
					"SELECT thread_id, placement_epoch, lifecycle FROM threads WHERE account_id = ? ORDER BY thread_id",
					params.accountId,
				),
			)
			.pipe(Effect.mapError(storeFailure));
		for (const thread of threads)
			if (thread.lifecycle !== "deleted")
				yield* params.deleteThread(thread.thread_id, thread.placement_epoch);
		const startedMs = yield* Clock.currentTimeMillis;
		yield* params.store
			.write(
				(tx) => {
					tx.run(
						"UPDATE removal_journal SET purge_after_ms = ?, updated_ms = ? WHERE kind = 'thread_delete' AND state = 'trashed' AND target_id IN (SELECT thread_id FROM threads WHERE account_id = ?)",
						startedMs,
						startedMs,
						params.accountId,
					);
				},
				{ priority: "priority", durable: true },
			)
			.pipe(Effect.mapError(storeFailure));
		const purged = yield* purgeExpiredTrash(params.store, params.layout);
		const erasedThreadIds = threads.map((thread) => thread.thread_id);
		const nowMs = yield* Clock.currentTimeMillis;
		const payload = {
			erasureId: `era_${generateDaemonUlid(nowMs)}`,
			accountId: params.accountId,
			hostId: params.identity.hostId,
			erasedAtMs: nowMs,
			erasedThreads: erasedThreadIds,
			purgedThreads: purged.map((receipt) => receipt.threadId),
		};
		const receipt: AccountErasureReceipt = {
			...payload,
			signature: base64UrlEncode(
				signHostPayload(params.identity.ed25519PrivateKeyPem, OFFLINE_ERASURE_DOMAIN, payload),
			),
		};
		yield* scrubAccountPhysicalStorage({
			...(params.layout ? { layout: params.layout } : {}),
			store: params.store,
			accountId: params.accountId,
			erasedThreadIds,
			erasureRecord: {
				erasureId: payload.erasureId,
				requestId,
				accountDigest: hexEncode(sha256(new TextEncoder().encode(params.accountId))),
				receiptJson: canonicalJson(receipt),
				startedMs,
				nowMs,
			},
			...(params.keychainBackend ? { keychainBackend: params.keychainBackend } : {}),
			...(params.keychainService ? { keychainService: params.keychainService } : {}),
		});
		return receipt;
	});
}

export function uninstallHost(params: {
	readonly layout: HostLayout;
	readonly store?: HostStoreWorkerService;
	readonly dryRun: boolean;
	readonly purge?: boolean;
	readonly confirmLiveThreads?: boolean;
}): Effect.Effect<UninstallPlan, HostCallError> {
	return Effect.gen(function* () {
		const home = resolve(params.layout.home);
		const userHome = resolve(homedir());
		// invariant(UJ-22): purge removes one Hudson home and nothing that contains the user's own home directory.
		if (
			home === "/" ||
			home === userHome ||
			userHome.startsWith(`${home}/`) ||
			![params.layout.hostDb, params.layout.identityJson, params.layout.daemonLock].some((path) =>
				existsSync(path),
			)
		) {
			return yield* Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Refusing to remove ${home}: it is not a Hudson home`,
				}),
			);
		}

		const liveThreadIds: string[] = [];
		if (params.store !== undefined) {
			const rows = yield* params.store
				.read((tx) =>
					tx.all<{ readonly thread_id: string }>(
						"SELECT thread_id FROM threads WHERE lifecycle IN ('active', 'live')",
					),
				)
				.pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "unavailable", message: error.message }),
					),
				);
			for (const row of rows) liveThreadIds.push(row.thread_id);
		} else if (existsSync(params.layout.threadsDir)) {
			for (const entry of readdirSync(params.layout.threadsDir, { withFileTypes: true })) {
				if (entry.isDirectory()) liveThreadIds.push(entry.name);
			}
		}

		const pathsToRemove = params.purge
			? [home, agentWorkRoot(params.layout)].filter(existsSync)
			: [];
		if (params.dryRun) return { dryRun: true, liveThreadIds, pathsToRemove, executed: false };

		// invariant(UJ-22): uninstall refuses to purge live threads unless explicit owner confirmation is supplied.
		if (pathsToRemove.length > 0 && liveThreadIds.length > 0 && params.confirmLiveThreads !== true)
			return yield* Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Refusing to purge ${liveThreadIds.length} thread(s) without confirmation`,
				}),
			);
		const lock = tryAcquireFileLockSync(params.layout.daemonLock, "exclusive");
		if (lock === undefined)
			return yield* Effect.fail(
				new HostCallError({
					code: "busy",
					message: "Cannot uninstall while daemon lock is held by a live daemon",
				}),
			);
		try {
			for (const target of pathsToRemove) rmSync(target, { recursive: true, force: true });
		} finally {
			lock.release();
		}
		return { dryRun: false, liveThreadIds, pathsToRemove, executed: true };
	});
}

export interface HostRemovalService {
	readonly exportThread: (
		request: ThreadExportRequest,
	) => Effect.Effect<ThreadExportReceipt, HostCallError>;
	readonly importThread: (
		request: ThreadImportRequest,
	) => Effect.Effect<ThreadImportReceipt, HostCallError>;
	readonly deleteThread: (
		request: ThreadDeleteRequest,
	) => Effect.Effect<ThreadDeleteReceipt, HostCallError>;
	readonly listTrash: () => Effect.Effect<readonly TrashEntry[], HostCallError>;
	readonly purgeExpiredTrash: () => Effect.Effect<readonly ThreadPurgeReceipt[], HostCallError>;
	readonly armTrashPurge: () => Effect.Effect<void>;
	readonly eraseAccount: (params: {
		readonly accountId: string;
		readonly requestId: string;
		readonly deleteThread: (
			threadId: string,
			placementEpoch: number,
		) => Effect.Effect<ThreadDeleteReceipt, HostCallError>;
	}) => Effect.Effect<AccountErasureReceipt, HostCallError>;
	readonly uninstall: (params: {
		readonly dryRun: boolean;
		readonly confirmLiveThreads?: boolean;
	}) => Effect.Effect<UninstallPlan, HostCallError>;
}

const TRASH_PURGE_DEADLINE = "removal:trash-purge";

export function makeHostRemovalService(
	layout: HostLayout,
	store: HostStoreWorkerService,
	context: {
		readonly identity: HostIdentityRecord;
		readonly scheduler: HostSchedulerService;
		readonly version: string;
		readonly account: () => AccountMembershipSource | undefined;
		readonly onHistoryForget?: (scope?: string) => Effect.Effect<void>;
	},
): HostRemovalService {
	const sweep = () => purgeExpiredTrash(store, layout);
	const tapForget = (scope?: string) =>
		context.onHistoryForget ? context.onHistoryForget(scope).pipe(Effect.ignore) : Effect.void;
	const armTrashPurge = (): Effect.Effect<void> =>
		listTrash(store).pipe(
			Effect.flatMap((pending) => {
				const due = pending[0]?.purgeAfterMs;
				return due === undefined
					? context.scheduler.cancelDeadline(TRASH_PURGE_DEADLINE).pipe(Effect.asVoid)
					: context.scheduler.setDeadline(
							TRASH_PURGE_DEADLINE,
							due,
							() => sweep().pipe(Effect.andThen(armTrashPurge())),
							60_000,
						);
			}),
			Effect.ignore,
		);
	return {
		exportThread: (request) => exportThread(layout, store, context.identity, request),
		importThread: (request) =>
			importThread(
				layout,
				store,
				context.identity,
				context.version,
				request,
				peerHostSigningKey(context.identity, context.account),
			),
		deleteThread: (request) =>
			deleteThreadWithRetention(layout, store, request).pipe(
				Effect.tap(() => tapForget(request.threadId)),
				Effect.tap(armTrashPurge),
			),
		listTrash: () => listTrash(store),
		purgeExpiredTrash: () => sweep().pipe(Effect.tap(armTrashPurge)),
		armTrashPurge,
		eraseAccount: (params) =>
			eraseAccount({ layout, store, identity: context.identity, ...params }).pipe(
				Effect.tap(() => tapForget(params.accountId)),
				Effect.tap(armTrashPurge),
			),
		uninstall: (params) => uninstallHost({ layout, store, ...params }),
	};
}
