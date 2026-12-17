import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { Hex64, NonEmptyText, NonNegInt } from "../fields.ts";
import { stored } from "../schema.ts";
import { ChannelPlatform, OptionalBodyView } from "../shapes.ts";

export const RP_PROTOCOL_VERSION = "1.0" as const;

export const RP_FEATURE_FORWARDED_CALLS = "rp.forwardedCalls" as const;

export const RP_FEATURE_THREAD_CONTINUE = "rp.threadContinue" as const;

export const RP_FEATURE_TOOLS_BOUNDARY = "tools-sandbox-boundary" as const;

export const rpLimits = Object.freeze({
	frameBytes: 64 * 1024 * 1024,
	entryPage: Object.freeze({ entries: 200, bytes: 1024 * 1024 }),
});

export class RpProtocolError extends Data.TaggedError("RpProtocolError")<{
	readonly code: number;
	readonly reason: string;
	readonly detail?: string;
}> {}

export const RpRunnerMode = Schema.Literals(["work", "view", "maint", "custody", "unknown"]);

export type RpRunnerMode = typeof RpRunnerMode.Type;

export const RpDeliveryClass = Schema.Literals([
	"interactive",
	"relayed",
	"visible",
	"warm",
	"metered",
	"unknown",
]);

export type RpDeliveryClass = typeof RpDeliveryClass.Type;

export const RpPlacementState = Schema.Literals([
	"here",
	"migrating_out",
	"released",
	"moved",
	"unknown",
]);

export type RpPlacementState = typeof RpPlacementState.Type;

export const RpWake = stored({ active: Schema.Boolean, at: Schema.optionalKey(NonNegInt) });

export type RpWake = typeof RpWake.Type;

export const RpCursor = stored({ epoch: NonNegInt, live: NonNegInt, head: NonNegInt });

export type RpCursor = typeof RpCursor.Type;

export const RpChannelApprovalPlatform = ChannelPlatform;

export const RpSender = stored({
	type: Schema.Literals(["device", "channel", "thread", "service", "scheduler", "unknown"]),
	id: Schema.String,
	approvalPlatform: Schema.optionalKey(RpChannelApprovalPlatform),
	localOwner: Schema.optionalKey(Schema.Literal(true)),
	localHostId: Schema.optionalKey(NonEmptyText),
	ownerChannelVerified: Schema.optionalKey(Schema.Boolean),
	mission: Schema.optionalKey(NonEmptyText),
});

export type RpSender = typeof RpSender.Type;

