import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, PosInt } from "../fields.ts";
import { args, stored } from "../schema.ts";
import {
	KIBIBYTE,
	MEBIBYTE,
	SSP_FEATURE_BROWSER_FRAME_BYTES,
	SspProtocolError,
	sspCloseCodes,
	utf8Decoder,
	utf8Encoder,
} from "./primitives.ts";

export const BrowserControlState = Schema.Literals(["agent", "handoff", "owner"]);

export type BrowserControlState = typeof BrowserControlState.Type;

export const BROWSER_FRAME_BYTES_CODEC = SSP_FEATURE_BROWSER_FRAME_BYTES;

export const BrowserFrameHeader = args({
	tabId: NonEmptyText,
	frameSeq: NonNegInt,
	width: PosInt,
	height: PosInt,
	mime: Schema.Literal("image/jpeg"),
	capturedAtMs: NonNegInt,
	byteLength: Schema.optionalKey(NonNegInt),
	url: Schema.optionalKey(Schema.String),
	title: Schema.optionalKey(Schema.String),
	controlState: Schema.optionalKey(BrowserControlState),
});

export type BrowserFrameHeader = typeof BrowserFrameHeader.Type;

export const BrowserFramePacket = Schema.Struct({
	header: BrowserFrameHeader,
	body: Schema.Uint8Array,
});

export type BrowserFramePacket = typeof BrowserFramePacket.Type;

export const BrowserFrameInlineFallback = Schema.Struct({
	mode: Schema.Literal("legacy"),
	header: Schema.Unknown,
	sha256: NonEmptyText,
	dataBase64: NonEmptyText,
});

export type BrowserFrameInlineFallback = typeof BrowserFrameInlineFallback.Type;

export function negotiateBrowserFrameCodec(
	peerFeatures: readonly string[],
): typeof SSP_FEATURE_BROWSER_FRAME_BYTES | "inline-base64" {
	return peerFeatures.includes(SSP_FEATURE_BROWSER_FRAME_BYTES)
		? SSP_FEATURE_BROWSER_FRAME_BYTES
		: "inline-base64";
}

export function normalizeBrowserFrameHeader(raw: unknown, bodyLength?: number): BrowserFrameHeader {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Browser frame header must be an object",
		});
	}
	const obj = raw as Record<string, unknown>;
	const rawTab = obj.tabId ?? obj.tab;
	const tabId =
		typeof rawTab === "string"
			? rawTab
			: typeof rawTab === "number" && Number.isSafeInteger(rawTab)
				? String(rawTab)
				: undefined;
	const frameSeq = obj.frameSeq ?? obj.seq;
	const mime = obj.mime ?? obj.mimeType ?? "image/jpeg";
	const capturedAtMs = obj.capturedAtMs ?? obj.timestampMs;
	const declaredLength = obj.byteLength;
	if (declaredLength !== undefined) {
		if (
			typeof declaredLength !== "number" ||
			!Number.isSafeInteger(declaredLength) ||
			declaredLength < 0 ||
			(bodyLength !== undefined && declaredLength !== bodyLength)
		) {
			throw new SspProtocolError({
				code: sspCloseCodes.protocol,
				reason: "Browser frame byteLength mismatch",
			});
		}
	}
	const normalized: Record<string, unknown> = {
		tabId,
		frameSeq,
		width: obj.width,
		height: obj.height,
		mime,
		capturedAtMs,
		...(declaredLength !== undefined ? { byteLength: declaredLength } : {}),
		...(obj.url !== undefined ? { url: obj.url } : {}),
		...(obj.title !== undefined ? { title: obj.title } : {}),
		...(obj.controlState !== undefined ? { controlState: obj.controlState } : {}),
	};
	try {
		return decodeBrowserFrameHeaderSync(normalized);
	} catch {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Invalid browser frame header schema",
		});
	}
}

const BROWSER_FRAME_HEADER_MAX_BYTES = 64 * KIBIBYTE;

