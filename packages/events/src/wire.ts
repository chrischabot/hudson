import { canonicalBytes } from "@hudson/protocol/canonical";
import { type CryptoBytes, toOwnedBytes } from "@hudson/protocol/crypto";
import { type HpkeError, hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import { hubLimits } from "@hudson/protocol/hub";
import {
	BatchId,
	EventGroupId,
	EventId,
	EventSourceId,
	NonNegativeInt,
	PositiveInt,
} from "@hudson/protocol/ids";
import { openEnum, stored } from "@hudson/protocol/schema";
import { decode as cborDecode, encode as cborEncode } from "cborg";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IanaZoneSchema, isValidIanaZone } from "./calendar.ts";
import { EventTargetIdSchema, WakeBatchClassSchema } from "./ids.ts";
import { LocalTimeHhMmSchema } from "./wake-hours.ts";

export const MAX_EVENT_DRAFT_BYTES = hubLimits.maxEventDraft;
const MAX_TYPED_JSON_BYTES = 4_096;
export const HOOK_DEDUP_TTL_MS = 7 * 86_400_000;
const INBOUND_HPKE_INFO = "hudson/inbound/v1" as const;

const SEVERITIES = [1, 2, 3, 4, 5] as const;
const URGENCY_CLASSES = ["immediate", "expedite", "routine", "digest", "silent"] as const;
const SOURCE_KINDS = [
	"webhook",
	"channel",
	"mcp",
	"otlp",
	"poller",
	"watch",
	"email",
	"timer",
	"agent_report",
	"control",
	"check",
] as const;
const PROVENANCE_ORIGINS = ["signed", "token_only", "local", "agent"] as const;
const RECEIVED_PROVENANCE_ORIGINS = [...PROVENANCE_ORIGINS, "unknown"] as const;
const PRINCIPALS = ["owner", "known_contact", "third_party"] as const;
const GROUP_STATES = ["open", "snoozed", "assigned", "resolved", "muted"] as const;
const SUMMARY_URGENCY_CLASSES = [...URGENCY_CLASSES, "unknown"] as const;
const SUMMARY_GROUP_STATES = [...GROUP_STATES, "unknown"] as const;

const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const utf8Encoder = new TextEncoder();

export const SeveritySchema = Schema.Literals(SEVERITIES);
export type Severity = Schema.Schema.Type<typeof SeveritySchema>;

export const UrgencySchema = Schema.Literals(URGENCY_CLASSES);
export type Urgency = Schema.Schema.Type<typeof UrgencySchema>;

export const SourceKindSchema = Schema.Literals(SOURCE_KINDS);
export type SourceKind = Schema.Schema.Type<typeof SourceKindSchema>;

export const ProvenanceSchema = Schema.Literals(PROVENANCE_ORIGINS);

const PrincipalSchema = Schema.Literals(PRINCIPALS);

const GroupStateSchema = Schema.Literals(GROUP_STATES);
export type GroupState = Schema.Schema.Type<typeof GroupStateSchema>;

const ReceivedSourceKindSchema = openEnum(SOURCE_KINDS, "control");

const ReceivedUrgencySchema = openEnum(URGENCY_CLASSES, "digest");

const ReceivedProvenanceSchema = openEnum(RECEIVED_PROVENANCE_ORIGINS, "unknown");

const ReceivedPrincipalSchema = openEnum(PRINCIPALS, "third_party");

const SummaryUrgencySchema = openEnum(SUMMARY_URGENCY_CLASSES, "unknown");

const SummaryGroupStateSchema = openEnum(SUMMARY_GROUP_STATES, "unknown");

const EVENT_TITLE_REGEX = /^[^\p{Cc}\u2028\u2029]{0,120}$/u;

const EventTitleSchema = Schema.String.pipe(Schema.check(Schema.isPattern(EVENT_TITLE_REGEX)));

type EventTypedValue = string | number | boolean;
type EventTypedFields = Record<string, EventTypedValue>;

