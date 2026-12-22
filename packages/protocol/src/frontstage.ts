import * as Schema from "effect/Schema";
import { DeliverableKind, ProposalRoleIdSchema, STAGE_KINDS, StageKind } from "./agents.ts";
import { CurrencyCode, Domain, Field } from "./executive-connectors.ts";
import { HarnessKindSchema, ThinkingLevelSchema } from "./harness-models.ts";
import {
	HostId,
	InferenceProfileId,
	NonNegativeInt,
	PositiveInt,
	ProjectId,
	ThreadId,
} from "./ids.ts";

export const DailyWatchTimes = Schema.Array(
	Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 })),
).check(Schema.isMinLength(1), Schema.isMaxLength(24));
export function nextDailyWatchTime(after: number, minutes: readonly number[]) {
	const midnight = Math.floor(after / 86400000) * 86400000;
	return Math.min(
		...minutes.map((minute) => {
			const today = midnight + minute * 60000;
			return today > after ? today : today + 86400000;
		}),
	);
}
const SetupProposalWatch = Schema.Struct({
	domain: Domain,
	source: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
	intervalMinutes: Schema.NullOr(PositiveInt),
});
export const SetupProposal = Schema.Struct({
	name: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
	watches: Schema.Array(SetupProposalWatch).check(Schema.isMaxLength(24)),
});

export const SetupProposalV2Role = Schema.Struct({
	id: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
	roleId: ProposalRoleIdSchema,
	title: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(80))),
	stage: StageKind,
	harness: Schema.optionalKey(HarnessKindSchema),
	model: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(120))),
	effort: Schema.optionalKey(ThinkingLevelSchema),
	ownedPaths: Schema.optionalKey(Schema.Array(Field).check(Schema.isMaxLength(32))),
	readOnly: Schema.optionalKey(Schema.Boolean),
	rationale: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(240))),
});
export type SetupProposalV2Role = typeof SetupProposalV2Role.Type;

export const SetupProposalV2Stage = Schema.Struct({
	stage: StageKind,
	count: PositiveInt.check(Schema.isLessThanOrEqualTo(12)),
	dependsOn: Schema.Array(StageKind).check(Schema.isMaxLength(STAGE_KINDS.length)),
	deliverableKind: DeliverableKind,
});
export type SetupProposalV2Stage = typeof SetupProposalV2Stage.Type;

export const SetupProposalV2 = Schema.Struct({
	version: Schema.Literal(2),
	name: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
	goal: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
	baseBranch: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
	autoCaptain: Schema.optionalKey(Schema.Boolean),
	showFirst: Schema.optionalKey(Schema.Boolean),
	roles: Schema.Array(SetupProposalV2Role).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
	stages: Schema.Array(SetupProposalV2Stage).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
	watches: Schema.optionalKey(Schema.Array(SetupProposalWatch).check(Schema.isMaxLength(24))),
});
export type SetupProposalV2 = typeof SetupProposalV2.Type;

export const DelegatedCapabilityGrantSchema = Schema.Struct({
	grantId: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
	scope: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
	missionId: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
	threadId: ThreadId,
	roleId: ProposalRoleIdSchema,
	stage: StageKind,
	readOnly: Schema.Boolean,
	ownedPaths: Schema.Array(Field).check(Schema.isMaxLength(64)),
	planBuilt: Schema.Boolean,
	planRevision: Schema.optionalKey(PositiveInt),
	baseBranch: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
	worktreePath: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(1024))),
	expiresMs: NonNegativeInt,
	revoked: Schema.Boolean,
});
export type DelegatedCapabilityGrant = typeof DelegatedCapabilityGrantSchema.Type;

const CoordinatorWorkerStateSchema = Schema.Struct({
	threadId: Schema.NonEmptyString,
	roleId: Schema.NonEmptyString,
	worktreePath: Schema.NullOr(Schema.String),
	ownedPaths: Schema.Array(Schema.String),
	status: Schema.Literals(["working", "waiting_review", "blocked", "paused", "settled"]),
	nextGate: Schema.NullOr(Schema.String),
	waitingSinceMs: Schema.NullOr(Schema.Finite),
});

