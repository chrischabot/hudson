import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { derivedKey } from "@hudson/protocol/crypto";
import { syncDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { HostCallError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";
import { storeFailure } from "./trash.ts";

const KEYCHAIN_SERVICE = "hudson.inference.session";
const SQLITE_SIDECARS = [
	"-wal",
	"-shm",
	"-journal",
	".deletions.sqlite",
	".deletions.head",
	".restore-lock.sqlite",
	".mirrors.sqlite",
	".restore-journal.json",
	".spaces.json",
] as const;

export interface ErasureKeychainBackend {
	readonly get: (options: {
		readonly service: string;
		readonly name: string;
	}) => Promise<string | null>;
	readonly delete: (options: {
		readonly service: string;
		readonly name: string;
	}) => Promise<boolean>;
}

const defaultKeychainBackend: ErasureKeychainBackend = {
	get: (opts) => Bun.secrets.get(opts),
	delete: (opts) => Bun.secrets.delete(opts),
};

function zeroOverwriteFileSync(filePath: string): void {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return;
	try {
		chmodSync(filePath, 0o600);
	} catch {}
	if (st.size > 0) {
		const chunk = Buffer.alloc(Math.min(st.size, 65_536));
		const fd = openSync(filePath, constants.O_WRONLY | constants.O_NOFOLLOW);
		try {
			for (let offset = 0; offset < st.size; ) {
				const written = writeSync(fd, chunk, 0, Math.min(chunk.length, st.size - offset), offset);
				if (written <= 0) break;
				offset += written;
			}
		} finally {
			closeSync(fd);
		}
	}
	unlinkSync(filePath);
}

function scrubDirectoryTreeSync(dirPath: string): void {
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st) return;
	if (st.isSymbolicLink() || !st.isDirectory()) {
		if (st.isFile()) zeroOverwriteFileSync(dirPath);
		else rmSync(dirPath, { force: true });
		return;
	}
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const full = join(dirPath, entry.name);
		if (entry.isDirectory() && !entry.isSymbolicLink()) scrubDirectoryTreeSync(full);
		else if (entry.isFile() && !entry.isSymbolicLink()) zeroOverwriteFileSync(full);
		else rmSync(full, { recursive: true, force: true });
	}
	rmSync(dirPath, { recursive: true, force: true });
}

function scrubSqliteDatabaseSync(dbPath: string, verifiedAbsent: Set<string>): void {
	const st = lstatSync(dbPath, { throwIfNoEntry: false });
	if (st && !st.isSymbolicLink() && st.isFile()) {
		chmodSync(dbPath, 0o600);
		const db = new Database(dbPath, { readwrite: true });
		try {
			db.exec("PRAGMA secure_delete = ON");
			for (const t of db
				.query<{ readonly name: string }, []>(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger'",
				)
				.all()) {
				db.exec(`DROP TRIGGER IF EXISTS "${t.name.replaceAll('"', '""')}"`);
			}
			for (const table of db
				.query<{ readonly name: string; readonly sql: string | null }, []>(
					"SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
				)
				.all()) {
				if (table.sql?.toUpperCase().includes("USING FTS5")) {
					db.exec(`DROP TABLE IF EXISTS "${table.name.replaceAll('"', '""')}"`);
				}
			}
			for (const table of db
				.query<{ readonly name: string }, []>(
					"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
				)
				.all()) {
				try {
					db.exec(`DELETE FROM "${table.name.replaceAll('"', '""')}"`);
				} catch {}
			}
			db.exec("VACUUM");
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {}
		} finally {
			db.close();
		}
		unlinkSync(dbPath);
		verifiedAbsent.add(dbPath);
	}
	for (const suffix of SQLITE_SIDECARS) {
		const sidecar = `${dbPath}${suffix}`;
		if (lstatSync(sidecar, { throwIfNoEntry: false }) !== undefined) {
			if (suffix.endsWith(".sqlite")) scrubSqliteDatabaseSync(sidecar, verifiedAbsent);
			else {
				zeroOverwriteFileSync(sidecar);
				verifiedAbsent.add(sidecar);
			}
		}
	}
	if (existsSync(dirname(dbPath))) syncDirectorySync(dirname(dbPath));
}

