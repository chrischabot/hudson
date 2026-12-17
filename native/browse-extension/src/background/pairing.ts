// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/pairing.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
const CONTEXT = "opencode-browser-pairing-v3";
const CROCKFORD = "[0-9A-HJKMNP-TV-Z]";
const CODE = new RegExp(`^${CROCKFORD}{8}$`);
const LEGACY_CODE = new RegExp(`^${CROCKFORD}{32}$`);
const encoder = new TextEncoder();

export type PairingCode = { code: string; legacy: boolean };

export function normalizePairingCode(input: unknown): PairingCode | undefined {
	if (typeof input !== "string") return undefined;
	const code = input.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
	if (CODE.test(code)) return { code, legacy: false };
	if (LEGACY_CODE.test(code)) return { code, legacy: true };
	return undefined;
}

export function randomNonce() {
	return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function pairingEndpoint(port: number) {
	return `127.0.0.1:${port}/extension`;
}

export async function pairingProof(
	token: string,
	role: "relay" | "extension",
	port: number,
	ownNonce: string,
	peerNonce: string,
) {
	return base64url(
		await hmac(
			encoder.encode(token),
			`${CONTEXT}|${role}|${pairingEndpoint(port)}|${peerNonce}|${ownNonce}`,
		),
	);
}

export function sameSecret(expected: string, actual: unknown) {
	if (typeof actual !== "string" || actual.length !== expected.length) return false;
	let difference = 0;
	for (let index = 0; index < expected.length; index++)
		difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
	return difference === 0;
}

export async function pairingCodeMaterial(code: PairingCode) {
	if (code.legacy) return code.code;
	const key = await crypto.subtle.importKey("raw", encoder.encode(code.code), "PBKDF2", false, [
		"deriveBits",
	]);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "PBKDF2",
			hash: "SHA-256",
			salt: encoder.encode(`${CONTEXT}|code`),
			iterations: 100_000,
		},
		key,
		256,
	);
	return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function ecdhKeyPair() {
	const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
		"deriveBits",
	]);
	const publicKey = base64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
	return {
		publicKey,
		async secret(peer: unknown) {
			if (typeof peer !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(peer)) return undefined;
			try {
				const key = await crypto.subtle.importKey(
					"raw",
					fromBase64url(peer),
					{ name: "ECDH", namedCurve: "P-256" },
					false,
					[],
				);
				return new Uint8Array(
					await crypto.subtle.deriveBits({ name: "ECDH", public: key }, pair.privateKey, 256),
				);
			} catch {
				return undefined;
			}
		},
	};
}

export type HandshakeTranscript = {
	port: number;
	extensionNonce: string;
	relayNonce: string;
	extensionKey: string;
	relayKey: string;
};

export async function pairingSessionKey(
	material: string,
	secret: Uint8Array,
	transcript: HandshakeTranscript,
) {
	const text = encoder.encode(
		`${CONTEXT}|session|${pairingEndpoint(transcript.port)}|${transcript.extensionNonce}|${transcript.relayNonce}|${transcript.extensionKey}|${transcript.relayKey}|`,
	);
	const message = new Uint8Array(text.length + secret.length);
	message.set(text);
	message.set(secret, text.length);
	return hmac(encoder.encode(material), message);
}

export async function sessionProof(sessionKey: Uint8Array, role: "relay" | "extension") {
	return base64url(await hmac(sessionKey, `${CONTEXT}|proof|${role}`));
}

export async function unwrapToken(sessionKey: Uint8Array, wrapped: unknown) {
	if (
		sessionKey.byteLength === 0 ||
		typeof wrapped !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(wrapped)
	)
		return undefined;
	const mask = await hmac(sessionKey, `${CONTEXT}|wrap`);
	return base64url(fromBase64url(wrapped).map((byte, index) => byte ^ mask[index]!));
}

async function hmac(key: Uint8Array, message: string | Uint8Array) {
	if (key.byteLength === 0) throw new Error("HMAC key must not be empty");
	const imported = await crypto.subtle.importKey(
		"raw",
		key as BufferSource,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(
		await crypto.subtle.sign(
			"HMAC",
			imported,
			(typeof message === "string" ? encoder.encode(message) : message) as BufferSource,
		),
	);
}

function fromBase64url(text: string) {
	return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) =>
		char.charCodeAt(0),
	);
}

function base64url(bytes: Uint8Array) {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
