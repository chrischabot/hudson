import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { forgottenSpans } from "./memory-origins.ts";
import { RefusalSignal } from "./refusals.ts";
import { PROJECT_BACKUP_MODE, ProjectStorageError, runSyncSavepointOutcome } from "./storage.ts";

export function assertContainedMirrorPath(mirrorRoot: string, relPath: string): string {
	if (!relPath || relPath.includes("\0") || relPath.startsWith("/") || relPath.startsWith("\\")) {
		throw new RefusalSignal("invalid_repo_path", {
			detail: `Mirror path '${relPath}' must be a clean relative path.`,
		});
	}
	const rootResolved = resolve(mirrorRoot);
	if (existsSync(rootResolved) && lstatSync(rootResolved).isSymbolicLink()) {
		throw new RefusalSignal("invalid_repo_path", {
			detail: `Mirror root '${mirrorRoot}' cannot be a symbolic link.`,
		});
	}
	const fullResolved = resolve(rootResolved, relPath);
	const rel = relative(rootResolved, fullResolved);
	if (rel.startsWith("..") || rel === "" || rel.includes(`..${sep}`)) {
		throw new RefusalSignal("invalid_repo_path", {
			detail: `Mirror path '${relPath}' escapes root '${mirrorRoot}'.`,
		});
	}
	const segments = rel.split(sep);
	let current = rootResolved;
	for (const segment of segments) {
		current = resolve(current, segment);
		if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
			throw new RefusalSignal("invalid_repo_path", {
				detail: `Mirror path '${relPath}' traverses or targets a symbolic link.`,
			});
		}
	}
	return fullResolved;
}