function readSqliteMetaAccountSync(
	dbPath: string,
	kind: "account" | "project",
): {
	readonly accountId?: string;
	readonly projectId?: string;
	readonly projectIds: readonly string[];
	readonly spaceIds: readonly string[];
} {
	const db = new Database(dbPath, { readonly: true });
	try {
		if (kind === "account") {
			const hasMeta = db
				.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='account_meta'")
				.get();
			const accountId = hasMeta
				? db
						.query<{ readonly account_id: string }, []>(
							"SELECT account_id FROM account_meta LIMIT 1",
						)
						.get()?.account_id
				: undefined;
			const hasDir = db
				.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='account_directory'")
				.get();
			const projectIds = hasDir
				? db
						.query<{ readonly project_id: string }, []>("SELECT project_id FROM account_directory")
						.all()
						.map((r) => r.project_id)
				: [];
			return { ...(accountId ? { accountId } : {}), projectIds, spaceIds: [] };
		}
		const hasMeta = db
			.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_meta'")
			.get();
		const row = hasMeta
			? db
					.query<{ readonly id: string; readonly account_id: string }, []>(
						"SELECT id, account_id FROM project_meta LIMIT 1",
					)
					.get()
			: undefined;
		const hasSpaces = db
			.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='spaces'")
			.get();
		const spaceIds = hasSpaces
			? db
					.query<{ readonly id: string }, []>("SELECT id FROM spaces")
					.all()
					.map((r) => r.id)
			: [];
		return {
			...(row ? { accountId: row.account_id, projectId: row.id } : {}),
			projectIds: row ? [row.id] : [],
			spaceIds,
		};
	} catch {
		return { projectIds: [], spaceIds: [] };
	} finally {
		db.close();
	}
}

