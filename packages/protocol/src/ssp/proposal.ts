import * as Schema from "effect/Schema";
import { ProposalRoleIdSchema, StageKind } from "../agents.ts";
import { NonEmptyText, ProfileSlug } from "../fields.ts";
import {
	DelegatedCapabilityGrantSchema,
	SetupProposalV2,
	SetupProposalV2Role,
} from "../frontstage.ts";
import { HarnessKindSchema, ThinkingLevelSchema } from "../harness-models.ts";
import {
	AccountIdString,
	HostIdString,
	InferenceProfileId,
	ProjectIdString,
	ThreadIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const ProposalEditedRole = args({
	id: NonEmptyText.check(Schema.isMaxLength(64)),
	roleId: Schema.optionalKey(ProposalRoleIdSchema),
	title: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(80))),
	stage: Schema.optionalKey(StageKind),
	harness: Schema.optionalKey(HarnessKindSchema),
	profileId: Schema.optionalKey(ProfileSlug),
	model: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(120))),
	effort: Schema.optionalKey(ThinkingLevelSchema),
	ownedPaths: Schema.optionalKey(
		Schema.Array(NonEmptyText.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(32)),
	),
	readOnly: Schema.optionalKey(Schema.Boolean),
});

export const ProposalLaunchParams = args({
	proposal: SetupProposalV2,
	accountId: Schema.optionalKey(AccountIdString),
	hostId: Schema.optionalKey(HostIdString),
	profileId: Schema.optionalKey(InferenceProfileId),
	sourceThreadId: Schema.optionalKey(ThreadIdString),
	baseBranch: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(160))),
	editedRoles: Schema.optionalKey(Schema.Array(ProposalEditedRole).check(Schema.isMaxLength(24))),
	addedRoles: Schema.optionalKey(Schema.Array(SetupProposalV2Role).check(Schema.isMaxLength(12))),
	removedRoleIds: Schema.optionalKey(
		Schema.Array(NonEmptyText.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(24)),
	),
});
export type ProposalLaunchParams = typeof ProposalLaunchParams.Type;

export const ProposalLaunchedMember = stored({
	id: NonEmptyText,
	roleId: ProposalRoleIdSchema,
	stage: StageKind,
	threadId: ThreadIdString,
	staffId: Schema.NullOr(NonEmptyText),
	harness: HarnessKindSchema,
	model: NonEmptyText,
	readOnly: Schema.Boolean,
	ownedPaths: Schema.Array(NonEmptyText),
	worktreePath: Schema.NullOr(NonEmptyText),
});
export type ProposalLaunchedMember = typeof ProposalLaunchedMember.Type;

export const ProposalLaunchResult = stored({
	proposalId: NonEmptyText,
	projectId: ProjectIdString,
	name: NonEmptyText,
	state: Schema.Literals(["preview", "confirmed", "active"]),
	digest: NonEmptyText,
	captainThreadId: Schema.NullOr(ThreadIdString),
	opsThreadId: ThreadIdString,
	baseBranch: Schema.NullOr(NonEmptyText),
	members: Schema.Array(ProposalLaunchedMember),
	grants: Schema.Array(DelegatedCapabilityGrantSchema),
});
export type ProposalLaunchResult = typeof ProposalLaunchResult.Type;

export const proposalContracts = {
	"proposal.launch": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: ProposalLaunchParams,
		result: ProposalLaunchResult,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
