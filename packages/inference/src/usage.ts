import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type {
	HostId,
	InferenceProfileId,
	ProjectId,
	StaffId,
	ThreadId,
} from "@hudson/protocol/ids";
import type { SqlError, SqlExecutor, SqlTransaction, SqlValue } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { newestFamily, parseModelVersion } from "./catalogue.ts";
import type {
	UsageAttemptBegin,
	UsageAttemptFinish,
	UsageLedgerService,
	UsageMeasurement,
} from "./types.ts";

const PLAN_RATES_VERSION = "2026-11-17";
const USAGE_HOUR_MS = 3_600_000;
const USAGE_DAY_MS = 86_400_000;
const DEFAULT_PROJECT_REPORT_INTERVAL_MS = 30_000;

interface CreditsPerMillion {
	readonly input: number;
	readonly cachedInput: number;
	readonly output: number;
}

const PLAN_CREDIT_RATES: Readonly<Record<string, CreditsPerMillion>> = Object.freeze({
	"gpt-5.1-pro": { input: 200, cachedInput: 10, output: 1000 },
	"gpt-5-pro": { input: 250, cachedInput: 25, output: 1250 },
	"gpt-5.2-codex": { input: 50, cachedInput: 2.5, output: 250 },
	"gpt-5.1-codex": { input: 50, cachedInput: 2.5, output: 250 },
	"gpt-5-codex": { input: 50, cachedInput: 5, output: 250 },
	"gpt-5.1-vision": { input: 25, cachedInput: 1.25, output: 125 },
	"gpt-5-mini": { input: 2.5, cachedInput: 0.25, output: 12.5 },
});

function planRate(slug: string): CreditsPerMillion | undefined {
	if (Object.hasOwn(PLAN_CREDIT_RATES, slug)) {
		return PLAN_CREDIT_RATES[slug];
	}
	const family = parseModelVersion(slug)?.family;
	if (!family) return undefined;
	return newestFamily(Object.entries(PLAN_CREDIT_RATES), family, ([id]) => id)?.[1];
}

function estimatedPlanCreditsFromCounts(
	model: string,
	inputTokens: number,
	cachedInputTokens: number,
	outputTokens: number,
): number | null {
	const rate = planRate(model);
	if (!rate) return null;
	const uncachedInput = Math.max(0, inputTokens - cachedInputTokens);
	return (
		(uncachedInput * rate.input +
			cachedInputTokens * rate.cachedInput +
			outputTokens * rate.output) /
		1_000_000
	);
}

export function estimatedPlanCredits(
	model: string,
	usage: Pick<UsageMeasurement, "inputTokens" | "outputTokens" | "cachedTokens" | "replay">,
): number | null {
	// invariant(02-agent-runner-inference-and-harnesses §R28 and accounting): replay attempts always accrue strictly 0 plan credits.
	if (usage.replay) return 0;
	if (usage.inputTokens === null || usage.outputTokens === null) return null;
	return estimatedPlanCreditsFromCounts(
		model,
		usage.inputTokens,
		usage.cachedTokens ?? 0,
		usage.outputTokens,
	);
}

const USAGE_SCHEMA_V1_STATEMENTS: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS inference_usage_attempts (
	seq INTEGER PRIMARY KEY,
	settlement_key TEXT NOT NULL UNIQUE,
	root_settlement_key TEXT,
	thread_id TEXT,
	project_id TEXT,
	staff_id TEXT,
	run_id TEXT,
	host_id TEXT NOT NULL,
	profile_id TEXT NOT NULL,
	provider TEXT NOT NULL,
	model_slug TEXT NOT NULL,
	prefix_epoch INTEGER NOT NULL CHECK (prefix_epoch >= 0),
	route TEXT NOT NULL,
	trigger TEXT NOT NULL CHECK (trigger IN ('turn', 'compaction', 'utility', 'admission', 'wake')),
	replay INTEGER NOT NULL CHECK (replay IN (0, 1)),
	state TEXT NOT NULL CHECK (state IN ('in_flight', 'completed', 'incomplete', 'failed', 'interrupted')),
	started_at_ms INTEGER NOT NULL,
	finished_at_ms INTEGER,
	input_tokens INTEGER,
	output_tokens INTEGER,
	cached_tokens INTEGER,
	reasoning_tokens INTEGER,
	total_tokens INTEGER,
	estimated_plan_credits REAL,
	rate_version TEXT,
	cache_hit_observed INTEGER CHECK (cache_hit_observed IS NULL OR cache_hit_observed IN (0, 1)),
	cache_break_reason TEXT
) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_attempts_profile ON inference_usage_attempts(profile_id, started_at_ms)`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_attempts_project ON inference_usage_attempts(project_id, started_at_ms) WHERE project_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_attempts_thread ON inference_usage_attempts(thread_id, started_at_ms) WHERE thread_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_attempts_run ON inference_usage_attempts(run_id, thread_id) WHERE run_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_attempts_state ON inference_usage_attempts(state) WHERE state = 'in_flight'`,
	`CREATE TABLE IF NOT EXISTS inference_usage_ack (
	scope TEXT PRIMARY KEY,
	acked_seq INTEGER NOT NULL DEFAULT 0 CHECK (acked_seq >= 0),
	updated_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_usage_ack_pending (
	scope TEXT NOT NULL,
	seq INTEGER NOT NULL CHECK (seq >= 1),
	PRIMARY KEY (scope, seq)
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_usage_meta (
	key TEXT PRIMARY KEY,
	value INTEGER NOT NULL CHECK (value >= 0)
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_usage_settled_keys (
	settlement_key TEXT PRIMARY KEY,
	seq INTEGER NOT NULL CHECK (seq >= 1)
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_usage_rollups (
	bucket TEXT NOT NULL CHECK (bucket IN ('hour', 'day')),
	bucket_start_ms INTEGER NOT NULL,
	profile_id TEXT NOT NULL,
	project_id TEXT NOT NULL,
	thread_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	model_slug TEXT NOT NULL,
	trigger TEXT NOT NULL CHECK (trigger IN ('turn', 'compaction', 'utility', 'admission', 'wake')),
	attempts INTEGER NOT NULL CHECK (attempts >= 0),
	failed_attempts INTEGER NOT NULL CHECK (failed_attempts >= 0),
	input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
	output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
	cached_tokens INTEGER NOT NULL CHECK (cached_tokens >= 0),
	reasoning_tokens INTEGER NOT NULL CHECK (reasoning_tokens >= 0),
	unknown_count INTEGER NOT NULL CHECK (unknown_count >= 0),
	estimated_plan_credits REAL NOT NULL,
	unrated_count INTEGER NOT NULL CHECK (unrated_count >= 0),
	cache_hits INTEGER NOT NULL CHECK (cache_hits >= 0),
	cache_breaks INTEGER NOT NULL CHECK (cache_breaks >= 0),
	PRIMARY KEY (bucket, bucket_start_ms, profile_id, project_id, thread_id, run_id, model_slug, trigger)
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_inference_usage_rollups_lookup ON inference_usage_rollups(bucket, bucket_start_ms, profile_id, project_id, thread_id)`,
	`CREATE TABLE IF NOT EXISTS inference_usage_sources (
	source TEXT PRIMARY KEY,
	acked_seq INTEGER NOT NULL DEFAULT 0 CHECK (acked_seq >= 0)
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_usage_source_pending (
	source TEXT NOT NULL,
	seq INTEGER NOT NULL CHECK (seq >= 1),
	PRIMARY KEY (source, seq)
) STRICT, WITHOUT ROWID`,
]);

