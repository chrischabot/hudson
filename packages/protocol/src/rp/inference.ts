import * as Schema from "effect/Schema";
import { canonicalBytes, sha256Hex } from "../canonical.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { ThinkingLevelSchema } from "../harness-models.ts";
import { publicInferenceFieldsOnly } from "../hub.ts";
import {
	InferenceProfileIdString,
	PlanLeaseIdString,
	StopBudgetIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { ReplySpeedSchema, RunRecordSchema } from "../model-roles.ts";
import { args, stored } from "../schema.ts";
import {
	InferenceProxyUrl,
	IntAboveZero,
	OptionalNonNegNum,
	ProbeState,
	UnitInterval,
} from "../shapes.ts";
import { InferencePin, type RpMethodContract } from "./internal.ts";

const RpCredentialGrant = Schema.Struct({
	token: Schema.NonEmptyString,
	expiresAt: Schema.Int,
	tokenId: Schema.NonEmptyString,
	generation: Schema.Int,
	short: Schema.Boolean,
	route: Schema.Literals(["siwc", "loopback"]),
});

export const RpCredentialProof = Schema.Struct({
	...RpCredentialGrant.fields,
	key: Schema.Struct({
		kty: Schema.Literal("EC"),
		crv: Schema.Literal("P-256"),
		x: Schema.NonEmptyString,
		y: Schema.NonEmptyString,
	}),
	signature: Schema.NonEmptyString,
});

export function subscriptionGrantBytes(
	host: string,
	instance: string,
	thread: string,
	profile: string,
	challenge: string,
	grant: typeof RpCredentialGrant.Type,
) {
	return canonicalBytes([
		"hudson/rp/credential/v1",
		host,
		instance,
		thread,
		profile,
		challenge,
		grant.route,
		grant.tokenId,
		grant.generation,
		grant.expiresAt,
		grant.short,
		sha256Hex(grant.token),
	]);
}

const AdmissionOutcome = Schema.Union([
	stored({ denied: Schema.Literals(["auth_required", "usage_limit"]), detail: Schema.String }),
	stored({
		denied: Schema.Literal("budget"),
		detail: Schema.Literal("budget"),
		remainingBudget: Schema.Finite,
		cap: stored({
			id: StopBudgetIdString,
			scope: stored({
				kind: Schema.Literals(["thread", "staff", "project", "chief", "account"]),
				ref: Schema.optionalKey(Schema.String),
			}),
			window: Schema.Literals(["total", "hour", "day", "month", "run"]),
			unit: Schema.Literals(["credits", "tokens", "wakes", "runs_without_progress", "money"]),
			limit: Schema.Finite,
			action: Schema.Literals(["notify", "pause"]),
		}),
	}),
]);

export const inferenceContracts = {
	"inference.hostedSearch.settings": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({ enabled: Schema.Boolean }),
	},
	"inference.hostedSearch.audit": {
		kind: "request",
		mutation: true,
		params: stored({
			conversation: Schema.String.pipe(Schema.check(Schema.isPattern(/^[1-9]\d{0,15}$/))),
			itemId: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
			outcome: Schema.Literals(["done", "failed", "unknown"]),
			argsDigest: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
			preview: Schema.String.pipe(Schema.check(Schema.isMaxLength(1024))),
			requestId: UuidV7,
		}),
		result: stored({ recorded: Schema.Literal(true) }),
	},
	"mission.terminal": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: NonEmptyText,
			missionId: NonEmptyText,
			generation: NonNegInt,
			runId: Schema.optionalKey(NonEmptyText),
			outcome: NonEmptyText,
			summary: Schema.String,
			evidenceDigest: NonEmptyText,
		}),
		result: stored({ disposition: NonEmptyText }),
	},
	"mission.tool": {
		kind: "request",
		mutation: true,
		params: args({
			tool: NonEmptyText,
			args: Schema.Record(Schema.String, Schema.Json),
			taskId: NonNegInt,
			taskCreatedMs: NonNegInt,
			callId: NonEmptyText,
			missionId: NonEmptyText,
			generation: NonNegInt,
			runId: Schema.optionalKey(NonEmptyText),
		}),
		result: Schema.Record(Schema.String, Schema.Json),
	},
	"inference.capabilities": {
		kind: "request",
		mutation: false,
		params: args({ model: NonEmptyText }),
		result: stored({
			capabilities: Schema.Record(NonEmptyText, Schema.Literals(["yes", "no", "hold", "try"])),
		}),
	},
	"credential.token": {
		kind: "request",
		mutation: false,
		params: args({
			profileId: InferenceProfileIdString,
			threadId: ThreadIdString,
			challenge: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u)),
			minValidityMs: Schema.optionalKey(NonNegInt),
		}),
		result: RpCredentialProof,
	},
	"credential.unauthorized": {
		kind: "request",
		mutation: true,
		params: args({
			profileId: InferenceProfileIdString,
			tokenId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{16}$/u))),
			requestId: UuidV7,
		}),
		result: stored({
			tokenId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{16}$/u))),
			generation: NonNegInt,
			refreshed: Schema.Boolean,
		}),
	},
	"inference.context": {
		kind: "request",
		mutation: false,
		params: args({
			profileId: InferenceProfileIdString,
			model: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			),
			includeCacheForecast: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			threadUsageBudget: Schema.optionalKey(Schema.Boolean),
			proxy: Schema.optionalKey(InferenceProxyUrl),
			cacheForecast: Schema.optionalKey(
				stored({
					survivalByGap: Schema.Array(
						stored({ throughMs: NonNegInt, samples: IntAboveZero, warmProbability: UnitInterval }),
					),
					medianIdleGapMs: Schema.Record(
						Schema.String,
						Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
					),
					expectedOutputTokens: OptionalNonNegNum,
				}),
			),
			rates: Schema.optionalKey(
				stored({
					version: Schema.String,
					models: Schema.Record(
						Schema.String,
						stored({
							input: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
							cachedInput: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
							output: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
						}),
					),
				}),
			),
			models: Schema.Array(
				stored({
					slug: Schema.String,
					position: Schema.Finite,
					displayName: Schema.String,
					visibility: Schema.String,
					supportedInApi: Schema.optionalKey(Schema.Boolean),
					contextWindow: Schema.optionalKey(IntAboveZero),
					inputModalities: Schema.optionalKey(Schema.Array(Schema.String)),
					reasoningLevels: Schema.optionalKey(Schema.Array(Schema.String)),
					defaultReasoningLevel: Schema.optionalKey(Schema.String),
					raw: Schema.Record(Schema.String, Schema.Unknown),
				}),
			),
			capabilities: Schema.Record(Schema.String, Schema.Literals(["yes", "no", "hold", "try"])),
			limits: stored({
				maxInputTokens: IntAboveZero,
				cacheLifetimeMs: Schema.optionalKey(NonNegInt),
			}),
		}),
	},
	"inference.hold.current": {
		kind: "request",
		mutation: false,
		params: args({
			reason: Schema.Literals(["auth_required", "budget", "usage_limit"]),
			detail: Schema.optionalKey(Schema.Literal("background_consent")),
		}),
		result: stored({
			held: Schema.Boolean,
			consent: Schema.optionalKey(Schema.Literals(["missing", "granted"])),
		}),
	},
	"inference.hold.wait": {
		kind: "request",
		mutation: true,
		params: args({
			reason: Schema.Literals(["auth_required", "budget", "usage_limit"]),
			detail: Schema.optionalKey(Schema.Literal("background_consent")),
			requestId: UuidV7,
		}),
		result: stored({
			held: Schema.Boolean,
			consent: Schema.optionalKey(Schema.Literals(["missing", "granted"])),
		}),
	},
	"inference.availability": {
		kind: "request",
		mutation: false,
		params: args({ profileId: InferenceProfileIdString }),
		result: stored({ unavailable: Schema.Boolean }),
	},
	"inference.acquire": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: UuidV7,
			threadId: ThreadIdString,
			profileId: InferenceProfileIdString,
			runId: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			leaseClass: Schema.Literals([
				"interactive",
				"principal",
				"background",
				"utility",
				"compaction",
			]),
			agentKind: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
			purpose: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
			trigger: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
			model: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			foreground: Schema.optionalKey(Schema.Boolean),
			speed: Schema.optionalKey(ReplySpeedSchema),
			originEntryId: Schema.optionalKey(IntAboveZero),
			estimatedInputTokens: Schema.optionalKey(NonNegInt),
			threadTotals: Schema.optionalKey(
				args({
					credits: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
					tokens: NonNegInt,
				}),
			),
		}),
		result: Schema.Union([
			stored({
				denied: Schema.optionalKey(Schema.Never),
				planLeaseId: PlanLeaseIdString,
				expiresAt: NonNegInt,
				remainingBudget: Schema.optionalKey(Schema.Finite),
				attemptGeneration: Schema.optionalKey(NonNegInt),
				model: Schema.optionalKey(NonEmptyText),
				effort: Schema.optionalKey(ThinkingLevelSchema),
				serviceTier: Schema.optionalKey(Schema.Literal("fast")),
				run: Schema.optionalKey(RunRecordSchema),
			}),
			AdmissionOutcome,
		]),
	},
	"inference.renew": {
		kind: "request",
		mutation: true,
		params: args({
			planLeaseId: PlanLeaseIdString,
			threadTotals: Schema.optionalKey(
				args({
					credits: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
					tokens: NonNegInt,
				}),
			),
			estimatedInputTokens: Schema.optionalKey(NonNegInt),
			requestId: UuidV7,
		}),
		result: Schema.Union([
			stored({
				denied: Schema.optionalKey(Schema.Never),
				planLeaseId: Schema.optionalKey(PlanLeaseIdString),
				expiresAt: NonNegInt,
				remainingBudget: Schema.optionalKey(Schema.Finite),
			}),
			AdmissionOutcome,
		]),
	},
	"inference.release": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: UuidV7,
			planLeaseId: PlanLeaseIdString,
			outcome: Schema.Literals(["settled", "parked", "failed", "suspended"]),
			fast: Schema.optionalKey(
				args({
					requestId: UuidV7,
					served: Schema.Literals(["standard", "fast", "unconfirmed", "unsent"]),
				}),
			),
		}),
		result: stored({}),
	},
	"capability.learned": {
		kind: "request",
		mutation: true,
		params: args({
			profileId: Schema.optionalKey(InferenceProfileIdString),
			model: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			param: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(250))),
			customTool: Schema.optionalKey(Schema.Boolean),
			ttl12h: Schema.optionalKey(Schema.Boolean),
			route: Schema.optionalKey(Schema.Literal("siwc")),
			capability: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			),
			requestId: UuidV7,
		}),
		result: stored({}),
	},
	"inference.model.rebind": {
		kind: "request",
		mutation: true,
		params: args({
			current: InferencePin,
			cause: Schema.Literals(["withdrawn", "model_not_found"]),
			requestId: UuidV7,
		}),
		result: Schema.Union([
			stored({
				kind: Schema.Literal("rebound"),
				pin: InferencePin,
				dropEncryptedReasoning: Schema.Literal(true),
				notice: stored({ previousModel: Schema.String, model: Schema.String }),
			}),
			stored({
				kind: Schema.Literal("suspended"),
				reason: Schema.Literal("auth_required"),
				detail: Schema.Literal("model_unavailable"),
			}),
		]),
	},
	"inference.reasoning.epoch": {
		kind: "request",
		mutation: true,
		params: args({ current: InferencePin, requestId: UuidV7 }),
		result: InferencePin,
	},
	"inference.capability.epoch": {
		kind: "request",
		mutation: true,
		params: args({ current: InferencePin, requestId: UuidV7 }),
		result: InferencePin,
	},
	"inference.replay.ready": {
		kind: "request",
		mutation: true,
		params: args({
			world: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			route: Schema.Literal("replay"),
			mode: Schema.Literal("strict"),
			liveFallback: Schema.Literal(false),
			cassetteSha256: Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
			toolsHash: Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
			coreTools: Schema.Array(
				Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,127}$/u))),
			).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
			requestId: UuidV7,
		}),
		result: stored({}),
	},
	"inference.stream.begin": {
		kind: "request",
		mutation: true,
		params: args({
			profileId: InferenceProfileIdString,
			requestId: UuidV7,
			planLeaseId: Schema.optionalKey(PlanLeaseIdString),
		}),
		result: stored({ active: Schema.Boolean }),
	},
	"inference.stream.finish": {
		kind: "request",
		mutation: true,
		params: args({ profileId: InferenceProfileIdString, requestId: UuidV7 }),
		result: stored({}),
	},
	"inference.limitExceeded": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: UuidV7,
			profileId: InferenceProfileIdString,
			model: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			code: Schema.Literals([
				"subscription_sharing_usage_limit_exceeded",
				"subscription_sharing_workplace_individual_usage_limit_exceeded",
				"rate_limited",
			]),
			resetAt: Schema.optionalKey(NonNegInt),
			retryAfterMs: Schema.optionalKey(NonNegInt),
			attemptGeneration: Schema.optionalKey(NonNegInt),
		}),
		result: stored({}),
	},
	"inference.accessDenied": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: UuidV7,
			profileId: InferenceProfileIdString,
			tokenId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{16}$/u))),
			detail: Schema.Literals([
				"region_blocked",
				"sign_in_required",
				"app_not_enabled",
				"not_eligible",
			]),
		}),
		result: stored({}),
	},
	"inference.unavailable": {
		kind: "request",
		mutation: true,
		params: args({
			requestId: UuidV7,
			profileId: InferenceProfileIdString,
			code: Schema.Literals([
				"transient",
				"stream_lost",
				"subscription_sharing_user_unavailable",
				"subscription_sharing_usage_unavailable",
			]),
			retryAfterMs: Schema.optionalKey(NonNegInt),
			attemptGeneration: Schema.optionalKey(NonNegInt),
		}),
		result: stored({}),
	},
	"inference.changed": {
		kind: "notification",
		mutation: false,
		params: stored({
			type: Schema.optionalKey(Schema.Literal("inference.changed")),
			profileId: InferenceProfileIdString,
			catalogueRev: Schema.optionalKey(NonNegInt),
			limit: Schema.optionalKey(ProbeState),
			connection: Schema.optionalKey(Schema.String),
		}).pipe(Schema.check(Schema.makeFilter(publicInferenceFieldsOnly))),
	},
	"usage.ack": {
		kind: "notification",
		mutation: false,
		params: stored({ threadId: ThreadIdString, seq: NonNegInt }),
	},
	"usage.report": {
		kind: "notification",
		mutation: false,
		params: stored({
			kind: Schema.Literals(["request", "compaction", "wake", "tool"]),
			seq: IntAboveZero,
			row: Schema.Record(Schema.String, Schema.Unknown),
		}),
	},
	"inference.decide": {
		kind: "request",
		mutation: false,
		params: args({ request: Schema.Record(Schema.String, Schema.Unknown) }),
		result: stored({ result: Schema.Record(Schema.String, Schema.Unknown) }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
