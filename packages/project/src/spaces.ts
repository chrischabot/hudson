import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, closeSync, constants, existsSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqlValue } from "@hudson/shared/sql";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	PROJECT_BACKUP_MODE,
	ProjectStorageError,
	spaceFileName,
} from "./storage.ts";

export const SPACE_REQUESTS_TABLE = "_hudson_space_requests";

const FORBIDDEN_KEYWORDS = new Set([
	"ATTACH",
	"DETACH",
	"PRAGMA",
	"VACUUM",
	"REINDEX",
	"LOAD_EXTENSION",
]);

const FORBIDDEN_IDENTIFIERS = new Set([
	SPACE_REQUESTS_TABLE.toUpperCase(),
	"SQLITE_MASTER",
	"SQLITE_SCHEMA",
	"SQLITE_TEMP_MASTER",
	"SQLITE_TEMP_SCHEMA",
	"LOAD_EXTENSION",
]);

const ALLOWED_MUTATE_LEAD = new Set([
	"CREATE",
	"ALTER",
	"DROP",
	"INSERT",
	"UPDATE",
	"DELETE",
	"REPLACE",
	"WITH",
]);

const FORBIDDEN_QUERY_KEYWORDS = new Set([
	"CREATE",
	"ALTER",
	"DROP",
	"INSERT",
	"UPDATE",
	"DELETE",
	"REPLACE",
]);

export const SPACE_REQUESTS_DDL = `CREATE TABLE IF NOT EXISTS ${SPACE_REQUESTS_TABLE} (
	request_key TEXT PRIMARY KEY,
	space_id TEXT NOT NULL,
	sql_digest TEXT NOT NULL,
	result_json TEXT NOT NULL,
	created_at INTEGER NOT NULL
) STRICT`;

const inMemorySpaceDbs = new WeakMap<SqliteConnection, Map<string, Database>>();

interface SqlToken {
	readonly kind: "word" | "quoted" | "symbol";
	readonly value: string;
	readonly unquotedUpper?: string;
}

function unquoteSqlToken(raw: string): string {
	if (raw.length < 2) return raw.toUpperCase();
	const first = raw[0];
	const last = raw[raw.length - 1];
	if (first === "[" && last === "]") {
		return raw.slice(1, -1).toUpperCase();
	}
	if (
		(first === '"' && last === '"') ||
		(first === "`" && last === "`") ||
		(first === "'" && last === "'")
	) {
		return raw.slice(1, -1).replaceAll(`${first}${first}`, first).toUpperCase();
	}
	return raw.toUpperCase();
}

function scanSpaceSqlStatements(sql: string): {
	readonly statements: readonly string[];
	readonly tokensPerStatement: readonly (readonly SqlToken[])[];
} {
	if (sql.includes("\0")) {
		throw new RefusalSignal("invalid_args", { detail: "Space SQL must not contain NUL bytes." });
	}
	const statements: string[] = [];
	const tokensPerStatement: SqlToken[][] = [];
	let currentTokens: SqlToken[] = [];
	let segmentStart = 0;
	let i = 0;
	const len = sql.length;

	while (i < len) {
		const ch = sql[i] ?? "";
		const next = sql[i + 1] ?? "";
		if (/\s/u.test(ch)) {
			i++;
			continue;
		}
		if (ch === "-" && next === "-") {
			i += 2;
			while (i < len && sql[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			const close = sql.indexOf("*/", i + 2);
			if (close < 0) {
				throw new RefusalSignal("invalid_args", { detail: "Unterminated SQL block comment." });
			}
			i = close + 2;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch;
			const start = i;
			i++;
			let closed = false;
			while (i < len) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					i++;
					closed = true;
					break;
				}
				i++;
			}
			if (!closed) {
				throw new RefusalSignal("invalid_args", {
					detail: "Unterminated SQL quoted literal or identifier.",
				});
			}
			const raw = sql.slice(start, i);
			currentTokens.push({ kind: "quoted", value: raw, unquotedUpper: unquoteSqlToken(raw) });
			continue;
		}
		if (ch === "[") {
			const close = sql.indexOf("]", i + 1);
			if (close < 0) {
				throw new RefusalSignal("invalid_args", {
					detail: "Unterminated SQL bracket-quoted identifier.",
				});
			}
			const raw = sql.slice(i, close + 1);
			currentTokens.push({ kind: "quoted", value: raw, unquotedUpper: unquoteSqlToken(raw) });
			i = close + 1;
			continue;
		}
		if (ch === ";") {
			const trimmed = sql.slice(segmentStart, i).trim();
			if (currentTokens.length > 0 && trimmed.length > 0) {
				statements.push(trimmed);
				tokensPerStatement.push(currentTokens);
			}
			currentTokens = [];
			i++;
			segmentStart = i;
			continue;
		}
		if (/[A-Za-z_]/u.test(ch)) {
			const start = i;
			i++;
			while (i < len && /[A-Za-z0-9_$]/u.test(sql[i] ?? "")) i++;
			currentTokens.push({ kind: "word", value: sql.slice(start, i).toUpperCase() });
			continue;
		}
		currentTokens.push({ kind: "symbol", value: ch });
		i++;
	}

	const tail = sql.slice(segmentStart).trim();
	if (currentTokens.length > 0 && tail.length > 0) {
		statements.push(tail);
		tokensPerStatement.push(currentTokens);
	}
	return { statements, tokensPerStatement };
}