export const RpSubscription = stored({
	conversationId: NonNegInt,
	class: RpDeliveryClass,
	projectionId: Schema.optionalKey(NonEmptyText),
	relayPlan: Schema.optionalKey(Schema.Literals(["paid", "free"])),
	view: OptionalBodyView,
	from: Schema.optionalKey(NonNegInt),
	window: Schema.optionalKey(NonNegInt),
	docs: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type RpSubscription = typeof RpSubscription.Type;

export const RpContentPart = Schema.Union([
	stored({ type: Schema.Literal("text"), text: Schema.String }),
	stored({ type: Schema.Literal("image"), sha256: Schema.String, mediaType: Schema.String }),
	stored({ type: Schema.Literal("skill"), name: NonEmptyText, rev: Hex64 }),
]);

export type RpContentPart = typeof RpContentPart.Type;

export const RpUpload = stored({
	uploadPath: Schema.String,
	sha256: Schema.String,
	bytes: NonNegInt,
	mediaType: Schema.String,
	name: Schema.optionalKey(Schema.String),
});

export type RpUpload = typeof RpUpload.Type;

export const RpInteractionStatus = Schema.Literals([
	"open",
	"answered",
	"defaulted",
	"expired",
	"withdrawn",
	"declined",
	"cancelled",
	"superseded",
	"unknown",
]);

export type RpInteractionStatus = typeof RpInteractionStatus.Type;

export const RpInteractionHeader = stored({
	id: Schema.String,
	conversationId: NonNegInt,
	kind: Schema.Literals([
		"question",
		"approval",
		"plan_review",
		"elicitation",
		"decision",
		"unknown",
	]),
	audience: Schema.String,
	status: RpInteractionStatus,
	revision: NonNegInt,
	wait: Schema.Boolean,
	urgency: Schema.String,
	payloadDigest: Schema.String,
	callDigest: Schema.optionalKey(Hex64),
	createdMs: NonNegInt,
	expiresMs: Schema.optionalKey(NonNegInt),
	remindMs: Schema.optionalKey(NonNegInt),
	resolvedBy: Schema.optionalKey(Schema.String),
	resolvedVia: Schema.optionalKey(Schema.String),
	resolvedMs: Schema.optionalKey(NonNegInt),
});

export type RpInteractionHeader = typeof RpInteractionHeader.Type;

export const RpAdmissionPriority = Schema.Literals([
	"interactive",
	"aged",
	"project_staff",
	"background",
	"maintenance",
]);

export type RpAdmissionPriority = typeof RpAdmissionPriority.Type;

export const RpApplicationError = Schema.Union([
	stored({ code: Schema.Literal("not_authenticated") }),
	stored({
		code: Schema.Literals([
			"thread_not_bound",
			"no_session_on_host",
			"sign_in_required",
			"plan_usage_disabled",
			"authority_unreachable",
			"superseded",
			"closed",
			"idempotency_conflict",
			"migration_conflict",
			"stale_owner",
			"not_authorised",
			"read_only",
		]),
	}),
	stored({ code: Schema.Literal("refresh_not_ready"), retryAt: Schema.optionalKey(NonNegInt) }),
	stored({ code: Schema.Literal("transient"), retryAfterMs: Schema.optionalKey(NonNegInt) }),
	stored({ code: Schema.Literal("version_unsupported"), supported: Schema.Array(Schema.String) }),
	stored({ code: Schema.Literal("busy"), live: Schema.Array(Schema.String) }),
	stored({ code: Schema.Literal("commands_running"), cmdIds: Schema.Array(Schema.String) }),
	stored({ code: Schema.Literal("not_found"), what: Schema.String }),
	stored({ code: Schema.Literal("conflict"), current: Schema.Json }),
	stored({ code: Schema.Literal("too_large"), limit: NonNegInt, actual: NonNegInt }),
	stored({
		code: Schema.Literal("storage"),
		class: Schema.Literals(["busy", "full", "corrupt", "io", "fenced"]),
	}),
	stored({ code: Schema.Literal("unavailable"), retryAfterMs: NonNegInt }),
	stored({ code: Schema.Literal("overloaded"), retryAfterMs: NonNegInt }),
	stored({ code: Schema.Literal("internal"), ref: Schema.String }),
]);

export type RpApplicationError = typeof RpApplicationError.Type;

export const RpError = Schema.Union([
	stored({
		code: Schema.Literal(-32700),
		message: Schema.String,
		data: stored({ code: Schema.Literal("parse_error") }),
	}),
	stored({
		code: Schema.Literal(-32600),
		message: Schema.String,
		data: stored({ code: Schema.Literal("invalid_request") }),
	}),
	stored({
		code: Schema.Literal(-32601),
		message: Schema.String,
		data: stored({ code: Schema.Literal("unsupported") }),
	}),
	stored({
		code: Schema.Literal(-32602),
		message: Schema.String,
		data: stored({
			code: Schema.Literal("invalid"),
			path: Schema.Array(Schema.Union([Schema.String, NonNegInt])),
		}),
	}),
	stored({ code: Schema.Literal(-32000), message: Schema.String, data: RpApplicationError }),
]);

export type RpError = typeof RpError.Type;

export type RpMethodDirection = "runner_to_daemon" | "daemon_to_runner";

export interface RpMountDescriptor {
	readonly mountId: string;
	readonly owner: "daemon" | "runner";
	readonly allowedModes: readonly RpRunnerMode[];
	readonly preReadyAllowed: boolean;
	readonly methods: readonly string[];
}

export const RP_TELEMETRY_CONTENT_LIMIT = 262_144;

export interface RpMethodDescriptor {
	readonly name: string;
	readonly kind: "request" | "notification";
	readonly direction: RpMethodDirection;
	readonly allowedModes: readonly RpRunnerMode[];
	readonly preReadyAllowed: boolean;
	readonly mutation: boolean;
	readonly sinceMinor: number;
	readonly feature?: string;
	readonly params: Schema.Top;
	readonly result?: Schema.Top;
}