function isPlainTypedFields(value: unknown): value is EventTypedFields {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return false;
	for (const desc of Object.values(Object.getOwnPropertyDescriptors(value))) {
		if (!("value" in desc)) return false;
		const v = desc.value;
		if (
			typeof v !== "string" &&
			typeof v !== "boolean" &&
			!(typeof v === "number" && Number.isFinite(v))
		) {
			return false;
		}
	}
	return utf8Encoder.encode(JSON.stringify(value)).byteLength <= MAX_TYPED_JSON_BYTES;
}

const EventTypedFieldsSchema = Schema.declare(
	(input: unknown): input is EventTypedFields => isPlainTypedFields(input),
	{
		identifier: "EventTypedFields",
		description: "Plain object of string, finite number, or boolean values up to 4096 UTF-8 bytes",
	},
);

const BinaryBytesSchema = Schema.declare(
	(input: unknown): input is Uint8Array<ArrayBuffer> => input instanceof Uint8Array,
	{
		identifier: "EventBinaryBytes",
		description: "Binary Uint8Array payload bytes",
	},
);

type EventBinaryPayload =
	| ({
			readonly sealed: Uint8Array<ArrayBuffer>;
			readonly r2Key?: undefined;
			readonly inline?: undefined;
	  } & {
			readonly [x: string]: unknown;
	  })
	| ({ readonly sealed?: undefined; readonly r2Key: string; readonly inline?: undefined } & {
			readonly [x: string]: unknown;
	  })
	| ({
			readonly sealed?: undefined;
			readonly r2Key?: undefined;
			readonly inline: Uint8Array<ArrayBuffer>;
	  } & {
			readonly [x: string]: unknown;
	  });

function isValidPayloadEnvelope(input: unknown, kind: "binary" | "base64url"): boolean {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
	const rec = input as Record<string, unknown>;
	const hasSealed = rec.sealed !== undefined;
	const hasR2 = rec.r2Key !== undefined;
	const hasInline = rec.inline !== undefined;
	if (Number(hasSealed) + Number(hasR2) + Number(hasInline) !== 1) return false;
	if (hasR2) return typeof rec.r2Key === "string" && rec.r2Key.length >= 1;
	const val = hasSealed ? rec.sealed : rec.inline;
	if (kind === "binary") return val instanceof Uint8Array;
	return typeof val === "string" && /^[A-Za-z0-9_-]*$/u.test(val);
}

const EventBinaryPayloadSchema = Schema.declare(
	(input: unknown): input is EventBinaryPayload => isValidPayloadEnvelope(input, "binary"),
	{ identifier: "EventBinaryPayload" },
);

export const EventDraftSchema = stored({
	eventId: EventId,
	targetId: EventTargetIdSchema,
	sourceId: EventSourceId,
	sourceKind: SourceKindSchema,
	provider: NonEmptyText,
	type: NonEmptyText,
	externalId: Schema.String,
	fingerprint: NonEmptyText,
	severity: SeveritySchema,
	urgency: UrgencySchema,
	entity: Schema.optional(Schema.String),
	actor: Schema.optional(Schema.String),
	principal: Schema.optional(PrincipalSchema),
	title: EventTitleSchema,
	typed: EventTypedFieldsSchema,
	url: Schema.optional(Schema.String),
	occurredAt: NonNegativeInt,
	receivedAt: NonNegativeInt,
	provenance: ProvenanceSchema,
	resolves: Schema.optional(NonEmptyText),
	payload: EventBinaryPayloadSchema,
});
export type EventDraft = Schema.Schema.Type<typeof EventDraftSchema>;

export const ReceivedEventDraftSchema = stored({
	eventId: EventId,
	targetId: EventTargetIdSchema,
	sourceId: EventSourceId,
	sourceKind: ReceivedSourceKindSchema,
	provider: NonEmptyText,
	type: NonEmptyText,
	externalId: Schema.String,
	fingerprint: NonEmptyText,
	severity: SeveritySchema,
	urgency: ReceivedUrgencySchema,
	entity: Schema.optional(Schema.String),
	actor: Schema.optional(Schema.String),
	principal: Schema.optional(ReceivedPrincipalSchema),
	title: EventTitleSchema,
	typed: EventTypedFieldsSchema,
	url: Schema.optional(Schema.String),
	occurredAt: NonNegativeInt,
	receivedAt: NonNegativeInt,
	provenance: ReceivedProvenanceSchema,
	resolves: Schema.optional(NonEmptyText),
	payload: EventBinaryPayloadSchema,
});
export type ReceivedEventDraft = Schema.Schema.Type<typeof ReceivedEventDraftSchema>;