function ensureUsageSchema(tx: SqlTransaction): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		for (const statement of USAGE_SCHEMA_V1_STATEMENTS) {
			yield* tx.run(statement);
		}
	});
}

interface StoredUsageAttempt {
	readonly seq: number;
	readonly settlementKey: string;
	readonly rootSettlementKey: string | null;
	readonly threadId: ThreadId | null;
	readonly projectId: ProjectId | null;
	readonly staffId: StaffId | null;
	readonly runId: string | null;
	readonly hostId: HostId;
	readonly profileId: InferenceProfileId;
	readonly provider: string;
	readonly modelSlug: string;
	readonly prefixEpoch: number;
	readonly route: string;
	readonly trigger: UsageAttemptBegin["trigger"];
	readonly replay: boolean;
	readonly state: "in_flight" | "completed" | "incomplete" | "failed" | "interrupted";
	readonly startedAtMs: number;
	readonly finishedAtMs: number | null;
	readonly inputTokens: number | null;
	readonly outputTokens: number | null;
	readonly cachedTokens: number | null;
	readonly reasoningTokens: number | null;
	readonly totalTokens: number | null;
	readonly estimatedPlanCredits: number | null;
	readonly rateVersion: string | null;
	readonly cacheHitObserved: boolean | null;
	readonly cacheBreakReason: string | null;
}

interface RunTotal {
	readonly trigger: string;
	readonly model: string;
	readonly requests: number;
	readonly failedRequests: number;
	readonly inputTokens: number;
	readonly cachedInputTokens: number;
	readonly outputTokens: number;
	readonly credits: number | null;
}

interface UsageTotalsFilter {
	readonly profileId?: InferenceProfileId;
	readonly projectId?: ProjectId;
	readonly threadId?: ThreadId;
	readonly sinceMs?: number;
}

interface UsageTotalsResult {
	readonly attempts: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens: number;
	readonly reasoningTokens: number;
	readonly unknownCount: number;
	readonly estimatedPlanCredits: number;
}

interface UsageRollupResult {
	readonly rolledUpAttempts: number;
	readonly cutoffMs: number;
}

interface UsageReport {
	readonly source: string;
	readonly sourceSeq: number;
	readonly begin: UsageAttemptBegin;
	readonly finish: UsageAttemptFinish;
	readonly startedAtMs: number;
	readonly finishedAtMs: number;
}

export type UsageGroupKey = "thread" | "project" | "purpose" | "model" | "day";

interface UsageRowsQuery {
	readonly profileId?: InferenceProfileId;
	readonly projectId?: ProjectId;
	readonly threadId?: ThreadId;
	readonly fromMs: number;
	readonly toMs: number;
	readonly bucket: "raw" | "hour" | "day";
	readonly groupBy?: readonly UsageGroupKey[];
}

const USAGE_GROUP_COLUMNS: Readonly<Record<UsageGroupKey, string>> = {
	thread: "thread_key",
	project: "project_key",
	purpose: "trigger",
	model: "model_slug",
	day: "day_start",
};

interface UsageLedgerHandle extends UsageLedgerService {
	readonly ingest: (report: UsageReport) => Effect.Effect<number>;
	readonly sourceAck: (source: string) => Effect.Effect<number>;
	readonly rows: (query: UsageRowsQuery) => Effect.Effect<readonly Record<string, unknown>[]>;
	readonly rollupBefore: (cutoffMs: number) => Effect.Effect<UsageRollupResult>;
	readonly readAttempt: (settlementKey: string) => Effect.Effect<Option.Option<StoredUsageAttempt>>;
	readonly runTotals: (runId: string, threadId?: ThreadId) => Effect.Effect<readonly RunTotal[]>;
}

interface UsageLedgerOptions {
	readonly db: SqlExecutor;
	readonly ackScope?: string;
}

interface RawAttemptRow {
	readonly seq: number;
	readonly settlement_key: string;
	readonly root_settlement_key: string | null;
	readonly thread_id: string | null;
	readonly project_id: string | null;
	readonly staff_id: string | null;
	readonly run_id: string | null;
	readonly host_id: string;
	readonly profile_id: string;
	readonly provider: string;
	readonly model_slug: string;
	readonly prefix_epoch: number;
	readonly route: string;
	readonly trigger: UsageAttemptBegin["trigger"];
	readonly replay: number;
	readonly state: StoredUsageAttempt["state"];
	readonly started_at_ms: number;
	readonly finished_at_ms: number | null;
	readonly input_tokens: number | null;
	readonly output_tokens: number | null;
	readonly cached_tokens: number | null;
	readonly reasoning_tokens: number | null;
	readonly total_tokens: number | null;
	readonly estimated_plan_credits: number | null;
	readonly rate_version: string | null;
	readonly cache_hit_observed: number | null;
	readonly cache_break_reason: string | null;
}

