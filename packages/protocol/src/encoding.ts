import * as Data from "effect/Data";

export type CryptoBytes = Uint8Array<ArrayBuffer>;

type CryptoErrorCode =
	| "invalid_key"
	| "invalid_nonce"
	| "invalid_signature"
	| "invalid_encoding"
	| "invalid_length"
	| "authentication_failed"
	| "low_order_point";

export class CryptoError extends Data.TaggedError("CryptoError")<{
	readonly code: CryptoErrorCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

const base32Alphabet = "abcdefghijklmnopqrstuvwxyz234567";
const base64UrlPattern = /^[A-Za-z0-9_-]*$/;
const hexPattern = /^[0-9a-fA-F]*$/;

export function toOwnedBytes(bytes: Uint8Array): CryptoBytes {
	const out = new Uint8Array(bytes.byteLength);
	out.set(bytes);
	return out;
}

export function concatBytes(...parts: readonly Uint8Array[]): CryptoBytes {
	let total = 0;
	for (const part of parts) total += part.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

export function zeroize(bytes: Uint8Array): void {
	bytes.fill(0);
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
	// invariant(00 §5.4): constant-time comparison prevents timing side channels
	if (left.length !== right.length) return false;
	let diff = 0;
	for (let i = 0; i < left.length; i++) {
		diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
	}
	return diff === 0;
}

export function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function base64UrlDecode(value: string): CryptoBytes {
	if (!base64UrlPattern.test(value) || value.length % 4 === 1) {
		throw new CryptoError({ code: "invalid_encoding", message: "Invalid base64url string" });
	}
	const padded = value.replaceAll("-", "+").replaceAll("_", "/");
	const padLen = (4 - (padded.length % 4)) % 4;
	const binary = atob(padded + "=".repeat(padLen));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	if (base64UrlEncode(out) !== value) {
		throw new CryptoError({
			code: "invalid_encoding",
			message: "Non-canonical base64url encoding",
		});
	}
	return out;
}

export function base32Encode(bytes: Uint8Array): string {
	let result = "";
	let buffer = 0;
	let bits = 0;
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			result += base32Alphabet.charAt((buffer >>> bits) & 31);
		}
	}
	if (bits > 0) {
		result += base32Alphabet.charAt((buffer << (5 - bits)) & 31);
	}
	return result;
}

export function hexEncode(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i++) {
		out += (bytes[i] as number).toString(16).padStart(2, "0");
	}
	return out;
}

export function hexDecode(value: string): CryptoBytes {
	if (value.length % 2 !== 0 || !hexPattern.test(value)) {
		throw new CryptoError({ code: "invalid_encoding", message: "Invalid hexadecimal string" });
	}
	const out = new Uint8Array(value.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}