const GroupSummarySchema = stored({
	groupId: EventGroupId,
	sourceId: EventSourceId,
	typeFamily: Schema.String,
	title: EventTitleSchema,
	severity: SeveritySchema,
	urgency: SummaryUrgencySchema,
	state: SummaryGroupStateSchema,
	count: NonNegativeInt,
	firstAt: NonNegativeInt,
	lastAt: NonNegativeInt,
	entity: Schema.optionalKey(Schema.String),
});
export type GroupSummary = Schema.Schema.Type<typeof GroupSummarySchema>;

const BudgetTokensSchema = Schema.Int.pipe(
	Schema.check(Schema.isGreaterThanOrEqualTo(300), Schema.isLessThanOrEqualTo(8_000)),
);
const BaseIntervalMsSchema = Schema.Int.pipe(
	Schema.check(Schema.isGreaterThanOrEqualTo(30_000), Schema.isLessThanOrEqualTo(86_400_000)),
);
const BackoffFactorSchema = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));
const HoursPairSchema = stored({
	start: LocalTimeHhMmSchema,
	end: LocalTimeHhMmSchema,
});

const DigestBudgetTokensSchema = stored({
	routine: BudgetTokensSchema,
	immediate: BudgetTokensSchema,
});

const DEFAULT_WAKE_DIGEST_BUDGET_TOKENS = Object.freeze({
	routine: 2_000,
	immediate: 800,
});

export const EventWakePolicySchema = stored({
	timezone: IanaZoneSchema,
	baseIntervalMs: BaseIntervalMsSchema,
	coalesceWindowMs: NonNegativeInt,
	expediteMs: NonNegativeInt,
	repeatIntervalMs: NonNegativeInt,
	maxIntervalMs: NonNegativeInt,
	offHoursMaxIntervalMs: NonNegativeInt,
	adaptive: stored({
		backoffFactor: BackoffFactorSchema,
		idleBatchesBeforeBackoff: PositiveInt,
	}),
	fullBatchItems: PositiveInt,
	quietHours: Schema.Union([HoursPairSchema, Schema.Null]),
	activeHours: Schema.Union([HoursPairSchema, Schema.Null]),
	digestMaxWaitMs: NonNegativeInt,
	maxDeliveries: PositiveInt,
	digestBudgetTokens: DigestBudgetTokensSchema.pipe(
		Schema.withDecodingDefault(Effect.succeed({ ...DEFAULT_WAKE_DIGEST_BUDGET_TOKENS })),
	),
}).pipe(
	Schema.check(
		Schema.makeFilter(
			(policy) =>
				isValidIanaZone(policy.timezone) && policy.coalesceWindowMs <= policy.baseIntervalMs,
			{
				description: "coalesceWindowMs must be <= baseIntervalMs and timezone must be valid IANA",
			},
		),
	),
);
export type EventWakePolicy = Schema.Schema.Type<typeof EventWakePolicySchema>;

const OpenWakeBatchSchema = Schema.Union([
	stored({
		batchId: BatchId,
		deliveryCount: NonNegativeInt,
		state: Schema.Literal("claimed"),
		lastDeliveryAt: Schema.Union([NonNegativeInt, Schema.Null]),
	}),
	stored({
		batchId: BatchId,
		deliveryCount: NonNegativeInt,
		state: Schema.Literals(["queued", "unanswered", "stopped"]),
		lastDeliveryAt: NonNegativeInt,
	}),
]);
export type OpenWakeBatch = Schema.Schema.Type<typeof OpenWakeBatchSchema>;