export function quoteSqlIdentifier(name: string): string {
	if (!name.length || name.includes("\0")) {
		throw new RefusalSignal("invalid_args", { detail: "Invalid SQLite identifier." });
	}
	return `"${name.replaceAll('"', '""')}"`;
}

function resolveSpaceDatabasePath(homeDbPath: string, spaceId: string): string {
	if (!spaceId.trim() || spaceId.includes("\0")) {
		throw new RefusalSignal("invalid_args", { detail: "Space identifier must be non-empty." });
	}
	const db = new Database(homeDbPath, { readonly: true });
	try {
		const project = db.query<{ id: string }, []>("SELECT id FROM project_meta LIMIT 1").get();
		if (!project) throw new RefusalSignal("wrong_home");
		return join(dirname(homeDbPath), "spaces", spaceFileName(project.id, spaceId));
	} finally {
		db.close();
	}
}

function validateSpaceTokens(
	tokensPerStatement: readonly (readonly SqlToken[])[],
	mode: "mutate" | "query",
): void {
	for (const tokens of tokensPerStatement) {
		const lead = tokens[0]?.kind === "word" ? tokens[0].value : "";
		if (mode === "mutate" && !ALLOWED_MUTATE_LEAD.has(lead)) {
			throw new RefusalSignal("invalid_args", {
				detail: `Disallowed leading SQL keyword '${lead}' in keyed Space write.`,
			});
		}
		if (mode === "query" && lead !== "SELECT" && lead !== "WITH") {
			throw new RefusalSignal("invalid_args", {
				detail: `Disallowed leading SQL keyword '${lead}' in Space query.`,
			});
		}
		for (const token of tokens) {
			if (token.kind === "word" && FORBIDDEN_KEYWORDS.has(token.value)) {
				throw new RefusalSignal("invalid_args", {
					detail: `Forbidden SQL keyword '${token.value}' in Space SQL.`,
				});
			}
			if (mode === "query" && token.kind === "word" && FORBIDDEN_QUERY_KEYWORDS.has(token.value)) {
				throw new RefusalSignal("invalid_args", {
					detail: `Mutation SQL keyword '${token.value}' is forbidden in Space query mode.`,
				});
			}
			const ident =
				token.kind === "word"
					? token.value
					: token.kind === "quoted"
						? (token.unquotedUpper ?? "")
						: "";
			if (ident.length > 0 && FORBIDDEN_IDENTIFIERS.has(ident)) {
				throw new RefusalSignal("invalid_args", {
					detail: "Space SQL cannot reference internal or SQLite metadata tables.",
				});
			}
		}
	}
}

export function parseSpaceSql(sql: string, mode: "mutate" | "query"): readonly string[] {
	const res = scanSpaceSqlStatements(sql);
	if (mode === "query" && res.statements.length !== 1) {
		throw new RefusalSignal("invalid_args", {
			detail: "Space query requires exactly one SQL statement.",
		});
	}
	if (res.statements.length === 0) {
		throw new RefusalSignal("invalid_args", {
			detail: "Space write requires at least one SQL statement.",
		});
	}
	validateSpaceTokens(res.tokensPerStatement, mode);
	return res.statements;
}

const asSpaceRefusal = (err: unknown): RefusalSignal =>
	err instanceof RefusalSignal
		? err
		: new RefusalSignal("invalid_args", {
				detail: err instanceof Error ? err.message : String(err),
			});