export function scrubAccountPhysicalStorage(params: {
	readonly layout?: HostLayout;
	readonly store: HostStoreWorkerService;
	readonly accountId: string;
	readonly erasedThreadIds: readonly string[];
	readonly erasureRecord: {
		readonly erasureId: string;
		readonly requestId: string;
		readonly accountDigest: string;
		readonly receiptJson: string;
		readonly startedMs: number;
		readonly nowMs: number;
	};
	readonly keychainBackend?: ErasureKeychainBackend;
	readonly keychainService?: string;
}): Effect.Effect<void, HostCallError> {
	return Effect.gen(function* () {
		const erasedThreads = new Set(params.erasedThreadIds);
		const storeInfo = yield* params.store
			.read((tx) => ({
				threadProjects: tx
					.all<{ readonly project_id: string | null }>(
						"SELECT DISTINCT project_id FROM threads WHERE account_id = ? AND project_id IS NOT NULL",
						params.accountId,
					)
					.map((r) => r.project_id)
					.filter((p): p is string => typeof p === "string" && p.length > 0),
				remainingThreads:
					tx.get<{ readonly cnt: number }>(
						"SELECT COUNT(*) AS cnt FROM threads WHERE lifecycle <> 'deleted' AND (account_id IS NULL OR account_id <> ?)",
						params.accountId,
					)?.cnt ?? 0,
				accountKv: tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = 'host:account'",
				),
				exportRows: tx.all<{
					readonly export_id: string;
					readonly target_id: string;
					readonly archive_path: string;
				}>("SELECT export_id, target_id, archive_path FROM export_receipts"),
				kvProfiles: tx.all<{ readonly key: string; readonly value_json: string }>(
					"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
					...kvPrefixBounds("inference_profile:"),
				),
				kvBorrows: tx.all<{ readonly key: string; readonly value_json: string }>(
					"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
					...kvPrefixBounds("inference_borrow:"),
				),
			}))
			.pipe(Effect.mapError(storeFailure));

		let hostAccountMatches = false;
		if (storeInfo.accountKv) {
			try {
				hostAccountMatches =
					(JSON.parse(storeInfo.accountKv.value_json) as { readonly accountId?: unknown })
						.accountId === params.accountId;
			} catch {}
		}

		const erasedProjectIds = new Set<string>(storeInfo.threadProjects);
		const dbPathsToScrub = new Set<string>();
		const spaceNamesToScrub = new Set<string>();
		const verifiedAbsent = new Set<string>();
		const exportIdsToDelete: string[] = [];
		const exportPathsToScrub = new Set<string>();
		const keychainNames = new Set<string>();
		const sessionFilesToScrub = new Set<string>();
		const profileKeysToDelete: string[] = [];
		let survivingProjects = 0;

		if (params.layout) {
			const layout = params.layout;
			const projectsDir = join(layout.home, "projects");
			for (const acctDb of [
				join(projectsDir, "account.sqlite"),
				join(layout.home, "account", "account.sqlite"),
			]) {
				if (!existsSync(acctDb)) continue;
				const meta = readSqliteMetaAccountSync(acctDb, "account");
				if (!meta.accountId || meta.accountId === params.accountId) {
					dbPathsToScrub.add(acctDb);
					for (const pid of meta.projectIds) erasedProjectIds.add(pid);
				}
			}
			if (existsSync(projectsDir)) {
				for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
					const full = join(projectsDir, entry.name);
					const candidateDb =
						entry.isFile() && entry.name.endsWith(".sqlite") && entry.name !== "account.sqlite"
							? full
							: entry.isDirectory() &&
									!["memory-mirrors", "spaces", ".home-authority"].includes(entry.name)
								? join(full, "project.sqlite")
								: undefined;
					if (!candidateDb || !existsSync(candidateDb)) continue;
					const meta = readSqliteMetaAccountSync(candidateDb, "project");
					const stem = entry.name.endsWith(".sqlite")
						? entry.name.slice(0, -".sqlite".length)
						: entry.name;
					if (
						meta.accountId === params.accountId ||
						(meta.projectId !== undefined && erasedProjectIds.has(meta.projectId)) ||
						erasedProjectIds.has(stem)
					) {
						dbPathsToScrub.add(candidateDb);
						const pid = meta.projectId ?? stem;
						erasedProjectIds.add(pid);
						for (const sid of meta.spaceIds) {
							spaceNamesToScrub.add(
								`space_${derivedKey("hudson/project/space-db/v2", pid, sid)}.sqlite`,
							);
							spaceNamesToScrub.add(
								`space_${derivedKey("hudson/project/space-db/v1", sid)}.sqlite`,
							);
						}
					} else survivingProjects += 1;
				}
			}
			const spacesDir = join(projectsDir, "spaces");
			if (existsSync(spacesDir)) {
				for (const entry of readdirSync(spacesDir, { withFileTypes: true })) {
					if (
						entry.isFile() &&
						entry.name.endsWith(".sqlite") &&
						(survivingProjects === 0 || spaceNamesToScrub.has(entry.name))
					) {
						dbPathsToScrub.add(join(spacesDir, entry.name));
					}
				}
			}
			const authorityDir = join(projectsDir, ".home-authority");
			if (existsSync(authorityDir)) {
				const scrubbedBases = new Set([...dbPathsToScrub].map((p) => `${basename(p)}.sqlite`));
				for (const entry of readdirSync(authorityDir, { withFileTypes: true })) {
					if (survivingProjects === 0 || scrubbedBases.has(entry.name))
						dbPathsToScrub.add(join(authorityDir, entry.name));
				}
			}
			for (const row of storeInfo.exportRows) {
				if (erasedThreads.has(row.target_id) || row.target_id === params.accountId) {
					exportIdsToDelete.push(row.export_id);
					exportPathsToScrub.add(row.archive_path);
					const resolvedParent = resolve(dirname(row.archive_path));
					if (resolvedParent.startsWith(`${resolve(layout.exportsDir)}/`))
						exportPathsToScrub.add(resolvedParent);
				}
			}
			if (existsSync(layout.exportsDir)) {
				for (const entry of readdirSync(layout.exportsDir, { withFileTypes: true })) {
					const full = join(layout.exportsDir, entry.name);
					if (!entry.isDirectory()) continue;
					const receiptFile = join(full, "receipt.json");
					if (existsSync(receiptFile)) {
						try {
							const parsed = JSON.parse(readFileSync(receiptFile, "utf8")) as {
								readonly threadId?: unknown;
							};
							if (typeof parsed.threadId === "string" && erasedThreads.has(parsed.threadId))
								exportPathsToScrub.add(full);
						} catch {}
					} else if (storeInfo.remainingThreads === 0) exportPathsToScrub.add(full);
				}
			}
			const sessionsDir = join(layout.home, "inference", "sessions");
			const scrubAllSessions =
				hostAccountMatches || (survivingProjects === 0 && storeInfo.remainingThreads === 0);
			for (const row of [...storeInfo.kvProfiles, ...storeInfo.kvBorrows]) {
				try {
					const parsed = JSON.parse(row.value_json) as {
						readonly sessionRef?: unknown;
						readonly accountId?: unknown;
					};
					if (scrubAllSessions || parsed.accountId === params.accountId) {
						if (typeof parsed.sessionRef === "string" && parsed.sessionRef.length > 0)
							keychainNames.add(parsed.sessionRef);
						profileKeysToDelete.push(row.key);
					}
				} catch {}
			}
			if (existsSync(sessionsDir)) {
				for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
					if (!entry.isFile()) continue;
					const full = join(sessionsDir, entry.name);
					const stem = entry.name.replace(/\.json(?:\.corrupt-.*)?$/u, "");
					let matchesAccount = scrubAllSessions;
					if (!matchesAccount && entry.name.endsWith(".json")) {
						try {
							const raw = JSON.parse(readFileSync(full, "utf8")) as {
								readonly record?: { readonly accountSubject?: unknown };
							};
							if (raw.record?.accountSubject === params.accountId) matchesAccount = true;
						} catch {}
					}
					if (matchesAccount) {
						sessionFilesToScrub.add(full);
						if (stem) keychainNames.add(stem);
					}
				}
			}
			const mirrorScopes = new Set<string>([params.accountId, ...erasedProjectIds]);
			const mirrorRoots = [
				join(projectsDir, "memory-mirrors"),
				join(layout.home, "memory-mirrors"),
			];
			const mirrorPathsToScrub: string[] = [];
			for (const root of mirrorRoots) {
				if (!existsSync(root)) continue;
				for (const scope of mirrorScopes) {
					const scopePath = join(root, scope);
					if (existsSync(scopePath)) mirrorPathsToScrub.push(scopePath);
				}
			}
			yield* Effect.try({
				try: () => {
					for (const dbPath of dbPathsToScrub) scrubSqliteDatabaseSync(dbPath, verifiedAbsent);
					for (const p of mirrorPathsToScrub) {
						scrubDirectoryTreeSync(p);
						verifiedAbsent.add(p);
					}
					for (const p of exportPathsToScrub) {
						scrubDirectoryTreeSync(p);
						verifiedAbsent.add(p);
					}
					for (const f of sessionFilesToScrub) {
						zeroOverwriteFileSync(f);
						verifiedAbsent.add(f);
					}
					for (const root of mirrorRoots) {
						if (existsSync(root) && statSync(root).isDirectory() && readdirSync(root).length === 0)
							rmSync(root, { recursive: true, force: true });
					}
					for (const path of verifiedAbsent) {
						if (lstatSync(path, { throwIfNoEntry: false }) !== undefined)
							throw new Error(`Post-wipe verification failed: ${path} still exists`);
					}
				},
				catch: (err) =>
					new HostCallError({
						code: "unavailable",
						message: err instanceof Error ? err.message : String(err),
					}),
			});
		}

		const keychain = params.keychainBackend ?? defaultKeychainBackend;
		const service = params.keychainService ?? KEYCHAIN_SERVICE;
		for (const name of keychainNames) {
			yield* Effect.tryPromise({
				try: async () => {
					let existing: string | null = null;
					try {
						existing = await keychain.get({ service, name });
					} catch (error) {
						if (params.keychainBackend) throw error;
						return;
					}
					if (existing === null && !params.keychainBackend) return;
					await keychain.delete({ service, name });
					if ((await keychain.get({ service, name })) !== null)
						throw new Error(`Post-wipe keychain verification failed for ${service}/${name}`);
				},
				catch: (err) =>
					new HostCallError({
						code: "unavailable",
						message: err instanceof Error ? err.message : String(err),
					}),
			});
		}

		yield* params.store
			.write(
				(tx) => {
					tx.exec("PRAGMA secure_delete = ON");
					for (const expId of exportIdsToDelete) {
						tx.run("DELETE FROM export_receipts WHERE export_id = ?", expId);
						tx.run("DELETE FROM kv WHERE key = ?", `export_receipt:${expId}`);
					}
					for (const key of profileKeysToDelete) tx.run("DELETE FROM kv WHERE key = ?", key);
					if (hostAccountMatches) tx.run("DELETE FROM kv WHERE key = 'host:account'");
					tx.run(
						`INSERT INTO removal_journal (removal_id, kind, target_id, request_id, request_digest, placement_epoch, state, trash_path, purge_after_ms, receipt_json, created_ms, updated_ms)
						 VALUES (?, 'account_erase', ?, ?, ?, NULL, 'completed', NULL, NULL, ?, ?, ?)`,
						params.erasureRecord.erasureId,
						params.accountId,
						params.erasureRecord.requestId,
						params.erasureRecord.accountDigest,
						params.erasureRecord.receiptJson,
						params.erasureRecord.startedMs,
						params.erasureRecord.nowMs,
					);
					tx.run(
						"DELETE FROM deliveries WHERE thread_id IN (SELECT thread_id FROM threads WHERE account_id = ?)",
						params.accountId,
					);
					tx.run(
						"DELETE FROM kv WHERE key IN (SELECT 'runner_launch:' || thread_id FROM threads WHERE account_id = ?)",
						params.accountId,
					);
					tx.run(
						"UPDATE threads SET title = '', summary_json = '{}', updated_ms = ? WHERE account_id = ?",
						params.erasureRecord.nowMs,
						params.accountId,
					);
				},
				{ priority: "priority" },
			)
			.pipe(Effect.mapError(storeFailure));
	});
}