type RegisteredMirror = {
	root: string;
	path: string;
	scope: string;
	current: string | null;
	pending: string | null;
};
function withRegistry<A>(conn: SqliteConnection, use: (db: Database) => A): A {
	if (conn.path === ":memory:") throw new RefusalSignal("scope_unavailable");
	const path = `${conn.path}.mirrors.sqlite`;
	closeSync(openSync(path, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR, 0o600));
	const db = new Database(path);
	try {
		db.exec("PRAGMA synchronous=FULL");
		db.exec(
			"CREATE TABLE IF NOT EXISTS mirrors(root TEXT,path TEXT,scope TEXT,current TEXT,pending TEXT,PRIMARY KEY(root,path)) STRICT",
		);
		return use(db);
	} finally {
		db.close();
	}
}
export function syncMemoryMarkdownMirror(
	conn: SqliteConnection,
	input: {
		readonly mirrorRoot: string;
		readonly scope: string;
		readonly relPath: string;
		readonly nowMs: number;
	},
) {
	return Effect.gen(function* () {
		const outcome = yield* runSyncSavepointOutcome(conn, "mem_mirror_sync", (tx) => {
			const target = assertContainedMirrorPath(input.mirrorRoot, input.relPath);
			ensurePrivateDirectorySync(input.mirrorRoot, { recursive: true });
			const root = realpathSync(input.mirrorRoot);
			const path = relative(resolve(input.mirrorRoot), target);
			const fullPath = assertContainedMirrorPath(root, path);
			const rows = tx.all<{ subject: string; text: string }>(
				`SELECT e.subject,e.text FROM mem_entry e JOIN mem_revision_sources r ON r.entry_id=e.id AND r.revision=e.revision
 WHERE e.scope=? AND e.status='active' AND e.privacy='normal' AND (valid_until IS NULL OR valid_until>?)
 AND EXISTS(SELECT 1 FROM json_each(r.audience) WHERE value='*') AND json_array_length(r.source_spans)>0
 AND NOT EXISTS(SELECT 1 FROM mem_scope_meta m WHERE m.scope=e.scope AND m.revoked=1)
 AND NOT ${forgottenSpans("r.source_spans")}
 ORDER BY e.id`,
				input.scope,
				input.nowMs,
			);
			const content = new TextEncoder().encode(
				["# Shared memory", ...rows.map((r) => `${r.subject} — ${r.text}`), ""].join("\n"),
			);
			const digest = hexEncode(sha256(content));
			const previous = tx.get<{ version: number; generated_digest: string }>(
				"SELECT version,generated_digest FROM mem_mirror_state WHERE rel_path=? AND scope=?",
				path,
				input.scope,
			);
			return withRegistry(conn, (db) => {
				const reg = db
					.query<RegisteredMirror, [string, string]>(
						"SELECT * FROM mirrors WHERE root=? AND path=?",
					)
					.get(root, path);
				if (reg && reg.scope !== input.scope) throw new RefusalSignal("out_of_scope");
				const disk = existsSync(fullPath) ? hexEncode(sha256(readFileSync(fullPath))) : null;
				if (
					disk !== null &&
					disk !== digest &&
					(!reg || (reg.current !== disk && reg.pending !== disk))
				) {
					if (!reg)
						db.query("INSERT INTO mirrors VALUES(?,?,?,NULL,NULL)").run(root, path, input.scope);
					tx.run(
						"INSERT INTO mirror_redactions VALUES(?,?,?,?,?) ON CONFLICT(scope,mirror_root,rel_path) DO UPDATE SET disk_digest=excluded.disk_digest,updated_ms=excluded.updated_ms",
						input.scope,
						root,
						path,
						disk,
						input.nowMs,
					);
					return {
						relPath: path,
						status: "human_edit_detected" as const,
						diskDigest: disk,
						digest: reg?.current ?? digest,
						version: previous?.version ?? 0,
					};
				}
				db.query(
					"INSERT INTO mirrors(root,path,scope,pending) VALUES(?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET pending=excluded.pending",
				).run(root, path, input.scope, digest);
				if (disk !== digest) {
					ensurePrivateDirectorySync(dirname(fullPath), { recursive: true });
					assertContainedMirrorPath(root, path);
					atomicPublishSync(fullPath, content);
					chmodSync(fullPath, PROJECT_BACKUP_MODE);
				}
				tx.run(
					"DELETE FROM mirror_redactions WHERE scope=? AND mirror_root=? AND rel_path=?",
					input.scope,
					root,
					path,
				);
				const stat = statSync(fullPath);
				const version =
					previous?.generated_digest === digest ? previous.version : (previous?.version ?? 0) + 1;
				tx.run(
					"INSERT INTO mem_mirror_state(rel_path,scope,generated_digest,last_stat_mtime_ms,last_stat_size,version,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(rel_path) DO UPDATE SET scope=excluded.scope,generated_digest=excluded.generated_digest,last_stat_mtime_ms=excluded.last_stat_mtime_ms,last_stat_size=excluded.last_stat_size,version=excluded.version,updated_at=excluded.updated_at",
					path,
					input.scope,
					digest,
					Math.trunc(stat.mtimeMs),
					stat.size,
					version,
					input.nowMs,
				);
				db.query("UPDATE mirrors SET current=?,pending=NULL WHERE root=? AND path=?").run(
					digest,
					root,
					path,
				);
				return {
					relPath: path,
					status: disk === digest ? ("unchanged" as const) : ("written" as const),
					digest,
					version,
				};
			});
		});
		if (!outcome.ok)
			return yield* Effect.fail(
				new RefusalSignal(outcome.refusal.code, { detail: outcome.refusal.detail }),
			);
		return outcome.value;
	});
}
export function activateMemoryMirrors(conn: SqliteConnection, scope: string, nowMs: number) {
	return Effect.gen(function* () {
		const mirrors = yield* conn.readQueryOnly((tx) =>
			tx.all<{ path: string }>("SELECT path FROM memory_mirror_config WHERE scope=?", scope),
		);
		for (const row of mirrors)
			yield* syncMemoryMarkdownMirror(conn, {
				scope,
				nowMs,
				mirrorRoot: join(dirname(conn.path), "memory-mirrors", scope),
				relPath: row.path,
			});
	});
}
export function refreshMemoryMirrors(conn: SqliteConnection, nowMs: number) {
	const failed = (e: unknown) =>
		new ProjectStorageError({
			code: "savepoint_failed",
			message: e instanceof Error ? e.message : String(e),
			path: conn.path,
		});
	return Effect.gen(function* () {
		if (conn.path === ":memory:" || !existsSync(`${conn.path}.mirrors.sqlite`)) return;
		const registered = yield* Effect.try({
			try: () =>
				withRegistry(conn, (db) => db.query<RegisteredMirror, []>("SELECT * FROM mirrors").all()),
			catch: failed,
		});
		for (const row of registered)
			yield* syncMemoryMarkdownMirror(conn, {
				mirrorRoot: row.root,
				scope: row.scope,
				relPath: row.path,
				nowMs,
			}).pipe(Effect.mapError(failed));
	});
}