const WakeSnapshotSchema = stored({
	routineHoldUntil: Schema.optionalKey(NonNegativeInt),
	groups: Schema.Array(
		stored({
			groupId: EventGroupId,
			urgency: UrgencySchema,
			pendingSince: NonNegativeInt,
			continuingOnly: Schema.optionalKey(Schema.Boolean),
			verifiedEmergency: Schema.optionalKey(Schema.Boolean),
		}),
	),
	items: Schema.Array(
		stored({
			itemId: NonEmptyText,
			urgency: UrgencySchema,
			pendingSince: NonNegativeInt,
			ownerWaiting: Schema.Boolean,
		}),
	),
	routineBatch: Schema.Union([OpenWakeBatchSchema, Schema.Null]),
	immediateBatch: Schema.Union([OpenWakeBatchSchema, Schema.Null]),
	state: stored({
		currentIntervalMs: NonNegativeInt,
		lastWakeAt: Schema.Union([NonNegativeInt, Schema.Null]),
		nextCheckAt: Schema.Union([NonNegativeInt, Schema.Null]),
		idleStreak: NonNegativeInt,
	}),
	suspended: Schema.Union([NonEmptyText, Schema.Null]),
});
export type WakeSnapshot = Schema.Schema.Type<typeof WakeSnapshotSchema>;

const WAKE_WAIT_REASONS = [
	"queued",
	"window",
	"spacing",
	"quiet_hours",
	"active_chat",
	"digest_only",
	"suspended",
	"redelivery",
] as const;
const WakeWaitReasonSchema = Schema.Literals(WAKE_WAIT_REASONS);
export type WakeWaitReason = Schema.Schema.Type<typeof WakeWaitReasonSchema>;

const WakeDecisionSchema = Schema.Union([
	stored({ kind: Schema.Literal("idle") }),
	stored({
		kind: Schema.Literal("wait"),
		until: NonNegativeInt,
		reason: WakeWaitReasonSchema,
	}),
	stored({
		kind: Schema.Literal("wake"),
		class: WakeBatchClassSchema,
		groupIds: Schema.Array(EventGroupId),
		itemIds: Schema.Array(NonEmptyText),
	}),
	stored({ kind: Schema.Literal("redeliver"), batchId: BatchId }),
	stored({ kind: Schema.Literal("stopped"), batchId: BatchId }),
]);
export type WakeDecision = Schema.Schema.Type<typeof WakeDecisionSchema>;

const ForwardedRequestEnvelopeSchema = stored({
	method: NonEmptyText,
	url: NonEmptyText,
	headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
	body: BinaryBytesSchema,
	receivedAt: NonNegativeInt,
});
type ForwardedRequestEnvelope = Schema.Schema.Type<typeof ForwardedRequestEnvelopeSchema>;

const EventWireErrorCodeSchema = Schema.Literals([
	"cbor_encode_failed",
	"cbor_decode_failed",
	"draft_too_large",
	"invalid_draft",
	"invalid_epoch",
	"invalid_sealed_payload",
	"invalid_forwarded_request",
	"hpke_failed",
	"aborted",
]);

export class EventWireError extends Schema.TaggedError<EventWireError>()("EventWireError", {
	code: EventWireErrorCodeSchema,
	message: Schema.String,
}) {}

const STRICT_CBOR_DECODE_OPTIONS = {
	strict: true,
	allowIndefinite: false,
	allowUndefined: false,
	allowNaN: false,
	allowInfinity: false,
	allowBigInt: false,
	rejectDuplicateMapKeys: true,
	rejectInvalidUtf8: true,
} as const;

const decodeEventDraftStrict = Schema.decodeUnknownSync(EventDraftSchema);
const encodeEventDraftRecord = Schema.encodeSync(EventDraftSchema);
const decodeReceivedEventDraftSync = Schema.decodeUnknownSync(ReceivedEventDraftSchema);

export function encodeCbor(value: unknown): CryptoBytes {
	return toOwnedBytes(cborEncode(value, { ignoreUndefinedProperties: true }));
}

export function decodeCbor(bytes: Uint8Array): unknown {
	return cborDecode(bytes, STRICT_CBOR_DECODE_OPTIONS);
}

