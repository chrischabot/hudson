import {
	PR_DASHBOARD_BYTE_LIMIT,
	PR_DASHBOARD_CHECKS_LIMIT,
	PR_DASHBOARD_OPEN_LIMIT,
	PR_DASHBOARD_ROW_LIMIT,
	PR_FRESHNESS_GUARD_MS,
	type PrCheckLogLine,
	type PrCheckLogParams,
	type PrCheckLogResult,
	type PrCheckStatus,
	type PrDashboardCheck,
	type PrDashboardHistoryItem,
	type PrDashboardItem,
	type PrDashboardParams,
	type PrDashboardResult,
	type PrMergeParams,
	type PrMergeResult,
	type PrReadiness,
	prDashboardContracts,
} from "@hudson/protocol/ssp/pr-dashboard";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

const utf8Encoder = new TextEncoder();

const StoredPrCheckSchema = Schema.Struct({
	name: Schema.String,
	status: Schema.String,
	conclusion: Schema.optionalKey(Schema.String),
	checkRunId: Schema.optionalKey(Schema.String),
	logText: Schema.optionalKey(Schema.String),
});

const StoredPrEntrySchema = Schema.Struct({
	prUrl: Schema.String,
	repo: Schema.String,
	number: Schema.Number,
	title: Schema.String,
	author: Schema.optionalKey(Schema.String),
	branch: Schema.optionalKey(Schema.String),
	baseBranch: Schema.optionalKey(Schema.String),
	headRefOid: Schema.optionalKey(Schema.String),
	state: Schema.Literals(["open", "merged", "closed"]),
	draft: Schema.optionalKey(Schema.Boolean),
	conflict: Schema.optionalKey(Schema.Boolean),
	reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
	checks: Schema.optionalKey(Schema.Array(StoredPrCheckSchema)),
	threadId: Schema.optionalKey(Schema.String),
	hostId: Schema.optionalKey(Schema.String),
	projectId: Schema.optionalKey(Schema.String),
	updatedAtMs: Schema.optionalKey(Schema.Number),
	checkedAtMs: Schema.optionalKey(Schema.Number),
	mergedAtMs: Schema.optionalKey(Schema.Number),
});

type StoredPrEntry = typeof StoredPrEntrySchema.Type;
const decodeStoredPr = Schema.decodeUnknownOption(StoredPrEntrySchema);

const FAILED_CHECK_TOKENS = new Set([
	"FAILURE",
	"FAILED",
	"TIMED_OUT",
	"CANCELLED",
	"ACTION_REQUIRED",
	"ERROR",
	"STARTUP_FAILURE",
]);

const PASSING_CHECK_TOKENS = new Set(["SUCCESS", "PASSING", "NEUTRAL", "SKIPPED"]);

function classifyCheckStatus(status: string, conclusion?: string): PrCheckStatus {
	const token = (conclusion ?? status).toUpperCase();
	if (FAILED_CHECK_TOKENS.has(token)) return "failed";
	if (PASSING_CHECK_TOKENS.has(token)) return "passing";
	return "pending";
}

function checkSortOrder(status: PrCheckStatus): number {
	if (status === "failed") return 0;
	if (status === "pending") return 1;
	return 2;
}

function deriveReadiness(
	entry: StoredPrEntry,
	failedCount: number,
	pendingCount: number,
): PrReadiness {
	if (entry.conflict === true || failedCount > 0 || entry.reviewDecision === "CHANGES_REQUESTED") {
		return "blocked";
	}
	if (entry.draft === true || pendingCount > 0 || entry.reviewDecision === "REVIEW_REQUIRED") {
		return "in_flight";
	}
	return "ready";
}