function withIsolatedSpaceDatabase<A>(
	conn: SqliteConnection,
	spaceId: string,
	mode: "mutate" | "query",
	fn: (db: Database, dbPath: string) => A,
): A {
	if (conn.path === ":memory:") {
		let map = inMemorySpaceDbs.get(conn);
		if (!map) {
			map = new Map<string, Database>();
			inMemorySpaceDbs.set(conn, map);
		}
		let db = map.get(spaceId);
		if (!db) {
			if (mode === "query") {
				const emptyDb = new Database(":memory:");
				try {
					emptyDb.exec("PRAGMA trusted_schema = OFF");
					emptyDb.exec("PRAGMA query_only = ON");
					return fn(emptyDb, ":memory:");
				} finally {
					emptyDb.close();
				}
			}
			db = new Database(":memory:");
			db.exec("PRAGMA trusted_schema = OFF");
			db.exec(SPACE_REQUESTS_DDL);
			map.set(spaceId, db);
		}
		if (mode === "query") {
			db.exec("PRAGMA query_only = ON");
			try {
				return fn(db, ":memory:");
			} finally {
				db.exec("PRAGMA query_only = OFF");
			}
		}
		return fn(db, ":memory:");
	}

	const spaceDbPath = resolveSpaceDatabasePath(conn.path, spaceId);
	if (mode === "query") {
		if (!existsSync(spaceDbPath)) {
			const emptyDb = new Database(":memory:");
			try {
				emptyDb.exec("PRAGMA trusted_schema = OFF");
				emptyDb.exec("PRAGMA query_only = ON");
				return fn(emptyDb, spaceDbPath);
			} finally {
				emptyDb.close();
			}
		}
		// invariant(AD-26/Spaces): execute query-mode Space SQL on a readonly SQLite connection with PRAGMA query_only = ON so DML/DDL fails at the SQLite engine level.
		const roDb = new Database(spaceDbPath, { readonly: true });
		try {
			roDb.exec("PRAGMA trusted_schema = OFF");
			roDb.exec("PRAGMA query_only = ON");
			return fn(roDb, spaceDbPath);
		} finally {
			roDb.close();
		}
	}

	ensurePrivateDirectorySync(dirname(spaceDbPath), { recursive: true });
	if (!existsSync(spaceDbPath)) {
		const fd = openSync(spaceDbPath, constants.O_CREAT | constants.O_RDWR, PROJECT_BACKUP_MODE);
		closeSync(fd);
		chmodSync(spaceDbPath, PROJECT_BACKUP_MODE);
	}
	// invariant(AD-26/Spaces): Space SQL executes exclusively against a physically separate 0600 SQLite database isolated from ProjectHome tables.
	const db = new Database(spaceDbPath);
	try {
		chmodSync(spaceDbPath, PROJECT_BACKUP_MODE);
		db.exec("PRAGMA trusted_schema = OFF");
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = FULL");
		db.exec(SPACE_REQUESTS_DDL);
		return fn(db, spaceDbPath);
	} finally {
		db.close();
		if (existsSync(spaceDbPath)) {
			chmodSync(spaceDbPath, PROJECT_BACKUP_MODE);
		}
	}
}

interface KeyedSpaceWriteInput {
	readonly spaceId: string;
	readonly requestKey: string;
	readonly sql: string;
	readonly params?: readonly SqlValue[];
	readonly nowMs: number;
}

interface KeyedSpaceWriteResult {
	readonly replayed: boolean;
	readonly requestKey: string;
	readonly sqlDigest: string;
	readonly statementsExecuted: number;
	readonly totalChanges: number;
	readonly spaceDbPath: string;
}