function encodeCborEffect(value: unknown): Effect.Effect<CryptoBytes, EventWireError> {
	return Effect.try({
		try: () => encodeCbor(value),
		catch: (error) =>
			new EventWireError({
				code: "cbor_encode_failed",
				message: error instanceof Error ? error.message : String(error),
			}),
	});
}

export function decodeCborEffect(bytes: Uint8Array): Effect.Effect<unknown, EventWireError> {
	return Effect.try({
		try: () => decodeCbor(bytes),
		catch: (error) =>
			new EventWireError({
				code: "cbor_decode_failed",
				message: error instanceof Error ? error.message : String(error),
			}),
	});
}

export function encodeEventDraft(draft: EventDraft): CryptoBytes {
	const validated = decodeEventDraftStrict(draft);
	const wire = encodeEventDraftRecord(validated);
	const bytes = encodeCbor(wire);
	// invariant(AD-31): event drafts are strictly bounded at 64 KiB on the CBOR wire
	if (bytes.byteLength > MAX_EVENT_DRAFT_BYTES) {
		throw new RangeError("Event draft exceeds 64 KiB");
	}
	return bytes;
}

export function decodeEventDraft(bytes: Uint8Array): ReceivedEventDraft {
	if (bytes.byteLength > MAX_EVENT_DRAFT_BYTES) {
		throw new RangeError("Event draft exceeds 64 KiB");
	}
	return decodeReceivedEventDraftSync(decodeCbor(bytes));
}

export function encodeEventDraftEffect(
	draft: EventDraft,
): Effect.Effect<CryptoBytes, EventWireError> {
	return Effect.try({
		try: () => encodeEventDraft(draft),
		catch: (error) => {
			if (error instanceof RangeError) {
				return new EventWireError({ code: "draft_too_large", message: error.message });
			}
			return new EventWireError({
				code: "invalid_draft",
				message: error instanceof Error ? error.message : String(error),
			});
		},
	});
}

export function decodeEventDraftEffect(
	bytes: Uint8Array,
): Effect.Effect<ReceivedEventDraft, EventWireError> {
	if (bytes.byteLength > MAX_EVENT_DRAFT_BYTES) {
		return Effect.fail(
			new EventWireError({
				code: "draft_too_large",
				message: "Event draft exceeds 64 KiB",
			}),
		);
	}
	return decodeCborEffect(bytes).pipe(
		Effect.flatMap((raw) =>
			Effect.try({
				try: () => decodeReceivedEventDraftSync(raw),
				catch: (error) =>
					new EventWireError({
						code: "invalid_draft",
						message: error instanceof Error ? error.message : String(error),
					}),
			}),
		),
	);
}

interface InboundContext {
	readonly accountId: string;
	readonly sourceId: string;
}

function inboundPayloadAad(context: InboundContext, epoch: number): CryptoBytes {
	if (!Number.isSafeInteger(epoch) || epoch < 0) {
		throw new TypeError("Invalid inbound key epoch");
	}
	// invariant(AD-31): HPKE AAD binds accountId, sourceId, and key epoch via canonical JSON bytes
	return canonicalBytes({
		accountId: context.accountId,
		sourceId: context.sourceId,
		epoch,
	});
}

function inboundPayloadAadEffect(
	context: InboundContext,
	epoch: number,
): Effect.Effect<CryptoBytes, EventWireError> {
	return Effect.try({
		try: () => inboundPayloadAad(context, epoch),
		catch: (error) =>
			new EventWireError({
				code:
					!Number.isSafeInteger(epoch) || epoch < 0 ? "invalid_epoch" : "invalid_sealed_payload",
				message: error instanceof Error ? error.message : String(error),
			}),
	});
}

function mapHpkeError(error: HpkeError): EventWireError {
	return new EventWireError({ code: "hpke_failed", message: error.message });
}

export function sealInboundPayloadEffect(params: {
	readonly recipientPublicKey: CryptoKey | Uint8Array;
	readonly context: InboundContext;
	readonly epoch: number;
	readonly body: Uint8Array;
}): Effect.Effect<CryptoBytes, EventWireError> {
	return inboundPayloadAadEffect(params.context, params.epoch).pipe(
		Effect.flatMap((aad) =>
			hpkeSeal({
				recipientPublicKey: params.recipientPublicKey,
				info: INBOUND_HPKE_INFO,
				aad,
				plaintext: params.body,
			}).pipe(Effect.mapError(mapHpkeError)),
		),
		Effect.flatMap((box) =>
			encodeCborEffect({
				epoch: params.epoch,
				enc: box.enc,
				ciphertext: box.ciphertext,
			}),
		),
	);
}

