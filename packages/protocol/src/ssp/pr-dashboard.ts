import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { HostIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const PR_DASHBOARD_ROW_LIMIT = 100 as const;
export const PR_DASHBOARD_BYTE_LIMIT = 262_144 as const;
export const PR_DASHBOARD_OPEN_LIMIT = 1_000 as const;
export const PR_DASHBOARD_CHECKS_LIMIT = 60 as const;
export const PR_FRESHNESS_GUARD_MS = 600_000 as const;

export const PrCheckStatus = Schema.Literals(["passing", "pending", "failed"]);
export type PrCheckStatus = typeof PrCheckStatus.Type;

export const PrReadiness = Schema.Literals(["ready", "blocked", "in_flight"]);
export type PrReadiness = typeof PrReadiness.Type;

export const PrMergeMethod = Schema.Literals(["squash", "merge", "rebase"]);
export type PrMergeMethod = typeof PrMergeMethod.Type;

export const PrDashboardCheck = stored({
	name: NonEmptyText,
	status: PrCheckStatus,
	conclusion: Schema.optionalKey(Schema.String),
	checkRunId: Schema.optionalKey(Schema.String),
	logAvailable: Schema.Boolean,
});
export type PrDashboardCheck = typeof PrDashboardCheck.Type;

export const PrDashboardItem = stored({
	prUrl: NonEmptyText,
	repo: NonEmptyText,
	number: IntAboveZero,
	title: NonEmptyText,
	author: Schema.String,
	branch: Schema.String,
	baseBranch: Schema.String,
	headRefOid: Schema.String,
	state: Schema.Literals(["open", "merged", "closed"]),
	draft: Schema.Boolean,
	conflict: Schema.Boolean,
	readiness: PrReadiness,
	reviewDecision: Schema.NullOr(Schema.String),
	checks: Schema.Array(PrDashboardCheck),
	failedChecksCount: NonNegInt,
	pendingChecksCount: NonNegInt,
	passingChecksCount: NonNegInt,
	threadId: Schema.optionalKey(ThreadIdString),
	hostId: Schema.optionalKey(HostIdString),
	projectId: Schema.optionalKey(ProjectIdString),
	updatedAtMs: NonNegInt,
	checkedAtMs: NonNegInt,
});
export type PrDashboardItem = typeof PrDashboardItem.Type;

export const PrDashboardHistoryItem = stored({
	prUrl: NonEmptyText,
	repo: NonEmptyText,
	number: IntAboveZero,
	title: NonEmptyText,
	outcome: Schema.Literals(["merged", "closed"]),
	mergedAtMs: NonNegInt,
	threadId: Schema.optionalKey(ThreadIdString),
});
export type PrDashboardHistoryItem = typeof PrDashboardHistoryItem.Type;

export const PrDashboardParams = args({
	projectId: Schema.optionalKey(ProjectIdString),
	includeHistory: Schema.optionalKey(Schema.Boolean),
	limit: Schema.optionalKey(
		Schema.Int.pipe(
			Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(PR_DASHBOARD_ROW_LIMIT)),
		),
	),
});
export type PrDashboardParams = typeof PrDashboardParams.Type;

export const PrDashboardResult = stored({
	fetchedAtMs: NonNegInt,
	readyCount: NonNegInt,
	blockedCount: NonNegInt,
	inFlightCount: NonNegInt,
	openThreadCount: NonNegInt,
	truncated: Schema.Boolean,
	moreHistory: Schema.Boolean,
	prs: Schema.Array(PrDashboardItem),
	history: Schema.Array(PrDashboardHistoryItem),
});
export type PrDashboardResult = typeof PrDashboardResult.Type;

export const PrCheckLogParams = args({
	prUrl: NonEmptyText,
	checkName: NonEmptyText,
	query: Schema.optionalKey(Schema.String),
	offset: Schema.optionalKey(NonNegInt),
	limit: Schema.optionalKey(
		Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
	),
});
export type PrCheckLogParams = typeof PrCheckLogParams.Type;

export const PrCheckLogLine = stored({
	lineNumber: IntAboveZero,
	text: Schema.String,
	matched: Schema.Boolean,
});
export type PrCheckLogLine = typeof PrCheckLogLine.Type;

export const PrCheckLogResult = stored({
	prUrl: NonEmptyText,
	checkName: NonEmptyText,
	status: PrCheckStatus,
	totalLines: NonNegInt,
	totalMatches: NonNegInt,
	truncated: Schema.Boolean,
	fetchedAtMs: NonNegInt,
	lines: Schema.Array(PrCheckLogLine),
});
export type PrCheckLogResult = typeof PrCheckLogResult.Type;

export const PrMergeParams = args({
	prUrl: NonEmptyText,
	method: PrMergeMethod,
	headRefOid: Schema.optionalKey(Schema.String),
	lastCheckedAtMs: NonNegInt,
});
export type PrMergeParams = typeof PrMergeParams.Type;

export const PrMergeResult = stored({
	prUrl: NonEmptyText,
	status: Schema.Literals(["merged", "queued", "waiting_for_checks", "stale_checks", "blocked"]),
	method: PrMergeMethod,
	message: Schema.String,
	checkedAtMs: NonNegInt,
	mergedAtMs: Schema.optionalKey(NonNegInt),
});
export type PrMergeResult = typeof PrMergeResult.Type;

export const prDashboardContracts = {
	"pr.dashboard": {
		mutation: false,
		replay: "safe",
		params: PrDashboardParams,
		result: PrDashboardResult,
	},
	"pr.check_log": {
		mutation: false,
		replay: "safe",
		params: PrCheckLogParams,
		result: PrCheckLogResult,
	},
	"pr.merge": {
		mutation: true,
		replay: "idempotent_receipt",
		params: PrMergeParams,
		result: PrMergeResult,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
