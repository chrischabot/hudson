import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { stored } from "../schema.ts";
import { OptionalBodyView } from "../shapes.ts";
import { SspDeliveryClassSchema, SspHello, SspHelloAck } from "./hello.ts";

export const SspTraceCarrier = stored({
	traceparent: Schema.String,
	tracestate: Schema.optionalKey(Schema.String),
});

export type SspTraceCarrier = typeof SspTraceCarrier.Type;

export const SspConversationCursor = stored({
	epoch: Schema.String,
	live: NonNegInt,
	head: Schema.NullOr(NonNegInt),
});

export type SspConversationCursor = typeof SspConversationCursor.Type;

export const SspSubscriptionCursor = Schema.Union([
	SspConversationCursor,
	stored({ epoch: Schema.String, seq: NonNegInt }),
	stored({ rev: NonNegInt }),
	stored({ offset: NonNegInt }),
	stored({ seq: NonNegInt }),
]);

export type SspSubscriptionCursor = typeof SspSubscriptionCursor.Type;

export const SspSubHeader = stored({
	t: Schema.Literal("sub"),
	sid: NonNegInt,
	channel: NonEmptyText,
	view: OptionalBodyView,
	from: Schema.optionalKey(SspSubscriptionCursor),
	freshFromHead: Schema.optionalKey(NonNegInt),
	delivery: Schema.optionalKey(SspDeliveryClassSchema),
});

export type SspSubHeader = typeof SspSubHeader.Type;

export const SspSnapMode = Schema.Literals(["fresh", "continue", "tail", "window", "reset"]);

export type SspSnapMode = typeof SspSnapMode.Type;

export const SspSnapHeader = stored({
	t: Schema.Literal("snap"),
	sid: NonNegInt,
	mode: SspSnapMode,
	cursor: SspSubscriptionCursor,
	reason: Schema.optionalKey(Schema.String),
	restored: Schema.optionalKey(stored({ headEntryId: NonNegInt })),
});

export type SspSnapHeader = typeof SspSnapHeader.Type;

export const SspUpdHeader = stored({
	t: Schema.Literal("upd"),
	sid: NonNegInt,
	n: NonNegInt,
	cursor: SspSubscriptionCursor,
	replay: Schema.optionalKey(Schema.Boolean),
});

export type SspUpdHeader = typeof SspUpdHeader.Type;

export const SspEndHeader = stored({
	t: Schema.Literal("end"),
	sid: NonNegInt,
	reason: Schema.String,
	movedTo: Schema.optionalKey(Schema.String),
	retryAfterMs: Schema.optionalKey(NonNegInt),
});

export type SspEndHeader = typeof SspEndHeader.Type;

export const SspCreditHeader = stored({
	t: Schema.Literal("credit"),
	sid: NonNegInt,
	credit: NonNegInt,
	ackSeq: Schema.optionalKey(NonNegInt),
});

export type SspCreditHeader = typeof SspCreditHeader.Type;

export const SspAckHeader = stored({ t: Schema.Literal("ack"), sid: NonNegInt, n: NonNegInt });

export type SspAckHeader = typeof SspAckHeader.Type;

export const SspUnsubHeader = stored({ t: Schema.Literal("unsub"), sid: NonNegInt });

export type SspUnsubHeader = typeof SspUnsubHeader.Type;

export const SspCallHeader = stored({
	t: Schema.Literal("call"),
	id: NonNegInt,
	method: NonEmptyText,
	params: Schema.Unknown,
	projectGrant: Schema.optionalKey(Schema.Unknown),
	migrationUploadProof: Schema.optionalKey(Schema.Unknown),
	accountHaltProof: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
	),
	requestId: Schema.optionalKey(NonEmptyText),
	trace: Schema.optionalKey(SspTraceCarrier),
});

export type SspCallHeader = typeof SspCallHeader.Type;

export const SspResultOkHeader = stored({
	t: Schema.Literal("res"),
	id: NonNegInt,
	ok: Schema.Literal(true),
	result: Schema.Unknown,
	parts: Schema.optionalKey(Schema.Boolean),
});

export type SspResultOkHeader = typeof SspResultOkHeader.Type;

export const SspErrorPayload = stored({
	code: Schema.String,
	message: Schema.String,
	retryAfterMs: Schema.optionalKey(NonNegInt),
	details: Schema.optionalKey(Schema.Unknown),
});

export type SspErrorPayload = typeof SspErrorPayload.Type;

export const SspResultErrorHeader = stored({
	t: Schema.Literal("res"),
	id: NonNegInt,
	ok: Schema.Literal(false),
	error: SspErrorPayload,
});

export type SspResultErrorHeader = typeof SspResultErrorHeader.Type;

export const SspCancelHeader = stored({ t: Schema.Literal("cancel"), id: NonNegInt });

export const SspPartHeader = stored({
	t: Schema.Literal("part"),
	id: NonNegInt,
	seq: NonNegInt,
	last: Schema.Boolean,
});

export const SspPackHeader = stored({ t: Schema.Literal("pack"), id: NonNegInt, seq: NonNegInt });

export const SspPingHeader = stored({ t: Schema.Literal("ping"), n: NonNegInt });

export const SspPongHeader = stored({ t: Schema.Literal("pong"), n: NonNegInt });

export const SspByeHeader = stored({
	t: Schema.Literal("bye"),
	reason: Schema.String,
	retryAfterMs: Schema.optionalKey(NonNegInt),
});

export const SspHeader = Schema.Union([
	SspHello,
	SspHelloAck,
	SspSubHeader,
	SspSnapHeader,
	SspUpdHeader,
	SspEndHeader,
	SspCreditHeader,
	SspAckHeader,
	SspUnsubHeader,
	SspCallHeader,
	SspResultOkHeader,
	SspResultErrorHeader,
	SspCancelHeader,
	SspPartHeader,
	SspPackHeader,
	SspPingHeader,
	SspPongHeader,
	SspByeHeader,
]);

export type SspHeader = typeof SspHeader.Type;