export const CoordinatorStateDocSchema = Schema.Struct({
	revision: NonNegativeInt,
	integrationBranch: Schema.NullOr(Schema.String),
	pausedResumeOrder: Schema.NullOr(Schema.String),
	workers: Schema.Array(CoordinatorWorkerStateSchema).check(Schema.isMaxLength(64)),
	openGates: Schema.Array(Schema.String).check(Schema.isMaxLength(64)),
	notes: Schema.String.check(Schema.isMaxLength(8192)),
});
export type CoordinatorStateDoc = typeof CoordinatorStateDocSchema.Type;
const ConsentTerm = Schema.NonEmptyString.check(Schema.isMaxLength(160));
const ConsentList = Schema.Array(ConsentTerm).check(Schema.isMinLength(1), Schema.isMaxLength(8));
export const SetupLectureConsent = Schema.Struct({
	merchant: ConsentTerm,
	recipients: ConsentList,
	fields: ConsentList,
	body: ConsentTerm,
	terms: ConsentTerm,
	currency: CurrencyCode,
	limit: PositiveInt.check(Schema.isLessThanOrEqualTo(32)),
	expiresMs: PositiveInt,
});
export const SetupCard = Schema.Struct({
	id: Schema.String,
	projectId: ProjectId,
	accountId: Schema.String,
	issuerScope: Schema.optionalKey(Schema.String),
	watches: Schema.Array(
		Schema.Struct({
			domain: Domain,
			limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
			intervalMinutes: PositiveInt,
			timesUtc: Schema.optionalKey(DailyWatchTimes),
			filters: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						attribute: Schema.NonEmptyString,
						test: Schema.Literals(["eq", "gte", "lte"]),
						value: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
					}),
				).check(Schema.isMaxLength(8)),
			),
		}),
	),
	inspections: Schema.Array(
		Schema.Literals([
			"mission_progress",
			"review_evidence",
			"backup_proof",
			"support_queue",
			"research_sources",
			"account_reconciliation",
		]),
	),
	name: Schema.String,
	goal: Schema.String,
	host: HostId,
	profile: InferenceProfileId,
	roles: Schema.Array(
		Schema.Struct({
			role: ProposalRoleIdSchema,
			thread: ThreadId,
			family: Schema.String,
			stage: Schema.optionalKey(StageKind),
			harness: Schema.optionalKey(HarnessKindSchema),
			ownedPaths: Schema.optionalKey(Schema.Array(Field).check(Schema.isMaxLength(32))),
			readOnly: Schema.optionalKey(Schema.Boolean),
			baseBranch: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
		}),
	),
	stages: Schema.optionalKey(Schema.Array(SetupProposalV2Stage).check(Schema.isMaxLength(12))),
	baseBranch: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
	clarifications: Schema.optionalKey(Schema.Array(Schema.String)),
	lectureConsent: Schema.optionalKey(SetupLectureConsent),
	omittedAuthority: Schema.optionalKey(Schema.Array(Schema.String)),
	sweepMinutes: PositiveInt,
	idleMinutes: PositiveInt,
	spendMinor: Schema.Literal(0),
	externalActions: Schema.Literal("owner_approval"),
});
export type SetupCard = typeof SetupCard.Type;
export const Backstage = Schema.Struct({
	page: Schema.optionalKey(Schema.Int),
	hasMore: Schema.optionalKey(Schema.Boolean),
	missions: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			generation: PositiveInt,
			state: Schema.String,
			brief: Schema.String,
			thread: ThreadId,
		}),
	),
	roster: Schema.Array(
		Schema.Struct({
			thread: ThreadId,
			role: Schema.String,
			state: Schema.String,
			title: Schema.optionalKey(Schema.NullOr(Schema.String)),
			charter: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	memory: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			subject: Schema.String,
			text: Schema.String,
			revision: PositiveInt,
			page: Schema.NullOr(Schema.String),
			canUndo: Schema.Int,
		}),
	),
	documents: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				version: Schema.Int,
				text: Schema.String,
				truncated: Schema.Boolean,
				updatedMs: Schema.Int,
			}),
		),
	),
	redactions: Schema.Int,
	pendingMirrors: Schema.Int,
	evidence: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			title: Schema.String,
			thread: Schema.String,
			digest: Schema.String,
		}),
	),
});
export type Backstage = typeof Backstage.Type;
export const InspectorPage = Schema.Struct({
	subjectId: Schema.optionalKey(Schema.String),
	diff: Schema.optionalKey(
		Schema.Struct({ id: Schema.String, before: Schema.String, after: Schema.String }),
	),
	title: Schema.String,
	text: Schema.String,
	next: Schema.NullOr(Schema.Int),
	charOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type InspectorPage = typeof InspectorPage.Type;
export const SetupState = Schema.Struct({
	createdMs: Schema.Int,
	card: SetupCard,
	digest: Schema.String,
	state: Schema.Literals(["preview", "confirmed", "active"]),
});
export type SetupState = typeof SetupState.Type;
export const LogPlacement = Schema.Struct({
	scope: Schema.String,
	thread: ThreadId,
	host: HostId,
	epoch: PositiveInt,
	charOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type LogPlacement = typeof LogPlacement.Type;

export function validateSetupProposalV2Constraints(proposal: SetupProposalV2): string | null {
	const set = new Set(proposal.stages.map((s) => s.stage));
	if (set.size !== proposal.stages.length) return "Duplicate stage in stages array.";
	const deg = new Map<string, number>(proposal.stages.map((s) => [s.stage, 0]));
	const adj = new Map<string, string[]>(proposal.stages.map((s) => [s.stage, []]));
	for (const s of proposal.stages) {
		for (const dep of s.dependsOn) {
			if (!set.has(dep) || dep === s.stage) return `Invalid stage dependency '${dep}'.`;
			adj.get(dep)?.push(s.stage);
			deg.set(s.stage, (deg.get(s.stage) ?? 0) + 1);
		}
	}
	const q = proposal.stages.filter((s) => !deg.get(s.stage)).map((s) => s.stage);
	for (const cur of q) {
		for (const next of adj.get(cur) ?? []) {
			const rem = (deg.get(next) ?? 0) - 1;
			deg.set(next, rem);
			if (rem === 0) q.push(next as (typeof proposal.stages)[number]["stage"]);
		}
	}
	if (q.length !== proposal.stages.length) return "Stage dependsOn graph contains a cycle.";
	const writers: { id: string; paths: readonly string[] }[] = [];
	for (const role of proposal.roles) {
		const ro = role.roleId === "reviewer" || role.stage === "review" || role.readOnly === true;
		const paths = role.ownedPaths ?? [];
		if (ro && paths.length > 0)
			return `Reviewer or readOnly role '${role.id}' cannot own write paths.`;
		if (!ro && paths.length > 0) {
			if (
				writers.some((w) =>
					paths.some((p) =>
						w.paths.some(
							(qPath) =>
								!p ||
								!qPath ||
								p === qPath ||
								p.startsWith(`${qPath}/`) ||
								qPath.startsWith(`${p}/`),
						),
					),
				)
			)
				return `Role '${role.id}' ownedPaths overlap with another writer.`;
			writers.push({ id: role.id, paths });
		}
	}
	return null;
}

export function hostedRoomOrigin(binding: string, zone: string) {
	const url = new URL(zone);
	if (
		!/^[0-9a-f]{64}$/u.test(binding) ||
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error("Invalid room zone or binding.");
	url.hostname = `r-${binding.slice(0, 48)}.${url.hostname}`;
	return url.origin;
}
