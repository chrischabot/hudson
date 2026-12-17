import * as Schema from "effect/Schema";
import { AnyObject, NonEmptyText, NonNegInt } from "../fields.ts";
import { ReviewIdString, UuidV7 } from "../ids.ts";
import { stored } from "../schema.ts";
import { AnswerOutcome } from "../shapes.ts";
import { RpContentPart, RpSender, RpUpload } from "./common.ts";
import { DeliveryRecord, DeliverySender, type RpMethodContract } from "./internal.ts";

export const RpDeliveryInputPayload = stored({
	conversationId: Schema.optionalKey(NonNegInt),
	content: Schema.Array(RpContentPart),
	data: stored({
		references: Schema.optionalKey(Schema.Array(AnyObject)),
		storedSecretHandles: Schema.optionalKey(Schema.Array(NonEmptyText)),
	}),
	uploads: Schema.Array(RpUpload),
	whenBusy: Schema.Literals(["steer", "followUp"]),
	onAbort: Schema.optionalKey(Schema.Literals(["withdraw", "keep"])),
});

export const RpDeliveryWritePayload = stored({
	conversationId: Schema.optionalKey(NonNegInt),
	entry: stored({ kind: Schema.String, data: Schema.Unknown }),
});

export const RpDeliverySignalPayload = stored({
	taskId: NonNegInt,
	signal: Schema.String,
	key: Schema.String,
	value: Schema.Unknown,
});

export const RpDeliveryAnswerPayload = stored({
	interactionId: Schema.String,
	revision: NonNegInt,
	answerId: Schema.String,
	resolution: AnyObject,
	resolvedBy: Schema.String,
	resolvedVia: Schema.String,
});

export const RpDeliveryAbortPayload = stored({
	conversationId: Schema.optionalKey(NonNegInt),
	run: Schema.optionalKey(Schema.String),
	by: RpSender,
	queue: Schema.Literals(["keep", "withdraw"]),
});

const deliveryEnvelopeFields = {
	requestId: NonEmptyText,
	sender: RpSender,
	receipt: Schema.optionalKey(Schema.Literal("settled")),
};

export const RpDeliverItem = Schema.Union([
	stored({
		...deliveryEnvelopeFields,
		kind: Schema.Literals(["input", "wake", "message"]),
		payload: RpDeliveryInputPayload,
	}),
	stored({
		...deliveryEnvelopeFields,
		kind: Schema.Literal("write"),
		payload: RpDeliveryWritePayload,
	}),
	stored({
		...deliveryEnvelopeFields,
		kind: Schema.Literal("signal"),
		payload: RpDeliverySignalPayload,
	}),
	stored({
		...deliveryEnvelopeFields,
		kind: Schema.Literal("answer"),
		payload: RpDeliveryAnswerPayload,
	}),
	stored({
		...deliveryEnvelopeFields,
		kind: Schema.Literal("abort"),
		payload: RpDeliveryAbortPayload,
	}),
]);

export type RpDeliverItem = typeof RpDeliverItem.Type;

export const RpDeliverItemHeader = stored({
	...deliveryEnvelopeFields,
	kind: Schema.Literals(["input", "wake", "message", "write", "signal", "answer", "abort"]),
});

export const RpDeliverResult = Schema.Union([
	stored({
		result: Schema.Literals(["applied", "duplicate"]),
		kind: Schema.Literals(["input", "wake", "message"]),
		submissionId: Schema.String,
		placed: Schema.Literals(["run", "steer", "followUp"]),
		reviewHeld: Schema.optionalKey(Schema.Literal(true)),
		reviewId: Schema.optionalKey(NonEmptyText),
	}),
	stored({
		result: Schema.Literals(["applied", "duplicate"]),
		kind: Schema.Literal("write"),
		submissionId: Schema.String,
	}),
	stored({
		result: Schema.Literals(["applied", "duplicate", "closed"]),
		kind: Schema.Literal("signal"),
		signal: Schema.Literals(["delivered", "duplicate", "closed"]),
	}),
	stored({
		result: Schema.Literals(["applied", "duplicate"]),
		kind: Schema.Literal("answer"),
		answer: AnyObject,
	}),
	stored({
		result: Schema.Literals(["applied", "duplicate"]),
		kind: Schema.Literal("abort"),
		interrupt: Schema.optionalKey(Schema.Literals(["interrupted", "not_current"])),
	}),
	stored({
		result: Schema.Literals(["invalid", "closed", "not_found"]),
		code: Schema.optionalKey(Schema.Literal("upload_mismatch")),
		detail: Schema.optionalKey(Schema.String),
		path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, NonNegInt]))),
	}),
]);

export type RpDeliverResult = typeof RpDeliverResult.Type;

export const RpThreadDeliverParams = Schema.Union([
	stored({ deliveries: Schema.Array(RpDeliverItem) }),
	stored({ body: Schema.Literal("payloads"), deliveries: Schema.Array(RpDeliverItemHeader) }),
]);

export const RpThreadDeliverResult = stored({ results: Schema.Array(RpDeliverResult) });

export const deliveryContracts = {
	"submission.settled": {
		kind: "notification",
		mutation: false,
		params: stored({ requestId: Schema.String, status: Schema.String, acted: Schema.Boolean }),
	},
	"thread.deliver": {
		kind: "request",
		mutation: true,
		params: Schema.Union([
			stored({
				deliveries: Schema.Array(DeliveryRecord),
				body: Schema.optionalKey(Schema.Never),
				requestId: UuidV7,
			}),
			stored({
				body: Schema.Literal("payloads"),
				deliveries: Schema.Array(
					stored({
						requestId: NonEmptyText,
						sender: DeliverySender,
						receipt: Schema.optionalKey(Schema.Literal("settled")),
						kind: Schema.Literals([
							"input",
							"wake",
							"message",
							"write",
							"signal",
							"answer",
							"abort",
						]),
						payload: Schema.optionalKey(Schema.Never),
					}),
				),
				requestId: UuidV7,
			}),
		]),
		result: stored({
			results: Schema.Array(
				Schema.Union([
					Schema.Union([
						stored({
							result: Schema.Literals(["applied", "duplicate"]),
							kind: Schema.Literals(["input", "wake", "message"]),
							submissionId: Schema.String,
							placed: Schema.Literals(["run", "steer", "followUp"]),
							reviewHeld: Schema.optionalKey(Schema.Literal(true)),
							reviewId: Schema.optionalKey(ReviewIdString),
						}),
						stored({
							result: Schema.Literals(["applied", "duplicate"]),
							kind: Schema.Literal("write"),
							submissionId: Schema.String,
						}),
						stored({
							result: Schema.Literals(["applied", "duplicate", "closed"]),
							kind: Schema.Literal("signal"),
							signal: Schema.Literals(["delivered", "duplicate", "closed"]),
						}),
						stored({
							result: Schema.Literals(["applied", "duplicate"]),
							kind: Schema.Literal("answer"),
							answer: AnswerOutcome,
						}),
						stored({
							result: Schema.Literals(["applied", "duplicate"]),
							kind: Schema.Literal("abort"),
							interrupt: Schema.optionalKey(Schema.Literals(["interrupted", "not_current"])),
						}),
					]),
					stored({
						result: Schema.Literals(["invalid", "closed", "not_found"]),
						code: Schema.optionalKey(Schema.Literal("upload_mismatch")),
						kind: Schema.optionalKey(Schema.Never),
						detail: Schema.optionalKey(Schema.String),
						path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, NonNegInt]))),
					}),
				]),
			),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
