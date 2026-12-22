import * as Schema from "effect/Schema";
import { Field, Sha256Digest } from "./executive-connectors.ts";
import { ProfileSlug } from "./fields.ts";
import { ExternalHarnessKindSchema, ThinkingLevelSchema } from "./harness-models.ts";
import { HostId, PositiveInt } from "./ids.ts";

const TEAM_STAGE_LIMIT = 12;
const Name = Schema.NonEmptyString.check(Schema.isMaxLength(120));
const Count = PositiveInt.check(Schema.isLessThanOrEqualTo(TEAM_STAGE_LIMIT));

export const STAGE_KINDS = [
	"research",
	"plan",
	"design",
	"build",
	"write",
	"analyze",
	"ops",
	"integrate",
	"review",
	"verify",
] as const;
export const StageKind = Schema.Literals(STAGE_KINDS);
export type StageKind = typeof StageKind.Type;

export const DELIVERABLE_KINDS = [
	"code_diff",
	"pr",
	"brief",
	"artifact",
	"decision",
	"design_spec",
	"report",
	"runbook",
	"verification",
] as const;
export const DeliverableKind = Schema.Literals(DELIVERABLE_KINDS);
export type DeliverableKind = typeof DeliverableKind.Type;

const AUTHORED_ROLE_LIST = [
	"backend-engineer",
	"frontend-engineer",
	"full-stack-engineer",
	"designer",
	"reviewer",
	"accountant",
	"social-media-manager",
	"product-manager",
	"marketing-lead",
	"business-operations",
	"support-lead",
	"content-writer",
	"researcher",
	"project-manager",
	"chief-of-staff",
	"e-commerce-manager",
	"website-manager",
] as const;

const AuthoredRoleIdSchema = Schema.Literals(AUTHORED_ROLE_LIST);

const CustomRoleIdSchema = Schema.String.check(
	Schema.isPattern(/^custom:[a-z0-9][a-z0-9_-]{0,55}$/u),
);

export const ProposalRoleIdSchema = Schema.Union([
	AuthoredRoleIdSchema,
	Schema.Literals(["manager", "ops"]),
	CustomRoleIdSchema,
]);

export const AgentRef = Schema.Struct({
	harness: ExternalHarnessKindSchema,
	profileId: ProfileSlug,
	generation: PositiveInt,
	model: Name,
	effort: Schema.optionalKey(ThinkingLevelSchema),
});
export type AgentRef = typeof AgentRef.Type;

export const TeamStageRequest = Schema.Struct({
	stage: StageKind,
	count: Count,
	agent: Schema.optionalKey(Name),
	on: Schema.optionalKey(Schema.Array(Name).check(Schema.isMaxLength(2))),
	reasoning_effort: Schema.optionalKey(ThinkingLevelSchema),
	dependsOn: Schema.optionalKey(
		Schema.Array(StageKind).check(Schema.isMaxLength(TEAM_STAGE_LIMIT)),
	),
	deliverableKind: Schema.optionalKey(DeliverableKind),
	roleId: Schema.optionalKey(ProposalRoleIdSchema),
	title: Schema.optionalKey(Name),
	ownedPaths: Schema.optionalKey(Schema.Array(Field).check(Schema.isMaxLength(32))),
	readOnly: Schema.optionalKey(Schema.Boolean),
	baseBranch: Schema.optionalKey(Name),
});
export type TeamStageRequest = typeof TeamStageRequest.Type;

export const TeamRequest = Schema.Struct({
	stages: Schema.Array(TeamStageRequest).check(Schema.isMaxLength(TEAM_STAGE_LIMIT)),
	show_first: Schema.optionalKey(Schema.Boolean),
	baseBranch: Schema.optionalKey(Name),
});
export type TeamRequest = typeof TeamRequest.Type;

const AGENT_HOLDS = [
	"choose",
	"approve",
	"sign_in",
	"limited",
	"missing",
	"model",
	"effort",
	"offline",
	"queued",
] as const;
export const AgentHold = Schema.Literals(AGENT_HOLDS);
export type AgentHold = typeof AgentHold.Type;

export const AgentModel = Schema.Struct({
	slug: Name,
	name: Name,
	family: Schema.optionalKey(Name),
	efforts: Schema.Array(ThinkingLevelSchema),
});
export type AgentModel = typeof AgentModel.Type;

export const AgentConnection = Schema.Struct({
	hostId: HostId,
	hostName: Name,
	harness: ExternalHarnessKindSchema,
	profileId: ProfileSlug,
	generation: PositiveInt,
	label: Name,
	state: Schema.Literals(["ready", "sign_in", "limited", "missing"]),
	isolation: Schema.Literals(["enforced", "advisory"]),
	defaultModel: Schema.NullOr(Name),
	models: Schema.Array(AgentModel).check(Schema.isMaxLength(64)),
});
export type AgentConnection = typeof AgentConnection.Type;

const Finding = Schema.Struct({
	id: Field,
	severity: Schema.Literals(["blocking", "non_blocking"]),
	consequence: Field,
	reproduction: Schema.optionalKey(Field),
	location: Schema.optionalKey(Field),
});
export const MissionReview = Schema.Struct({
	digest: Sha256Digest,
	disposition: Schema.Literals(["approved", "changes_requested", "approved_with_caveats"]),
	findings: Schema.Array(Finding).check(Schema.isMaxLength(24)),
	caveats: Schema.Array(
		Schema.Struct({ id: Field, summary: Field, resolved: Schema.Boolean }),
	).check(Schema.isMaxLength(12)),
});
export type MissionReview = typeof MissionReview.Type;

export const AssignmentStage = StageKind;
export type AssignmentStage = StageKind;