export function executeKeyedSpaceWrite(
	conn: SqliteConnection,
	input: KeyedSpaceWriteInput,
): Effect.Effect<KeyedSpaceWriteResult, ProjectStorageError | RefusalSignal> {
	return Effect.gen(function* () {
		const frozenRefusal = yield* conn
			.readQueryOnly((tx): RefusalSignal | null => {
				try {
					assertProjectHomeWritableSync(tx);
					return null;
				} catch (err) {
					if (err instanceof RefusalSignal) return err;
					throw err;
				}
			})
			.pipe(
				Effect.mapError(
					(error) =>
						new ProjectStorageError({
							code: "savepoint_failed",
							message: error.message,
							path: conn.path,
						}),
				),
			);
		if (frozenRefusal !== null) {
			return yield* Effect.fail(frozenRefusal);
		}

		const parsed = yield* Effect.try({
			try: () => ({ statements: parseSpaceSql(input.sql, "mutate") }),
			catch: asSpaceRefusal,
		});

		yield* conn
			.writeImmediate((tx) => {
				assertProjectHomeWritableSync(tx);
				tx.run(
					"INSERT INTO spaces(id,slug,kind,name,version,created_at,updated_at) VALUES(?,?,'sqlite',?,1,?,?) ON CONFLICT(id) DO NOTHING",
					input.spaceId,
					input.spaceId,
					input.spaceId,
					input.nowMs,
					input.nowMs,
				);
			})
			.pipe(
				Effect.mapError(
					(e) =>
						new ProjectStorageError({
							code: "savepoint_failed",
							message: e.message,
							path: conn.path,
						}),
				),
			);
		const params = input.params ?? [];
		const sqlDigest = hexEncode(
			sha256(
				new TextEncoder().encode(
					canonicalJson({
						spaceId: input.spaceId,
						statements: parsed.statements,
						params: params.map((p) => (p instanceof Uint8Array ? hexEncode(p) : String(p))),
					}),
				),
			),
		);

		return yield* Effect.try({
			try: () =>
				withIsolatedSpaceDatabase(conn, input.spaceId, "mutate", (db, spaceDbPath) => {
					db.exec("BEGIN IMMEDIATE");
					try {
						const existing = db
							.query(
								`SELECT space_id, sql_digest, result_json FROM ${SPACE_REQUESTS_TABLE} WHERE request_key = ?`,
							)
							.get(input.requestKey) as
							| {
									readonly space_id: string;
									readonly sql_digest: string;
									readonly result_json: string;
							  }
							| null
							| undefined;
						if (existing) {
							if (existing.space_id !== input.spaceId || existing.sql_digest !== sqlDigest) {
								throw new RefusalSignal("idempotency_conflict", {
									detail: `Space write request key '${input.requestKey}' already ran with different SQL or space.`,
								});
							}
							db.exec("COMMIT");
							const prev = JSON.parse(existing.result_json) as {
								readonly statementsExecuted: number;
								readonly totalChanges: number;
							};
							return {
								replayed: true,
								requestKey: input.requestKey,
								sqlDigest,
								statementsExecuted: prev.statementsExecuted,
								totalChanges: prev.totalChanges,
								spaceDbPath,
							};
						}

						let totalChanges = 0;
						for (const [idx, stmt] of parsed.statements.entries()) {
							const prepared = db.prepare(stmt);
							const res =
								idx === 0 && params.length > 0
									? prepared.run(...(params as SQLQueryBindings[]))
									: prepared.run();
							totalChanges += res.changes;
						}
						const recorded = {
							statementsExecuted: parsed.statements.length,
							totalChanges,
						};
						db.prepare(
							`INSERT INTO ${SPACE_REQUESTS_TABLE}(request_key, space_id, sql_digest, result_json, created_at)
							 VALUES(?, ?, ?, ?, ?)`,
						).run(input.requestKey, input.spaceId, sqlDigest, canonicalJson(recorded), input.nowMs);
						db.exec("COMMIT");
						return {
							replayed: false,
							requestKey: input.requestKey,
							sqlDigest,
							statementsExecuted: recorded.statementsExecuted,
							totalChanges: recorded.totalChanges,
							spaceDbPath,
						};
					} catch (err) {
						try {
							db.exec("ROLLBACK");
						} catch {
							// invariant(ADR-E11): preserve original failure if rollback also fails.
						}
						throw err;
					}
				}),
			catch: (err) => {
				if (err instanceof RefusalSignal) return err;
				return new ProjectStorageError({
					code: "savepoint_failed",
					message: err instanceof Error ? err.message : String(err),
					path: conn.path,
				});
			},
		});
	});
}

export function queryIsolatedSpace(
	conn: SqliteConnection,
	input: {
		readonly spaceId: string;
		readonly sql: string;
		readonly params?: readonly SqlValue[];
	},
): Effect.Effect<readonly Record<string, unknown>[], ProjectStorageError | RefusalSignal> {
	return Effect.gen(function* () {
		const parsed = yield* Effect.try({
			try: () => ({ statements: parseSpaceSql(input.sql, "query") }),
			catch: asSpaceRefusal,
		});
		const [queryStmt] = parsed.statements;
		if (!queryStmt) {
			return yield* Effect.fail(
				new RefusalSignal("invalid_args", {
					detail: "Space query requires exactly one SQL statement.",
				}),
			);
		}
		const params = input.params ?? [];
		return yield* Effect.try({
			try: () =>
				withIsolatedSpaceDatabase(conn, input.spaceId, "query", (db) => {
					const prepared = db.prepare(queryStmt);
					const rows =
						params.length > 0 ? prepared.all(...(params as SQLQueryBindings[])) : prepared.all();
					return rows as Record<string, unknown>[];
				}),
			catch: (err) => {
				if (err instanceof RefusalSignal) return err;
				return new ProjectStorageError({
					code: "savepoint_failed",
					message: err instanceof Error ? err.message : String(err),
					path: conn.path,
				});
			},
		});
	});
}
