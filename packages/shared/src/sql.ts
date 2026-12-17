import { canonicalJsonEffect } from "@hudson/protocol/canonical";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type SqlValue = string | number | bigint | null | Uint8Array<ArrayBuffer>;

export class SqlError extends Schema.TaggedError<SqlError>()("SqlError", {
	message: Schema.String,
	code: Schema.optionalKey(Schema.String),
	sql: Schema.optionalKey(Schema.String),
}) {}

const MigrationErrorCode = Schema.Literals([
	"invalid_sequence",
	"unsupported_version",
	"missing_migration",
	"invalid_window",
	"stale_evidence",
	"metadata_changed",
	"previous_mismatch",
	"unknown_release",
	"invalid_identifier",
]);

class MigrationError extends Schema.TaggedError<MigrationError>()("MigrationError", {
	code: MigrationErrorCode,
	message: Schema.String,
	family: Schema.optionalKey(Schema.String),
	version: Schema.optionalKey(Schema.Number),
}) {}

const RequestLedgerErrorCode = Schema.Literals([
	"invalid_identifier",
	"invalid_receipt",
	"reservation_failed",
	"digest_mismatch",
	"decode_failed",
	"encode_failed",
]);

class RequestLedgerError extends Schema.TaggedError<RequestLedgerError>()("RequestLedgerError", {
	code: RequestLedgerErrorCode,
	message: Schema.String,
	requestId: Schema.optionalKey(Schema.String),
}) {}

export interface SqlTransaction {
	readonly run: (sql: string, ...bindings: readonly SqlValue[]) => Effect.Effect<void, SqlError>;
	readonly get: <T extends object>(
		sql: string,
		...bindings: readonly SqlValue[]
	) => Effect.Effect<Option.Option<T>, SqlError>;
	readonly all: <T extends object>(
		sql: string,
		...bindings: readonly SqlValue[]
	) => Effect.Effect<readonly T[], SqlError>;
}

