import * as Schema from "effect/Schema";
import { Hex64, NonEmptyText, NonNegInt, SettingSlug } from "../fields.ts";
import {
	HostIdString,
	InferenceProfileIdString,
	ProjectIdString,
	SecretHandleIdString,
} from "../ids.ts";
import { stored } from "../schema.ts";
import {
	ChannelPlatform,
	IntAboveZero,
	InteractionResolution,
	OptionalReferences,
} from "../shapes.ts";

export const AttentionCounts = stored({
	approvals: NonNegInt,
	questions: NonNegInt,
	planReviews: NonNegInt,
	secrets: NonNegInt,
	decisions: NonNegInt,
	oldestPendingAt: Schema.NullOr(NonNegInt),
	nextInteractionId: Schema.NullOr(Schema.String),
});

export const RunState = Schema.NullOr(
	stored({
		conversationId: NonNegInt,
		flags: stored({
			streaming: Schema.Boolean,
			tool: Schema.Boolean,
			compacting: Schema.Boolean,
			retrying: Schema.Boolean,
		}),
	}),
);

export const RunnerCommands = Schema.Array(
	stored({
		cmdId: Schema.String,
		taskId: NonNegInt,
		state: Schema.String,
		taskTerminal: Schema.Boolean,
	}),
);

export interface RpMethodContract {
	readonly kind: "request" | "notification";
	readonly mutation: boolean;
	readonly sinceMinor?: number;
	readonly feature?: string;
	readonly params: Schema.Top;
	readonly result?: Schema.Top;
}

export const DeliverySender = stored({
	type: Schema.String,
	id: Schema.String,
	approvalPlatform: Schema.optionalKey(ChannelPlatform),
	localOwner: Schema.optionalKey(Schema.Literal(true)),
	localHostId: Schema.optionalKey(HostIdString),
	ownerChannelVerified: Schema.optionalKey(Schema.Boolean),
});

const EntryData = stored({
	references: OptionalReferences,
	storedSecretHandles: Schema.optionalKey(Schema.Array(SecretHandleIdString)),
});

const StoredContentParts = Schema.Array(
	Schema.Union([
		stored({ type: Schema.Literal("text"), text: Schema.String }),
		stored({ type: Schema.Literal("image"), sha256: Schema.String, mediaType: Schema.String }),
		stored({ type: Schema.Literal("skill"), name: NonEmptyText, rev: Hex64 }),
	]),
);

export const DeliveryRecord = Schema.Union([
	stored({
		requestId: NonEmptyText,
		sender: DeliverySender,
		receipt: Schema.optionalKey(Schema.Literal("settled")),
		kind: Schema.Literals(["input", "wake", "message"]),
		payload: stored({
			conversationId: Schema.optionalKey(NonNegInt),
			content: StoredContentParts,
			data: EntryData,
			uploads: Schema.Array(
				stored({
					uploadPath: Schema.String,
					sha256: Schema.String,
					bytes: NonNegInt,
					mediaType: Schema.String,
					name: Schema.optionalKey(Schema.String),
				}),
			),
			whenBusy: Schema.Literals(["steer", "followUp"]),
			onAbort: Schema.optionalKey(Schema.Literals(["withdraw", "keep"])),
		}),
	}),
	stored({
		requestId: NonEmptyText,
		sender: DeliverySender,
		receipt: Schema.optionalKey(Schema.Literal("settled")),
		kind: Schema.Literal("write"),
		payload: stored({
			conversationId: Schema.optionalKey(NonNegInt),
			entry: stored({ kind: Schema.String, data: Schema.Unknown }).pipe(
				Schema.check(Schema.makeFilter((entry) => Object.hasOwn(entry, "data"))),
			),
		}),
	}),
	stored({
		requestId: NonEmptyText,
		sender: DeliverySender,
		receipt: Schema.optionalKey(Schema.Literal("settled")),
		kind: Schema.Literal("signal"),
		payload: stored({
			taskId: NonNegInt,
			signal: Schema.String,
			key: Schema.String,
			value: Schema.Unknown,
		}).pipe(Schema.check(Schema.makeFilter((payload) => Object.hasOwn(payload, "value")))),
	}),
	stored({
		requestId: NonEmptyText,
		sender: DeliverySender,
		receipt: Schema.optionalKey(Schema.Literal("settled")),
		kind: Schema.Literal("answer"),
		payload: stored({
			interactionId: Schema.String,
			revision: NonNegInt,
			answerId: Schema.String,
			resolution: InteractionResolution,
			resolvedBy: Schema.String,
			resolvedVia: Schema.String,
		}),
	}),
	stored({
		requestId: NonEmptyText,
		sender: DeliverySender,
		receipt: Schema.optionalKey(Schema.Literal("settled")),
		kind: Schema.Literal("abort"),
		payload: stored({
			conversationId: Schema.optionalKey(NonNegInt),
			run: Schema.optionalKey(Schema.String),
			by: DeliverySender,
			queue: Schema.Literals(["keep", "withdraw"]),
		}),
	}),
]);

export const OptionalActiveRuns = Schema.optionalKey(
	Schema.Array(
		stored({
			conversationId: IntAboveZero,
			runStart: IntAboveZero,
			workerAdmission: Schema.optionalKey(
				stored({
					binding: stored({
						projectId: ProjectIdString,
						hostId: HostIdString,
						placementEpoch: IntAboveZero,
						bindingRevision: IntAboveZero,
					}),
					startedAt: NonNegInt,
				}),
			),
		}),
	),
);

export const InferencePin = stored({
	profileId: InferenceProfileIdString,
	modelClass: Schema.String,
	model: NonEmptyText,
	effort: NonEmptyText,
	verbosity: Schema.String,
	reasoningSummary: Schema.String,
	v: Schema.Literal(1),
	route: Schema.String,
	serviceTier: Schema.Literal("standard"),
	cacheKey: NonEmptyText,
	prefixEpoch: NonNegInt,
	pinnedAt: NonNegInt,
	pinnedBy: Schema.String,
	pending: Schema.optionalKey(
		stored({
			profileId: Schema.optionalKey(InferenceProfileIdString),
			modelClass: Schema.optionalKey(Schema.String),
			model: Schema.optionalKey(NonEmptyText),
			effort: Schema.optionalKey(NonEmptyText),
			verbosity: Schema.optionalKey(Schema.String),
			reasoningSummary: Schema.optionalKey(Schema.String),
		}),
	),
});

export const OptionalStoredAccessGrant = Schema.optionalKey(
	stored({
		roots: Schema.optionalKey(
			Schema.Array(stored({ path: NonEmptyText, access: Schema.Literals(["read", "write"]) })),
		),
		domains: Schema.optionalKey(Schema.Array(NonEmptyText)),
		desktop: Schema.optionalKey(
			Schema.Array(Schema.Literals(["browser_signed_in", "computer", "personal_stores"])),
		),
	}),
);

export const AccessSetting = stored({
	profile: Schema.optionalKey(SettingSlug),
	level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
	add: OptionalStoredAccessGrant,
});