function mapRawAttempt(row: RawAttemptRow): StoredUsageAttempt {
	return {
		seq: row.seq,
		settlementKey: row.settlement_key,
		rootSettlementKey: row.root_settlement_key,
		threadId: row.thread_id as ThreadId | null,
		projectId: row.project_id as ProjectId | null,
		staffId: row.staff_id as StaffId | null,
		runId: row.run_id,
		hostId: row.host_id as HostId,
		profileId: row.profile_id as InferenceProfileId,
		provider: row.provider,
		modelSlug: row.model_slug,
		prefixEpoch: row.prefix_epoch,
		route: row.route,
		trigger: row.trigger,
		replay: row.replay === 1,
		state: row.state,
		startedAtMs: row.started_at_ms,
		finishedAtMs: row.finished_at_ms,
		inputTokens: row.input_tokens,
		outputTokens: row.output_tokens,
		cachedTokens: row.cached_tokens,
		reasoningTokens: row.reasoning_tokens,
		totalTokens: row.total_tokens,
		estimatedPlanCredits: row.estimated_plan_credits,
		rateVersion: row.rate_version,
		cacheHitObserved: row.cache_hit_observed === null ? null : row.cache_hit_observed === 1,
		cacheBreakReason: row.cache_break_reason,
	};
}

function advanceContiguousAckTx(
	tx: SqlTransaction,
	scope: string,
	nowMs: number,
): Effect.Effect<number, SqlError> {
	return Effect.gen(function* () {
		const currentRow = yield* tx.get<{ readonly acked_seq: number }>(
			"SELECT acked_seq FROM inference_usage_ack WHERE scope = ?",
			scope,
		);
		let acked = Option.isSome(currentRow) ? currentRow.value.acked_seq : 0;
		const startingAck = acked;

		for (;;) {
			const nextSeq = acked + 1;
			const pendingRow = yield* tx.get<{ readonly seq: number }>(
				"SELECT seq FROM inference_usage_ack_pending WHERE scope = ? AND seq = ?",
				scope,
				nextSeq,
			);
			if (Option.isNone(pendingRow)) break;
			const attemptRow = yield* tx.get<{ readonly state: string }>(
				"SELECT state FROM inference_usage_attempts WHERE seq = ?",
				nextSeq,
			);
			if (Option.isSome(attemptRow) && attemptRow.value.state === "in_flight") {
				break;
			}
			acked = nextSeq;
		}

		if (acked > startingAck) {
			yield* tx.run(
				`INSERT INTO inference_usage_ack(scope, acked_seq, updated_at_ms) VALUES(?, ?, ?)
				ON CONFLICT(scope) DO UPDATE SET acked_seq = excluded.acked_seq, updated_at_ms = excluded.updated_at_ms`,
				scope,
				acked,
				nowMs,
			);
			yield* tx.run(
				"DELETE FROM inference_usage_ack_pending WHERE scope = ? AND seq <= ?",
				scope,
				acked,
			);
		}
		return acked;
	});
}

