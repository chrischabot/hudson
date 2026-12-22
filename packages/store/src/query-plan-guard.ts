import type { Database } from "bun:sqlite";
import type { SqlValue } from "@hudson/shared/sql";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "./sqlite.ts";

interface QueryPlanViolation {
	readonly sql: string;
	readonly kind: "full_scan" | "temp_btree" | "cross_join";
	readonly detail: string;
}

interface QueryPlanRecord {
	readonly sql: string;
	readonly details: readonly string[];
	readonly violations: readonly QueryPlanViolation[];
}

interface ExplainQueryPlanAudit {
	readonly plans: () => readonly QueryPlanRecord[];
	readonly violations: () => readonly QueryPlanViolation[];
	readonly assertNoBadPlans: () => void;
	readonly reset: () => void;
}

export class QueryPlanAudit extends Context.Service<QueryPlanAudit, ExplainQueryPlanAudit>()(
	"@hudson/store/QueryPlanAudit",
) {}

interface QueryPlanGuardOptions {
	readonly allowlist?: readonly RegExp[] | undefined;
	readonly failImmediately?: boolean | undefined;
}

const IGNORED_SCAN_RE =
	/\bSCAN\s+(?:CONSTANT\s+ROW|SUBQUERY|sqlite_schema|sqlite_master|sqlite_temp_master|json_each|json_tree|\d+\s+CONSTANT\s+ROWS?|[A-Za-z_][A-Za-z0-9_]*\s+VIRTUAL\s+TABLE\s+INDEX)\b/iu;
const FULL_SCAN_RE = /\bSCAN\s+([A-Za-z_][A-Za-z0-9_]*)\b/iu;
const TEMP_BTREE_RE = /\bUSE\s+TEMP\s+B-TREE\b/iu;
const CROSS_JOIN_RE = /\bCROSS\s+JOIN\b/iu;
const EXPLAINABLE_RE = /^\s*(?:WITH|SELECT|UPDATE|DELETE)\b/iu;

function normalizeSqlKey(sql: string): string {
	return sql.replace(/\s+/gu, " ").trim();
}

export function explainQueryPlan(
	db: Database,
	sql: string,
	bindings: readonly SqlValue[] = [],
): readonly string[] {
	if (!EXPLAINABLE_RE.test(sql)) return [];
	const rows = db
		.query<{ readonly detail: string }, SqlValue[]>(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...(bindings as SqlValue[]));
	return rows.map((row) => row.detail);
}

function analyzePlan(
	sql: string,
	details: readonly string[],
	allowlist: readonly RegExp[],
): readonly QueryPlanViolation[] {
	const normalized = normalizeSqlKey(sql);
	if (allowlist.some((pattern) => pattern.test(normalized))) return [];
	const found: QueryPlanViolation[] = [];
	if (CROSS_JOIN_RE.test(normalized)) {
		found.push({ sql: normalized, kind: "cross_join", detail: "SQL contains CROSS JOIN" });
	}
	for (const detail of details) {
		if (allowlist.some((pattern) => pattern.test(detail))) continue;
		if (FULL_SCAN_RE.test(detail) && !IGNORED_SCAN_RE.test(detail)) {
			found.push({ sql: normalized, kind: "full_scan", detail });
		}
		if (TEMP_BTREE_RE.test(detail)) {
			found.push({ sql: normalized, kind: "temp_btree", detail });
		}
	}
	return found;
}

export function withExplainQueryPlanGuard(
	connection: SqliteConnection,
	options: QueryPlanGuardOptions = {},
): {
	readonly connection: SqliteConnection;
	readonly audit: ExplainQueryPlanAudit;
} {
	const allowlist = options.allowlist ?? [];
	const seen = new Map<string, QueryPlanRecord>();

	const inspect = (sql: string, bindings: readonly SqlValue[]) => {
		if (!EXPLAINABLE_RE.test(sql)) return;
		const key = normalizeSqlKey(sql);
		if (seen.has(key)) return;
		const details = explainQueryPlan(connection.rawDatabase, sql, bindings);
		const violations = analyzePlan(key, details, allowlist);
		seen.set(key, { sql: key, details, violations });
		if (options.failImmediately && violations.length > 0) {
			const first = violations[0];
			throw new Error(
				`SQLite query plan violation (${first?.kind}): ${first?.detail}\nSQL: ${first?.sql}`,
			);
		}
	};

	const wrapReadTx = (tx: SqliteReadSyncTx): SqliteReadSyncTx => ({
		get: (sql, ...bindings) => {
			inspect(sql, bindings);
			return tx.get(sql, ...bindings);
		},
		all: (sql, ...bindings) => {
			inspect(sql, bindings);
			return tx.all(sql, ...bindings);
		},
	});

	const wrapWriteTx = (tx: SqliteSyncTx): SqliteSyncTx => ({
		exec: (sql) => tx.exec(sql),
		run: (sql, ...bindings) => {
			inspect(sql, bindings);
			return tx.run(sql, ...bindings);
		},
		get: (sql, ...bindings) => {
			inspect(sql, bindings);
			return tx.get(sql, ...bindings);
		},
		all: (sql, ...bindings) => {
			inspect(sql, bindings);
			return tx.all(sql, ...bindings);
		},
	});

	const guarded: SqliteConnection = {
		...connection,
		readQueryOnly: (fn) => connection.readQueryOnly((tx) => fn(wrapReadTx(tx))),
		writeImmediate: (fn, writeOptions) =>
			connection.writeImmediate((tx) => fn(wrapWriteTx(tx)), writeOptions),
		withDurableCommit: (fn, writeOptions) =>
			connection.withDurableCommit((tx) => fn(wrapWriteTx(tx)), writeOptions),
	};

	const audit: ExplainQueryPlanAudit = {
		plans: () => [...seen.values()],
		violations: () => [...seen.values()].flatMap((record) => record.violations),
		assertNoBadPlans: () => {
			const bad = [...seen.values()].flatMap((record) => record.violations);
			if (bad.length > 0) {
				const summary = bad.map((v) => `[${v.kind}] ${v.detail}\n  SQL: ${v.sql}`).join("\n");
				throw new Error(`SQLite query plan violations (${bad.length}):\n${summary}`);
			}
		},
		reset: () => {
			seen.clear();
		},
	};

	return { connection: guarded, audit };
}

export function makeQueryPlanAuditLayer(audit: ExplainQueryPlanAudit): Layer.Layer<QueryPlanAudit> {
	return Layer.succeed(QueryPlanAudit, audit);
}
