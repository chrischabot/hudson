import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
	type CompressError,
	type CompressOptions,
	compressBytes,
	DecodedLimitExceededError,
	decompressBytes,
} from "./compress.ts";
import {
	DEFAULT_MAX_DECODED_BYTES,
	DEFAULT_WIRE_LIMITS,
	InvalidLimitsError,
	MAX_FRAME_PREFIX_BYTES,
	validateWireLimits,
	type WireLimits,
} from "./limits.ts";

export type BodyEncoding = "none" | "deflate-raw" | "zstd";
export type WireHeader = Readonly<Record<string, unknown>>;

export interface Envelope {
	readonly header: WireHeader;
	readonly body: Uint8Array<ArrayBuffer>;
	readonly encoding: BodyEncoding;
}

export type ProtocolCodecErrorReason =
	| "invalid_prefix"
	| "invalid_limits"
	| "header_limit_exceeded"
	| "encoded_limit_exceeded"
	| "decoded_limit_exceeded"
	| "invalid_flags"
	| "invalid_varint"
	| "non_canonical_varint"
	| "truncated_header"
	| "invalid_json"
	| "invalid_header_object";

export class ProtocolCodecError extends Data.TaggedError("ProtocolCodecError")<{
	readonly reason: ProtocolCodecErrorReason;
	readonly message: string;
	readonly limit?: number | undefined;
	readonly observedBytes?: number | undefined;
}> {}

interface DecodedVarint {
	readonly value: number;
	readonly nextOffset: number;
	readonly bytesRead: number;
}

interface DecodeEnvelopeBodyOptions {
	readonly maxDecodedBytes?: number;
	readonly inputChunkBytes?: number;
	readonly signal?: AbortSignal;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();
const EMPTY_BODY: Uint8Array<ArrayBuffer> = new Uint8Array(0);

export function utf8ByteLength(text: string): number {
	const len = text.length;
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else {
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

export function writeUtf8Into(
	text: string,
	target: Uint8Array,
	offset: number,
	expectedBytes: number,
): number {
	if (expectedBytes === text.length) {
		for (let i = 0; i < expectedBytes; i++) {
			target[offset + i] = text.charCodeAt(i);
		}
		return offset + expectedBytes;
	}
	const { written } = utf8Encoder.encodeInto(text, target.subarray(offset, offset + expectedBytes));
	return offset + written;
}

export function varintSize(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0 || value > MAX_FRAME_PREFIX_BYTES) {
		throw new ProtocolCodecError({
			reason: "invalid_varint",
			message: `varint value out of range: ${String(value)}`,
		});
	}
	if (value < 0x80) return 1;
	if (value < 0x4000) return 2;
	if (value < 0x20_0000) return 3;
	if (value < 0x1000_0000) return 4;
	return 5;
}

export function writeVarint(target: Uint8Array, offset: number, value: number): number {
	let n = value;
	let cursor = offset;
	do {
		const low = n & 0x7f;
		n = Math.floor(n / 128);
		target[cursor++] = n === 0 ? low : low | 0x80;
	} while (n !== 0);
	return cursor;
}

export function readVarint(bytes: Uint8Array, offset: number): DecodedVarint {
	let value = 0;
	let scale = 1;
	for (let i = 0; i < 5; i++) {
		const byte = bytes[offset + i];
		if (byte === undefined) {
			throw new ProtocolCodecError({
				reason: "invalid_varint",
				message: "truncated varint header length",
			});
		}
		if (i === 4 && byte > 0x0f) {
			throw new ProtocolCodecError({
				reason: "invalid_varint",
				message: "varint header length exceeds 32-bit unsigned bound",
			});
		}
		value += (byte & 0x7f) * scale;
		if ((byte & 0x80) === 0) {
			if (i > 0 && byte === 0) {
				throw new ProtocolCodecError({
					reason: "non_canonical_varint",
					message: "non-canonical varint header length",
				});
			}
			const bytesRead = i + 1;
			return { value, nextOffset: offset + bytesRead, bytesRead };
		}
		scale *= 128;
	}
	throw new ProtocolCodecError({
		reason: "invalid_varint",
		message: "invalid varint header length",
	});
}

export function encodeFlags(encoding: BodyEncoding): number {
	switch (encoding) {
		case "none":
			return 0;
		case "deflate-raw":
			return 1;
		case "zstd":
			return 2;
	}
}

export function decodeFlags(flags: number): BodyEncoding {
	if (flags === 0) return "none";
	if (flags === 1) return "deflate-raw";
	if (flags === 2) return "zstd";
	throw new ProtocolCodecError({
		reason: "invalid_flags",
		message: `invalid compression flags byte: ${String(flags)}`,
	});
}

function checkedWireLimits(limits: WireLimits): WireLimits {
	try {
		return validateWireLimits(limits);
	} catch (error) {
		throw new ProtocolCodecError({
			reason: "invalid_limits",
			message: error instanceof InvalidLimitsError ? error.message : "invalid wire limits",
		});
	}
}

export function readUtf8Json(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(utf8Decoder.decode(bytes));
	} catch {
		throw new ProtocolCodecError({ reason: "invalid_json", message: "invalid UTF-8 JSON" });
	}
}

export function readEnvelopeHeader(bytes: Uint8Array): WireHeader {
	const value = readUtf8Json(bytes);
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ProtocolCodecError({
			reason: "invalid_header_object",
			message: "envelope header must be a JSON object",
		});
	}
	return value as WireHeader;
}