export function makeUsageLedger(
	options: UsageLedgerOptions,
): Effect.Effect<UsageLedgerHandle, SqlError> {
	return Effect.gen(function* () {
		const ackScope = options.ackScope ?? "global";
		yield* options.db.transaction((tx) => ensureUsageSchema(tx));

		const beginAttemptTx = (tx: SqlTransaction, input: UsageAttemptBegin, nowMs: number) =>
			Effect.gen(function* () {
				const existing = yield* tx.get<{ readonly seq: number }>(
					"SELECT seq FROM inference_usage_attempts WHERE settlement_key = ?",
					input.settlementKey,
				);
				if (Option.isSome(existing)) {
					return { seq: existing.value.seq };
				}
				const settled = yield* tx.get<{ readonly seq: number }>(
					"SELECT seq FROM inference_usage_settled_keys WHERE settlement_key = ?",
					input.settlementKey,
				);
				if (Option.isSome(settled)) {
					return { seq: settled.value.seq };
				}
				const maxSeqRow = yield* tx.get<{ readonly max_seq: number }>(
					`SELECT MAX(s) AS max_seq FROM (
						SELECT COALESCE(MAX(seq), 0) AS s FROM inference_usage_attempts
						UNION ALL
						SELECT COALESCE(MAX(acked_seq), 0) AS s FROM inference_usage_ack WHERE scope = ?
						UNION ALL
						SELECT COALESCE(value, 0) AS s FROM inference_usage_meta WHERE key = 'highest_issued_seq'
					)`,
					ackScope,
				);
				const nextSeq = (Option.isSome(maxSeqRow) ? maxSeqRow.value.max_seq : 0) + 1;
				yield* tx.run(
					`INSERT INTO inference_usage_meta(key, value) VALUES('highest_issued_seq', ?)
					ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
					nextSeq,
				);
				yield* tx.run(
					`INSERT INTO inference_usage_attempts(
						seq, settlement_key, root_settlement_key, thread_id, project_id, staff_id, run_id,
						host_id, profile_id, provider, model_slug, prefix_epoch, route, trigger, replay,
						state, started_at_ms
					) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_flight', ?)`,
					nextSeq,
					input.settlementKey,
					input.rootSettlementKey ?? null,
					input.threadId ?? null,
					input.projectId ?? null,
					input.staffId ?? null,
					input.runId ?? null,
					input.hostId,
					input.profileId,
					input.provider,
					input.modelSlug,
					input.prefixEpoch,
					input.route,
					input.trigger,
					input.replay ? 1 : 0,
					nowMs,
				);
				return { seq: nextSeq };
			});

		const finishAttemptTx = (tx: SqlTransaction, input: UsageAttemptFinish, nowMs: number) =>
			Effect.gen(function* () {
				const existingOpt = yield* tx.get<{
					readonly seq: number;
					readonly state: string;
					readonly model_slug: string;
					readonly replay: number;
				}>(
					"SELECT seq, state, model_slug, replay FROM inference_usage_attempts WHERE settlement_key = ?",
					input.settlementKey,
				);
				if (Option.isNone(existingOpt)) return;
				const existing = existingOpt.value;
				if (existing.state !== "in_flight") return;

				const isReplay = existing.replay === 1 || input.usage.replay;
				const computedCredits = isReplay
					? 0
					: input.usage.estimatedPlanCredits !== null
						? input.usage.estimatedPlanCredits
						: estimatedPlanCredits(existing.model_slug, {
								inputTokens: input.usage.inputTokens,
								outputTokens: input.usage.outputTokens,
								cachedTokens: input.usage.cachedTokens,
								replay: false,
							});
				const rateVersion =
					computedCredits === null ? null : (input.usage.rateVersion ?? PLAN_RATES_VERSION);
				const totalTokens =
					input.usage.totalTokens !== null
						? input.usage.totalTokens
						: input.usage.inputTokens !== null && input.usage.outputTokens !== null
							? input.usage.inputTokens + input.usage.outputTokens
							: null;

				yield* tx.run(
					`UPDATE inference_usage_attempts SET
						state = ?,
						finished_at_ms = ?,
						input_tokens = ?,
						output_tokens = ?,
						cached_tokens = ?,
						reasoning_tokens = ?,
						total_tokens = ?,
						estimated_plan_credits = ?,
						rate_version = ?,
						cache_hit_observed = ?,
						cache_break_reason = ?
					WHERE settlement_key = ? AND state = 'in_flight'`,
					input.outcome,
					nowMs,
					input.usage.inputTokens,
					input.usage.outputTokens,
					input.usage.cachedTokens,
					input.usage.reasoningTokens,
					totalTokens,
					computedCredits,
					rateVersion,
					input.cacheHitObserved === undefined ? null : input.cacheHitObserved ? 1 : 0,
					input.cacheBreakReason ?? null,
					input.settlementKey,
				);
				yield* tx.run(
					"INSERT OR IGNORE INTO inference_usage_settled_keys(settlement_key, seq) VALUES(?, ?)",
					input.settlementKey,
					existing.seq,
				);
				yield* advanceContiguousAckTx(tx, ackScope, nowMs);
			});

		const beginAttempt = (input: UsageAttemptBegin): Effect.Effect<{ readonly seq: number }> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* options.db.transaction((tx) => beginAttemptTx(tx, input, nowMs));
			}).pipe(Effect.orDie);

		const finishAttempt = (input: UsageAttemptFinish): Effect.Effect<void> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* options.db.transaction((tx) => finishAttemptTx(tx, input, nowMs));
			}).pipe(Effect.orDie);

		const readSourceAck = (tx: SqlTransaction, source: string) =>
			tx
				.get<{ readonly acked_seq: number }>(
					"SELECT acked_seq FROM inference_usage_sources WHERE source = ?",
					source,
				)
				.pipe(Effect.map((row) => (Option.isSome(row) ? row.value.acked_seq : 0)));

		const ingest = (report: UsageReport): Effect.Effect<number> =>
			options.db
				.transaction((tx) =>
					Effect.gen(function* () {
						let acked = yield* readSourceAck(tx, report.source);
						if (report.sourceSeq <= acked) return acked;
						yield* beginAttemptTx(tx, report.begin, report.startedAtMs);
						yield* finishAttemptTx(tx, report.finish, report.finishedAtMs);
						yield* tx.run(
							"INSERT OR IGNORE INTO inference_usage_source_pending(source, seq) VALUES(?, ?)",
							report.source,
							report.sourceSeq,
						);
						for (;;) {
							const next = yield* tx.get(
								"SELECT 1 AS present FROM inference_usage_source_pending WHERE source = ? AND seq = ?",
								report.source,
								acked + 1,
							);
							if (Option.isNone(next)) break;
							acked += 1;
						}
						yield* tx.run(
							`INSERT INTO inference_usage_sources(source, acked_seq) VALUES(?, ?)
							ON CONFLICT(source) DO UPDATE SET acked_seq = MAX(acked_seq, excluded.acked_seq)`,
							report.source,
							acked,
						);
						yield* tx.run(
							"DELETE FROM inference_usage_source_pending WHERE source = ? AND seq <= ?",
							report.source,
							acked,
						);
						return acked;
					}),
				)
				.pipe(Effect.orDie);

		const sourceAck = (source: string): Effect.Effect<number> =>
			options.db.transaction((tx) => readSourceAck(tx, source)).pipe(Effect.orDie);

		const recoverUnfinished = (): Effect.Effect<number> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const countRow = yield* tx.get<{ readonly n: number }>(
							"SELECT COUNT(*) AS n FROM inference_usage_attempts WHERE state = 'in_flight'",
						);
						const count = Option.isSome(countRow) ? countRow.value.n : 0;
						if (count === 0) return 0;
						yield* tx.run(
							`INSERT OR IGNORE INTO inference_usage_settled_keys(settlement_key, seq)
							SELECT settlement_key, seq FROM inference_usage_attempts WHERE state = 'in_flight'`,
						);
						yield* tx.run(
							`UPDATE inference_usage_attempts SET
								state = 'incomplete',
								finished_at_ms = ?,
								cache_break_reason = COALESCE(cache_break_reason, 'stream_lost')
							WHERE state = 'in_flight'`,
							nowMs,
						);
						yield* advanceContiguousAckTx(tx, ackScope, nowMs);
						return count;
					}),
				);
			}).pipe(Effect.orDie);

		const acknowledgeSeq = (seq: number): Effect.Effect<number> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const currentRow = yield* tx.get<{ readonly acked_seq: number }>(
							"SELECT acked_seq FROM inference_usage_ack WHERE scope = ?",
							ackScope,
						);
						const currentAck = Option.isSome(currentRow) ? currentRow.value.acked_seq : 0;
						if (!Number.isSafeInteger(seq) || seq <= currentAck) {
							return currentAck;
						}
						yield* tx.run(
							"INSERT OR IGNORE INTO inference_usage_ack_pending(scope, seq) VALUES(?, ?)",
							ackScope,
							seq,
						);
						return yield* advanceContiguousAckTx(tx, ackScope, nowMs);
					}),
				);
			}).pipe(Effect.orDie);

		const highestAckedSeq = (): Effect.Effect<number> =>
			options.db
				.transaction((tx) =>
					tx
						.get<{ readonly acked_seq: number }>(
							"SELECT acked_seq FROM inference_usage_ack WHERE scope = ?",
							ackScope,
						)
						.pipe(Effect.map((opt) => (Option.isSome(opt) ? opt.value.acked_seq : 0))),
				)
				.pipe(Effect.orDie);

		const queryTotals = (filter?: UsageTotalsFilter): Effect.Effect<UsageTotalsResult> =>
			options.db
				.transaction((tx) =>
					Effect.gen(function* () {
						const rawClauses: string[] = [];
						const rawArgs: SqlValue[] = [];
						const rollupClauses: string[] = ["bucket = 'hour'"];
						const rollupArgs: SqlValue[] = [];

						if (filter?.profileId !== undefined) {
							rawClauses.push("profile_id = ?");
							rawArgs.push(filter.profileId);
							rollupClauses.push("profile_id = ?");
							rollupArgs.push(filter.profileId);
						}
						if (filter?.projectId !== undefined) {
							rawClauses.push("project_id = ?");
							rawArgs.push(filter.projectId);
							rollupClauses.push("project_id = ?");
							rollupArgs.push(filter.projectId);
						}
						if (filter?.threadId !== undefined) {
							rawClauses.push("thread_id = ?");
							rawArgs.push(filter.threadId);
							rollupClauses.push("thread_id = ?");
							rollupArgs.push(filter.threadId);
						}
						if (filter?.sinceMs !== undefined) {
							rawClauses.push("started_at_ms >= ?");
							rawArgs.push(filter.sinceMs);
							rollupClauses.push("bucket_start_ms >= ?");
							rollupArgs.push(Math.floor(filter.sinceMs / USAGE_HOUR_MS) * USAGE_HOUR_MS);
						}

						const rawWhere = rawClauses.length > 0 ? `WHERE ${rawClauses.join(" AND ")}` : "";
						const rollupWhere = `WHERE ${rollupClauses.join(" AND ")}`;

						interface AggRow {
							readonly attempts: number;
							readonly input_tokens: number;
							readonly output_tokens: number;
							readonly cached_tokens: number;
							readonly reasoning_tokens: number;
							readonly unknown_count: number;
							readonly estimated_plan_credits: number;
						}

						const rawRowOpt = yield* tx.get<AggRow>(
							`SELECT
								COUNT(*) AS attempts,
								COALESCE(SUM(input_tokens), 0) AS input_tokens,
								COALESCE(SUM(output_tokens), 0) AS output_tokens,
								COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
								COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
								COALESCE(SUM(CASE WHEN input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END), 0) AS unknown_count,
								COALESCE(SUM(estimated_plan_credits), 0.0) AS estimated_plan_credits
							FROM inference_usage_attempts ${rawWhere}`,
							...rawArgs,
						);

						const rollupRowOpt = yield* tx.get<AggRow>(
							`SELECT
								COALESCE(SUM(attempts), 0) AS attempts,
								COALESCE(SUM(input_tokens), 0) AS input_tokens,
								COALESCE(SUM(output_tokens), 0) AS output_tokens,
								COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
								COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
								COALESCE(SUM(unknown_count), 0) AS unknown_count,
								COALESCE(SUM(estimated_plan_credits), 0.0) AS estimated_plan_credits
							FROM inference_usage_rollups ${rollupWhere}`,
							...rollupArgs,
						);

						const raw = Option.isSome(rawRowOpt)
							? rawRowOpt.value
							: {
									attempts: 0,
									input_tokens: 0,
									output_tokens: 0,
									cached_tokens: 0,
									reasoning_tokens: 0,
									unknown_count: 0,
									estimated_plan_credits: 0,
								};
						const roll = Option.isSome(rollupRowOpt)
							? rollupRowOpt.value
							: {
									attempts: 0,
									input_tokens: 0,
									output_tokens: 0,
									cached_tokens: 0,
									reasoning_tokens: 0,
									unknown_count: 0,
									estimated_plan_credits: 0,
								};

						return {
							attempts: raw.attempts + roll.attempts,
							inputTokens: raw.input_tokens + roll.input_tokens,
							outputTokens: raw.output_tokens + roll.output_tokens,
							cachedTokens: raw.cached_tokens + roll.cached_tokens,
							reasoningTokens: raw.reasoning_tokens + roll.reasoning_tokens,
							unknownCount: raw.unknown_count + roll.unknown_count,
							estimatedPlanCredits: raw.estimated_plan_credits + roll.estimated_plan_credits,
						};
					}),
				)
				.pipe(Effect.orDie);

		const rollupBefore = (cutoffMs: number): Effect.Effect<UsageRollupResult> =>
			options.db
				.transaction((tx) =>
					Effect.gen(function* () {
						const ackRow = yield* tx.get<{ readonly acked_seq: number }>(
							"SELECT acked_seq FROM inference_usage_ack WHERE scope = ?",
							ackScope,
						);
						const ackedSeq = Option.isSome(ackRow) ? ackRow.value.acked_seq : 0;
						if (ackedSeq <= 0) {
							return { rolledUpAttempts: 0, cutoffMs };
						}
						const countRow = yield* tx.get<{ readonly n: number }>(
							"SELECT COUNT(*) AS n FROM inference_usage_attempts WHERE state <> 'in_flight' AND started_at_ms < ? AND seq <= ?",
							cutoffMs,
							ackedSeq,
						);
						const eligibleCount = Option.isSome(countRow) ? countRow.value.n : 0;
						if (eligibleCount === 0) {
							return { rolledUpAttempts: 0, cutoffMs };
						}
						yield* tx.run(
							`INSERT INTO inference_usage_meta(key, value)
							SELECT 'highest_issued_seq', COALESCE(MAX(seq), 0) FROM inference_usage_attempts
							WHERE true
							ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
						);
						yield* tx.run(
							`INSERT OR IGNORE INTO inference_usage_settled_keys(settlement_key, seq)
							SELECT settlement_key, seq FROM inference_usage_attempts
							WHERE state <> 'in_flight' AND started_at_ms < ? AND seq <= ?`,
							cutoffMs,
							ackedSeq,
						);
						// invariant(02-agent-runner-inference-and-harnesses §R28 and accounting): roll up and delete settled acknowledged raw rows in one atomic transaction so totals never double-count and unacked rows are preserved.
						yield* tx.run(
							`INSERT INTO inference_usage_rollups(
								bucket, bucket_start_ms, profile_id, project_id, thread_id, run_id, model_slug, trigger,
								attempts, failed_attempts, input_tokens, output_tokens, cached_tokens, reasoning_tokens,
								unknown_count, estimated_plan_credits, unrated_count, cache_hits, cache_breaks
							)
							SELECT
								'hour',
								(started_at_ms / ${USAGE_HOUR_MS}) * ${USAGE_HOUR_MS},
								profile_id,
								COALESCE(project_id, ''),
								COALESCE(thread_id, ''),
								COALESCE(run_id, ''),
								model_slug,
								trigger,
								COUNT(*),
								SUM(CASE WHEN state <> 'completed' THEN 1 ELSE 0 END),
								COALESCE(SUM(input_tokens), 0),
								COALESCE(SUM(output_tokens), 0),
								COALESCE(SUM(cached_tokens), 0),
								COALESCE(SUM(reasoning_tokens), 0),
								SUM(CASE WHEN input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END),
								COALESCE(SUM(estimated_plan_credits), 0.0),
								SUM(CASE WHEN estimated_plan_credits IS NULL THEN 1 ELSE 0 END),
								SUM(CASE WHEN cache_hit_observed = 1 THEN 1 ELSE 0 END),
								SUM(CASE WHEN cache_break_reason IS NOT NULL THEN 1 ELSE 0 END)
							FROM inference_usage_attempts
							WHERE state <> 'in_flight' AND started_at_ms < ? AND seq <= ?
							GROUP BY
								(started_at_ms / ${USAGE_HOUR_MS}) * ${USAGE_HOUR_MS},
								profile_id,
								COALESCE(project_id, ''),
								COALESCE(thread_id, ''),
								COALESCE(run_id, ''),
								model_slug,
								trigger
							ON CONFLICT(bucket, bucket_start_ms, profile_id, project_id, thread_id, run_id, model_slug, trigger)
							DO UPDATE SET
								attempts = attempts + excluded.attempts,
								failed_attempts = failed_attempts + excluded.failed_attempts,
								input_tokens = input_tokens + excluded.input_tokens,
								output_tokens = output_tokens + excluded.output_tokens,
								cached_tokens = cached_tokens + excluded.cached_tokens,
								reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
								unknown_count = unknown_count + excluded.unknown_count,
								estimated_plan_credits = estimated_plan_credits + excluded.estimated_plan_credits,
								unrated_count = unrated_count + excluded.unrated_count,
								cache_hits = cache_hits + excluded.cache_hits,
								cache_breaks = cache_breaks + excluded.cache_breaks`,
							cutoffMs,
							ackedSeq,
						);
						yield* tx.run(
							"DELETE FROM inference_usage_attempts WHERE state <> 'in_flight' AND started_at_ms < ? AND seq <= ?",
							cutoffMs,
							ackedSeq,
						);
						return { rolledUpAttempts: eligibleCount, cutoffMs };
					}),
				)
				.pipe(Effect.orDie);

		const readAttempt = (settlementKey: string): Effect.Effect<Option.Option<StoredUsageAttempt>> =>
			options.db
				.transaction((tx) =>
					tx
						.get<RawAttemptRow>(
							"SELECT * FROM inference_usage_attempts WHERE settlement_key = ?",
							settlementKey,
						)
						.pipe(Effect.map(Option.map(mapRawAttempt))),
				)
				.pipe(Effect.orDie);

		const runTotals = (runId: string, threadId?: ThreadId): Effect.Effect<readonly RunTotal[]> =>
			options.db
				.transaction((tx) =>
					tx
						.all<{
							readonly trigger: string;
							readonly model: string;
							readonly requests: number;
							readonly failed_requests: number;
							readonly input_tokens: number;
							readonly cached_input_tokens: number;
							readonly output_tokens: number;
							readonly credits: number | null;
						}>(
							`WITH combined AS (
								SELECT
									trigger,
									model_slug AS model,
									COUNT(*) AS requests,
									SUM(CASE WHEN state <> 'completed' THEN 1 ELSE 0 END) AS failed_requests,
									COALESCE(SUM(input_tokens), 0) AS input_tokens,
									COALESCE(SUM(cached_tokens), 0) AS cached_input_tokens,
									COALESCE(SUM(output_tokens), 0) AS output_tokens,
									COALESCE(SUM(estimated_plan_credits), 0.0) AS credits,
									SUM(CASE WHEN estimated_plan_credits IS NULL THEN 1 ELSE 0 END) AS unrated
								FROM inference_usage_attempts
								WHERE run_id = ? AND (? IS NULL OR thread_id = ?)
								GROUP BY trigger, model_slug
								UNION ALL
								SELECT
									trigger,
									model_slug AS model,
									attempts AS requests,
									failed_attempts AS failed_requests,
									input_tokens,
									cached_tokens AS cached_input_tokens,
									output_tokens,
									estimated_plan_credits AS credits,
									unrated_count AS unrated
								FROM inference_usage_rollups
								WHERE bucket = 'hour' AND run_id = ? AND (? IS NULL OR thread_id = ?)
							)
							SELECT
								trigger,
								model,
								SUM(requests) AS requests,
								SUM(failed_requests) AS failed_requests,
								SUM(input_tokens) AS input_tokens,
								SUM(cached_input_tokens) AS cached_input_tokens,
								SUM(output_tokens) AS output_tokens,
								CASE WHEN SUM(unrated) > 0 THEN NULL ELSE SUM(credits) END AS credits
							FROM combined
							GROUP BY trigger, model
							ORDER BY trigger ASC, model ASC`,
							runId,
							threadId ?? null,
							threadId ?? null,
							runId,
							threadId ?? null,
							threadId ?? null,
						)
						.pipe(
							Effect.map((rows) =>
								rows.map(
									(r): RunTotal => ({
										trigger: r.trigger,
										model: r.model,
										requests: r.requests,
										failedRequests: r.failed_requests,
										inputTokens: r.input_tokens,
										cachedInputTokens: r.cached_input_tokens,
										outputTokens: r.output_tokens,
										credits: r.credits,
									}),
								),
							),
						),
				)
				.pipe(Effect.orDie);

		const rows = (query: UsageRowsQuery): Effect.Effect<readonly Record<string, unknown>[]> =>
			options.db
				.transaction((tx) =>
					Effect.gen(function* () {
						const filters: string[] = ["started_at_ms >= ?", "started_at_ms < ?"];
						const args: SqlValue[] = [query.fromMs, query.toMs];
						const rollFilters: string[] = [
							"bucket = 'hour'",
							"bucket_start_ms >= ?",
							"bucket_start_ms < ?",
						];
						const rollArgs: SqlValue[] = [
							Math.floor(query.fromMs / USAGE_HOUR_MS) * USAGE_HOUR_MS,
							query.toMs,
						];
						for (const [column, value] of [
							["profile_id", query.profileId],
							["project_id", query.projectId],
							["thread_id", query.threadId],
						] as const) {
							if (value === undefined) continue;
							filters.push(`${column} = ?`);
							args.push(value);
							rollFilters.push(`${column} = ?`);
							rollArgs.push(value);
						}
						const groupBy = query.groupBy ?? [];
						if (query.bucket === "raw" && groupBy.length === 0) {
							const raw = yield* tx.all<RawAttemptRow>(
								`SELECT * FROM inference_usage_attempts WHERE ${filters.join(" AND ")} ORDER BY seq ASC`,
								...args,
							);
							return raw.map((row): Record<string, unknown> => ({ ...mapRawAttempt(row) }));
						}
						const bucketMs = query.bucket === "day" ? USAGE_DAY_MS : USAGE_HOUR_MS;
						const keys: [string, string][] = [
							...(query.bucket === "raw"
								? []
								: [["bucketStartMs", "bucket_start"] as [string, string]]),
							...groupBy.map((key): [string, string] => [key, USAGE_GROUP_COLUMNS[key]]),
						];
						const select = keys.map(([name, column]) => `${column} AS "${name}"`);
						const aggregated = yield* tx.all<Record<string, unknown>>(
							`WITH combined AS (
								SELECT (started_at_ms / ${bucketMs}) * ${bucketMs} AS bucket_start,
									(started_at_ms / ${USAGE_DAY_MS}) * ${USAGE_DAY_MS} AS day_start,
									COALESCE(thread_id, '') AS thread_key, COALESCE(project_id, '') AS project_key,
									model_slug, trigger, 1 AS attempts,
									CASE WHEN state <> 'completed' THEN 1 ELSE 0 END AS failed,
									COALESCE(input_tokens, 0) AS input_tokens, COALESCE(output_tokens, 0) AS output_tokens,
									COALESCE(cached_tokens, 0) AS cached_tokens, COALESCE(reasoning_tokens, 0) AS reasoning_tokens,
									CASE WHEN input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END AS unknown,
									COALESCE(estimated_plan_credits, 0.0) AS credits
								FROM inference_usage_attempts WHERE ${filters.join(" AND ")}
								UNION ALL
								SELECT (bucket_start_ms / ${bucketMs}) * ${bucketMs}, (bucket_start_ms / ${USAGE_DAY_MS}) * ${USAGE_DAY_MS},
									thread_id, project_id, model_slug, trigger, attempts, failed_attempts,
									input_tokens, output_tokens, cached_tokens, reasoning_tokens, unknown_count, estimated_plan_credits
								FROM inference_usage_rollups WHERE ${rollFilters.join(" AND ")}
							)
							SELECT ${[...select, 'SUM(attempts) AS "attempts"', 'SUM(failed) AS "failedAttempts"', 'SUM(input_tokens) AS "inputTokens"', 'SUM(output_tokens) AS "outputTokens"', 'SUM(cached_tokens) AS "cachedTokens"', 'SUM(reasoning_tokens) AS "reasoningTokens"', 'SUM(unknown) AS "unknownCount"', 'SUM(credits) AS "estimatedPlanCredits"'].join(", ")}
							FROM combined
							${keys.length > 0 ? `GROUP BY ${keys.map(([, column]) => column).join(", ")} ORDER BY ${keys.map(([, column]) => column).join(", ")}` : ""}`,
							...args,
							...rollArgs,
						);
						return aggregated.filter((row) => Number(row.attempts ?? 0) > 0);
					}),
				)
				.pipe(Effect.orDie);

		return {
			beginAttempt,
			finishAttempt,
			ingest,
			sourceAck,
			rows,
			recoverUnfinished,
			acknowledgeSeq,
			highestAckedSeq,
			queryTotals,
			rollupBefore,
			readAttempt,
			runTotals,
		};
	});
}

export class ProjectBudgetError extends Data.TaggedError("ProjectBudgetError")<{
	readonly code: "invalid_project_totals" | "scoped_run_usage_required" | "report_failed";
	readonly message: string;
}> {}

interface ProjectTotals {
	readonly projectId: ProjectId;
	readonly credits: number;
	readonly tokens: number;
	readonly asOfMs: number;
}

interface ScopedRun {
	readonly threadId: ThreadId;
	readonly runId: string;
}

type RunIdentity = string | ScopedRun;

interface RunUsageReport {
	readonly effectKey: string;
	readonly projectId: ProjectId;
	readonly threadId?: ThreadId;
	readonly runId: string;
	readonly final: boolean;
	readonly usedByTriggerAndModel: readonly RunTotal[];
}

interface ProjectBudgetPort {
	readonly reportIntervalMs?: () => number;
	readonly isHome: (projectId: ProjectId) => boolean;
	readonly localTotals: (projectId: ProjectId) => Effect.Effect<ProjectTotals>;
	readonly runUsage: (runId: string) => Effect.Effect<readonly RunTotal[]>;
	readonly scopedRunUsage?: (run: ScopedRun) => Effect.Effect<readonly RunTotal[]>;
	readonly report: (
		report: RunUsageReport,
	) => Effect.Effect<{ readonly projectTotals?: ProjectTotals } | undefined, ProjectBudgetError>;
}

export function scopedRunKey(run: ScopedRun): string {
	return JSON.stringify([run.threadId, run.runId]);
}

interface TrackedAmount {
	readonly credits: number;
	readonly tokens: number;
}

interface TrackedRun {
	readonly id: RunIdentity;
	readonly key: string;
	ack: TrackedAmount;
	lastReportMonotonicMs: number;
	readonly lock: Semaphore.Semaphore;
}

interface TrackedProject {
	readonly runs: Map<string, TrackedRun>;
	snapshot?: ProjectTotals;
}

function sumRunTotals(rows: readonly RunTotal[]): TrackedAmount {
	let credits = 0;
	let tokens = 0;
	for (const row of rows) {
		credits += row.credits ?? 0;
		tokens += row.inputTokens + row.outputTokens;
	}
	return { credits, tokens };
}

interface ProjectBudgetTracker {
	readonly totals: (projectId: ProjectId) => Effect.Effect<ProjectTotals, ProjectBudgetError>;
	readonly acknowledge: (
		report: RunUsageReport,
		snapshot: ProjectTotals,
	) => Effect.Effect<void, ProjectBudgetError>;
	readonly renew: (
		projectId: ProjectId,
		run: RunIdentity,
		hasBudget: boolean,
	) => Effect.Effect<void, ProjectBudgetError>;
	readonly finish: (
		projectId: ProjectId,
		run: RunIdentity,
		hasBudget: boolean,
	) => Effect.Effect<void, ProjectBudgetError>;
	readonly restore: (
		runs: readonly {
			readonly projectId: ProjectId;
			readonly runId: string;
			readonly threadId?: ThreadId;
			readonly budgeted: boolean;
		}[],
	) => Effect.Effect<void, ProjectBudgetError>;
}

export function makeProjectBudgetTracker(
	port: ProjectBudgetPort,
): Effect.Effect<ProjectBudgetTracker> {
	return Effect.gen(function* () {
		const projectsRef = yield* Ref.make(new Map<ProjectId, TrackedProject>());

		const readRunRows = (
			identity: RunIdentity,
		): Effect.Effect<readonly RunTotal[], ProjectBudgetError> => {
			if (typeof identity === "string") {
				return port.runUsage(identity);
			}
			if (!port.scopedRunUsage) {
				return Effect.fail(
					new ProjectBudgetError({
						code: "scoped_run_usage_required",
						message: "Scoped run usage reader is required for thread-scoped runs",
					}),
				);
			}
			return port.scopedRunUsage(identity);
		};

		const ensureTracked = (
			projectId: ProjectId,
			identity: RunIdentity,
			key: string,
		): Effect.Effect<{ readonly project: TrackedProject; readonly run: TrackedRun }> =>
			Effect.gen(function* () {
				const map = yield* Ref.get(projectsRef);
				let project = map.get(projectId);
				if (!project) {
					project = { runs: new Map() };
					map.set(projectId, project);
				}
				let run = project.runs.get(key);
				if (!run) {
					const lock = yield* Semaphore.make(1);
					run = {
						id: identity,
						key,
						ack: { credits: 0, tokens: 0 },
						lastReportMonotonicMs: Number.NEGATIVE_INFINITY,
						lock,
					};
					project.runs.set(key, run);
				}
				return { project, run };
			});

		const acknowledge = (
			packet: RunUsageReport,
			snapshot: ProjectTotals,
		): Effect.Effect<void, ProjectBudgetError> =>
			Effect.gen(function* () {
				if (
					snapshot.projectId !== packet.projectId ||
					!Number.isSafeInteger(snapshot.asOfMs) ||
					snapshot.asOfMs < 0 ||
					!Number.isFinite(snapshot.credits) ||
					snapshot.credits < 0 ||
					!Number.isSafeInteger(snapshot.tokens) ||
					snapshot.tokens < 0
				) {
					return yield* Effect.fail(
						new ProjectBudgetError({
							code: "invalid_project_totals",
							message: "Invalid project totals snapshot",
						}),
					);
				}
				const map = yield* Ref.get(projectsRef);
				const project = map.get(packet.projectId);
				if (!project) return;
				if (!project.snapshot || project.snapshot.asOfMs < snapshot.asOfMs) {
					project.snapshot = snapshot;
				}
				const key =
					packet.threadId === undefined
						? JSON.stringify([packet.runId])
						: scopedRunKey({ threadId: packet.threadId, runId: packet.runId });
				const run = project.runs.get(key);
				if (!run) return;
				const current = sumRunTotals(packet.usedByTriggerAndModel);
				run.ack = {
					credits: Math.max(run.ack.credits, current.credits),
					tokens: Math.max(run.ack.tokens, current.tokens),
				};
				if (packet.final) {
					project.runs.delete(key);
				}
			});

		const reportRun = (
			projectId: ProjectId,
			identity: RunIdentity,
			final: boolean,
			hasBudget: boolean,
		): Effect.Effect<void, ProjectBudgetError> =>
			Effect.gen(function* () {
				if (!final && !hasBudget) return;
				const runId = typeof identity === "string" ? identity : identity.runId;
				const threadId = typeof identity === "string" ? undefined : identity.threadId;
				if (threadId !== undefined && !port.scopedRunUsage) {
					return yield* Effect.fail(
						new ProjectBudgetError({
							code: "scoped_run_usage_required",
							message: "Scoped run usage reader is required for thread-scoped runs",
						}),
					);
				}
				const key =
					typeof identity === "string" ? JSON.stringify([identity]) : scopedRunKey(identity);
				const { project, run } = yield* ensureTracked(projectId, identity, key);
				const monoNs = yield* Clock.monotonicTimeNanos;
				const monoMs = Number(monoNs) / 1_000_000;
				const interval = port.reportIntervalMs?.() ?? DEFAULT_PROJECT_REPORT_INTERVAL_MS;
				if (!final && monoMs - run.lastReportMonotonicMs < interval) return;
				run.lastReportMonotonicMs = monoMs;

				yield* run.lock.withPermits(1)(
					Effect.gen(function* () {
						const rows = yield* readRunRows(identity);
						const wallMs = yield* Clock.currentTimeMillis;
						const bucketStr = final ? "ended" : String(Math.floor(wallMs / interval));
						const effectKey = derivedKey(
							threadId ? "hudson/run-usage-report/v2" : "hudson/run-usage-report/v1",
							projectId,
							...(threadId ? [threadId] : []),
							runId,
							bucketStr,
							canonicalJson(rows),
						);
						const packet: RunUsageReport = {
							effectKey,
							projectId,
							runId,
							...(threadId !== undefined ? { threadId } : {}),
							usedByTriggerAndModel: rows,
							final,
						};
						const answer = yield* port.report(packet);
						if (answer?.projectTotals) {
							yield* acknowledge(packet, answer.projectTotals);
						} else if (final && (!hasBudget || port.isHome(projectId))) {
							project.runs.delete(key);
							const map = yield* Ref.get(projectsRef);
							if (project.runs.size === 0 && !project.snapshot) {
								map.delete(projectId);
							}
						}
					}),
				);
			});

		const totals = (projectId: ProjectId): Effect.Effect<ProjectTotals, ProjectBudgetError> =>
			Effect.gen(function* () {
				const map = yield* Ref.get(projectsRef);
				const project = map.get(projectId);
				if (port.isHome(projectId) || !project?.snapshot) {
					return yield* port.localTotals(projectId);
				}
				const snapshot = project.snapshot;
				let credits = snapshot.credits;
				let tokens = snapshot.tokens;
				const openRuns = [...project.runs.values()];
				for (const run of openRuns) {
					const rows = yield* readRunRows(run.id);
					if (project.runs.get(run.key) !== run) continue;
					const current = sumRunTotals(rows);
					credits += Math.max(0, current.credits - run.ack.credits);
					tokens += Math.max(0, current.tokens - run.ack.tokens);
				}
				return {
					projectId: snapshot.projectId,
					credits,
					tokens,
					asOfMs: snapshot.asOfMs,
				};
			});

		const restore = (
			runs: readonly {
				readonly projectId: ProjectId;
				readonly runId: string;
				readonly threadId?: ThreadId;
				readonly budgeted: boolean;
			}[],
		): Effect.Effect<void, ProjectBudgetError> =>
			Effect.forEach(
				runs,
				({ projectId, runId, threadId, budgeted }) =>
					reportRun(
						projectId,
						threadId === undefined ? runId : { threadId, runId },
						false,
						budgeted,
					),
				{ discard: true },
			);

		return {
			totals,
			acknowledge,
			renew: (projectId, run, hasBudget) => reportRun(projectId, run, false, hasBudget),
			finish: (projectId, run, hasBudget) => reportRun(projectId, run, true, hasBudget),
			restore,
		};
	});
}
