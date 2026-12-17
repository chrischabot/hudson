import type { CryptoBytes } from "@hudson/protocol/crypto";
import { EventId, EventSourceId, NonNegativeInt } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";
import { EventTargetIdSchema } from "../ids.ts";
import { EventDraftSchema, ProvenanceSchema, SourceKindSchema } from "../wire.ts";

export const utf8Encoder = new TextEncoder();

export const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export const utf8LossyDecoder = new TextDecoder("utf-8");

export const protoUtf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

const InternalDraftContextSchema = Schema.Struct({
	eventId: EventId,
	targetId: EventTargetIdSchema,
	sourceId: EventSourceId,
	sourceKind: SourceKindSchema,
	provenance: ProvenanceSchema,
	receivedAt: NonNegativeInt,
});

export const decodeInternalDraftContextSync = Schema.decodeUnknownSync(InternalDraftContextSchema);

export const decodeEventDraftSync = Schema.decodeUnknownSync(EventDraftSchema);

const EventIngressErrorCodeSchema = Schema.Literals([
	"unsupported_provider",
	"unauthorized",
	"expired_credential",
	"malformed_request",
	"payload_too_large",
	"provider_document_unavailable",
	"transient_failure",
	"aborted",
]);

export class EventIngressError extends Schema.TaggedError<EventIngressError>()(
	"EventIngressError",
	{
		code: EventIngressErrorCodeSchema,
		status: Schema.Int,
		message: Schema.String,
	},
) {}

export function malformedError(message: string): EventIngressError {
	return new EventIngressError({ code: "malformed_request", status: 400, message });
}

export function payloadTooLargeError(message: string): EventIngressError {
	return new EventIngressError({ code: "payload_too_large", status: 413, message });
}

export function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export function decodeStrictBase64(value: string): CryptoBytes | null {
	// external(TC39 Uint8Array.fromBase64): ASCII whitespace is ignored before strict padding and trailing-bit checks
	const stripped = value.replace(/[\t\n\f\r ]+/gu, "");
	if (!STRICT_BASE64_RE.test(stripped)) return null;
	try {
		const binary = atob(stripped);
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			out[i] = binary.charCodeAt(i);
		}
		if (encodeBase64(out) !== stripped) return null;
		return out;
	} catch {
		return null;
	}
}

export function decodeLooseBase64(value: string): CryptoBytes | null {
	try {
		const cleaned = value.replace(/\s+/gu, "");
		const padLen = (4 - (cleaned.length % 4)) % 4;
		const binary = atob(cleaned + "=".repeat(padLen));
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			out[i] = binary.charCodeAt(i);
		}
		return out;
	} catch {
		return null;
	}
}

export function parseUrlSafe(input: string): URL | null {
	try {
		return new URL(input);
	} catch {
		return null;
	}
}

export function canParseUrl(input: string): boolean {
	return parseUrlSafe(input) !== null;
}
