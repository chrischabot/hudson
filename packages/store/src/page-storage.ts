import { closeSync, constants, lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { PrivatePathError, StoreError } from "./errors.ts";
import {
	assertNoSymlinkChainSync,
	openPrivateFileSync,
	resolveConfinedWorkspacePathSync,
} from "./fs.ts";
import { openSqliteDatabase, type SqliteConnection } from "./sqlite.ts";

export const PAGE_STORAGE_CAP_BYTES = 65_536;

const PAGE_STORAGE_DDL = `CREATE TABLE IF NOT EXISTS page_storage (
  scope_key TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  canonical_path TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  bytes INTEGER NOT NULL CHECK(bytes >= 0 AND bytes <= 65536),
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`;

const PAGE_STORAGE_THREAD_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_page_storage_thread ON page_storage(thread_id, updated_ms DESC)`;

class PageStorageQuotaError extends Schema.TaggedError<PageStorageQuotaError>()(
	"PageStorageQuotaError",
	{
		bytes: Schema.Int,
		capBytes: Schema.Int,
		message: Schema.String,
	},
) {
	readonly status = 413 as const;
}

type PageStorageError = PageStorageQuotaError | PrivatePathError | StoreError;

interface PageStorageScope {
	readonly hostId: string;
	readonly threadId: string;
	readonly sessionId?: string | undefined;
	readonly documentPath: string;
	readonly allowedRoot?: string | undefined;
}

interface PageStorageRecord {
	readonly scopeKey: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly canonicalPath: string;
	readonly state: Readonly<Record<string, string>>;
	readonly bytes: number;
	readonly updatedMs: number;
}

interface PageStorageService {
	readonly capBytes: number;
	readonly canonicalizePath: (
		documentPath: string,
		allowedRoot?: string,
	) => Effect.Effect<string, PrivatePathError>;
	readonly scopeKeyFor: (scope: PageStorageScope) => Effect.Effect<string, PrivatePathError>;
	readonly getState: (
		scope: PageStorageScope,
	) => Effect.Effect<Readonly<Record<string, string>>, PageStorageError>;
	readonly setState: (
		scope: PageStorageScope,
		entries: Readonly<Record<string, string>>,
	) => Effect.Effect<{ readonly scopeKey: string; readonly bytes: number }, PageStorageError>;
	readonly getRecord: (
		scope: PageStorageScope,
	) => Effect.Effect<PageStorageRecord | undefined, PageStorageError>;
	readonly deleteByThread: (threadId: string) => Effect.Effect<number, StoreError>;
	readonly deleteByScope: (scope: PageStorageScope) => Effect.Effect<number, PageStorageError>;
	readonly close: () => Effect.Effect<void, StoreError>;
}

function canonicalizeDocumentPathSync(documentPath: string, allowedRoot?: string): string {
	if (documentPath.length === 0 || documentPath.includes("\0")) {
		throw new PrivatePathError({
			path: documentPath,
			code: "io",
			message: "Page document path must be non-empty and free of null bytes.",
		});
	}
	if (allowedRoot !== undefined) {
		const rootReal = realpathSync(resolve(allowedRoot));
		return resolveConfinedWorkspacePathSync({
			rawPath: documentPath,
			cwd: rootReal,
			allowedRoots: [rootReal],
		}).canonicalPath;
	}
	const resolved = resolve(documentPath);
	const st = lstatSync(resolved, { throwIfNoEntry: false });
	if (!st) {
		throw new PrivatePathError({
			path: resolved,
			code: "io",
			message: `Page document does not exist: ${resolved}`,
		});
	}
	if (st.isSymbolicLink()) {
		throw new PrivatePathError({
			path: resolved,
			code: "symlink",
			message: `Page document path must not be a symbolic link: ${resolved}`,
		});
	}
	assertNoSymlinkChainSync(resolved, dirname(resolved));
	const fd = openPrivateFileSync(resolved, constants.O_RDONLY);
	try {
		return realpathSync(resolved);
	} finally {
		closeSync(fd);
	}
}

function computePageScopeKey(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly canonicalPath: string;
}): string {
	return sha256Hex(JSON.stringify([input.hostId, input.threadId, input.canonicalPath]));
}

function normalizeStateEntries(entries: Readonly<Record<string, unknown>>): Record<string, string> {
	const clean: Record<string, string> = {};
	for (const key of Object.keys(entries).sort()) {
		const raw = entries[key];
		if (typeof raw !== "string") continue;
		const safeKey = key.toWellFormed();
		const safeVal = raw.toWellFormed();
		clean[safeKey] = safeVal;
	}
	return clean;
}

function mapConnErr(err: unknown): StoreError {
	return err instanceof StoreError
		? err
		: new StoreError({
				code: "io",
				message: err instanceof Error ? err.message : String(err),
				cause: err,
			});
}

function makePageStorageFromConnection(
	conn: SqliteConnection,
): Effect.Effect<PageStorageService, StoreError> {
	return Effect.gen(function* () {
		yield* conn
			.writeImmediate((tx) => {
				tx.exec(PAGE_STORAGE_DDL);
				tx.exec(PAGE_STORAGE_THREAD_INDEX_DDL);
			})
			.pipe(Effect.mapError(mapConnErr));

		const canonicalizePath = (
			documentPath: string,
			allowedRoot?: string,
		): Effect.Effect<string, PrivatePathError> =>
			Effect.try({
				try: () => canonicalizeDocumentPathSync(documentPath, allowedRoot),
				catch: (cause) =>
					cause instanceof PrivatePathError
						? cause
						: new PrivatePathError({
								path: documentPath,
								code: "io",
								message: cause instanceof Error ? cause.message : String(cause),
								cause,
							}),
			});

		const resolveScope = (
			scope: PageStorageScope,
		): Effect.Effect<
			{ readonly canonicalPath: string; readonly scopeKey: string },
			PrivatePathError
		> =>
			canonicalizePath(scope.documentPath, scope.allowedRoot).pipe(
				Effect.map((canonicalPath) => ({
					canonicalPath,
					scopeKey: computePageScopeKey({
						hostId: scope.hostId,
						threadId: scope.threadId,
						canonicalPath,
					}),
				})),
			);

		const getRecord: PageStorageService["getRecord"] = (scope) =>
			Effect.gen(function* () {
				const { canonicalPath, scopeKey } = yield* resolveScope(scope);
				const row = yield* conn.readQueryOnly((tx) =>
					tx.get<{
						readonly host_id: string;
						readonly thread_id: string;
						readonly canonical_path: string;
						readonly state_json: string;
						readonly bytes: number;
						readonly updated_ms: number;
					}>(
						"SELECT host_id, thread_id, canonical_path, state_json, bytes, updated_ms FROM page_storage WHERE scope_key = ?",
						scopeKey,
					),
				);
				if (row === undefined) return undefined;
				const parsed = JSON.parse(row.state_json) as Record<string, string>;
				return {
					scopeKey,
					hostId: row.host_id,
					threadId: row.thread_id,
					canonicalPath: row.canonical_path ?? canonicalPath,
					state: parsed,
					bytes: row.bytes,
					updatedMs: row.updated_ms,
				};
			});

		const getState: PageStorageService["getState"] = (scope) =>
			getRecord(scope).pipe(Effect.map((record) => record?.state ?? {}));

		const setState: PageStorageService["setState"] = (scope, entries) =>
			Effect.gen(function* () {
				const { canonicalPath, scopeKey } = yield* resolveScope(scope);
				const normalized = normalizeStateEntries(entries);
				const stateJson = JSON.stringify(normalized);
				const bytes = Buffer.byteLength(stateJson, "utf8");
				if (bytes > PAGE_STORAGE_CAP_BYTES) {
					return yield* new PageStorageQuotaError({
						bytes,
						capBytes: PAGE_STORAGE_CAP_BYTES,
						message: `Page storage state (${bytes} bytes) exceeds 64 KiB cap (${PAGE_STORAGE_CAP_BYTES} bytes).`,
					});
				}
				const nowMs = yield* Clock.currentTimeMillis;
				yield* conn
					.writeImmediate((tx) => {
						tx.run(
							`INSERT INTO page_storage(scope_key, host_id, thread_id, session_id, canonical_path, state_json, bytes, updated_ms)
						 VALUES(?, ?, ?, ?, ?, ?, ?, ?)
						 ON CONFLICT(scope_key) DO UPDATE SET
						   session_id = excluded.session_id,
						   state_json = excluded.state_json,
						   bytes = excluded.bytes,
						   updated_ms = excluded.updated_ms`,
							scopeKey,
							scope.hostId,
							scope.threadId,
							scope.sessionId ?? "",
							canonicalPath,
							stateJson,
							bytes,
							nowMs,
						);
					})
					.pipe(Effect.mapError(mapConnErr));
				return { scopeKey, bytes };
			});

		const deleteByThread: PageStorageService["deleteByThread"] = (threadId) =>
			conn
				.writeImmediate(
					(tx) => tx.run("DELETE FROM page_storage WHERE thread_id = ?", threadId).changes,
				)
				.pipe(Effect.mapError(mapConnErr));

		const deleteByScope: PageStorageService["deleteByScope"] = (scope) =>
			Effect.gen(function* () {
				const { scopeKey } = yield* resolveScope(scope);
				return yield* conn
					.writeImmediate(
						(tx) => tx.run("DELETE FROM page_storage WHERE scope_key = ?", scopeKey).changes,
					)
					.pipe(Effect.mapError(mapConnErr));
			});

		return {
			capBytes: PAGE_STORAGE_CAP_BYTES,
			canonicalizePath,
			scopeKeyFor: (scope) => resolveScope(scope).pipe(Effect.map((r) => r.scopeKey)),
			getState,
			setState,
			getRecord,
			deleteByThread,
			deleteByScope,
			close: () => conn.close,
		};
	});
}

export function openPageStorage(
	databasePath: string,
): Effect.Effect<PageStorageService, StoreError | PrivatePathError, Scope.Scope> {
	return Effect.gen(function* () {
		const conn = yield* openSqliteDatabase(databasePath, "safe").pipe(
			Effect.mapError((err) =>
				err instanceof StoreError || err instanceof PrivatePathError
					? err
					: new StoreError({ code: "open_failed", message: err.message, cause: err }),
			),
		);
		return yield* makePageStorageFromConnection(conn);
	});
}
