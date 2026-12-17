import * as Schema from "effect/Schema";
import { Field, Sha256Digest } from "./executive-connectors.ts";
import { ProfileSlug } from "./fields.ts";
import { ExternalHarnessKindSchema, ThinkingLevelSchema } from "./harness-models.ts";
import { HostId, PositiveInt } from "./ids.ts";

const TEAM_STAGE_LIMIT = 12;
const Name = Schema.NonEmptyString.check(Schema.isMaxLength(120));
const Count = PositiveInt.check(Schema.isLessThanOrEqualTo(TEAM_STAGE_LIMIT));

export const StageKind = Schema.Literals(["build", "review"]);
export type StageKind = typeof StageKind.Type;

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
});
export type TeamStageRequest = typeof TeamStageRequest.Type;

export const TeamRequest = Schema.Struct({
	stages: Schema.Array(TeamStageRequest).check(Schema.isMaxLength(4)),
	show_first: Schema.optionalKey(Schema.Boolean),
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

export const AssignmentStage = Schema.Literals(["build", "integrate", "review"]);