export function openInboundPayloadEffect(params: {
	readonly recipientKey: CryptoKeyPair | CryptoKey | Uint8Array;
	readonly context: InboundContext;
	readonly sealed: Uint8Array;
}): Effect.Effect<CryptoBytes, EventWireError> {
	return decodeCborEffect(params.sealed).pipe(
		Effect.flatMap((envelope) => {
			if (
				!envelope ||
				typeof envelope !== "object" ||
				!("epoch" in envelope) ||
				typeof envelope.epoch !== "number" ||
				!Number.isSafeInteger(envelope.epoch) ||
				envelope.epoch < 0 ||
				!("enc" in envelope) ||
				!(envelope.enc instanceof Uint8Array) ||
				!("ciphertext" in envelope) ||
				!(envelope.ciphertext instanceof Uint8Array)
			) {
				return Effect.fail(
					new EventWireError({
						code: "invalid_sealed_payload",
						message: "Invalid sealed event payload",
					}),
				);
			}
			const enc = envelope.enc;
			const ciphertext = envelope.ciphertext;
			return inboundPayloadAadEffect(params.context, envelope.epoch).pipe(
				Effect.flatMap((aad) =>
					hpkeOpen({
						recipientKey: params.recipientKey,
						info: INBOUND_HPKE_INFO,
						aad,
						box: {
							enc: toOwnedBytes(enc),
							ciphertext: toOwnedBytes(ciphertext),
						},
					}).pipe(Effect.mapError(mapHpkeError)),
				),
			);
		}),
	);
}

export function encodeForwardedRequest(
	request: Pick<Request, "method" | "url" | "headers">,
	bytes: Uint8Array<ArrayBuffer>,
	receivedAt: number,
): CryptoBytes {
	if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
		throw new TypeError("Invalid forwarded request receivedAt timestamp");
	}
	return encodeCbor({
		method: request.method,
		url: request.url,
		headers: Array.from(request.headers.entries()),
		body: toOwnedBytes(bytes),
		receivedAt,
	});
}

export function decodeForwardedRequest(bytes: Uint8Array): ForwardedRequestEnvelope {
	const raw = decodeCbor(bytes);
	if (
		!raw ||
		typeof raw !== "object" ||
		!("receivedAt" in raw) ||
		typeof raw.receivedAt !== "number" ||
		!Number.isSafeInteger(raw.receivedAt) ||
		raw.receivedAt < 0 ||
		!("body" in raw) ||
		!(raw.body instanceof Uint8Array) ||
		!("url" in raw) ||
		typeof raw.url !== "string" ||
		!("method" in raw) ||
		typeof raw.method !== "string" ||
		!("headers" in raw) ||
		!Array.isArray(raw.headers) ||
		!raw.headers.every(
			(header) =>
				Array.isArray(header) &&
				header.length === 2 &&
				typeof header[0] === "string" &&
				typeof header[1] === "string",
		)
	) {
		throw new TypeError("Invalid forwarded hook receipt");
	}
	return {
		method: raw.method,
		url: raw.url,
		headers: raw.headers as [string, string][],
		body: toOwnedBytes(raw.body),
		receivedAt: raw.receivedAt,
	};
}

export interface WakeSequenceAllocator {
	readonly current: () => number;
	readonly next: () => number;
	readonly advanceTo: (seq: number) => void;
}

export function createWakeSequenceAllocator(initial = 0): WakeSequenceAllocator {
	let seq = Number.isSafeInteger(initial) && initial >= 0 ? initial : 0;
	return {
		current: () => seq,
		next: () => {
			seq += 1;
			return seq;
		},
		advanceTo: (target: number) => {
			if (Number.isSafeInteger(target) && target > seq) {
				seq = target;
			}
		},
	};
}