export interface SqlExecutor {
	readonly transaction: <A, E, R>(
		run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | SqlError, R>;
	readonly readTransaction?: <A, E, R>(
		run: (tx: SqlTransaction) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | SqlError, R>;
}

export class SqlExecutorPort extends Context.Service<SqlExecutorPort, SqlExecutor>()(
	"@hudson/shared/SqlExecutorPort",
) {}

export interface DurableSqlStorage {
	readonly sql: {
		readonly exec: (
			sql: string,
			...bindings: readonly (string | number | null | ArrayBuffer)[]
		) => Iterable<Record<string, unknown>>;
	};
	readonly transaction: <T>(fn: () => Promise<T>) => Promise<T>;
}

function toSqlError(cause: unknown, sql?: string): SqlError {
	if (cause instanceof SqlError) return cause;
	const message = cause instanceof Error ? cause.message : String(cause);
	return new SqlError({
		message,
		...(sql !== undefined ? { sql } : {}),
	});
}

class TransactionRollbackSignal extends Error {
	constructor() {
		super("SQLite transaction rolled back");
		this.name = "TransactionRollbackSignal";
	}
}

function bindDurableValue(value: SqlValue): string | number | null | ArrayBuffer {
	if (value instanceof Uint8Array) return Uint8Array.from(value).buffer;
	if (typeof value !== "bigint") return value;
	const integer = Number(value);
	if (!Number.isSafeInteger(integer)) {
		throw new RangeError("integer exceeds Durable Object precision");
	}
	return integer;
}

export function durableSql(storage: DurableSqlStorage): SqlExecutor {
	return {
		transaction: <A, E, R>(run: (tx: SqlTransaction) => Effect.Effect<A, E, R>) =>
			Effect.context<R>().pipe(
				Effect.flatMap((ctx) =>
					Effect.uninterruptibleMask((restore) =>
						Effect.gen(function* () {
							const controller = new AbortController();
							let rolledBackCause: Cause.Cause<E> | undefined;
							const txPromise = storage.transaction(async () => {
								let active = true;
								const execute = (sql: string, values: readonly SqlValue[]) => {
									if (!active) throw new Error("SQLite transaction has ended");
									return storage.sql.exec(sql, ...values.map(bindDurableValue));
								};
								const tx: SqlTransaction = {
									run: (sql, ...values) =>
										Effect.try({
											try: () => {
												Array.from(execute(sql, values));
											},
											catch: (cause) => toSqlError(cause, sql),
										}),
									get: <T extends object>(sql: string, ...values: readonly SqlValue[]) =>
										Effect.try({
											try: () => {
												for (const row of execute(sql, values)) {
													return Option.some(row as T);
												}
												return Option.none<T>();
											},
											catch: (cause) => toSqlError(cause, sql),
										}),
									all: <T extends object>(sql: string, ...values: readonly SqlValue[]) =>
										Effect.try({
											try: () => Array.from(execute(sql, values)) as T[],
											catch: (cause) => toSqlError(cause, sql),
										}),
								};
								try {
									const exit = await Effect.runPromiseExit(run(tx).pipe(Effect.provide(ctx)), {
										signal: controller.signal,
									});
									if (exit._tag === "Success") return exit.value;
									rolledBackCause = exit.cause;
									// invariant(01-effect-v4-core-layers-protocol-store R5): Reject inside storage.transaction on any Effect failure, defect, or interruption so SQLite rolls back instead of committing partial writes.
									throw new TransactionRollbackSignal();
								} finally {
									active = false;
								}
							});

							type TxSettled =
								| { readonly ok: true; readonly value: A }
								| { readonly ok: false; readonly error: unknown };

							const settled = yield* Effect.callback<TxSettled>((resume) => {
								txPromise.then(
									(value) => resume(Effect.succeed({ ok: true as const, value })),
									(error) => resume(Effect.succeed({ ok: false as const, error })),
								);
								return Effect.sync(() => {
									controller.abort();
								});
							}).pipe(
								restore,
								Effect.onInterrupt(() =>
									// invariant(01-effect-v4-core-layers-protocol-store R5): Await storage.transaction settlement on interruption so inner async finalizers and SQLite ROLLBACK finish before interruption returns to the caller.
									Effect.promise(() => {
										controller.abort();
										return txPromise.then(
											() => undefined,
											() => undefined,
										);
									}),
								),
							);

							if (settled.ok) return settled.value;
							if (
								settled.error instanceof TransactionRollbackSignal &&
								rolledBackCause !== undefined
							) {
								return yield* Effect.failCause(rolledBackCause);
							}
							return yield* Effect.fail(
								settled.error instanceof SqlError ? settled.error : toSqlError(settled.error),
							);
						}),
					),
				),
			),
	};
}

const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function validateMigrationIdentifier(name: string): Effect.Effect<string, MigrationError> {
	if (!SQL_IDENTIFIER_RE.test(name)) {
		return Effect.fail(
			new MigrationError({
				code: "invalid_identifier",
				message: `invalid SQL ledger identifier: ${name}`,
			}),
		);
	}
	return Effect.succeed(name);
}

function validateRequestIdentifier(name: string): Effect.Effect<string, RequestLedgerError> {
	if (!SQL_IDENTIFIER_RE.test(name)) {
		return Effect.fail(
			new RequestLedgerError({
				code: "invalid_identifier",
				message: `invalid SQL ledger identifier: ${name}`,
			}),
		);
	}
	return Effect.succeed(name);
}

export interface Migration {
	readonly version: number;
	readonly apply: (tx: SqlTransaction) => Effect.Effect<void, SqlError | MigrationError>;
}

interface MigrationLedgerConfig {
	readonly table: string;
	readonly key: string;
	readonly withoutRowid: boolean;
}

const defaultMigrationLedgerConfig: MigrationLedgerConfig = {
	table: "hudson_schema_version",
	key: "family",
	withoutRowid: false,
};

function buildMigrationStatements(
	config: MigrationLedgerConfig,
): Effect.Effect<
	{ readonly create: string; readonly select: string; readonly advance: string },
	MigrationError
> {
	return Effect.gen(function* () {
		const name = yield* validateMigrationIdentifier(config.table);
		const key = yield* validateMigrationIdentifier(config.key);
		const create = config.withoutRowid
			? `CREATE TABLE IF NOT EXISTS ${name} (${key} TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT, WITHOUT ROWID`
			: `CREATE TABLE IF NOT EXISTS ${name} (${key} TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT`;
		return {
			create,
			select: `SELECT version FROM ${name} WHERE ${key} = ?`,
			advance: `INSERT INTO ${name} (${key},version) VALUES (?,?) ON CONFLICT(${key}) DO UPDATE SET version=excluded.version`,
		};
	});
}

function readSchemaVersion(
	tx: SqlTransaction,
	selectSql: string,
	family: string,
): Effect.Effect<number, SqlError | MigrationError> {
	return Effect.gen(function* () {
		const row = yield* tx.get<{ readonly version: number }>(selectSql, family);
		const version = Option.isSome(row) ? row.value.version : 0;
		if (!Number.isSafeInteger(version) || version < 0) {
			return yield* new MigrationError({
				code: "unsupported_version",
				message: "unsupported database schema version",
				family,
			});
		}
		return version;
	});
}

function validateMigrationSequence(
	steps: readonly Migration[],
	family: string,
): Effect.Effect<void, MigrationError> {
	for (const [index, step] of steps.entries()) {
		if (step.version !== index + 1) {
			return Effect.fail(
				new MigrationError({
					code: "invalid_sequence",
					message: "migrations must start at one and be contiguous",
					family,
					version: step.version,
				}),
			);
		}
	}
	return Effect.void;
}

const SQL_TOKEN_RE =
	/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][\w$]*|[^\s]/gu;

function unquoteIdentifier(token: string | undefined): string {
	const open = token?.[0];
	if (token === undefined || open === undefined) return "";
	if (open === '"' || open === "`") return token.slice(1, -1).replaceAll(open + open, open);
	if (open === "[") return token.slice(1, -1);
	return token;
}

const forbiddenDdl = (message: string, sql: string) =>
	new SqlError({ code: "forbidden_ddl", message, sql });

// invariant(01-effect-v4-core-layers-protocol-store §MigrationLedgerLive): a service migration stays readable by the previous release, so it never drops, alters only by ADD, and gives an added NOT NULL column a default that SQLite itself evaluates to non-null.
function runAdditive<A>(
	tx: SqlTransaction,
	sql: string,
	run: Effect.Effect<A, SqlError>,
): Effect.Effect<A, SqlError> {
	return Effect.gen(function* () {
		const added: { readonly schema: string; readonly table: string; readonly column: string }[] =
			[];
		let statement: string[] = [];
		for (const token of [...(sql.match(SQL_TOKEN_RE) ?? []), ";"]) {
			if (token.startsWith("--") || token.startsWith("/*")) continue;
			if (token !== ";") {
				statement.push(token);
				continue;
			}
			const upper = statement.map((part) => part.toUpperCase());
			if (upper[0] === "DROP") {
				return yield* forbiddenDdl("service migration forbids DROP", sql);
			}
			if (upper[0] === "ALTER" && upper[1] === "TABLE") {
				const qualified = statement[3] === ".";
				let index = qualified ? 5 : 3;
				if (upper[index] !== "ADD") {
					return yield* forbiddenDdl("service migration permits only additive ALTER TABLE", sql);
				}
				if (upper[index + 1] === "COLUMN") index++;
				added.push({
					schema: qualified ? unquoteIdentifier(statement[2]) : "main",
					table: unquoteIdentifier(statement[qualified ? 4 : 2]),
					column: unquoteIdentifier(statement[index + 1]),
				});
			}
			statement = [];
		}
		const result = yield* run;
		for (const { schema, table, column } of added) {
			const info = yield* tx.get<{ readonly notnull: number; readonly dflt_value: string | null }>(
				'SELECT "notnull", dflt_value FROM pragma_table_info(?, ?) WHERE name = ? COLLATE NOCASE',
				table,
				schema,
				column,
			);
			if (Option.isNone(info) || info.value.notnull === 0) continue;
			const dflt = info.value.dflt_value;
			const evaluated =
				dflt === null
					? Option.none()
					: yield* tx.get<{ readonly ok: number }>(`SELECT (${dflt}) IS NOT NULL AS ok`);
			if (Option.isNone(evaluated) || evaluated.value.ok !== 1) {
				return yield* forbiddenDdl(
					"service migration requires a non-null DEFAULT for NOT NULL on an existing table",
					sql,
				);
			}
		}
		return result;
	});
}

export function migrate(
	exec: SqlExecutor,
	steps: readonly Migration[],
	family = "main",
	config: MigrationLedgerConfig = defaultMigrationLedgerConfig,
): Effect.Effect<number, SqlError | MigrationError> {
	return Effect.gen(function* () {
		yield* validateMigrationSequence(steps, family);
		const statements = yield* buildMigrationStatements(config);
		const readBoundedVersion = (tx: SqlTransaction) =>
			Effect.gen(function* () {
				const version = yield* readSchemaVersion(tx, statements.select, family);
				if (version > steps.length) {
					return yield* new MigrationError({
						code: "unsupported_version",
						message: "unsupported database schema version",
						family,
						version,
					});
				}
				return version;
			});

		let current = yield* exec.transaction((tx) =>
			Effect.gen(function* () {
				yield* tx.run(statements.create);
				return yield* readBoundedVersion(tx);
			}),
		);

		for (const step of steps.slice(current)) {
			current = yield* exec.transaction((tx) =>
				Effect.gen(function* () {
					const version = yield* readBoundedVersion(tx);
					if (version >= step.version) return version;
					if (version + 1 !== step.version) {
						return yield* new MigrationError({
							code: "missing_migration",
							message: "missing earlier migration",
							family,
							version: step.version,
						});
					}
					yield* step.apply(tx);
					yield* tx.run(statements.advance, family, step.version);
					return step.version;
				}),
			);
		}
		return current;
	});
}

interface ServiceSchemaRelease {
	readonly release: string;
	readonly previous: { readonly release: string; readonly schemaVersion: number } | null;
}

interface ServiceSchemaWriterRow {
	readonly writer: string;
	readonly writer_version: number;
	readonly previous_release: string | null;
	readonly minimum: number;
}

export function migrateService(
	exec: SqlExecutor,
	steps: readonly Migration[],
	family: string,
	edition: ServiceSchemaRelease,
): Effect.Effect<number, SqlError | MigrationError> {
	return Effect.gen(function* () {
		yield* validateMigrationSequence(steps, family);
		const { release, previous } = edition;
		const tip = steps.length;
		const floor = previous?.schemaVersion ?? tip;
		if (
			!family ||
			!release ||
			!Number.isSafeInteger(floor) ||
			floor < 0 ||
			floor > tip ||
			(previous !== null && (!previous.release || previous.release === release))
		) {
			return yield* new MigrationError({
				code: "invalid_window",
				message: "invalid service schema compatibility window",
				family,
			});
		}

		const statements = yield* buildMigrationStatements(defaultMigrationLedgerConfig);
		return yield* exec.transaction((tx) =>
			Effect.gen(function* () {
				yield* tx.run(statements.create);
				yield* tx.run(
					"CREATE TABLE IF NOT EXISTS hudson_service_schema_compat (family TEXT PRIMARY KEY, writer TEXT NOT NULL, writer_version INTEGER NOT NULL, previous_release TEXT, minimum INTEGER NOT NULL) STRICT",
				);
				const version = yield* readSchemaVersion(tx, statements.select, family);
				const evidenceOpt = yield* tx.get<ServiceSchemaWriterRow>(
					"SELECT writer,writer_version,previous_release,minimum FROM hudson_service_schema_compat WHERE family=?",
					family,
				);
				const evidence = Option.getOrUndefined(evidenceOpt);
				if (
					evidence !== undefined &&
					(!evidence.writer ||
						evidence.writer_version !== version ||
						!Number.isSafeInteger(evidence.minimum) ||
						evidence.minimum < 0 ||
						evidence.minimum > version ||
						evidence.previous_release === evidence.writer)
				) {
					return yield* new MigrationError({
						code: "stale_evidence",
						message: "stale service schema compatibility evidence",
						family,
						version,
					});
				}
				if (evidence?.writer === release) {
					if (
						version !== tip ||
						evidence.minimum !== floor ||
						evidence.previous_release !== (previous?.release ?? null)
					) {
						return yield* new MigrationError({
							code: "metadata_changed",
							message: "service schema release metadata changed",
							family,
							version,
						});
					}
					return version;
				}
				if (evidence?.previous_release === release) {
					if (evidence.minimum !== tip || version < tip) {
						return yield* new MigrationError({
							code: "stale_evidence",
							message: "stale previous service schema compatibility evidence",
							family,
							version,
						});
					}
					return version;
				}
				if (version > tip) {
					return yield* new MigrationError({
						code: "unsupported_version",
						message: "unsupported database schema version: no compatible previous service release",
						family,
						version,
					});
				}
				if (evidence !== undefined && evidence.writer === previous?.release && version !== floor) {
					return yield* new MigrationError({
						code: "previous_mismatch",
						message: "previous service release schema does not match its published version",
						family,
						version,
					});
				}
				if (evidence !== undefined && version === tip && evidence.writer !== previous?.release) {
					return yield* new MigrationError({
						code: "unknown_release",
						message: "unknown service schema release",
						family,
						version,
					});
				}

				const guardedTx: SqlTransaction = {
					run: (sql, ...args) => runAdditive(tx, sql, tx.run(sql, ...args)),
					get: (sql, ...args) => runAdditive(tx, sql, tx.get(sql, ...args)),
					all: (sql, ...args) => runAdditive(tx, sql, tx.all(sql, ...args)),
				};

				const finalVersion = yield* migrate({ transaction: (fn) => fn(guardedTx) }, steps, family);
				yield* tx.run(
					"INSERT INTO hudson_service_schema_compat(family,writer,writer_version,previous_release,minimum) VALUES(?,?,?,?,?) ON CONFLICT(family) DO UPDATE SET writer=excluded.writer,writer_version=excluded.writer_version,previous_release=excluded.previous_release,minimum=excluded.minimum",
					family,
					release,
					tip,
					previous?.release ?? null,
					floor,
				);
				return finalVersion;
			}),
		);
	});
}

type RequestReceipt<T> =
	| { readonly kind: "committed"; readonly value: T }
	| {
			readonly kind: "refused";
			readonly code: string;
			readonly reason: string;
			readonly detail?: unknown;
	  }
	| { readonly kind: "pending" };

interface RequestDigestMismatch {
	readonly kind: "idempotency_conflict";
	readonly requestId: string;
	readonly expectedDigest: string;
	readonly actualDigest: string;
}

type RequestOnceResult<T> = RequestReceipt<T> | RequestDigestMismatch;

type RequestLookupResult<T> = { readonly kind: "missing" } | RequestOnceResult<T>;

type RequestDecoder<T> = (stored: unknown) => Effect.Effect<T, RequestLedgerError>;

interface RequestLedgerRow {
	readonly digest: string;
	readonly state: string;
	readonly result: string | null;
	readonly refusal_code: string | null;
	readonly refusal_reason: string | null;
}

export function createRequestLedger(
	tx: SqlTransaction,
	table: string,
): Effect.Effect<void, SqlError | RequestLedgerError> {
	return Effect.gen(function* () {
		const validTable = yield* validateRequestIdentifier(table);
		yield* tx.run(
			`CREATE TABLE IF NOT EXISTS "${validTable}" (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','committed','refused')), result TEXT, refusal_code TEXT, refusal_reason TEXT) STRICT`,
		);
	});
}

function parseJsonValue(
	raw: string,
	requestId: string,
): Effect.Effect<unknown, RequestLedgerError> {
	return Effect.try({
		try: () => JSON.parse(raw) as unknown,
		catch: (cause) =>
			new RequestLedgerError({
				code: "decode_failed",
				message: cause instanceof Error ? cause.message : String(cause),
				requestId,
			}),
	});
}

export function lookupRequest<T = unknown>(
	tx: SqlTransaction,
	table: string,
	requestId: string,
	digest: string,
	decode: RequestDecoder<T> = (stored) => Effect.succeed(stored as T),
): Effect.Effect<RequestLookupResult<T>, SqlError | RequestLedgerError> {
	return Effect.gen(function* () {
		const validTable = yield* validateRequestIdentifier(table);
		const existingOpt = yield* tx.get<RequestLedgerRow>(
			`SELECT digest,state,result,refusal_code,refusal_reason FROM "${validTable}" WHERE request_id=?`,
			requestId,
		);
		if (Option.isNone(existingOpt)) return { kind: "missing" };
		const existing = existingOpt.value;
		if (existing.digest !== digest) {
			return {
				kind: "idempotency_conflict",
				requestId,
				expectedDigest: existing.digest,
				actualDigest: digest,
			};
		}
		if (existing.state === "pending") return { kind: "pending" };
		if (existing.state === "committed") {
			if (typeof existing.result !== "string") {
				return yield* new RequestLedgerError({
					code: "invalid_receipt",
					message: "invalid request ledger committed receipt",
					requestId,
				});
			}
			const parsed = yield* parseJsonValue(existing.result, requestId);
			const value = yield* decode(parsed);
			return { kind: "committed", value };
		}
		if (existing.state === "refused") {
			if (
				typeof existing.refusal_code !== "string" ||
				typeof existing.refusal_reason !== "string"
			) {
				return yield* new RequestLedgerError({
					code: "invalid_receipt",
					message: "invalid request ledger refusal receipt",
					requestId,
				});
			}
			const detail =
				typeof existing.result === "string"
					? yield* parseJsonValue(existing.result, requestId)
					: undefined;
			return {
				kind: "refused",
				code: existing.refusal_code,
				reason: existing.refusal_reason,
				...(detail !== undefined ? { detail } : {}),
			};
		}
		return yield* new RequestLedgerError({
			code: "invalid_receipt",
			message: `invalid request ledger state: ${existing.state}`,
			requestId,
		});
	});
}

function commitRequest(
	tx: SqlTransaction,
	table: string,
	requestId: string,
	digest: string,
	result: unknown,
): Effect.Effect<void, SqlError | RequestLedgerError> {
	return Effect.gen(function* () {
		const validTable = yield* validateRequestIdentifier(table);
		const json = yield* canonicalJsonEffect(result).pipe(
			Effect.mapError(
				(error) =>
					new RequestLedgerError({
						code: "encode_failed",
						message: error.message,
						requestId,
					}),
			),
		);
		const row = yield* tx.get<{ readonly request_id: string }>(
			`UPDATE "${validTable}" SET state='committed',result=?,refusal_code=NULL,refusal_reason=NULL WHERE request_id=? AND digest=? AND state='pending' RETURNING request_id`,
			json,
			requestId,
			digest,
		);
		if (Option.isNone(row)) {
			return yield* new RequestLedgerError({
				code: "reservation_failed",
				message: "request reservation is absent, changed or already settled",
				requestId,
			});
		}
	});
}

function refuseRequest(
	tx: SqlTransaction,
	table: string,
	requestId: string,
	digest: string,
	code: string,
	reason: string,
	detail?: unknown,
): Effect.Effect<void, SqlError | RequestLedgerError> {
	return Effect.gen(function* () {
		const validTable = yield* validateRequestIdentifier(table);
		const json =
			detail === undefined
				? null
				: yield* canonicalJsonEffect(detail).pipe(
						Effect.mapError(
							(error) =>
								new RequestLedgerError({
									code: "encode_failed",
									message: error.message,
									requestId,
								}),
						),
					);
		const row = yield* tx.get<{ readonly request_id: string }>(
			`UPDATE "${validTable}" SET state='refused',refusal_code=?,refusal_reason=?,result=? WHERE request_id=? AND digest=? AND state='pending' RETURNING request_id`,
			code,
			reason,
			json,
			requestId,
			digest,
		);
		if (Option.isNone(row)) {
			return yield* new RequestLedgerError({
				code: "reservation_failed",
				message: "request reservation is absent, changed or already settled",
				requestId,
			});
		}
	});
}

export function executeOnce<T, E = never, R = never>(
	exec: SqlExecutor,
	table: string,
	requestId: string,
	digest: string,
	apply: (tx: SqlTransaction) => Effect.Effect<RequestReceipt<T>, E, R>,
	decode: RequestDecoder<T> = (stored) => Effect.succeed(stored as T),
): Effect.Effect<RequestOnceResult<T>, E | SqlError | RequestLedgerError, R> {
	return Effect.gen(function* () {
		const validTable = yield* validateRequestIdentifier(table);
		return yield* exec.transaction((tx) =>
			Effect.gen(function* () {
				const existing = yield* lookupRequest(tx, validTable, requestId, digest, decode);
				if (existing.kind !== "missing") return existing;
				// invariant(01-effect-v4-core-layers-protocol-store R5): Reserve (request_id, digest) as pending inside the owning transaction before applying mutations so retries observe the exact reservation or conflict.
				yield* tx.run(
					`INSERT INTO "${validTable}"(request_id,digest,state) VALUES(?,?,'pending')`,
					requestId,
					digest,
				);
				const receipt = yield* apply(tx);
				if (receipt.kind === "committed") {
					yield* commitRequest(tx, validTable, requestId, digest, receipt.value);
				} else if (receipt.kind === "refused") {
					yield* refuseRequest(
						tx,
						validTable,
						requestId,
						digest,
						receipt.code,
						receipt.reason,
						receipt.detail,
					);
				}
				return receipt;
			}),
		);
	});
}
