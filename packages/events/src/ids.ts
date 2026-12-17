import { base32Encode, derivedKey, sha256 } from "@hudson/protocol/crypto";
import { BatchId, EventGroupId, ProjectId, type ScheduleId } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";

export const EventTargetIdSchema = Schema.Union([Schema.Literal("account"), ProjectId]);
export type EventTargetId = Schema.Schema.Type<typeof EventTargetIdSchema>;

export const WakeBatchClassSchema = Schema.Literals(["immediate", "routine"]);
export type WakeBatchClass = Schema.Schema.Type<typeof WakeBatchClassSchema>;

const OCCURRENCE_KEY_REGEX = /^schedule:[^:\s]+:(?:0|[1-9]\d*)$/u;
const THREAD_TIMER_ID_REGEX = /^timer_[a-z2-7]{26}$/u;

export const OccurrenceKey = Schema.String.pipe(
	Schema.check(Schema.isPattern(OCCURRENCE_KEY_REGEX)),
	Schema.brand("OccurrenceKey"),
);
export type OccurrenceKey = Schema.Schema.Type<typeof OccurrenceKey>;

export const ThreadTimerId = Schema.String.pipe(
	Schema.check(Schema.isPattern(THREAD_TIMER_ID_REGEX)),
	Schema.brand("ThreadTimerId"),
);
export type ThreadTimerId = Schema.Schema.Type<typeof ThreadTimerId>;

export interface OccurrenceIdentity {
	readonly occurrenceKey: OccurrenceKey;
	readonly occurrenceId: string;
	readonly scheduleId: string;
	readonly slotMs: number;
}

const encoder = new TextEncoder();
const decodeGroupId = Schema.decodeSync(EventGroupId);
const decodeBatchId = Schema.decodeSync(BatchId);
const decodeOccurrenceKey = Schema.decodeSync(OccurrenceKey);
const decodeThreadTimerId = Schema.decodeSync(ThreadTimerId);

function sequenceBigInt(value: number): bigint {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("invalid event sequence");
	}
	return BigInt(value);
}

function assertScheduleIdentifier(scheduleId: string): string {
	if (
		typeof scheduleId !== "string" ||
		scheduleId.trim().length === 0 ||
		/\s|:/u.test(scheduleId)
	) {
		throw new RangeError("invalid schedule identifier");
	}
	return scheduleId;
}

export function deriveGroupId(
	targetId: EventTargetId,
	fingerprint: string,
	generation: number,
): EventGroupId {
	// invariant(AD-31): group identity hashes UTF-8 target, U+001F, fingerprint, U+001F, non-negative generation
	const bytes = encoder.encode(`${targetId}\x1f${fingerprint}\x1f${sequenceBigInt(generation)}`);
	const digest = sha256(bytes);
	return decodeGroupId(`eg_${base32Encode(digest).slice(0, 26)}`);
}

export function deriveBatchId(
	targetId: EventTargetId,
	wakeClass: WakeBatchClass,
	minSeq: number,
	maxSeq: number,
): BatchId {
	if (minSeq > maxSeq) {
		throw new RangeError("batch sequence bounds reversed");
	}
	// invariant(AD-31): batch identity hashes UTF-8 target+class followed by two big-endian u64 sequence bounds
	const prefix = encoder.encode(targetId + wakeClass);
	const bytes = new Uint8Array(prefix.length + 16);
	bytes.set(prefix);
	const bounds = new DataView(bytes.buffer, prefix.length);
	bounds.setBigUint64(0, sequenceBigInt(minSeq), false);
	bounds.setBigUint64(8, sequenceBigInt(maxSeq), false);
	const digest = sha256(bytes);
	return decodeBatchId(`eb_${base32Encode(digest).slice(0, 26)}`);
}

export function deriveOccurrenceKey(
	scheduleId: ScheduleId | string,
	slotMs: number,
): OccurrenceKey {
	const validatedId = assertScheduleIdentifier(scheduleId);
	const slot = sequenceBigInt(slotMs);
	// invariant(AD-31 R9): stable occurrence identity binds schedule ID and logical slot, independent of timer tick or dispatch attempt
	return decodeOccurrenceKey(`schedule:${validatedId}:${slot}`);
}

function deriveOccurrenceId(scheduleId: ScheduleId | string, slotMs: number): string {
	const validatedId = assertScheduleIdentifier(scheduleId);
	const slot = sequenceBigInt(slotMs);
	return derivedKey("hudson/schedule/occurrence/v1", validatedId, slot.toString());
}

export function createOccurrenceIdentity(
	scheduleId: ScheduleId | string,
	slotMs: number,
): OccurrenceIdentity {
	const occurrenceKey = deriveOccurrenceKey(scheduleId, slotMs);
	const occurrenceId = deriveOccurrenceId(scheduleId, slotMs);
	return {
		occurrenceKey,
		occurrenceId,
		scheduleId,
		slotMs,
	};
}

export function deriveThreadTimerId(
	conversationId: number | string,
	callId: string,
): ThreadTimerId {
	const suffix = derivedKey("hudson/thread-timer/tool/v1", String(conversationId), callId);
	return decodeThreadTimerId(`timer_${suffix}`);
}
