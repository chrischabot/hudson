import { Database, type SQLQueryBindings } from "bun:sqlite";
import { closeSync, constants, existsSync, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RefusalSignal } from "@hudson/project/refusals";
import {
	parseSpaceSql,
	quoteSqlIdentifier,
	SPACE_REQUESTS_DDL,
	SPACE_REQUESTS_TABLE,
} from "@hudson/project/spaces";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { validateHudsonUiSpec } from "@hudson/shared/ui-spec-validation";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { generateDaemonUlid, mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import { type SpaceTemplate, spaceStarter } from "./space-templates.ts";
import { decodeSspParams } from "./ssp/settings.ts";
import type { HostStoreWorkerService } from "./store.ts";

export const SPACE_METHODS = [
	"spaces.list",
	"spaces.get",
	"spaces.create",
	"spaces.update",
	"spaces.query",
	"spaces.mutate",
	"spaces.delete",
] as const;

export type SpaceMethod = (typeof SPACE_METHODS)[number];

export interface HostSpaces {
	readonly call: (
		method: SpaceMethod,
		input: unknown,
		requestId: string,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
}

type SqlParam = string | number | null;

interface SpaceRow {
	readonly space_id: string;
	readonly slug: string;
	readonly title: string;
	readonly description: string;
	readonly kind: "ui_spec" | "html";
	readonly pinned: number;
	readonly refresh_schedule_id: string | null;
	readonly spec_json: string | null;
	readonly html: string | null;
	readonly table_count: number;
	readonly as_of: number | null;
	readonly created_ms: number;
	readonly updated_ms: number;
}

interface SpaceTable {
	readonly name: string;
	readonly columns: readonly {
		readonly name: string;
		readonly type: string;
		readonly notNull: boolean;
		readonly primaryKey: boolean;
	}[];
	readonly rowCount: number;
}

const DEFAULT_QUERY_LIMIT = 200;
const SPACE_COLUMNS =
	"space_id,slug,title,description,kind,pinned,refresh_schedule_id,spec_json,html,table_count,as_of,created_ms,updated_ms";

const summary = (row: SpaceRow) => ({
	spaceId: row.space_id,
	slug: row.slug,
	title: row.title,
	description: row.description,
	kind: row.kind,
	pinned: row.pinned !== 0,
	refreshScheduleId: row.refresh_schedule_id,
	tableCount: row.table_count,
	createdAt: row.created_ms,
	updatedAt: row.updated_ms,
	asOf: row.as_of,
});

const full = (row: SpaceRow, tables: readonly SpaceTable[]) => ({
	space: {
		...summary(row),
		tableCount: tables.length,
		spec: row.spec_json === null ? null : (JSON.parse(row.spec_json) as Record<string, unknown>),
		html: row.html,
		tables,
	},
});

const fail = (code: HostCallError["code"], message: string) => new HostCallError({ code, message });

const toCallError = (error: unknown): HostCallError => {
	if (error instanceof HostCallError) return error;
	if (error instanceof RefusalSignal)
		return fail(
			error.receipt.code === "idempotency_conflict" ? "idempotency_conflict" : "invalid",
			error.message,
		);
	return fail("invalid", error instanceof Error ? error.message : String(error));
};

const attempt = <A>(fn: () => A) => Effect.try({ try: fn, catch: toCallError });

const validSpec = (spec: Record<string, unknown>): Record<string, unknown> => {
	const checked = validateHudsonUiSpec(spec);
	if (!checked.ok)
		throw fail("invalid", `Invalid Hudson UI spec: ${checked.errors.slice(0, 3).join("; ")}`);
	return checked.spec;
};

const inspectTables = (db: Database): SpaceTable[] =>
	db
		.query<{ name: string }, [string]>(
			"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> ? ORDER BY name",
		)
		.all(SPACE_REQUESTS_TABLE)
		.map(({ name }) => {
			const quoted = quoteSqlIdentifier(name);
			const columns = db
				.query<{ name: string; type: string | null; notnull: number; pk: number }, []>(
					`PRAGMA table_info(${quoted})`,
				)
				.all();
			const count = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${quoted}`).get();
			return {
				name,
				columns: columns.map((column) => ({
					name: column.name,
					type: column.type ?? "",
					notNull: column.notnull !== 0,
					primaryKey: column.pk > 0,
				})),
				rowCount: count?.n ?? 0,
			};
		});

const wireValue = (value: unknown) =>
	value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value;

export const makeHostSpaces = (deps: {
	readonly store: HostStoreWorkerService;
	readonly home: string;
}): HostSpaces => {
	const { store } = deps;
	const root = join(deps.home, "spaces");
	const writes = Semaphore.makeUnsafe(1);
	const databasePath = (spaceId: string) => join(root, `${spaceId}.sqlite`);

	const withDatabase = <A>(
		spaceId: string,
		mode: "create" | "write" | "read",
		fn: (db: Database) => A,
	): A => {
		const path = databasePath(spaceId);
		if (mode === "create") {
			ensurePrivateDirectorySync(root, { recursive: true });
			closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600));
		} else if (!existsSync(path)) {
			throw fail("unavailable", `The database of Space ${spaceId} is missing.`);
		}
		// invariant(AD-26/Spaces): Space SQL runs only against this physically separate 0600 database, and reads run on a readonly connection with query_only so DML and DDL fail inside SQLite.
		const db = new Database(path, mode === "read" ? { readonly: true } : { readwrite: true });
		try {
			db.exec("PRAGMA trusted_schema = OFF");
			if (mode === "read") db.exec("PRAGMA query_only = ON");
			else {
				db.exec("PRAGMA synchronous = FULL");
				db.exec(SPACE_REQUESTS_DDL);
			}
			return fn(db);
		} finally {
			db.close();
		}
	};

	const removeDatabase = (spaceId: string) => {
		for (const suffix of ["", "-journal", "-wal", "-shm"])
			rmSync(`${databasePath(spaceId)}${suffix}`, { force: true });
	};

	const sweepOrphans = Effect.gen(function* () {
		if (!existsSync(root)) return;
		const known = new Set(
			(yield* store
				.read((tx) => tx.all<{ space_id: string }>("SELECT space_id FROM host_spaces"))
				.pipe(Effect.mapError(mapStoreErr))).map((row) => row.space_id),
		);
		yield* attempt(() => {
			for (const name of readdirSync(root)) {
				const spaceId = name.replace(/\.sqlite(?:-journal|-wal|-shm)?$/u, "");
				if (spaceId !== name && !known.has(spaceId)) removeDatabase(spaceId);
			}
		});
	});

	const findSpace = (slug: string) =>
		store
			.read((tx) =>
				tx.get<SpaceRow>(`SELECT ${SPACE_COLUMNS} FROM host_spaces WHERE slug = ?`, slug),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((row) =>
					row
						? Effect.succeed(row)
						: Effect.fail(fail("not_found", `Space ${slug} does not exist.`)),
				),
			);

	const digestOf = (method: SpaceMethod, params: Record<string, unknown>) =>
		hexEncode(sha256(new TextEncoder().encode(canonicalJson({ method, params }))));

	const recorded = (key: string, digest: string) =>
		store
			.read((tx) =>
				tx.get<{ digest: string; result_json: string | null }>(
					"SELECT digest, result_json FROM host_requests WHERE request_id = ?",
					key,
				),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((row) => {
					if (!row) return Effect.succeed(undefined);
					if (row.digest !== digest)
						return Effect.fail(
							fail(
								"idempotency_conflict",
								"This request ID was already used for a different Spaces call.",
							),
						);
					return Effect.succeed(JSON.parse(row.result_json ?? "{}") as Record<string, unknown>);
				}),
			);

	const record = (
		tx: Parameters<Parameters<HostStoreWorkerService["write"]>[0]>[0],
		key: string,
		digest: string,
		result: unknown,
		nowMs: number,
	) =>
		tx.run(
			"INSERT INTO host_requests(request_id, digest, state, result_json, created_ms, updated_ms) VALUES(?, ?, 'committed', ?, ?, ?)",
			key,
			digest,
			canonicalJson(result),
			nowMs,
			nowMs,
		);

	const list = (params: Record<string, unknown>) =>
		store
			.read((tx) =>
				tx.all<SpaceRow>(
					`SELECT ${SPACE_COLUMNS} FROM host_spaces WHERE pinned = 1 OR ? = 0 ORDER BY pinned DESC, updated_ms DESC, slug`,
					params.pinnedOnly === true ? 1 : 0,
				),
			)
			.pipe(
				Effect.map((rows) => ({ spaces: rows.map(summary) })),
				Effect.mapError(mapStoreErr),
			);

	const get = (params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const row = yield* findSpace(String(params.slug));
			const tables = yield* attempt(() => withDatabase(row.space_id, "read", inspectTables));
			return full(row, tables);
		});

	const query = (params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const row = yield* findSpace(String(params.slug));
			const statement = (yield* attempt(() => parseSpaceSql(String(params.sql), "query"))).join("");
			const limit = typeof params.limit === "number" ? params.limit : DEFAULT_QUERY_LIMIT;
			const bindings = (params.params ?? []) as SQLQueryBindings[];
			return yield* attempt(() =>
				withDatabase(row.space_id, "read", (db) => {
					const prepared = db.prepare<Record<string, unknown>, SQLQueryBindings[]>(statement);
					const rows: Record<string, unknown>[] = [];
					let truncated = false;
					for (const raw of prepared.iterate(...bindings)) {
						if (rows.length === limit) {
							truncated = true;
							break;
						}
						rows.push(
							Object.fromEntries(
								Object.entries(raw).map(([key, value]) => [key, wireValue(value)]),
							),
						);
					}
					const columns = [...prepared.columnNames];
					prepared.finalize();
					return { columns, rows, truncated, rowCount: rows.length };
				}),
			);
		});

	const create = (params: Record<string, unknown>, key: string, digest: string) =>
		Effect.gen(function* () {
			const slug = String(params.slug);
			const taken = yield* store
				.read((tx) => tx.get<{ n: number }>("SELECT 1 AS n FROM host_spaces WHERE slug = ?", slug))
				.pipe(Effect.mapError(mapStoreErr));
			if (taken) return yield* fail("conflict", `Space ${slug} already exists.`);
			const kind =
				(params.kind as "ui_spec" | "html" | undefined) ??
				(params.html !== undefined && params.spec === undefined ? "html" : "ui_spec");
			const description = typeof params.description === "string" ? params.description.trim() : "";
			const starter =
				typeof params.template === "string"
					? spaceStarter(params.template as SpaceTemplate, String(params.title), description)
					: undefined;
			const rawSpec = (params.spec as Record<string, unknown> | undefined) ?? starter?.spec;
			const spec = kind === "ui_spec" && rawSpec ? yield* attempt(() => validSpec(rawSpec)) : null;
			const html = kind === "html" && typeof params.html === "string" ? params.html : null;
			const statements = yield* attempt(() =>
				[
					(params.schemaSql as string | undefined) ?? starter?.schemaSql,
					params.seedSql as string | undefined,
				].flatMap((sql) => (sql?.trim() ? parseSpaceSql(sql, "mutate") : [])),
			);
			yield* sweepOrphans;
			const nowMs = yield* Clock.currentTimeMillis;
			const spaceId = `spc_${generateDaemonUlid(nowMs)}`;
			const tables = yield* attempt(() =>
				withDatabase(spaceId, "create", (db) =>
					db.transaction(() => {
						for (const statement of statements) db.run(statement);
						return inspectTables(db);
					})(),
				),
			).pipe(Effect.tapError(() => Effect.sync(() => removeDatabase(spaceId))));
			const outcome = yield* store
				.write((tx, now) => {
					if (tx.get("SELECT 1 AS n FROM host_spaces WHERE slug = ?", slug)) return undefined;
					tx.run(
						`INSERT INTO host_spaces(${SPACE_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
						spaceId,
						slug,
						String(params.title),
						description,
						kind,
						params.pinned === true ? 1 : 0,
						(params.refreshScheduleId as string | null | undefined) ?? null,
						spec === null ? null : JSON.stringify(spec),
						html,
						tables.length,
						now,
						now,
						now,
					);
					const row = tx.get<SpaceRow>(
						`SELECT ${SPACE_COLUMNS} FROM host_spaces WHERE space_id = ?`,
						spaceId,
					) as SpaceRow;
					const result = full(row, tables);
					record(tx, key, digest, result, now);
					return result;
				})
				.pipe(
					Effect.mapError(mapStoreErr),
					Effect.tapError(() => Effect.sync(() => removeDatabase(spaceId))),
				);
			if (!outcome) {
				removeDatabase(spaceId);
				return yield* fail("conflict", `Space ${slug} already exists.`);
			}
			return outcome;
		});

	const update = (params: Record<string, unknown>, key: string, digest: string) =>
		Effect.gen(function* () {
			const row = yield* findSpace(String(params.slug));
			const spec =
				params.spec === undefined || params.spec === null
					? params.spec
					: yield* attempt(() => validSpec(params.spec as Record<string, unknown>));
			const tables = yield* attempt(() => withDatabase(row.space_id, "read", inspectTables));
			const pick = <T>(name: string, current: T) =>
				params[name] === undefined ? current : (params[name] as T);
			const next: SpaceRow = {
				...row,
				title: pick("title", row.title),
				description:
					typeof params.description === "string" ? params.description.trim() : row.description,
				kind: pick("kind", row.kind),
				pinned: params.pinned === undefined ? row.pinned : params.pinned ? 1 : 0,
				refresh_schedule_id: pick("refreshScheduleId", row.refresh_schedule_id),
				spec_json: spec === undefined ? row.spec_json : spec === null ? null : JSON.stringify(spec),
				html: pick("html", row.html),
				as_of: pick("asOf", row.as_of),
				table_count: tables.length,
			};
			return yield* store
				.write((tx, now) => {
					tx.run(
						"UPDATE host_spaces SET title=?,description=?,kind=?,pinned=?,refresh_schedule_id=?,spec_json=?,html=?,as_of=?,table_count=?,updated_ms=? WHERE space_id=?",
						next.title,
						next.description,
						next.kind,
						next.pinned,
						next.refresh_schedule_id,
						next.spec_json,
						next.html,
						next.as_of,
						next.table_count,
						now,
						row.space_id,
					);
					const result = full({ ...next, updated_ms: now }, tables);
					record(tx, key, digest, result, now);
					return result;
				})
				.pipe(Effect.mapError(mapStoreErr));
		});

	const mutate = (params: Record<string, unknown>, key: string, digest: string) =>
		Effect.gen(function* () {
			const row = yield* findSpace(String(params.slug));
			const statements = yield* attempt(() => parseSpaceSql(String(params.sql), "mutate"));
			const bindings = (params.params ?? []) as SqlParam[];
			if (bindings.length > 0 && statements.length > 1)
				return yield* fail("invalid", "Bound parameters need a single SQL statement.");
			const nowMs = yield* Clock.currentTimeMillis;
			const result = yield* attempt(() =>
				withDatabase(row.space_id, "write", (db) =>
					// invariant(02 §2.2): the user SQL and its request receipt commit in one Space transaction, so a retry after a crash before the host metadata update replays instead of running twice.
					db
						.transaction(() => {
							const receipt = db
								.query<{ sql_digest: string; result_json: string }, [string]>(
									`SELECT sql_digest, result_json FROM ${SPACE_REQUESTS_TABLE} WHERE request_key = ?`,
								)
								.get(key);
							if (receipt) {
								if (receipt.sql_digest !== digest)
									throw fail(
										"idempotency_conflict",
										"This request ID was already used for different Space SQL.",
									);
								return JSON.parse(receipt.result_json) as {
									changes: number;
									tables: SpaceTable[];
									updatedAt: number;
								};
							}
							let changes = 0;
							for (const statement of statements)
								changes += db.prepare(statement).run(...(bindings as SQLQueryBindings[])).changes;
							const outcome = { changes, tables: inspectTables(db), updatedAt: nowMs };
							db.run(
								`INSERT INTO ${SPACE_REQUESTS_TABLE}(request_key, space_id, sql_digest, result_json, created_at) VALUES(?, ?, ?, ?, ?)`,
								[key, row.space_id, digest, JSON.stringify(outcome), nowMs],
							);
							return outcome;
						})
						.immediate(),
				),
			);
			yield* store
				.write((tx, now) => {
					tx.run(
						"UPDATE host_spaces SET table_count = ?, updated_ms = ?, as_of = ? WHERE space_id = ?",
						result.tables.length,
						result.updatedAt,
						result.updatedAt,
						row.space_id,
					);
					record(tx, key, digest, result, now);
				})
				.pipe(Effect.mapError(mapStoreErr));
			return result;
		});

	const remove = (params: Record<string, unknown>, key: string, digest: string) =>
		Effect.gen(function* () {
			const slug = String(params.slug);
			// invariant(02 §2.2): metadata goes first and the database file after, so a crash in between leaves an orphan file that the next delete or create sweeps, never a Space without its data.
			const result = yield* store
				.write((tx, now) => {
					const deleted = tx.run("DELETE FROM host_spaces WHERE slug = ?", slug).changes > 0;
					const outcome = { slug, deleted };
					record(tx, key, digest, outcome, now);
					return outcome;
				})
				.pipe(Effect.mapError(mapStoreErr));
			yield* sweepOrphans;
			return result;
		});

	const call: HostSpaces["call"] = (method, input, requestId) =>
		Effect.gen(function* () {
			const params = yield* decodeSspParams(method, input);
			if (method === "spaces.list") return yield* list(params);
			if (method === "spaces.get") return yield* get(params);
			if (method === "spaces.query") return yield* query(params);
			const key = `spaces/${requestId}`;
			const digest = digestOf(method, params);
			return yield* writes.withPermit(
				Effect.gen(function* () {
					const replay = yield* recorded(key, digest);
					if (replay) {
						if (method === "spaces.delete") yield* sweepOrphans;
						return replay;
					}
					if (method === "spaces.create") return yield* create(params, key, digest);
					if (method === "spaces.update") return yield* update(params, key, digest);
					if (method === "spaces.mutate") return yield* mutate(params, key, digest);
					return yield* remove(params, key, digest);
				}),
			);
		});

	return { call };
};