function loadStoredPrEntries(
	deps: SspDeps,
): Effect.Effect<readonly StoredPrEntry[], HostCallError> {
	return deps.store
		.read((tx) => {
			const kvRows = tx.all<{ readonly key: string; readonly value_json: string }>(
				"SELECT key, value_json FROM kv WHERE key LIKE 'pr_snapshot:%' ORDER BY updated_ms DESC LIMIT ?",
				PR_DASHBOARD_ROW_LIMIT,
			);
			const entries: StoredPrEntry[] = [];
			for (const row of kvRows) {
				try {
					const parsed = JSON.parse(row.value_json) as unknown;
					const decoded = decodeStoredPr(parsed);
					if (decoded._tag === "Some") {
						entries.push(decoded.value);
					}
				} catch {}
			}
			return entries;
		})
		.pipe(Effect.mapError(mapStoreErr));
}

function countOpenThreads(deps: SspDeps): Effect.Effect<number, HostCallError> {
	return deps.store
		.read((tx) => {
			const rows = tx.all<{ readonly thread_id: string }>(
				"SELECT thread_id FROM threads WHERE lifecycle = 'live' LIMIT ?",
				PR_DASHBOARD_OPEN_LIMIT,
			);
			return rows.length;
		})
		.pipe(Effect.mapError(mapStoreErr));
}

function fitDashboardBudget(
	initial: PrDashboardResult,
	byteLimit: number = PR_DASHBOARD_BYTE_LIMIT,
): PrDashboardResult {
	let prs = [...initial.prs];
	let history = [...initial.history];
	let truncated = initial.truncated;
	let moreHistory = initial.moreHistory;
	const serializedLength = () =>
		utf8Encoder.encode(
			JSON.stringify({
				...initial,
				truncated,
				moreHistory,
				prs,
				history,
			}),
		).byteLength;

	while (history.length > 0 && serializedLength() > byteLimit) {
		history = history.slice(0, history.length - 1);
		moreHistory = true;
	}
	while (prs.length > 0 && serializedLength() > byteLimit) {
		prs = prs.slice(0, prs.length - 1);
		truncated = true;
	}
	return {
		...initial,
		truncated,
		moreHistory,
		prs,
		history,
	};
}

