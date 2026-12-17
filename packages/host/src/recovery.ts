import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { makeMoveExportService } from "@hudson/store/export";
import {
	atomicPublishSync,
	ensurePrivateDirectorySync,
	readFileIdentitySync,
	syncDirectorySync,
} from "@hudson/store/fs";
import { tryAcquireFileLockSync } from "@hudson/store/lock";
import { makeIsolatedReaderService } from "@hudson/store/reader-child";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { HostRecoveryError, HostStoreError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";
import { HOST_SQLITE_V1_DDL, type HostStoreWorkerService, openHostStoreWorker } from "./store.ts";

const SIDECAR_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

type CatalogueFailureKind = "missing" | "corrupt" | "unsafe" | "io";

interface CatalogueHealthClassification {
	readonly kind: "ok" | CatalogueFailureKind;
	readonly message: string;
}

interface RecoveredThreadMirror {
	readonly threadId: string;
	readonly accountId: string;
	readonly projectId: string | null;
	readonly placementEpoch: number;
	readonly writerEpoch: number;
	readonly revision: number;
	readonly title: string;
}

interface CatalogueRecoveryReceipt {
	readonly preservedDir: string;
	readonly preservedFiles: readonly string[];
	readonly rebuiltThreads: number;
	readonly replacementDigest: string;
	readonly noticeKey: string;
	readonly recoveredAtMs: number;
}

interface DamageMarker {
	readonly threadId: string;
	readonly exitCode: number;
	readonly reason: string;
	readonly detectedAtMs: number;
	readonly runnerInstanceId?: string;
	readonly expectedDev?: bigint | number;
	readonly expectedIno?: bigint | number;
}

interface QuarantineReceipt {
	readonly threadId: string;
	readonly quarantineDir: string;
	readonly files: readonly string[];
	readonly evidencePath: string;
	readonly heldDeliveries: number;
	readonly placementEpoch: number;
	readonly quarantinedAtMs: number;
}

interface SnapshotSource {
	readonly kind: "local" | "peer";
	readonly sourceId: string;
	readonly accountId: string;
	readonly expectedSha256: string;
	readonly parts: readonly Uint8Array[];
}

interface RestoreQuarantinedResult {
	readonly threadId: string;
	readonly restoredFrom: "local" | "peer";
	readonly sourceId: string;
	readonly sha256: string;
	readonly placementEpoch: number;
	readonly restoredAtMs: number;
}

interface SalvageInspectionResult {
	readonly threadId: string;
	readonly readOnly: true;
	readonly activationRefused: true;
	readonly tables: readonly string[];
	readonly recoveredRows: number;
	readonly sampleEntries: readonly Record<string, unknown>[];
	readonly inspectedAtMs: number;
}

function sha256FileSync(filePath: string): string {
	return hexEncode(sha256(new Uint8Array(readFileSync(filePath))));
}

function fsyncFileSync(filePath: string): void {
	const fd = openSync(filePath, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function validateThreadId(threadId: string): void {
	if (!SAFE_THREAD_ID_RE.test(threadId)) {
		throw new HostRecoveryError({
			code: "unsafe_path",
			message: `Unsafe thread identifier: ${threadId}`,
		});
	}
}

export function classifyCatalogueFailure(
	dbPath: string,
): Effect.Effect<CatalogueHealthClassification> {
	return Effect.gen(function* () {
		try {
			const stat = lstatSync(dbPath, { throwIfNoEntry: false });
			if (stat === undefined) {
				return { kind: "missing", message: `Host catalogue missing at ${dbPath}` };
			}
			if (stat.isSymbolicLink() || !stat.isFile()) {
				return { kind: "unsafe", message: `Host catalogue path ${dbPath} is not a regular file` };
			}
		} catch (error) {
			return {
				kind: "io",
				message: error instanceof Error ? error.message : String(error),
			};
		}

		const reader = makeIsolatedReaderService();
		const check = yield* reader.quickCheck({ databasePath: dbPath }).pipe(
			Effect.catch((error) =>
				Effect.succeed({
					kind: "unavailable" as const,
					code: error instanceof Error ? error.message : String(error),
				}),
			),
		);
		if (check.kind === "ok") {
			return { kind: "ok", message: "Host catalogue passed quick_check" };
		}
		if (check.kind === "damaged") {
			return { kind: "corrupt", message: `Catalogue damaged: ${check.code}` };
		}
		return { kind: "io", message: `Catalogue unavailable: ${check.code}` };
	});
}

function inspectThreadMirrorSync(
	threadDir: string,
	threadId: string,
): RecoveredThreadMirror | null {
	const dbPath = join(threadDir, "thread.sqlite");
	const mirrorPath = join(threadDir, "mirror.json");
	if (existsSync(mirrorPath)) {
		try {
			const parsed = JSON.parse(readFileSync(mirrorPath, "utf8")) as Record<string, unknown>;
			const accountId = typeof parsed.accountId === "string" ? parsed.accountId : "account-default";
			const projectId = typeof parsed.projectId === "string" ? parsed.projectId : null;
			const placementEpoch =
				typeof parsed.placementEpoch === "number" && Number.isInteger(parsed.placementEpoch)
					? Math.max(1, parsed.placementEpoch)
					: 1;
			const writerEpoch =
				typeof parsed.writerEpoch === "number" && Number.isInteger(parsed.writerEpoch)
					? Math.max(0, parsed.writerEpoch)
					: 1;
			const revision =
				typeof parsed.revision === "number" && Number.isInteger(parsed.revision)
					? Math.max(1, parsed.revision)
					: 1;
			const title = typeof parsed.title === "string" ? parsed.title : "";
			return {
				threadId,
				accountId,
				projectId,
				placementEpoch,
				writerEpoch,
				revision,
				title,
			};
		} catch {
			return null;
		}
	}
	if (!existsSync(dbPath)) return null;
	let db: Database | null = null;
	try {
		db = new Database(dbPath, { readonly: true });
		const check = db.query("PRAGMA quick_check").get() as { quick_check?: string } | null;
		if (check?.quick_check !== "ok") return null;
		const hasMeta = db
			.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'thread_meta'")
			.get() as { name?: string } | null;
		if (!hasMeta) {
			return {
				threadId,
				accountId: "account-default",
				projectId: null,
				placementEpoch: 1,
				writerEpoch: 1,
				revision: 1,
				title: "",
			};
		}
		const row = db
			.query(
				"SELECT thread_id, placement_epoch, writer_epoch, next_commit_seq FROM thread_meta LIMIT 1",
			)
			.get() as {
			thread_id?: string;
			placement_epoch?: number;
			writer_epoch?: number;
			next_commit_seq?: number;
		} | null;
		return {
			threadId: row?.thread_id ?? threadId,
			accountId: "account-default",
			projectId: null,
			placementEpoch: Math.max(1, row?.placement_epoch ?? 1),
			writerEpoch: Math.max(0, row?.writer_epoch ?? 1),
			revision: Math.max(1, row?.next_commit_seq ?? 1),
			title: "",
		};
	} catch {
		return null;
	} finally {
		db?.close();
	}
}

function liveThreadDirectorySync(threadRoot: string): string {
	if (existsSync(join(threadRoot, "thread.sqlite"))) return threadRoot;
	const epochs = readdirSync(threadRoot, { withFileTypes: true })
		.filter((d) => d.isDirectory() && /^e[1-9][0-9]*$/u.test(d.name))
		.map((d) => Number(d.name.slice(1)))
		.filter((epoch) => existsSync(join(threadRoot, `e${epoch}`, "thread.sqlite")))
		.sort((a, b) => b - a);
	return epochs[0] === undefined ? threadRoot : join(threadRoot, `e${epochs[0]}`);
}

export function recoverHostCatalogue(params: {
	readonly layout: HostLayout;
	readonly hostId: string;
	readonly leaseHeld?: boolean;
}): Effect.Effect<CatalogueRecoveryReceipt, HostRecoveryError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const backupsDir = join(params.layout.home, "backups");
		const stagingDir = join(params.layout.home, "staging");
		ensurePrivateDirectorySync(params.layout.home, { recursive: true });
		ensurePrivateDirectorySync(backupsDir, { stopAt: params.layout.home });
		ensurePrivateDirectorySync(stagingDir, { stopAt: params.layout.home });
		ensurePrivateDirectorySync(params.layout.threadsDir, { stopAt: params.layout.home });

		// invariant(UJ-20): acquire exclusive daemon.lock before touching host.sqlite so no live daemon races recovery; the booting daemon already holds it.
		const lease = params.leaseHeld
			? { release: () => {} }
			: yield* Effect.try({
					try: () => tryAcquireFileLockSync(params.layout.daemonLock, "exclusive"),
					catch: (error) =>
						new HostRecoveryError({
							code: "io",
							message: `Failed acquiring daemon.lock for recovery: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
		if (lease === undefined) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "conflict",
					message: "Host daemon.lock is currently held by a live daemon",
				}),
			);
		}
		const activeLease = lease;

		const runRecovery = Effect.gen(function* () {
			const classification = yield* classifyCatalogueFailure(params.layout.hostDb);
			if (classification.kind === "unsafe") {
				return yield* Effect.fail(
					new HostRecoveryError({
						code: "unsafe_path",
						message: classification.message,
					}),
				);
			}

			const suffix = `${nowMs}-${hexEncode(randomBytes(4))}`;
			const preservedDir = join(backupsDir, `preserved-${suffix}`);
			ensurePrivateDirectorySync(preservedDir, { stopAt: params.layout.home });
			const preservedFiles: string[] = [];
			for (const ext of SIDECAR_SUFFIXES) {
				const src = `${params.layout.hostDb}${ext}`;
				if (existsSync(src)) {
					const dst = join(preservedDir, `${basename(params.layout.hostDb)}${ext}`);
					copyFileSync(src, dst);
					chmodSync(dst, 0o600);
					fsyncFileSync(dst);
					preservedFiles.push(dst);
				}
			}
			syncDirectorySync(preservedDir);

			const stagedPath = join(stagingDir, `host-rebuild-${suffix}.sqlite`);
			const mirrors: (RecoveredThreadMirror & { readonly directory: string })[] = [];
			if (existsSync(params.layout.threadsDir)) {
				const entries = readdirSync(params.layout.threadsDir, { withFileTypes: true }).sort(
					(a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
				);
				for (const entry of entries) {
					if (!entry.isDirectory()) continue;
					if (!SAFE_THREAD_ID_RE.test(entry.name)) continue;
					const directory = liveThreadDirectorySync(join(params.layout.threadsDir, entry.name));
					const mirror = inspectThreadMirrorSync(directory, entry.name);
					if (mirror !== null) {
						mirrors.push({ ...mirror, directory });
					}
				}
			}

			const noticeKey = `recovery.catalogue.${suffix}`;
			yield* Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openSqliteDatabase(stagedPath, "service", { create: true });
					yield* conn.writeImmediate((tx) => {
						for (const ddl of HOST_SQLITE_V1_DDL) {
							tx.exec(ddl);
						}
						tx.run(
							`INSERT OR REPLACE INTO daemon_meta (key, value_json, updated_ms) VALUES (?, ?, ?)`,
							"schema_version",
							"1",
							nowMs,
						);
						tx.run(
							`INSERT OR REPLACE INTO daemon_meta (key, value_json, updated_ms) VALUES (?, ?, ?)`,
							"host_id",
							JSON.stringify(params.hostId),
							nowMs,
						);
						for (const mirror of mirrors) {
							const threadDir = mirror.directory;
							tx.run(
								`INSERT INTO threads (
									thread_id, account_id, project_id, staff_id, kind, lifecycle,
									title, title_source, role, harness, model_id, directory_path,
									placement_state, placement_epoch, writer_epoch, host_id,
									moved_to_host_id, active_conversation_id, last_entry_id,
									pinned, pin_order_key, summary_rev, published_rev,
									interactive_score, crash_count, crash_window_start_ms, retry_after_ms,
									summary_json, created_ms, updated_ms
								) VALUES (?, ?, ?, NULL, 'direct', 'active', ?, 'none', 'assistant', 'native', NULL, ?, 'here', ?, ?, ?, NULL, 1, 0, 0, NULL, ?, 0, 0, 0, NULL, NULL, '{}', ?, ?)`,
								mirror.threadId,
								mirror.accountId,
								mirror.projectId,
								mirror.title,
								threadDir,
								mirror.placementEpoch,
								mirror.writerEpoch,
								params.hostId,
								mirror.revision + 1,
								nowMs,
								nowMs,
							);
							tx.run(
								`INSERT INTO placements (
									thread_id, account_id, host_id, placement_epoch, writer_epoch,
									state, migration_id, peer_host_id, snapshot_digest, deadline_ms,
									arbiter_json, updated_ms
								) VALUES (?, ?, ?, ?, ?, 'settled', NULL, NULL, NULL, NULL, '{}', ?)`,
								mirror.threadId,
								mirror.accountId,
								params.hostId,
								mirror.placementEpoch,
								mirror.writerEpoch,
								nowMs,
							);
						}
						tx.run(
							`INSERT INTO kv (key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)`,
							noticeKey,
							canonicalJson({
								kind: "catalogue_recovered",
								previousState: classification.kind,
								preservedDir,
								rebuiltThreads: mirrors.length,
								recoveredAtMs: nowMs,
							}),
							nowMs,
						);
					});
					yield* conn.checkpoint("TRUNCATE");
				}),
			).pipe(
				Effect.mapError(
					(error) =>
						new HostRecoveryError({
							code: "io",
							message: `Failed building replacement catalogue: ${error instanceof Error ? error.message : String(error)}`,
						}),
				),
			);

			const reader = makeIsolatedReaderService();
			const check = yield* reader.quickCheck({ databasePath: stagedPath }).pipe(
				Effect.mapError(
					(error) =>
						new HostRecoveryError({
							code: "corrupt",
							message: `Replacement catalogue quick_check failed: ${error instanceof Error ? error.message : String(error)}`,
						}),
				),
			);
			if (check.kind !== "ok") {
				return yield* Effect.fail(
					new HostRecoveryError({
						code: "corrupt",
						message: `Replacement catalogue rejected by quick_check: ${check.kind}`,
					}),
				);
			}

			chmodSync(stagedPath, 0o600);
			fsyncFileSync(stagedPath);
			const replacementDigest = sha256FileSync(stagedPath);
			atomicPublishSync(
				join(stagingDir, `catalogue-install-${suffix}.json`),
				canonicalJson({
					stagedPath,
					replacementDigest,
					preservedDir,
					recoveredAtMs: nowMs,
				}),
				params.layout.home,
			);

			for (const ext of ["-wal", "-shm", "-journal"] as const) {
				const staleSidecar = `${params.layout.hostDb}${ext}`;
				if (lstatSync(staleSidecar, { throwIfNoEntry: false }) !== undefined) {
					unlinkSync(staleSidecar);
				}
				const stagedSidecar = `${stagedPath}${ext}`;
				if (lstatSync(stagedSidecar, { throwIfNoEntry: false }) !== undefined) {
					unlinkSync(stagedSidecar);
				}
			}
			renameSync(stagedPath, params.layout.hostDb);
			fsyncFileSync(params.layout.hostDb);
			syncDirectorySync(dirname(params.layout.hostDb));

			return {
				preservedDir,
				preservedFiles,
				rebuiltThreads: mirrors.length,
				replacementDigest,
				noticeKey,
				recoveredAtMs: nowMs,
			};
		});

		return yield* runRecovery.pipe(
			Effect.ensuring(
				Effect.sync(() => {
					activeLease.release();
				}),
			),
		);
	});
}

export function quarantineDamagedThread(params: {
	readonly layout: HostLayout;
	readonly store: HostStoreWorkerService;
	readonly marker: DamageMarker;
	readonly expectedPlacementEpoch: number;
	readonly directory?: string;
}): Effect.Effect<QuarantineReceipt, HostRecoveryError> {
	return Effect.gen(function* () {
		validateThreadId(params.marker.threadId);
		const nowMs = yield* Clock.currentTimeMillis;

		if (params.marker.exitCode !== 70) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "conflict",
					message: `Refusing quarantine for non-damage exit code ${params.marker.exitCode}`,
				}),
			);
		}

		const liveDir = params.directory ?? join(params.layout.threadsDir, params.marker.threadId);
		const liveDbPath = join(liveDir, "thread.sqlite");
		if (!existsSync(liveDbPath)) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "not_found",
					message: `Thread database missing for ${params.marker.threadId}`,
				}),
			);
		}

		const identity = readFileIdentitySync(liveDbPath);
		if (identity === undefined) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "not_found",
					message: `Thread database identity unavailable for ${params.marker.threadId}`,
				}),
			);
		}
		if (
			(params.marker.expectedDev !== undefined &&
				identity.dev !== BigInt(params.marker.expectedDev)) ||
			(params.marker.expectedIno !== undefined &&
				identity.ino !== BigInt(params.marker.expectedIno))
		) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "conflict",
					message: `File identity mismatch for ${params.marker.threadId}`,
				}),
			);
		}

		const lockPath = join(liveDir, "thread.lock");
		const lock = tryAcquireFileLockSync(lockPath, "exclusive");
		if (lock === undefined) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "conflict",
					message: `Thread lock held for ${params.marker.threadId}; cannot quarantine while active writer runs`,
				}),
			);
		}
		const activeLock = lock;

		const runQuarantine = Effect.gen(function* () {
			// invariant(G-11): check placement epoch and transition pending deliveries to held before moving files.
			const heldDeliveries = yield* params.store
				.write(
					(tx) => {
						const row = tx.get<{
							readonly placement_epoch: number;
							readonly placement_state: string;
						}>(
							"SELECT placement_epoch, placement_state FROM threads WHERE thread_id = ?",
							params.marker.threadId,
						);
						if (row === undefined) {
							throw new HostRecoveryError({
								code: "not_found",
								message: `Thread ${params.marker.threadId} absent from host catalogue`,
							});
						}
						if (row.placement_epoch !== params.expectedPlacementEpoch) {
							throw new HostRecoveryError({
								code: "conflict",
								message: `Expected placement epoch ${params.expectedPlacementEpoch}, found ${row.placement_epoch}`,
							});
						}
						tx.run(
							`UPDATE threads
							 SET lifecycle = 'parked', placement_state = 'quarantined', updated_ms = ?
							 WHERE thread_id = ?`,
							nowMs,
							params.marker.threadId,
						);
						const changed = tx.run(
							`UPDATE deliveries
							 SET state = 'held', hold_reason = 'quarantined', updated_ms = ?
							 WHERE thread_id = ? AND state IN ('received', 'pending', 'handed')`,
							nowMs,
							params.marker.threadId,
						);
						return changed.changes;
					},
					{ priority: "priority" },
				)
				.pipe(
					Effect.mapError((error) =>
						error.cause instanceof HostRecoveryError
							? error.cause
							: new HostRecoveryError({
									code: "io",
									message: error.message,
								}),
					),
				);

			ensurePrivateDirectorySync(params.layout.quarantineDir, { stopAt: params.layout.home });
			const quarantineDir = join(
				params.layout.quarantineDir,
				`${params.marker.threadId}-${nowMs}-${hexEncode(randomBytes(3))}`,
			);
			ensurePrivateDirectorySync(quarantineDir, { stopAt: params.layout.home });

			const movedFiles: string[] = [];
			for (const ext of SIDECAR_SUFFIXES) {
				const src = `${liveDbPath}${ext}`;
				if (existsSync(src)) {
					const dst = join(quarantineDir, `thread.sqlite${ext}`);
					renameSync(src, dst);
					chmodSync(dst, 0o400);
					fsyncFileSync(dst);
					movedFiles.push(dst);
				}
			}

			if (existsSync(liveDbPath)) {
				return yield* Effect.fail(
					new HostRecoveryError({
						code: "both_copies_present",
						message: `Both live and quarantined copies exist for ${params.marker.threadId}`,
					}),
				);
			}

			const evidencePath = join(quarantineDir, "quarantine-evidence.json");
			const evidenceBody = canonicalJson({
				threadId: params.marker.threadId,
				exitCode: params.marker.exitCode,
				reason: params.marker.reason,
				detectedAtMs: params.marker.detectedAtMs,
				quarantinedAtMs: nowMs,
				placementEpoch: params.expectedPlacementEpoch,
				identity: { dev: String(identity.dev), ino: String(identity.ino) },
				files: movedFiles.map((p) => basename(p)),
				heldDeliveries,
			});
			writeFileSync(evidencePath, evidenceBody, { mode: 0o400 });
			fsyncFileSync(evidencePath);
			syncDirectorySync(quarantineDir);
			syncDirectorySync(liveDir);

			return {
				threadId: params.marker.threadId,
				quarantineDir,
				files: movedFiles,
				evidencePath,
				heldDeliveries,
				placementEpoch: params.expectedPlacementEpoch,
				quarantinedAtMs: nowMs,
			};
		});

		return yield* runQuarantine.pipe(
			Effect.ensuring(
				Effect.sync(() => {
					activeLock.release();
				}),
			),
		);
	});
}

const RESTORE_MARKER = "restore-marker.json";
const SNAPSHOT_PART_BYTES = 65536;
const SNAPSHOTS_KEPT = 2;

interface RestoreMarker {
	readonly threadId: string;
	readonly restoredFrom: "local" | "peer";
	readonly sourceId: string;
	readonly sha256: string;
	readonly startedAtMs: number;
}

interface KeptSnapshot {
	readonly sha256: string;
	readonly bytes: number;
	readonly epoch: number;
	readonly atMs: number;
	readonly sourceBytes?: number;
	readonly sourceMtimeMs?: number;
}

const storeFailure = (error: { readonly message: string; readonly cause?: unknown }) =>
	error.cause instanceof HostRecoveryError
		? error.cause
		: new HostRecoveryError({ code: "io", message: error.message });

function finishRestore(
	store: HostStoreWorkerService,
	liveDir: string,
	marker: RestoreMarker,
): Effect.Effect<RestoreQuarantinedResult, HostRecoveryError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const placementEpoch = yield* store
			.write(
				(tx) => {
					const row = tx.get<{ readonly placement_epoch: number }>(
						"SELECT placement_epoch FROM threads WHERE thread_id = ?",
						marker.threadId,
					);
					if (row === undefined)
						throw new HostRecoveryError({
							code: "not_found",
							message: `Thread ${marker.threadId} absent from host catalogue`,
						});
					const updated = tx.run(
						`UPDATE threads
						 SET lifecycle = 'active', placement_state = 'here', crash_count = 0,
						   crash_window_start_ms = NULL, retry_after_ms = NULL, updated_ms = ?
						 WHERE thread_id = ? AND placement_state = 'quarantined'`,
						nowMs,
						marker.threadId,
					);
					if (updated.changes !== 1) {
						throw new HostRecoveryError({
							code: "conflict",
							message: `Thread ${marker.threadId} is not quarantined`,
						});
					}
					tx.run(
						"DELETE FROM suspensions WHERE scope = 'thread' AND target = ? AND reason IN ('damaged', 'crash_loop')",
						marker.threadId,
					);
					tx.run(
						`UPDATE deliveries
						 SET state = 'pending', hold_reason = NULL, updated_ms = ?
						 WHERE thread_id = ? AND state = 'held' AND hold_reason = 'quarantined'`,
						nowMs,
						marker.threadId,
					);
					return row.placement_epoch;
				},
				{ priority: "priority" },
			)
			.pipe(Effect.mapError(storeFailure));
		rmSync(join(liveDir, RESTORE_MARKER), { force: true });
		syncDirectorySync(liveDir);
		return {
			threadId: marker.threadId,
			restoredFrom: marker.restoredFrom,
			sourceId: marker.sourceId,
			sha256: marker.sha256,
			placementEpoch,
			restoredAtMs: nowMs,
		};
	});
}

export function restoreQuarantinedThread(params: {
	readonly layout: HostLayout;
	readonly store: HostStoreWorkerService;
	readonly threadId: string;
	readonly accountId: string;
	readonly sources: readonly SnapshotSource[];
	readonly directory?: string;
}): Effect.Effect<RestoreQuarantinedResult, HostRecoveryError> {
	return Effect.gen(function* () {
		validateThreadId(params.threadId);
		const nowMs = yield* Clock.currentTimeMillis;
		const stagingDir = join(params.layout.home, "staging");
		ensurePrivateDirectorySync(stagingDir, { stopAt: params.layout.home });
		const liveDir = params.directory ?? join(params.layout.threadsDir, params.threadId);
		ensurePrivateDirectorySync(liveDir, { stopAt: params.layout.home });
		const liveDbPath = join(liveDir, "thread.sqlite");

		const liveStat = lstatSync(liveDbPath, { throwIfNoEntry: false });
		if (liveStat !== undefined) {
			if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
				return yield* Effect.fail(
					new HostRecoveryError({
						code: "unsafe_path",
						message: `Live database path ${liveDbPath} is not a regular file`,
					}),
				);
			}
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "both_copies_present",
					message: `Live database still present for ${params.threadId}; both-copies-present conflict`,
				}),
			);
		}

		const ordered = [
			...params.sources.filter((s) => s.kind === "local"),
			...params.sources.filter((s) => s.kind === "peer"),
		];
		const reader = makeIsolatedReaderService();
		let sawUnauthorizedPeer = false;

		for (const source of ordered) {
			if (source.accountId !== params.accountId) {
				if (source.kind === "peer") sawUnauthorizedPeer = true;
				continue;
			}
			const totalLen = source.parts.reduce((acc, p) => acc + p.byteLength, 0);
			const assembled = new Uint8Array(totalLen);
			let offset = 0;
			for (const part of source.parts) {
				assembled.set(part, offset);
				offset += part.byteLength;
			}
			const digest = hexEncode(sha256(assembled));
			if (digest !== source.expectedSha256) {
				continue;
			}

			const stagedPath = join(
				stagingDir,
				`restore-${params.threadId}-${nowMs}-${hexEncode(randomBytes(3))}.sqlite`,
			);
			writeFileSync(stagedPath, assembled, { mode: 0o600 });
			fsyncFileSync(stagedPath);

			const check = yield* reader
				.quickCheck({ databasePath: stagedPath })
				.pipe(
					Effect.catch(() =>
						Effect.succeed({ kind: "damaged" as const, code: "quick_check_failed" }),
					),
				);
			if (check.kind !== "ok") {
				rmSync(stagedPath, { force: true });
				continue;
			}

			const marker: RestoreMarker = {
				threadId: params.threadId,
				restoredFrom: source.kind,
				sourceId: source.sourceId,
				sha256: digest,
				startedAtMs: nowMs,
			};
			atomicPublishSync(join(liveDir, RESTORE_MARKER), canonicalJson(marker), liveDir);
			for (const ext of ["-wal", "-shm", "-journal"] as const) {
				const staleSidecar = `${liveDbPath}${ext}`;
				if (lstatSync(staleSidecar, { throwIfNoEntry: false }) !== undefined) {
					unlinkSync(staleSidecar);
				}
			}
			renameSync(stagedPath, liveDbPath);
			chmodSync(liveDbPath, 0o600);
			fsyncFileSync(liveDbPath);
			syncDirectorySync(liveDir);
			return yield* finishRestore(params.store, liveDir, marker);
		}

		return yield* Effect.fail(
			new HostRecoveryError({
				code: sawUnauthorizedPeer ? "unauthorized_peer" : "peer_required",
				message: sawUnauthorizedPeer
					? `Refused unauthorized cross-account peer snapshot for ${params.threadId}`
					: `No verified authorized snapshot available to restore ${params.threadId}`,
			}),
		);
	});
}

export function inspectSalvagedThread(params: {
	readonly threadId: string;
	readonly quarantineDir: string;
	readonly requestWritableActivation?: boolean;
	readonly maxSampleRows?: number;
}): Effect.Effect<SalvageInspectionResult, HostRecoveryError> {
	return Effect.gen(function* () {
		validateThreadId(params.threadId);
		const nowMs = yield* Clock.currentTimeMillis;

		// invariant(G-11): salvaged databases are strictly read-only forensic views and may never be activated as writable.
		if (params.requestWritableActivation === true) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "salvage_read_only",
					message: `Salvaged copy of ${params.threadId} cannot be activated as writable`,
				}),
			);
		}

		const dbPath = join(params.quarantineDir, "thread.sqlite");
		if (!existsSync(dbPath)) {
			return yield* Effect.fail(
				new HostRecoveryError({
					code: "not_found",
					message: `Quarantined database missing at ${dbPath}`,
				}),
			);
		}

		const maxRows = params.maxSampleRows ?? 25;
		return yield* Effect.try({
			try: () => {
				let db: Database | null = null;
				try {
					db = new Database(dbPath, { readonly: true });
					const tableRows = db
						.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
						.all() as { name: string }[];
					const tables = tableRows.map((row) => row.name);
					let recoveredRows = 0;
					const sampleEntries: Record<string, unknown>[] = [];
					if (tables.includes("thread_entries")) {
						const countRow = db.query("SELECT COUNT(*) AS count FROM thread_entries").get() as {
							count: number;
						} | null;
						recoveredRows = countRow?.count ?? 0;
						const rows = db
							.query("SELECT * FROM thread_entries ORDER BY id ASC LIMIT ?")
							.all(maxRows) as Record<string, unknown>[];
						for (const row of rows) {
							sampleEntries.push(row);
						}
					} else if (tables.length > 0) {
						const firstTable = tables[0];
						if (firstTable !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(firstTable)) {
							const countRow = db.query(`SELECT COUNT(*) AS count FROM "${firstTable}"`).get() as {
								count: number;
							} | null;
							recoveredRows = countRow?.count ?? 0;
							const rows = db.query(`SELECT * FROM "${firstTable}" LIMIT ?`).all(maxRows) as Record<
								string,
								unknown
							>[];
							for (const row of rows) {
								sampleEntries.push(row);
							}
						}
					}

					return {
						threadId: params.threadId,
						readOnly: true as const,
						activationRefused: true as const,
						tables,
						recoveredRows,
						sampleEntries,
						inspectedAtMs: nowMs,
					};
				} finally {
					db?.close();
				}
			},
			catch: (error) =>
				new HostRecoveryError({
					code: "corrupt",
					message: `Salvage read failed for ${params.threadId}: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
	});
}

type RecoveryReceipt =
	| ({ readonly kind: "quarantined"; readonly reason: string } & QuarantineReceipt)
	| ({ readonly kind: "restored" } & RestoreQuarantinedResult);

interface SnapshotPart {
	readonly manifestSha256: string;
	readonly size: number;
	readonly offset: number;
	readonly data: string;
}

export interface HostRecoveryService {
	readonly classifyCatalogue: (dbPath: string) => Effect.Effect<CatalogueHealthClassification>;
	readonly recoverCatalogue: (
		hostId: string,
	) => Effect.Effect<CatalogueRecoveryReceipt, HostRecoveryError>;
	readonly quarantineThread: (
		threadId: string,
		reason: string,
		runnerInstanceId?: string,
	) => Effect.Effect<QuarantineReceipt, HostRecoveryError>;
	readonly restoreThread: (
		threadId: string,
	) => Effect.Effect<RestoreQuarantinedResult, HostRecoveryError>;
	readonly keepSnapshot: (threadId: string) => Effect.Effect<void, HostRecoveryError>;
	readonly keepRestedSnapshots: () => Effect.Effect<number, HostRecoveryError>;
	readonly readSnapshot: (request: {
		readonly threadId: string;
		readonly epoch: number;
		readonly manifestSha256?: string;
		readonly offset?: number;
	}) => Effect.Effect<SnapshotPart, HostRecoveryError>;
	readonly recoverOnBoot: () => Effect.Effect<
		{ readonly restored: number; readonly quarantined: number; readonly failed: number },
		HostRecoveryError
	>;
	readonly inspectSalvage: (params: {
		readonly threadId: string;
		readonly quarantineDir: string;
		readonly requestWritableActivation?: boolean;
		readonly maxSampleRows?: number;
	}) => Effect.Effect<SalvageInspectionResult, HostRecoveryError>;
}

function recoverCatalogueAtBoot(
	layout: HostLayout,
	hostId: string,
): Effect.Effect<CatalogueRecoveryReceipt | null, HostRecoveryError> {
	return Effect.gen(function* () {
		if (lstatSync(layout.hostDb, { throwIfNoEntry: false }) === undefined) {
			const established =
				existsSync(layout.threadsDir) &&
				readdirSync(layout.threadsDir, { withFileTypes: true }).some(
					(entry) => entry.isDirectory() && SAFE_THREAD_ID_RE.test(entry.name),
				);
			if (!established) return null;
		} else {
			const health = yield* classifyCatalogueFailure(layout.hostDb);
			if (health.kind === "ok") return null;
			if (health.kind === "unsafe" || health.kind === "io")
				return yield* new HostRecoveryError({
					code: health.kind === "unsafe" ? "unsafe_path" : "io",
					message: health.message,
				});
		}
		return yield* recoverHostCatalogue({ layout, hostId, leaseHeld: true });
	});
}

export function openHostStoreRecovering(
	layout: HostLayout,
	hostId: string,
): Effect.Effect<HostStoreWorkerService, HostStoreError, Scope.Scope> {
	const open = openHostStoreWorker({ databasePath: layout.hostDb });
	const recover = recoverCatalogueAtBoot(layout, hostId).pipe(
		Effect.mapError(
			(error) =>
				new HostStoreError({
					code: error.code === "corrupt" ? "corrupt" : "io",
					message: error.message,
					cause: error,
				}),
		),
	);
	return existsSync(layout.hostDb)
		? open.pipe(
				Effect.catch((error) =>
					recover.pipe(Effect.flatMap((rebuilt) => (rebuilt ? open : Effect.fail(error)))),
				),
			)
		: recover.pipe(Effect.andThen(open));
}

export function makeHostRecoveryService(
	layout: HostLayout,
	store: HostStoreWorkerService,
	announce: (receipt: RecoveryReceipt) => Effect.Effect<void> = () => Effect.void,
): HostRecoveryService {
	mkdirSync(layout.quarantineDir, { recursive: true, mode: 0o700 });
	const files = makeMoveExportService();
	const snapshotsDir = (threadId: string) => join(layout.home, "snapshots", threadId);
	const io = (error: unknown) =>
		error instanceof HostRecoveryError
			? error
			: new HostRecoveryError({
					code: "io",
					message: error instanceof Error ? error.message : String(error),
				});
	const threadRow = (threadId: string) =>
		store
			.read((tx) =>
				tx.get<{
					readonly directory_path: string;
					readonly placement_epoch: number;
					readonly placement_state: string;
					readonly account_id: string | null;
				}>(
					"SELECT directory_path, placement_epoch, placement_state, account_id FROM threads WHERE thread_id = ?",
					threadId,
				),
			)
			.pipe(Effect.mapError(storeFailure));
	const kept = (threadId: string) =>
		store
			.read(
				(tx) =>
					JSON.parse(
						tx.get<{ readonly value_json: string }>(
							"SELECT value_json FROM kv WHERE key = ?",
							`recovery_snapshot:${threadId}`,
						)?.value_json ?? "[]",
					) as readonly KeptSnapshot[],
			)
			.pipe(Effect.mapError(storeFailure));
	const receipt = (threadId: string, value: RecoveryReceipt) =>
		store
			.write((tx, nowMs) =>
				tx.run(
					`INSERT INTO kv (key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)
					 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
					`recovery_receipt:${threadId}`,
					canonicalJson(value),
					nowMs,
				),
			)
			.pipe(Effect.mapError(storeFailure), Effect.andThen(announce(value)));
	const quarantineThread: HostRecoveryService["quarantineThread"] = (
		threadId,
		reason,
		runnerInstanceId,
	) =>
		Effect.gen(function* () {
			validateThreadId(threadId);
			const thread = yield* threadRow(threadId);
			if (thread === undefined)
				return yield* new HostRecoveryError({
					code: "not_found",
					message: `Thread ${threadId} absent from host catalogue`,
				});
			const quarantined = yield* quarantineDamagedThread({
				layout,
				store,
				directory: thread.directory_path,
				expectedPlacementEpoch: thread.placement_epoch,
				marker: {
					threadId,
					exitCode: processExitCodes.storageFailure,
					reason,
					detectedAtMs: yield* Clock.currentTimeMillis,
					...(runnerInstanceId !== undefined ? { runnerInstanceId } : {}),
				},
			});
			yield* receipt(threadId, { kind: "quarantined", reason, ...quarantined });
			return quarantined;
		});
	const restoreThread: HostRecoveryService["restoreThread"] = (threadId) =>
		Effect.gen(function* () {
			validateThreadId(threadId);
			const thread = yield* threadRow(threadId);
			if (thread === undefined)
				return yield* new HostRecoveryError({
					code: "not_found",
					message: `Thread ${threadId} absent from host catalogue`,
				});
			if (thread.placement_state !== "quarantined")
				return yield* new HostRecoveryError({
					code: "conflict",
					message: `Thread ${threadId} is not quarantined`,
				});
			const accountId = thread.account_id ?? "";
			const sources: SnapshotSource[] = [];
			for (const snapshot of yield* kept(threadId)) {
				const path = join(snapshotsDir(threadId), `${snapshot.sha256}.sqlite`);
				if (snapshot.epoch !== thread.placement_epoch || !existsSync(path)) continue;
				sources.push({
					kind: "local",
					sourceId: `snapshot:${snapshot.sha256}`,
					accountId,
					expectedSha256: snapshot.sha256,
					parts: [new Uint8Array(readFileSync(path))],
				});
			}
			const restored = yield* restoreQuarantinedThread({
				layout,
				store,
				threadId,
				accountId,
				sources,
				directory: thread.directory_path,
			});
			yield* receipt(threadId, { kind: "restored", ...restored });
			return restored;
		});
	const keepSnapshot: HostRecoveryService["keepSnapshot"] = (threadId) =>
		Effect.gen(function* () {
			validateThreadId(threadId);
			const thread = yield* threadRow(threadId);
			if (thread?.placement_state !== "here") return;
			const databasePath = join(thread.directory_path, "thread.sqlite");
			if (!existsSync(databasePath)) return;
			const dir = snapshotsDir(threadId);
			ensurePrivateDirectorySync(dir, { recursive: true, stopAt: layout.home });
			const pending = join(dir, "pending.sqlite");
			rmSync(pending, { force: true });
			const source = statSync(databasePath);
			const copy = yield* files
				.createColdCopy({ databasePath, outputPath: pending })
				.pipe(Effect.mapError(io));
			const target = join(dir, `${copy.sha256}.sqlite`);
			if (existsSync(target)) rmSync(pending, { force: true });
			else renameSync(pending, target);
			chmodSync(target, 0o400);
			syncDirectorySync(dir);
			const nowMs = yield* Clock.currentTimeMillis;
			const dropped = yield* store
				.write((tx) => {
					const prior = JSON.parse(
						tx.get<{ readonly value_json: string }>(
							"SELECT value_json FROM kv WHERE key = ?",
							`recovery_snapshot:${threadId}`,
						)?.value_json ?? "[]",
					) as readonly KeptSnapshot[];
					const next = [
						{
							sha256: copy.sha256,
							bytes: copy.bytes,
							epoch: thread.placement_epoch,
							atMs: nowMs,
							sourceBytes: source.size,
							sourceMtimeMs: source.mtimeMs,
						},
						...prior.filter((s) => s.sha256 !== copy.sha256),
					].slice(0, SNAPSHOTS_KEPT);
					tx.run(
						`INSERT INTO kv (key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						`recovery_snapshot:${threadId}`,
						canonicalJson(next),
						nowMs,
					);
					return prior.filter((s) => !next.some((n) => n.sha256 === s.sha256));
				})
				.pipe(Effect.mapError(storeFailure));
			for (const old of dropped) rmSync(join(dir, `${old.sha256}.sqlite`), { force: true });
		});
	const keepRestedSnapshots: HostRecoveryService["keepRestedSnapshots"] = () =>
		Effect.gen(function* () {
			const threads = yield* store
				.read((tx) =>
					tx.all<{ readonly thread_id: string; readonly directory_path: string }>(
						"SELECT thread_id, directory_path FROM threads WHERE placement_state = 'here'",
					),
				)
				.pipe(Effect.mapError(storeFailure));
			let count = 0;
			for (const thread of threads) {
				const databasePath = join(thread.directory_path, "thread.sqlite");
				if (!existsSync(databasePath)) continue;
				const source = statSync(databasePath);
				const newest = (yield* kept(thread.thread_id))[0];
				if (newest?.sourceBytes === source.size && newest.sourceMtimeMs === source.mtimeMs)
					continue;
				const outcome = yield* Effect.exit(keepSnapshot(thread.thread_id));
				if (outcome._tag === "Success") count += 1;
			}
			return count;
		});
	const readSnapshot: HostRecoveryService["readSnapshot"] = (request) =>
		Effect.gen(function* () {
			validateThreadId(request.threadId);
			const snapshot = (yield* kept(request.threadId)).find(
				(s) =>
					s.epoch === request.epoch &&
					(request.manifestSha256 === undefined || s.sha256 === request.manifestSha256),
			);
			const path = snapshot && join(snapshotsDir(request.threadId), `${snapshot.sha256}.sqlite`);
			if (!snapshot || !path || !existsSync(path))
				return yield* new HostRecoveryError({
					code: "not_found",
					message: `No verified snapshot of ${request.threadId} at epoch ${request.epoch}`,
				});
			const offset = request.offset ?? 0;
			if (offset > snapshot.bytes)
				return yield* new HostRecoveryError({
					code: "conflict",
					message: `Offset ${offset} is past the end of the snapshot`,
				});
			const data = yield* Effect.tryPromise({
				try: () =>
					Bun.file(path)
						.slice(offset, offset + SNAPSHOT_PART_BYTES)
						.arrayBuffer(),
				catch: io,
			});
			return {
				manifestSha256: snapshot.sha256,
				size: snapshot.bytes,
				offset,
				data: Buffer.from(data).toString("base64"),
			};
		});
	const recoverOnBoot: HostRecoveryService["recoverOnBoot"] = () =>
		Effect.gen(function* () {
			let restored = 0;
			let quarantined = 0;
			let failed = 0;
			const quarantinedThreads = yield* store
				.read((tx) =>
					tx.all<{ readonly thread_id: string; readonly directory_path: string }>(
						"SELECT thread_id, directory_path FROM threads WHERE placement_state = 'quarantined'",
					),
				)
				.pipe(Effect.mapError(storeFailure));
			for (const thread of quarantinedThreads) {
				const markerPath = join(thread.directory_path, RESTORE_MARKER);
				if (!existsSync(markerPath)) continue;
				const marker = JSON.parse(readFileSync(markerPath, "utf8")) as RestoreMarker;
				const live = join(thread.directory_path, "thread.sqlite");
				if (
					marker.threadId !== thread.thread_id ||
					!existsSync(live) ||
					sha256FileSync(live) !== marker.sha256
				) {
					rmSync(markerPath, { force: true });
					syncDirectorySync(thread.directory_path);
					continue;
				}
				const result = yield* finishRestore(store, thread.directory_path, marker);
				yield* receipt(thread.thread_id, { kind: "restored", ...result });
				restored += 1;
			}
			const damaged = yield* store
				.read((tx) =>
					tx.all<{ readonly thread_id: string; readonly detail_json: string }>(
						`SELECT t.thread_id, s.detail_json FROM threads t
						 JOIN suspensions s ON s.scope = 'thread' AND s.target = t.thread_id AND s.reason = 'damaged'
						 WHERE t.placement_state = 'here'`,
					),
				)
				.pipe(Effect.mapError(storeFailure));
			for (const thread of damaged) {
				const detail = JSON.parse(thread.detail_json) as { readonly reason?: unknown };
				const outcome = yield* Effect.exit(
					quarantineThread(
						thread.thread_id,
						typeof detail.reason === "string" ? detail.reason : "damaged",
					),
				);
				if (outcome._tag === "Success") quarantined += 1;
				else failed += 1;
			}
			return { restored, quarantined, failed };
		});
	return {
		classifyCatalogue: classifyCatalogueFailure,
		recoverCatalogue: (hostId) => recoverHostCatalogue({ layout, hostId }),
		quarantineThread,
		restoreThread,
		keepSnapshot,
		keepRestedSnapshots,
		readSnapshot,
		recoverOnBoot,
		inspectSalvage: inspectSalvagedThread,
	};
}
