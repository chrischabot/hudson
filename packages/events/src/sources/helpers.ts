import {
	type CryptoBytes,
	constantTimeEqual,
	hexDecode,
	hmacSha256,
} from "@hudson/protocol/crypto";
import type { Severity, Urgency } from "../wire.ts";
import { malformedError, utf8Decoder, utf8Encoder } from "./core.ts";
import type { IngressRequest, SourceEvent } from "./types.ts";

export function asObject(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || !value || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value));
}

export function stringField(value: unknown): string | undefined {
	return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

export function requiredText(value: unknown, field: string): string {
	const text = stringField(value);
	if (!text?.trim()) throw malformedError(`missing ${field}`);
	return text;
}

export function typedFields(fields: Record<string, unknown>): SourceEvent["typed"] {
	const entries = Object.entries(fields).filter(
		(entry): entry is [string, string | boolean | number] => {
			const value = entry[1];
			return (
				typeof value === "string" ||
				typeof value === "boolean" ||
				(typeof value === "number" && Number.isFinite(value))
			);
		},
	);
	return Object.fromEntries(entries);
}

export function timestampMs(value: unknown): number | undefined {
	const ms =
		typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

export function ingressRequest(
	request: Request,
	body: CryptoBytes,
	receivedAt: number,
): IngressRequest {
	let parsed: Record<string, unknown> | undefined;
	return {
		headers: request.headers,
		body,
		url: new URL(request.url),
		method: request.method,
		receivedAt,
		json() {
			if (!parsed) {
				let decodedText: string;
				let value: unknown;
				try {
					decodedText = utf8Decoder.decode(body);
					value = JSON.parse(decodedText);
				} catch {
					throw malformedError("invalid JSON request body");
				}
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					throw malformedError("expected JSON object");
				}
				parsed = asObject(value);
			}
			return parsed;
		},
	};
}

export function noHandshake(): null {
	return null;
}

export function urgencyFor(event: SourceEvent, severity: Severity): Urgency {
	if (
		event.sourceKind === "control" ||
		event.typed.muted === true ||
		event.typed.handshake === true
	) {
		return "silent";
	}
	switch (severity) {
		case 5:
			return "immediate";
		case 4:
			return "expedite";
		case 3:
		case 2:
			return "routine";
		case 1:
			return "digest";
	}
}

export function sliceCodeUnitsWellFormed(text: string, maxCodeUnits: number): string {
	let end = Math.min(text.length, maxCodeUnits);
	if (end > 0 && end < text.length) {
		const last = text.charCodeAt(end - 1);
		const next = text.charCodeAt(end);
		if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			end -= 1;
		}
	}
	return text.slice(0, end).toWellFormed();
}

export function wellFormedTypedFields(fields: SourceEvent["typed"]): SourceEvent["typed"] {
	const out: SourceEvent["typed"] = {};
	for (const [key, value] of Object.entries(fields)) {
		out[key.toWellFormed()] = typeof value === "string" ? value.toWellFormed() : value;
	}
	return out;
}

export function eventTitle(text: string): string {
	return Array.from(
		text
			.toWellFormed()
			.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
			.replace(/\s+/gu, " ")
			.trim(),
	)
		.slice(0, 120)
		.join("");
}

export function signedBody(prefix: string, body: Uint8Array): CryptoBytes {
	const head = utf8Encoder.encode(prefix);
	const out = new Uint8Array(head.length + body.length);
	out.set(head);
	out.set(body, head.length);
	return out;
}

export async function verifyHex(
	secret: CryptoBytes,
	body: CryptoBytes,
	hex: string | null | undefined,
	signal: AbortSignal,
): Promise<boolean> {
	signal.throwIfAborted();
	if (!secret.length || !hex || !/^[a-f\d]{64}$/iu.test(hex)) return false;
	const mac = hmacSha256(secret, body);
	signal.throwIfAborted();
	return constantTimeEqual(mac, hexDecode(hex));
}

export function fresh(receivedAt: number, timestampMsValue: number, windowMs: number): boolean {
	return (
		Number.isSafeInteger(timestampMsValue) &&
		timestampMsValue > 0 &&
		Math.abs(receivedAt - timestampMsValue) <= windowMs
	);
}

export async function verifySlackRequest(
	request: IngressRequest,
	secret: CryptoBytes,
	signal: AbortSignal,
): Promise<boolean> {
	const seconds = request.headers.get("x-slack-request-timestamp");
	const signature = request.headers.get("x-slack-signature");
	if (!seconds || !/^\d+$/u.test(seconds) || !signature?.startsWith("v0=")) return false;
	if (!fresh(request.receivedAt, Number(seconds) * 1000, 300_000)) return false;
	return verifyHex(secret, signedBody(`v0:${seconds}:`, request.body), signature.slice(3), signal);
}

export async function verifyMetaRequest(
	request: IngressRequest,
	secret: CryptoBytes,
	signal: AbortSignal,
): Promise<boolean> {
	const signature = request.headers.get("x-hub-signature-256");
	return (
		signature?.startsWith("sha256=") === true &&
		verifyHex(secret, request.body, signature.slice(7), signal)
	);
}

export function metaChallenge(request: IngressRequest, expected: CryptoBytes): Response | null {
	if (request.method !== "GET") return null;
	const query = request.url.searchParams;
	const tokenValue = query.get("hub.verify_token");
	const challenge = query.get("hub.challenge");
	if (
		query.get("hub.mode") !== "subscribe" ||
		challenge === null ||
		!expected.length ||
		!tokenValue ||
		!constantTimeEqual(utf8Encoder.encode(tokenValue), expected)
	) {
		return new Response(null, { status: 403 });
	}
	return new Response(challenge, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