export const makePrDashboardHandlers = (deps: SspDeps): SspHandlers => {
	const redact = (value: string): string => deps.telemetry.redactor.diagnosticText(value);

	return {
		"pr.dashboard": contracted(
			({ params, nowMs }) =>
				Effect.gen(function* () {
					const p = params as PrDashboardParams;
					const limit = Math.min(PR_DASHBOARD_ROW_LIMIT, p.limit ?? PR_DASHBOARD_ROW_LIMIT);
					const [rawEntries, openThreadCount] = yield* Effect.all([
						loadStoredPrEntries(deps),
						countOpenThreads(deps),
					]);

					const filtered = p.projectId
						? rawEntries.filter((entry) => entry.projectId === p.projectId)
						: rawEntries;

					const prs: PrDashboardItem[] = [];
					const history: PrDashboardHistoryItem[] = [];
					let readyCount = 0;
					let blockedCount = 0;
					let inFlightCount = 0;

					for (const entry of filtered) {
						if (entry.state === "open") {
							if (prs.length >= limit) continue;
							const sortedChecks = (entry.checks ?? [])
								.map((check) => {
									const status = classifyCheckStatus(check.status, check.conclusion);
									return {
										name: redact(check.name),
										status,
										...(check.conclusion !== undefined
											? { conclusion: redact(check.conclusion) }
											: {}),
										...(check.checkRunId !== undefined ? { checkRunId: check.checkRunId } : {}),
										logAvailable: (check.logText?.length ?? 0) > 0 || status === "failed",
									} satisfies PrDashboardCheck;
								})
								.sort((a, b) => checkSortOrder(a.status) - checkSortOrder(b.status))
								.slice(0, PR_DASHBOARD_CHECKS_LIMIT);

							const failedChecksCount = sortedChecks.filter((c) => c.status === "failed").length;
							const pendingChecksCount = sortedChecks.filter((c) => c.status === "pending").length;
							const passingChecksCount = sortedChecks.filter((c) => c.status === "passing").length;
							const readiness = deriveReadiness(entry, failedChecksCount, pendingChecksCount);
							if (readiness === "ready") readyCount += 1;
							else if (readiness === "blocked") blockedCount += 1;
							else inFlightCount += 1;

							prs.push({
								prUrl: entry.prUrl,
								repo: redact(entry.repo),
								number: Math.max(1, Math.trunc(entry.number)),
								title: redact(entry.title),
								author: redact(entry.author ?? "unknown"),
								branch: redact(entry.branch ?? ""),
								baseBranch: redact(entry.baseBranch ?? "main"),
								headRefOid: entry.headRefOid ?? "",
								state: entry.state,
								draft: entry.draft === true,
								conflict: entry.conflict === true,
								readiness,
								reviewDecision: entry.reviewDecision ?? null,
								checks: sortedChecks,
								failedChecksCount,
								pendingChecksCount,
								passingChecksCount,
								...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
								...(entry.hostId !== undefined ? { hostId: entry.hostId } : {}),
								...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
								updatedAtMs: Math.max(0, Math.trunc(entry.updatedAtMs ?? nowMs)),
								checkedAtMs: Math.max(0, Math.trunc(entry.checkedAtMs ?? nowMs)),
							});
						} else if (p.includeHistory !== false && history.length < limit) {
							history.push({
								prUrl: entry.prUrl,
								repo: redact(entry.repo),
								number: Math.max(1, Math.trunc(entry.number)),
								title: redact(entry.title),
								outcome: entry.state === "merged" ? "merged" : "closed",
								mergedAtMs: Math.max(0, Math.trunc(entry.mergedAtMs ?? entry.updatedAtMs ?? nowMs)),
								...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
							});
						}
					}

					return fitDashboardBudget({
						fetchedAtMs: nowMs,
						readyCount,
						blockedCount,
						inFlightCount,
						openThreadCount,
						truncated: filtered.filter((e) => e.state === "open").length > prs.length,
						moreHistory: filtered.filter((e) => e.state !== "open").length > history.length,
						prs,
						history,
					});
				}),
			deps.store,
			prDashboardContracts["pr.dashboard"],
		),

		"pr.check_log": contracted(
			({ params, nowMs }) =>
				Effect.gen(function* () {
					const p = params as PrCheckLogParams;
					const entries = yield* loadStoredPrEntries(deps);
					const entry = entries.find((item) => item.prUrl === p.prUrl);
					if (!entry) {
						return yield* Effect.fail(
							new HostCallError({ code: "not_found", message: `PR ${p.prUrl} not found` }),
						);
					}
					const check = (entry.checks ?? []).find((c) => c.name === p.checkName);
					if (!check) {
						return yield* Effect.fail(
							new HostCallError({
								code: "not_found",
								message: `Check ${p.checkName} not found on ${p.prUrl}`,
							}),
						);
					}
					const status = classifyCheckStatus(check.status, check.conclusion);
					const redactedText = redact(
						check.logText ?? `No captured log output for ${check.name} (${check.status}).`,
					);
					const allLines = redactedText.split(/\r?\n/u);
					const query = p.query?.trim().toLowerCase() ?? "";
					const matchedLines: PrCheckLogLine[] = [];
					for (let idx = 0; idx < allLines.length; idx += 1) {
						const lineText = allLines[idx] ?? "";
						const isMatch = query.length === 0 || lineText.toLowerCase().includes(query);
						if (isMatch) {
							matchedLines.push({
								lineNumber: idx + 1,
								text: lineText,
								matched: query.length > 0,
							});
						}
					}
					const offset = Math.max(0, p.offset ?? 0);
					const limit = Math.min(500, p.limit ?? 200);
					const sliced = matchedLines.slice(offset, offset + limit);
					return {
						prUrl: entry.prUrl,
						checkName: redact(check.name),
						status,
						totalLines: allLines.length,
						totalMatches: matchedLines.length,
						truncated: offset + sliced.length < matchedLines.length,
						fetchedAtMs: nowMs,
						lines: sliced,
					} satisfies PrCheckLogResult;
				}),
			deps.store,
			prDashboardContracts["pr.check_log"],
		),

		"pr.merge": contracted(
			({ params, nowMs }) =>
				Effect.gen(function* () {
					const p = params as PrMergeParams;
					const entries = yield* loadStoredPrEntries(deps);
					const entry = entries.find((item) => item.prUrl === p.prUrl);
					if (!entry) {
						return yield* Effect.fail(
							new HostCallError({ code: "not_found", message: `PR ${p.prUrl} not found` }),
						);
					}
					const checkedAtMs = Math.max(0, Math.trunc(entry.checkedAtMs ?? p.lastCheckedAtMs));
					if (nowMs - p.lastCheckedAtMs > PR_FRESHNESS_GUARD_MS) {
						return {
							prUrl: entry.prUrl,
							status: "stale_checks",
							method: p.method,
							message: "PR check state is older than 10 minutes. Refresh before merging.",
							checkedAtMs,
						} satisfies PrMergeResult;
					}
					if (p.headRefOid && entry.headRefOid && p.headRefOid !== entry.headRefOid) {
						return {
							prUrl: entry.prUrl,
							status: "stale_checks",
							method: p.method,
							message: "PR head commit changed since checks were last viewed.",
							checkedAtMs,
						} satisfies PrMergeResult;
					}
					const checks = (entry.checks ?? []).map((c) =>
						classifyCheckStatus(c.status, c.conclusion),
					);
					const hasFailed = checks.some((c) => c === "failed");
					const hasPending = checks.some((c) => c === "pending");
					if (
						entry.conflict === true ||
						hasFailed ||
						entry.reviewDecision === "CHANGES_REQUESTED"
					) {
						return {
							prUrl: entry.prUrl,
							status: "blocked",
							method: p.method,
							message:
								entry.conflict === true
									? "Merge blocked by branch conflicts."
									: hasFailed
										? "Merge blocked by failing CI checks."
										: "Merge blocked by requested changes.",
							checkedAtMs,
						} satisfies PrMergeResult;
					}
					if (hasPending) {
						return {
							prUrl: entry.prUrl,
							status: "waiting_for_checks",
							method: p.method,
							message: "Waiting for required CI checks to complete.",
							checkedAtMs,
						} satisfies PrMergeResult;
					}
					const nextEntry: StoredPrEntry = {
						...entry,
						state: "merged",
						updatedAtMs: nowMs,
						checkedAtMs: nowMs,
						mergedAtMs: nowMs,
					};
					yield* deps.store
						.write((tx, txNowMs) => {
							const kvKey = `pr_snapshot:${entry.repo}#${entry.number}`;
							const raw = asRecord(nextEntry);
							tx.run(
								`INSERT INTO kv(key, value_json, revision, updated_ms)
								 VALUES (?, ?, 1, ?)
								 ON CONFLICT(key) DO UPDATE SET
									value_json = excluded.value_json,
									revision = revision + 1,
									updated_ms = excluded.updated_ms`,
								kvKey,
								JSON.stringify(raw),
								txNowMs,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));
					deps.publisher.publish(
						"host:threads",
						{ kind: "pr.merged", prUrl: entry.prUrl, method: p.method },
						{ nowMs },
					);
					return {
						prUrl: entry.prUrl,
						status: "merged",
						method: p.method,
						message: `Merged via ${p.method}.`,
						checkedAtMs: nowMs,
						mergedAtMs: nowMs,
					} satisfies PrMergeResult;
				}),
			deps.store,
			prDashboardContracts["pr.merge"],
		),
	};
};
