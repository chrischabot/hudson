import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { ThinkingLevelSchema } from "../harness-models.ts";
import { InferenceProfileIdString, ProjectIdString } from "../ids.ts";
import { ModelRoleSchema, SpeedChoiceSchema, TitleChoiceSchema } from "../model-roles.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const RoleView = stored({
	role: ModelRoleSchema,
	model: stored({ slug: NonEmptyText, name: NonEmptyText }),
	available: Schema.Boolean,
	effort: ThinkingLevelSchema,
	autoEffort: ThinkingLevelSchema,
	efforts: Schema.Array(ThinkingLevelSchema),
	changed: Schema.Boolean,
});

const PolicyView = stored({
	revision: NonNegInt,
	account: Schema.NullOr(
		stored({
			profileId: InferenceProfileIdString,
			label: NonEmptyText,
			state: Schema.Literals(["ready", "reconnect", "limited", "not_eligible"]),
			retryAt: Schema.optionalKey(NonNegInt),
		}),
	),
	roles: Schema.Array(RoleView),
	models: Schema.Array(
		stored({ slug: NonEmptyText, name: NonEmptyText, efforts: Schema.Array(ThinkingLevelSchema) }),
	),
	speed: stored({
		choice: SpeedChoiceSchema,
		available: Schema.Boolean,
		perDay: Schema.NullOr(IntAboveZero),
		used: NonNegInt,
		resetsAt: NonNegInt,
		zone: NonEmptyText,
		limitHolds: Schema.Boolean,
	}),
	titles: TitleChoiceSchema,
});

const scope = { projectId: Schema.optionalKey(ProjectIdString) };

export const modelPolicyContracts = {
	"inference.policy.get": {
		mutation: false,
		replay: "safe",
		params: args(scope),
		result: PolicyView,
	},
	"inference.policy.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			...scope,
			revision: NonNegInt,
			speed: Schema.optionalKey(Schema.NullOr(SpeedChoiceSchema)),
			fastPerDay: Schema.optionalKey(Schema.NullOr(IntAboveZero)),
			titles: Schema.optionalKey(Schema.NullOr(TitleChoiceSchema)),
			role: Schema.optionalKey(
				args({
					role: ModelRoleSchema,
					model: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
					effort: Schema.optionalKey(Schema.NullOr(ThinkingLevelSchema)),
				}),
			),
		}),
		result: PolicyView,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
