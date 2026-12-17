import * as Schema from "effect/Schema";
import { THINKING_LEVELS, type ThinkingLevel, ThinkingLevelSchema } from "./harness-models.ts";
import { stored } from "./schema.ts";

const MODEL_ROLES = ["conversation", "work", "browser"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export const ModelRoleSchema = Schema.Literals(MODEL_ROLES);

export const SpeedChoiceSchema = Schema.Literals(["standard", "conversation", "all"]);
export const ReplySpeedSchema = Schema.Literals(["standard", "fast"]);
export type ReplySpeed = typeof ReplySpeedSchema.Type;
export const TitleChoiceSchema = Schema.Literals(["local", "pro", "mini"]);

export const ROLE_DEFAULTS: Readonly<
	Record<ModelRole, { readonly family: "pro" | "vision"; readonly effort: ThinkingLevel }>
> = {
	conversation: { family: "pro", effort: "medium" },
	work: { family: "pro", effort: "high" },
	browser: { family: "vision", effort: "low" },
};

export const PURPOSE_EFFORT = {
	guard: "high",
	memory: "medium",
	triage: "medium",
	summary: "medium",
	probe: "low",
	mcp_sampling: "medium",
	title: "low",
} as const satisfies Readonly<Record<string, ThinkingLevel>>;

const RoleOverrideSchema = stored({
	model: Schema.optionalKey(Schema.NonEmptyString),
	effort: Schema.optionalKey(ThinkingLevelSchema),
});
export const ModelPolicySchema = stored({
	speed: Schema.optionalKey(SpeedChoiceSchema),
	fastPerDay: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	fastZone: Schema.optionalKey(Schema.NonEmptyString),
	titles: Schema.optionalKey(TitleChoiceSchema),
	roles: Schema.optionalKey(
		stored({
			conversation: Schema.optionalKey(RoleOverrideSchema),
			work: Schema.optionalKey(RoleOverrideSchema),
			browser: Schema.optionalKey(RoleOverrideSchema),
		}),
	),
});
export type ModelPolicy = typeof ModelPolicySchema.Type;

export const RunRecordSchema = stored({
	role: ModelRoleSchema,
	effort: ThinkingLevelSchema,
	speed: ReplySpeedSchema,
	served: Schema.optionalKey(Schema.Literals(["standard", "fast", "unconfirmed"])),
	note: Schema.optionalKey(Schema.Literals(["fast_unavailable", "fast_limit", "fast_unverified"])),
});
export type RunRecord = typeof RunRecordSchema.Type;

export const servedSpeed = (tier: string | undefined): NonNullable<RunRecord["served"]> =>
	tier === "fast" || tier === "priority"
		? "fast"
		: tier === "default" || tier === "standard"
			? "standard"
			: "unconfirmed";

export const offeredEffort = (
	offered: readonly ThinkingLevel[],
	wanted: ThinkingLevel,
	explicit: boolean,
): ThinkingLevel | undefined => {
	if (offered.includes(wanted)) return wanted;
	if (explicit) return undefined;
	const from = THINKING_LEVELS.indexOf(wanted);
	return THINKING_LEVELS.slice(from).find((level) => offered.includes(level));
};
