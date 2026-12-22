import * as Schema from "effect/Schema";
import { AgentConnection, AgentHold, StageKind } from "../agents.ts";
import { NonEmptyText, NonNegInt, ProfileSlug } from "../fields.ts";
import { ExternalHarnessKindSchema, ThinkingLevelSchema } from "../harness-models.ts";
import { AccountIdString, HostIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const Scope = Schema.Union([AccountIdString, ProjectIdString]);
const Model = NonEmptyText.check(Schema.isMaxLength(120));
const AtOnce = IntAboveZero.check(Schema.isLessThanOrEqualTo(16));

const connectionKey = {
	hostId: HostIdString,
	harness: ExternalHarnessKindSchema,
	profileId: ProfileSlug,
};

export const AgentAccount = stored({
	connection: AgentConnection,
	here: Schema.Boolean,
	account: Schema.NullOr(NonEmptyText),
	atOnce: Schema.NullOr(AtOnce),
	imported: Schema.Boolean,
	allowed: Schema.Boolean,
});
export type AgentAccount = typeof AgentAccount.Type;

export const AgentFavorite = stored({ ...connectionKey, model: Model });
export type AgentFavorite = typeof AgentFavorite.Type;

const AgentChoice = args({
	...connectionKey,
	generation: IntAboveZero,
	model: Model,
	effort: Schema.optionalKey(ThinkingLevelSchema),
});

export const TeamPlan = stored({
	missionId: NonEmptyText,
	revision: IntAboveZero,
	showFirst: Schema.Boolean,
	stages: Schema.Array(
		stored({
			stage: StageKind,
			count: IntAboveZero,
			name: NonEmptyText,
			harness: NonEmptyText,
			connection: Schema.NullOr(
				stored({
					...connectionKey,
					model: Model,
					effort: Schema.NullOr(ThinkingLevelSchema),
					account: NonEmptyText,
				}),
			),
			hold: Schema.NullOr(AgentHold),
			decisionId: Schema.NullOr(NonEmptyText),
		}),
	),
});
export type TeamPlan = typeof TeamPlan.Type;

const Agents = stored({
	accounts: Schema.Array(AgentAccount),
	favorites: Schema.Array(AgentFavorite),
});

export const agentContracts = {
	"agents.list": {
		mutation: false,
		replay: "safe",
		params: args({
			scope: Schema.optionalKey(Scope),
			fresh: Schema.optionalKey(Schema.Boolean),
		}),
		result: Agents,
	},
	"agents.save": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			harness: ExternalHarnessKindSchema,
			profileId: Schema.optionalKey(ProfileSlug),
			label: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(40))),
			directory: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(1024))),
			atOnce: Schema.optionalKey(AtOnce),
		}),
		result: stored({ profileId: ProfileSlug }),
	},
	"agents.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ harness: ExternalHarnessKindSchema, profileId: ProfileSlug }),
		result: stored({ removed: Schema.Boolean }),
	},
	"agents.favorite": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...connectionKey, model: Model, on: Schema.Boolean }),
		result: stored({ favorites: Schema.Array(AgentFavorite) }),
	},
	"agents.allow": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Scope, ...connectionKey, allowed: Schema.Boolean }),
		result: stored({ allowed: Schema.Boolean }),
	},
	"agents.assign": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			missionId: NonEmptyText,
			stage: StageKind,
			revision: IntAboveZero,
			agent: Schema.NullOr(AgentChoice),
			remember: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ revision: IntAboveZero, changed: NonNegInt, kept: NonNegInt }),
	},
	"agents.thread": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadIdString }),
		result: stored({
			fixed: Schema.Boolean,
			agent: Schema.NullOr(
				stored({
					...connectionKey,
					model: Model,
					effort: Schema.NullOr(ThinkingLevelSchema),
					name: NonEmptyText,
				}),
			),
		}),
	},
	"agents.use": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, agent: Schema.NullOr(AgentChoice) }),
		result: stored({ appliesAt: NonEmptyText }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