export function encodeEnvelopeWithPrefix(
	header: WireHeader,
	body: Uint8Array | undefined,
	encoding: BodyEncoding = "none",
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
	prefixBytes = 0,
	maxEnvelopeBytes?: number,
): Uint8Array<ArrayBuffer> {
	checkedWireLimits(limits);
	if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0 || prefixBytes > 64) {
		throw new ProtocolCodecError({
			reason: "invalid_prefix",
			message: `invalid envelope prefix bytes: ${String(prefixBytes)}`,
		});
	}
	const effectiveEncodedLimit =
		maxEnvelopeBytes !== undefined
			? Math.min(maxEnvelopeBytes, limits.maxEncodedBytes)
			: limits.maxEncodedBytes;
	if (!Number.isSafeInteger(effectiveEncodedLimit) || effectiveEncodedLimit < 1) {
		throw new ProtocolCodecError({
			reason: "invalid_limits",
			message: `invalid effective encoded limit: ${String(effectiveEncodedLimit)}`,
		});
	}
	if (typeof header !== "object" || header === null || Array.isArray(header)) {
		throw new ProtocolCodecError({
			reason: "invalid_header_object",
			message: "envelope header must be a JSON object",
		});
	}
	const jsonText = JSON.stringify(header);
	const jsonLen = utf8ByteLength(jsonText);
	if (jsonLen > limits.maxHeaderBytes) {
		throw new ProtocolCodecError({
			reason: "header_limit_exceeded",
			message: `envelope header exceeds limit of ${String(limits.maxHeaderBytes)} bytes`,
			limit: limits.maxHeaderBytes,
			observedBytes: jsonLen,
		});
	}
	const varintLen = varintSize(jsonLen);
	const bodyLen = body?.byteLength ?? 0;
	const envelopeSize = 1 + varintLen + jsonLen + bodyLen;
	if (envelopeSize > effectiveEncodedLimit) {
		throw new ProtocolCodecError({
			reason: "encoded_limit_exceeded",
			message: `envelope exceeds encoded limit of ${String(effectiveEncodedLimit)} bytes`,
			limit: effectiveEncodedLimit,
			observedBytes: envelopeSize,
		});
	}
	if (encoding === "none" && bodyLen > limits.maxDecodedBytes) {
		throw new ProtocolCodecError({
			reason: "decoded_limit_exceeded",
			message: `uncompressed envelope body exceeds decoded limit of ${String(limits.maxDecodedBytes)} bytes`,
			limit: limits.maxDecodedBytes,
			observedBytes: bodyLen,
		});
	}
	// invariant(02-memory-speed-and-profiling-architecture.md §3.1): single allocation parameterized by prefixBytes with direct UTF-8 write
	const result = new Uint8Array(prefixBytes + envelopeSize);
	let offset = prefixBytes;
	result[offset++] = encodeFlags(encoding);
	offset = writeVarint(result, offset, jsonLen);
	offset = writeUtf8Into(jsonText, result, offset, jsonLen);
	if (bodyLen > 0 && body !== undefined) {
		result.set(body, offset);
	}
	return result;
}

export function encodeEnvelope(
	header: WireHeader,
	body: Uint8Array = EMPTY_BODY,
	encoding: BodyEncoding = "none",
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
): Uint8Array<ArrayBuffer> {
	return encodeEnvelopeWithPrefix(header, body, encoding, limits, 0);
}

export function decodeEnvelope(
	bytes: Uint8Array<ArrayBuffer>,
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
): Envelope {
	checkedWireLimits(limits);
	if (bytes.byteLength > limits.maxEncodedBytes) {
		throw new ProtocolCodecError({
			reason: "encoded_limit_exceeded",
			message: `encoded envelope exceeds limit of ${String(limits.maxEncodedBytes)} bytes`,
			limit: limits.maxEncodedBytes,
			observedBytes: bytes.byteLength,
		});
	}
	const flagsByte = bytes[0];
	if (flagsByte === undefined) {
		throw new ProtocolCodecError({
			reason: "invalid_flags",
			message: "empty envelope missing flags byte",
		});
	}
	const encoding = decodeFlags(flagsByte);
	const { value: headerLen, nextOffset } = readVarint(bytes, 1);
	if (headerLen > limits.maxHeaderBytes) {
		throw new ProtocolCodecError({
			reason: "header_limit_exceeded",
			message: `envelope header exceeds limit of ${String(limits.maxHeaderBytes)} bytes`,
			limit: limits.maxHeaderBytes,
			observedBytes: headerLen,
		});
	}
	const headerEnd = nextOffset + headerLen;
	if (headerEnd > bytes.byteLength) {
		throw new ProtocolCodecError({
			reason: "truncated_header",
			message: "truncated envelope header",
		});
	}
	const body = headerEnd === bytes.byteLength ? EMPTY_BODY : bytes.subarray(headerEnd);
	if (encoding === "none" && body.byteLength > limits.maxDecodedBytes) {
		throw new ProtocolCodecError({
			reason: "decoded_limit_exceeded",
			message: `decoded envelope body exceeds limit of ${String(limits.maxDecodedBytes)} bytes`,
			limit: limits.maxDecodedBytes,
			observedBytes: body.byteLength,
		});
	}
	const header = readEnvelopeHeader(bytes.subarray(nextOffset, headerEnd));
	return { header, body, encoding };
}

