import * as Schema from "effect/Schema";
import {
	CompactJws,
	CurrencyCode,
	IsoUtcDateTime,
	NonEmptyText,
	NonNegInt,
	ProfileSlug,
} from "../fields.ts";
import {
	HostIdString,
	ProjectIdString,
	ReviewIdString,
	SignInAttemptIdString,
	StaffIdString,
	StopBudgetIdString,
	ThreadIdString,
	WorkItemIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { HarnessAvailability, IntAboveZero, TrimmedText } from "../shapes.ts";
import { ProjectTotals } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";
import { HarnessThreadCreateParams, ThreadCreateResult } from "./thread.ts";

const UsageByTriggerAndModel = Schema.Array(
	args({
		trigger: TrimmedText,
		model: TrimmedText,
		credits: Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
		requests: NonNegInt,
		failedRequests: NonNegInt,
		inputTokens: NonNegInt,
		cachedInputTokens: NonNegInt,
		outputTokens: NonNegInt,
	}),
).pipe(
	Schema.check(
		Schema.makeFilter((rows) => {
			const seen = new Set<string>();
			return rows.every((row) => {
				const key = JSON.stringify([row.trigger, row.model]);
				if (
					seen.has(key) ||
					row.cachedInputTokens > row.inputTokens ||
					row.failedRequests > row.requests
				)
					return false;
				seen.add(key);
				return true;
			});
		}),
	),
);

const OptionalPayments = Schema.optionalKey(
	Schema.Array(
		stored({
			effectKey: TrimmedText,
			seat: Schema.Union([StaffIdString, Schema.Literals(["manager", "chief"])]),
			roleInstanceId: Schema.optionalKey(TrimmedText),
			workItemId: Schema.optionalKey(WorkItemIdString),
			merchant: Schema.optionalKey(TrimmedText),
			what: Schema.optionalKey(TrimmedText),
			minor: NonNegInt,
			currency: CurrencyCode,
			state: Schema.Literals(["settled", "unknown"]),
			at: NonNegInt,
		}),
	),
);

const OptionalCommittedSpend = Schema.optionalKey(
	Schema.Array(
		stored({
			window: Schema.Literals(["hour", "day", "month", "run", "total"]),
			from: IsoUtcDateTime,
			until: Schema.optionalKey(IsoUtcDateTime),
			currency: CurrencyCode,
			minor: NonNegInt,
			unpriced: NonNegInt,
			observedAt: NonNegInt,
			revision: IntAboveZero,
			threadId: Schema.optionalKey(ThreadIdString),
			runId: Schema.optionalKey(TrimmedText),
		}),
	),
);

export const harnessContracts = {
	"harness.list": {
		mutation: false,
		replay: "safe",
		feature: "harness.v1",
		params: args({}),
		result: stored({ harnesses: Schema.Array(HarnessAvailability) }),
	},
	"harness.probe": {
		mutation: false,
		replay: "safe",
		feature: "harness.v1",
		params: args({
			harness: Schema.Literals(["antigravity", "claude", "codex"]),
			profileId: Schema.optionalKey(ProfileSlug),
			force: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ availability: HarnessAvailability }),
	},
	"harness.thread.create": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: HarnessThreadCreateParams,
		result: ThreadCreateResult,
	},
	"harness.auth.start": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: args({
			harness: Schema.Literals(["antigravity", "claude", "codex"]),
			profileId: Schema.optionalKey(ProfileSlug),
			method: Schema.optionalKey(Schema.Literals(["stdin_code", "device_code", "loopback"])),
		}),
		result: stored({
			attemptId: SignInAttemptIdString,
			method: Schema.String,
			authorizeUrl: Schema.optionalKey(NonEmptyText),
			userCode: Schema.optionalKey(NonEmptyText),
			verificationUri: Schema.optionalKey(NonEmptyText),
			expiresAt: Schema.optionalKey(NonNegInt),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"harness.auth.complete": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: args({ attemptId: SignInAttemptIdString, code: Schema.optionalKey(NonEmptyText) }),
		result: stored({
			status: Schema.String,
			accountLabel: Schema.optionalKey(NonEmptyText),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"harness.auth.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: args({ attemptId: SignInAttemptIdString }),
		result: stored({ cancelled: Schema.Boolean }),
	},
	"harness.review.dispatch": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: args({
			threadId: ThreadIdString,
			reviewId: ReviewIdString,
			text: Schema.optionalKey(Schema.String),
			whenBusy: Schema.optionalKey(Schema.Literals(["steer", "followUp"])),
		}),
		result: stored({ dispatched: Schema.Boolean, submissionId: Schema.optionalKey(Schema.String) }),
	},
	"harness.review.dismiss": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "harness.v1",
		params: args({
			threadId: ThreadIdString,
			reviewId: ReviewIdString,
			reason: Schema.optionalKey(Schema.String),
		}),
		result: stored({ dismissed: Schema.Boolean }),
	},
	run_observed: {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({
				projectId: ProjectIdString,
				threadId: ThreadIdString,
				grantToken: CompactJws,
				runId: NonEmptyText,
				usedByTriggerAndModel: UsageByTriggerAndModel,
				committedSpend: OptionalCommittedSpend,
				payments: OptionalPayments,
				phase: Schema.Literal("started"),
				final: Schema.optionalKey(Schema.Literal(false)),
				facts: args({
					workerBinding: Schema.optionalKey(
						args({
							projectId: ProjectIdString,
							hostId: HostIdString,
							placementEpoch: IntAboveZero,
							bindingRevision: IntAboveZero,
						}),
					),
					change: Schema.optionalKey(
						args({
							kind: Schema.Literals(["code", "published"]),
							mechanical: Schema.optionalKey(Schema.Boolean),
							landed: Schema.optionalKey(Schema.Boolean),
						}),
					),
					startedAt: NonNegInt,
					workItemId: Schema.optionalKey(WorkItemIdString),
					deliveryDigest: Schema.optionalKey(TrimmedText),
					memory_used: Schema.optionalKey(Schema.Array(TrimmedText)),
					memoryAppliedVersion: Schema.optionalKey(NonNegInt),
					headRevision: Schema.optionalKey(TrimmedText),
					evidenceWritten: Schema.optionalKey(Schema.Boolean),
					recordWritten: Schema.optionalKey(Schema.Boolean),
					workspaceChanged: Schema.optionalKey(Schema.Boolean),
					approachFailure: Schema.optionalKey(
						Schema.Literals(["failed_check", "open_findings", "refused_landing"]),
					),
					restReason: Schema.optionalKey(
						Schema.Literals([
							"reported",
							"waiting_decision",
							"waiting_dependency",
							"waiting_external",
							"waiting_budget",
						]),
					),
					suspension: Schema.optionalKey(
						args({
							reason: Schema.Literal("budget"),
							at: NonNegInt,
							scope: Schema.Literals(["thread", "staff", "project", "chief", "account"]),
							capId: Schema.optionalKey(StopBudgetIdString),
						}),
					),
				}),
			}),
			args({
				projectId: ProjectIdString,
				threadId: ThreadIdString,
				grantToken: CompactJws,
				runId: NonEmptyText,
				usedByTriggerAndModel: UsageByTriggerAndModel,
				committedSpend: OptionalCommittedSpend,
				payments: OptionalPayments,
				phase: Schema.Literal("ended"),
				final: Schema.Literal(true),
				facts: args({
					workerBinding: Schema.optionalKey(
						args({
							projectId: ProjectIdString,
							hostId: HostIdString,
							placementEpoch: IntAboveZero,
							bindingRevision: IntAboveZero,
						}),
					),
					change: Schema.optionalKey(
						args({
							kind: Schema.Literals(["code", "published"]),
							mechanical: Schema.optionalKey(Schema.Boolean),
							landed: Schema.optionalKey(Schema.Boolean),
						}),
					),
					startedAt: NonNegInt,
					workItemId: Schema.optionalKey(WorkItemIdString),
					deliveryDigest: Schema.optionalKey(TrimmedText),
					memory_used: Schema.optionalKey(Schema.Array(TrimmedText)),
					memoryAppliedVersion: Schema.optionalKey(NonNegInt),
					headRevision: Schema.optionalKey(TrimmedText),
					evidenceWritten: Schema.optionalKey(Schema.Boolean),
					recordWritten: Schema.optionalKey(Schema.Boolean),
					workspaceChanged: Schema.optionalKey(Schema.Boolean),
					approachFailure: Schema.optionalKey(
						Schema.Literals(["failed_check", "open_findings", "refused_landing"]),
					),
					restReason: Schema.optionalKey(
						Schema.Literals([
							"reported",
							"waiting_decision",
							"waiting_dependency",
							"waiting_external",
							"waiting_budget",
						]),
					),
					suspension: Schema.optionalKey(
						args({
							reason: Schema.Literal("budget"),
							at: NonNegInt,
							scope: Schema.Literals(["thread", "staff", "project", "chief", "account"]),
							capId: Schema.optionalKey(StopBudgetIdString),
						}),
					),
					endedAt: NonNegInt,
					outcome: NonEmptyText,
				}),
			}),
		]),
		result: stored({ projectTotals: ProjectTotals }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