const BROWSER_FRAME_BODY_MAX_BYTES = 16 * MEBIBYTE;

const decodeBrowserFrameHeaderSync = Schema.decodeUnknownSync(BrowserFrameHeader);

export function encodeBrowserFramePacket(packet: BrowserFramePacket): Uint8Array {
	const validHeader = decodeBrowserFrameHeaderSync(packet.header);
	const headerBytes = utf8Encoder.encode(JSON.stringify(validHeader));
	if (headerBytes.byteLength === 0 || headerBytes.byteLength > BROWSER_FRAME_HEADER_MAX_BYTES) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Browser frame header length out of bounds",
		});
	}
	if (packet.body.byteLength > BROWSER_FRAME_BODY_MAX_BYTES) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Browser frame body exceeds maximum wire size",
		});
	}
	const out = new Uint8Array(4 + headerBytes.byteLength + packet.body.byteLength);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint32(0, headerBytes.byteLength, false);
	out.set(headerBytes, 4);
	out.set(packet.body, 4 + headerBytes.byteLength);
	return out;
}

export function decodeBrowserFramePacket(bytes: Uint8Array): BrowserFramePacket {
	if (bytes.byteLength < 4) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Truncated browser frame packet header length",
		});
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLength = view.getUint32(0, false);
	if (
		headerLength === 0 ||
		headerLength > BROWSER_FRAME_HEADER_MAX_BYTES ||
		4 + headerLength > bytes.byteLength
	) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Invalid browser frame header length",
		});
	}
	const bodyLength = bytes.byteLength - 4 - headerLength;
	if (bodyLength > BROWSER_FRAME_BODY_MAX_BYTES) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Browser frame body exceeds maximum wire size",
		});
	}
	const headerSlice = bytes.subarray(4, 4 + headerLength);
	let rawHeader: unknown;
	try {
		rawHeader = JSON.parse(utf8Decoder.decode(headerSlice));
	} catch {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Malformed browser frame header JSON",
		});
	}
	let header: BrowserFrameHeader;
	try {
		header = decodeBrowserFrameHeaderSync(rawHeader);
	} catch {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Invalid browser frame header schema",
		});
	}
	return { header, body: bytes.subarray(4 + headerLength) };
}

export function decodeNormalizedBrowserFramePacket(bytes: Uint8Array): BrowserFramePacket {
	if (bytes.byteLength < 4) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Truncated browser frame packet header length",
		});
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLength = view.getUint32(0, false);
	if (
		headerLength === 0 ||
		headerLength > BROWSER_FRAME_HEADER_MAX_BYTES ||
		4 + headerLength > bytes.byteLength
	) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Invalid browser frame header length",
		});
	}
	const body = bytes.subarray(4 + headerLength);
	if (body.byteLength > BROWSER_FRAME_BODY_MAX_BYTES) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Browser frame body exceeds maximum wire size",
		});
	}
	let rawHeader: unknown;
	try {
		rawHeader = JSON.parse(utf8Decoder.decode(bytes.subarray(4, 4 + headerLength)));
	} catch {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Malformed browser frame header JSON",
		});
	}
	return { header: normalizeBrowserFrameHeader(rawHeader, body.byteLength), body };
}

export const SspBrowserChannelState = stored({
	url: Schema.String,
	tabs: Schema.Array(stored({ id: NonEmptyText, url: Schema.String, title: Schema.String })),
	activeTabId: Schema.NullOr(Schema.String),
	frame: Schema.NullOr(BrowserFrameHeader),
	controlState: Schema.optionalKey(BrowserControlState),
	handoffMessage: Schema.optionalKey(Schema.String),
	viewport: Schema.optionalKey(stored({ width: PosInt, height: PosInt })),
	hostLabel: Schema.optionalKey(Schema.String),
	target: Schema.optionalKey(Schema.String),
});

export type SspBrowserChannelState = typeof SspBrowserChannelState.Type;