export function encodeEnvelopeEffect(
	header: WireHeader,
	body: Uint8Array = EMPTY_BODY,
	encoding: BodyEncoding = "none",
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
): Effect.Effect<Uint8Array<ArrayBuffer>, ProtocolCodecError> {
	return Effect.try({
		try: () => encodeEnvelope(header, body, encoding, limits),
		catch: (error) =>
			error instanceof ProtocolCodecError
				? error
				: new ProtocolCodecError({
						reason: "invalid_json",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function decodeEnvelopeEffect(
	bytes: Uint8Array<ArrayBuffer>,
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
): Effect.Effect<Envelope, ProtocolCodecError> {
	return Effect.try({
		try: () => decodeEnvelope(bytes, limits),
		catch: (error) =>
			error instanceof ProtocolCodecError
				? error
				: new ProtocolCodecError({
						reason: "invalid_json",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function decodeEnvelopeBody(
	envelope: Envelope,
	options?: DecodeEnvelopeBodyOptions,
): Effect.Effect<Uint8Array<ArrayBuffer>, CompressError> {
	const maxDecodedBytes = options?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
	if (envelope.encoding === "none") {
		if (
			!Number.isSafeInteger(maxDecodedBytes) ||
			maxDecodedBytes < 0 ||
			maxDecodedBytes > MAX_FRAME_PREFIX_BYTES
		) {
			return Effect.fail(
				new DecodedLimitExceededError({
					algorithm: "none",
					limit: maxDecodedBytes,
					observedBytes: envelope.body.byteLength,
					message: `invalid decoded body limit: ${String(maxDecodedBytes)}`,
				}),
			);
		}
		if (envelope.body.byteLength > maxDecodedBytes) {
			return Effect.fail(
				new DecodedLimitExceededError({
					algorithm: "none",
					limit: maxDecodedBytes,
					observedBytes: envelope.body.byteLength,
					message: `decoded body exceeded limit of ${String(maxDecodedBytes)} bytes`,
				}),
			);
		}
		return Effect.succeed(envelope.body);
	}
	return decompressBytes(envelope.body, envelope.encoding, {
		maxDecodedBytes,
		...(options?.inputChunkBytes !== undefined ? { inputChunkBytes: options.inputChunkBytes } : {}),
		...(options?.signal !== undefined ? { signal: options.signal } : {}),
	});
}

export function encodeCompressedEnvelopeEffect(
	header: WireHeader,
	rawBody: Uint8Array,
	encoding: BodyEncoding,
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
	options?: CompressOptions,
): Effect.Effect<Uint8Array<ArrayBuffer>, ProtocolCodecError | CompressError> {
	try {
		checkedWireLimits(limits);
	} catch (error) {
		return Effect.fail(
			error instanceof ProtocolCodecError
				? error
				: new ProtocolCodecError({
						reason: "invalid_limits",
						message: error instanceof Error ? error.message : String(error),
					}),
		);
	}
	if (rawBody.byteLength > limits.maxDecodedBytes) {
		return Effect.fail(
			new ProtocolCodecError({
				reason: "decoded_limit_exceeded",
				message: `raw envelope body exceeds decoded limit of ${String(limits.maxDecodedBytes)} bytes`,
				limit: limits.maxDecodedBytes,
				observedBytes: rawBody.byteLength,
			}),
		);
	}
	if (encoding === "none") {
		return encodeEnvelopeEffect(header, rawBody, "none", limits);
	}
	return Effect.flatMap(
		compressBytes(rawBody, encoding, {
			maxEncodedBytes:
				options?.maxEncodedBytes !== undefined
					? Math.min(options.maxEncodedBytes, limits.maxEncodedBytes)
					: limits.maxEncodedBytes,
			...(options?.inputChunkBytes !== undefined
				? { inputChunkBytes: options.inputChunkBytes }
				: {}),
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
		}),
		(compressed) => encodeEnvelopeEffect(header, compressed, encoding, limits),
	);
}
