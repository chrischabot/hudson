import * as Data from "effect/Data";

const KIBIBYTE = 1024;
export const MEBIBYTE = KIBIBYTE * KIBIBYTE;

export const MAX_FRAME_PREFIX_BYTES = 0xffff_ffff;

export const DEFAULT_MAX_ENCODED_BYTES = 16 * MEBIBYTE;
export const DEFAULT_MAX_DECODED_BYTES = 64 * MEBIBYTE;
export const DEFAULT_MAX_HEADER_BYTES = 1 * MEBIBYTE;

const RP1_MAX_ENCODED_BYTES = 64 * MEBIBYTE;
const RP1_MAX_DECODED_BYTES = 64 * MEBIBYTE;
const RP1_MAX_HEADER_BYTES = 16 * MEBIBYTE;

export const BP1_MAX_ENCODED_BYTES = 16 * MEBIBYTE;
export const BP1_MAX_DECODED_BYTES = 16 * MEBIBYTE;
export const BP1_MAX_HEADER_BYTES = 1 * MEBIBYTE;

const DEFAULT_MAX_DELTA_BATCH_BYTES = 16 * MEBIBYTE;
const DEFAULT_MAX_DELTA_OPS = 4_096;
const DEFAULT_MAX_DELTA_PATHS = 4_096;
const DEFAULT_MAX_DELTA_PATH_DEPTH = 64;

export const DEFAULT_COMPRESS_CHUNK_BYTES = 16 * KIBIBYTE;

export interface WireLimits {
	readonly maxEncodedBytes: number;
	readonly maxDecodedBytes: number;
	readonly maxHeaderBytes: number;
}

export interface DeltaLimits {
	readonly maxBatchBytes: number;
	readonly maxOps: number;
	readonly maxPaths: number;
	readonly maxPathDepth: number;
}

interface SessionLimits {
	readonly maxInFlightCalls: number;
	readonly wire: WireLimits;
}

export const DEFAULT_WIRE_LIMITS: WireLimits = Object.freeze({
	maxEncodedBytes: DEFAULT_MAX_ENCODED_BYTES,
	maxDecodedBytes: DEFAULT_MAX_DECODED_BYTES,
	maxHeaderBytes: DEFAULT_MAX_HEADER_BYTES,
});

export const RP1_WIRE_LIMITS: WireLimits = Object.freeze({
	maxEncodedBytes: RP1_MAX_ENCODED_BYTES,
	maxDecodedBytes: RP1_MAX_DECODED_BYTES,
	maxHeaderBytes: RP1_MAX_HEADER_BYTES,
});

export const BP1_WIRE_LIMITS: WireLimits = Object.freeze({
	maxEncodedBytes: BP1_MAX_ENCODED_BYTES,
	maxDecodedBytes: BP1_MAX_DECODED_BYTES,
	maxHeaderBytes: BP1_MAX_HEADER_BYTES,
});

export const DEFAULT_DELTA_LIMITS: DeltaLimits = Object.freeze({
	maxBatchBytes: DEFAULT_MAX_DELTA_BATCH_BYTES,
	maxOps: DEFAULT_MAX_DELTA_OPS,
	maxPaths: DEFAULT_MAX_DELTA_PATHS,
	maxPathDepth: DEFAULT_MAX_DELTA_PATH_DEPTH,
});

export const BLOB_SIZE_LIMITS = Object.freeze({
	attachmentBytes: 25 * MEBIBYTE,
	directMessageBytes: 100 * MEBIBYTE,
	hubWithRelayBytes: 16 * MEBIBYTE,
	hubWithoutRelayBytes: 256 * MEBIBYTE,
});

export class InvalidLimitsError extends Data.TaggedError("InvalidLimitsError")<{
	readonly field: string;
	readonly value: number;
	readonly message: string;
}> {}

function assertPositiveLimit(field: string, value: number, max = MAX_FRAME_PREFIX_BYTES): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new InvalidLimitsError({
			field,
			value,
			message: `invalid limit for ${field}: ${String(value)}`,
		});
	}
}

export function validateWireLimits(limits: WireLimits): WireLimits {
	assertPositiveLimit("maxEncodedBytes", limits.maxEncodedBytes);
	assertPositiveLimit("maxDecodedBytes", limits.maxDecodedBytes);
	assertPositiveLimit("maxHeaderBytes", limits.maxHeaderBytes, limits.maxEncodedBytes);
	return limits;
}

export function validateDeltaLimits(limits: DeltaLimits): DeltaLimits {
	assertPositiveLimit("maxBatchBytes", limits.maxBatchBytes);
	assertPositiveLimit("maxOps", limits.maxOps);
	assertPositiveLimit("maxPaths", limits.maxPaths);
	assertPositiveLimit("maxPathDepth", limits.maxPathDepth);
	return limits;
}

function negotiateWireLimits(local: WireLimits, remote: WireLimits): WireLimits {
	validateWireLimits(local);
	validateWireLimits(remote);
	const maxEncodedBytes = Math.min(local.maxEncodedBytes, remote.maxEncodedBytes);
	const maxDecodedBytes = Math.min(local.maxDecodedBytes, remote.maxDecodedBytes);
	const maxHeaderBytes = Math.min(local.maxHeaderBytes, remote.maxHeaderBytes, maxEncodedBytes);
	return Object.freeze({ maxEncodedBytes, maxDecodedBytes, maxHeaderBytes });
}

export function negotiateSessionLimits(local: SessionLimits, remote: SessionLimits): SessionLimits {
	assertPositiveLimit("maxInFlightCalls", local.maxInFlightCalls);
	assertPositiveLimit("maxInFlightCalls", remote.maxInFlightCalls);
	return Object.freeze({
		maxInFlightCalls: Math.min(local.maxInFlightCalls, remote.maxInFlightCalls),
		wire: negotiateWireLimits(local.wire, remote.wire),
	});
}
