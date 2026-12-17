import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf as nobleHkdf } from "@noble/hashes/hkdf.js";
import { hmac as nobleHmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import {
	base32Encode,
	base64UrlDecode,
	base64UrlEncode,
	type CryptoBytes,
	CryptoError,
	constantTimeEqual,
	toOwnedBytes,
	zeroize,
} from "./encoding.ts";

export {
	base32Encode,
	base64UrlDecode,
	base64UrlEncode,
	type CryptoBytes,
	CryptoError,
	concatBytes,
	constantTimeEqual,
	hexDecode,
	hexEncode,
	toOwnedBytes,
	zeroize,
} from "./encoding.ts";

export interface P256PublicJwk {
	readonly kty: "EC";
	readonly crv: "P-256";
	readonly x: string;
	readonly y: string;
}

interface P256KeyPair {
	readonly privateKey: CryptoBytes;
	readonly publicKey: CryptoBytes;
	readonly jwk: P256PublicJwk;
}

export interface X25519KeyPair {
	readonly privateKey: CryptoBytes;
	readonly publicKey: CryptoBytes;
}

const textEncoder = new TextEncoder();
const maxRandomChunk = 65_536;
const chachaConstants = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
const emptyBytes = new Uint8Array(0);

export function randomBytes(length: number): CryptoBytes {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new CryptoError({
			code: "invalid_length",
			message: "Random byte count must be a non-negative safe integer",
		});
	}
	const out = new Uint8Array(length);
	for (let offset = 0; offset < length; offset += maxRandomChunk) {
		crypto.getRandomValues(out.subarray(offset, Math.min(offset + maxRandomChunk, length)));
	}
	return out;
}

export function sha256(bytes: Uint8Array): CryptoBytes {
	return toOwnedBytes(nobleSha256(bytes));
}

export { createSha256 } from "./canonical.ts";

export function hmacSha256(key: Uint8Array, data: Uint8Array): CryptoBytes {
	return toOwnedBytes(nobleHmac(nobleSha256, key, data));
}

export function hkdfSha256(
	ikm: Uint8Array,
	salt: Uint8Array | undefined,
	info: Uint8Array | undefined,
	length: number,
): CryptoBytes {
	if (!Number.isSafeInteger(length) || length < 0 || length > 255 * 32) {
		throw new CryptoError({
			code: "invalid_length",
			message: "HKDF-SHA256 output length must be between 0 and 8160 bytes",
		});
	}
	return toOwnedBytes(nobleHkdf(nobleSha256, ikm, salt, info, length));
}

function assertWellFormedUtf16(value: string): void {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i += 1;
				continue;
			}
			throw new CryptoError({
				code: "invalid_encoding",
				message: "Derived key part contains an unpaired high UTF-16 surrogate",
			});
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			throw new CryptoError({
				code: "invalid_encoding",
				message: "Derived key part contains an unpaired low UTF-16 surrogate",
			});
		}
	}
}

export function derivedKeyDigest(...parts: readonly (string | Uint8Array)[]): CryptoBytes {
	const fields = parts.map((part) => {
		if (typeof part === "string") {
			assertWellFormedUtf16(part);
			return textEncoder.encode(part);
		}
		return part;
	});
	let total = 0;
	for (const field of fields) {
		if (field.byteLength > 0xffff_ffff) {
			throw new CryptoError({
				code: "invalid_length",
				message: "Derived key field exceeds uint32 length",
			});
		}
		total += 4 + field.byteLength;
	}
	const buffer = new Uint8Array(total);
	const view = new DataView(buffer.buffer);
	let offset = 0;
	for (const field of fields) {
		view.setUint32(offset, field.byteLength, false);
		buffer.set(field, offset + 4);
		offset += 4 + field.byteLength;
	}
	return sha256(buffer);
}

export function derivedKey(...parts: readonly (string | Uint8Array)[]): string {
	return base32Encode(derivedKeyDigest(...parts)).slice(0, 26);
}

function derInteger(bytes: Uint8Array): CryptoBytes {
	let offset = 0;
	while (offset < bytes.length - 1 && bytes[offset] === 0) offset++;
	const padZero = (bytes[offset] ?? 0) >= 0x80 ? 1 : 0;
	const length = bytes.length - offset + padZero;
	const out = new Uint8Array(2 + length);
	out[0] = 0x02;
	out[1] = length;
	out.set(bytes.subarray(offset), 2 + padZero);
	return out;
}

export function signatureToDer(raw: Uint8Array): CryptoBytes {
	if (raw.length !== 64) {
		throw new CryptoError({
			code: "invalid_signature",
			message: "ES256 raw signature must be 64 bytes",
		});
	}
	const r = derInteger(raw.subarray(0, 32));
	const s = derInteger(raw.subarray(32, 64));
	const out = new Uint8Array(2 + r.length + s.length);
	out[0] = 0x30;
	out[1] = r.length + s.length;
	out.set(r, 2);
	out.set(s, 2 + r.length);
	return out;
}

export function signatureFromDer(der: Uint8Array): CryptoBytes {
	if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) {
		throw new CryptoError({ code: "invalid_signature", message: "Invalid ES256 DER sequence" });
	}
	const raw = new Uint8Array(64);
	let offset = 2;
	for (const end of [32, 64]) {
		const len = der[offset + 1];
		if (der[offset] !== 0x02 || !len || len > 33 || offset + 2 + len > der.length) {
			throw new CryptoError({ code: "invalid_signature", message: "Invalid ES256 DER integer" });
		}
		const bytes = der.subarray(offset + 2, offset + 2 + len);
		const first = bytes[0] ?? 0;
		const hasPad = first === 0 && len > 1;
		if (first >= 0x80 || (hasPad && (bytes[1] ?? 0) < 0x80) || (!hasPad && len > 32)) {
			throw new CryptoError({
				code: "invalid_signature",
				message: "Non-canonical ES256 DER integer",
			});
		}
		const magnitude = bytes.subarray(hasPad ? 1 : 0);
		raw.set(magnitude, end - magnitude.length);
		offset += 2 + len;
	}
	if (offset !== der.length) {
		throw new CryptoError({
			code: "invalid_signature",
			message: "Trailing bytes in ES256 DER signature",
		});
	}
	return raw;
}

export function p256PublicKeyToJwk(publicKey: Uint8Array): P256PublicJwk {
	let uncompressed: Uint8Array;
	try {
		uncompressed = p256.Point.fromBytes(publicKey).toBytes(false);
	} catch (cause) {
		throw new CryptoError({
			code: "invalid_key",
			message: "Invalid P-256 public key bytes",
			cause,
		});
	}
	return {
		kty: "EC",
		crv: "P-256",
		x: base64UrlEncode(uncompressed.subarray(1, 33)),
		y: base64UrlEncode(uncompressed.subarray(33, 65)),
	};
}

export function p256JwkToPublicKey(jwk: P256PublicJwk): CryptoBytes {
	if (jwk.kty !== "EC" || jwk.crv !== "P-256") {
		throw new CryptoError({ code: "invalid_key", message: "Expected an EC P-256 public JWK" });
	}
	const x = base64UrlDecode(jwk.x);
	const y = base64UrlDecode(jwk.y);
	if (x.length !== 32 || y.length !== 32) {
		throw new CryptoError({
			code: "invalid_key",
			message: "P-256 JWK coordinates must each be 32 bytes",
		});
	}
	const uncompressed = new Uint8Array(65);
	uncompressed[0] = 0x04;
	uncompressed.set(x, 1);
	uncompressed.set(y, 33);
	try {
		p256.Point.fromBytes(uncompressed);
	} catch (cause) {
		throw new CryptoError({
			code: "invalid_key",
			message: "P-256 JWK point is not on the curve",
			cause,
		});
	}
	return uncompressed;
}

export function p256Keygen(): P256KeyPair {
	const pair = p256.keygen();
	const privateKey = toOwnedBytes(pair.secretKey);
	const publicKey = toOwnedBytes(p256.getPublicKey(privateKey, false));
	return { privateKey, publicKey, jwk: p256PublicKeyToJwk(publicKey) };
}

export function p256PublicKeyFromPrivate(privateKey: Uint8Array, compressed = false): CryptoBytes {
	if (privateKey.length !== 32) {
		throw new CryptoError({ code: "invalid_key", message: "P-256 private key must be 32 bytes" });
	}
	try {
		return toOwnedBytes(p256.getPublicKey(privateKey, compressed));
	} catch (cause) {
		throw new CryptoError({
			code: "invalid_key",
			message: "Invalid P-256 private key scalar",
			cause,
		});
	}
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;

function bytesToBigInt(bytes: Uint8Array): bigint {
	let result = 0n;
	for (let i = 0; i < bytes.length; i++) {
		result = (result << 8n) | BigInt(bytes[i] ?? 0);
	}
	return result;
}

function bigIntToBytes32(value: bigint): CryptoBytes {
	const out = new Uint8Array(32);
	let remaining = value;
	for (let i = 31; i >= 0; i--) {
		out[i] = Number(remaining & 0xffn);
		remaining >>= 8n;
	}
	return out;
}

export function isCanonicalLowS(rawSignature: Uint8Array): boolean {
	if (rawSignature.length !== 64) return false;
	const r = bytesToBigInt(rawSignature.subarray(0, 32));
	const s = bytesToBigInt(rawSignature.subarray(32, 64));
	return r > 0n && r < P256_ORDER && s > 0n && s <= P256_HALF_ORDER;
}

export function normalizeLowS(rawSignature: Uint8Array): CryptoBytes {
	if (rawSignature.length !== 64) {
		throw new CryptoError({
			code: "invalid_signature",
			message: "ES256 raw signature must be 64 bytes",
		});
	}
	const r = bytesToBigInt(rawSignature.subarray(0, 32));
	const s = bytesToBigInt(rawSignature.subarray(32, 64));
	if (r === 0n || r >= P256_ORDER || s === 0n || s >= P256_ORDER) {
		throw new CryptoError({
			code: "invalid_signature",
			message: "ES256 signature scalar out of range",
		});
	}
	const normalized = toOwnedBytes(rawSignature);
	if (s > P256_HALF_ORDER) {
		normalized.set(bigIntToBytes32(P256_ORDER - s), 32);
	}
	return normalized;
}

export function p256Sign(
	privateKey: Uint8Array,
	message: Uint8Array,
	format: "raw" | "der" = "raw",
): CryptoBytes {
	if (privateKey.length !== 32) {
		throw new CryptoError({ code: "invalid_key", message: "P-256 private key must be 32 bytes" });
	}
	try {
		// invariant(04 §2.3): emit canonical low-S signatures to prevent ECDSA malleability forks
		const raw = normalizeLowS(p256.sign(message, privateKey, { prehash: true, lowS: true }));
		return format === "raw" ? raw : signatureToDer(raw);
	} catch (cause) {
		throw new CryptoError({
			code: "invalid_key",
			message: "Failed to sign message with P-256 private key",
			cause,
		});
	}
}

export function p256Verify(
	publicKey: Uint8Array | P256PublicJwk,
	message: Uint8Array,
	signature: Uint8Array,
	format: "raw" | "der" = "raw",
	options?: { readonly allowHighS?: boolean },
): boolean {
	try {
		const rawPub = publicKey instanceof Uint8Array ? publicKey : p256JwkToPublicKey(publicKey);
		const rawSig = format === "der" ? signatureFromDer(signature) : signature;
		if (rawSig.length !== 64) return false;
		const allowHighS = options?.allowHighS ?? false;
		// invariant(04 §2.3): enforce canonical low-S by default to eliminate ECDSA signature malleability
		if (!allowHighS && !isCanonicalLowS(rawSig)) return false;
		return p256.verify(rawSig, message, rawPub, { prehash: true, lowS: !allowHighS });
	} catch {
		return false;
	}
}

function assertWebCryptoP256(key: CryptoKey): void {
	if (
		key.algorithm.name !== "ECDSA" ||
		!("namedCurve" in key.algorithm) ||
		key.algorithm.namedCurve !== "P-256"
	) {
		throw new CryptoError({
			code: "invalid_key",
			message: "ES256 requires a WebCrypto ECDSA P-256 key",
		});
	}
}

export async function signES256Bytes(
	key: CryptoKey,
	bytes: CryptoBytes,
	format: "raw" | "der" = "raw",
): Promise<CryptoBytes> {
	assertWebCryptoP256(key);
	const raw = normalizeLowS(
		new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes)),
	);
	return format === "raw" ? raw : signatureToDer(raw);
}

const ED25519_SPKI_PREFIX = new Uint8Array([
	0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const ED25519_PEM_RE =
	/^-----BEGIN PUBLIC KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PUBLIC KEY-----$/u;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export function parseEd25519PublicKeyRaw(publicKey: string | Uint8Array): CryptoBytes {
	if (publicKey instanceof Uint8Array) {
		if (publicKey.byteLength === 32) {
			return toOwnedBytes(publicKey);
		}
		if (
			publicKey.byteLength === 44 &&
			constantTimeEqual(publicKey.subarray(0, 12), ED25519_SPKI_PREFIX)
		) {
			return toOwnedBytes(publicKey.subarray(12));
		}
		throw new CryptoError({
			code: "invalid_key",
			message: "Ed25519 public key must be 32 raw bytes or 44-byte SPKI DER",
		});
	}
	if (typeof publicKey === "string") {
		const match = ED25519_PEM_RE.exec(publicKey.trim());
		if (!match) {
			throw new CryptoError({
				code: "invalid_key",
				message: "Ed25519 public key string must be SPKI PEM",
			});
		}
		const b64 = (match[1] ?? "").replace(/\s+/gu, "");
		if (b64.length === 0 || !STRICT_BASE64_RE.test(b64)) {
			throw new CryptoError({
				code: "invalid_key",
				message: "Malformed base64 body in Ed25519 SPKI PEM",
			});
		}
		let binary: string;
		try {
			binary = atob(b64);
		} catch (cause) {
			throw new CryptoError({
				code: "invalid_key",
				message: "Failed to decode Ed25519 SPKI PEM",
				cause,
			});
		}
		const der = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			der[i] = binary.charCodeAt(i);
		}
		if (der.byteLength !== 44 || !constantTimeEqual(der.subarray(0, 12), ED25519_SPKI_PREFIX)) {
			throw new CryptoError({
				code: "invalid_key",
				message: "Ed25519 SPKI PEM does not encode a 32-byte Ed25519 public key",
			});
		}
		return toOwnedBytes(der.subarray(12));
	}
	throw new CryptoError({
		code: "invalid_key",
		message: "Unsupported Ed25519 public key format",
	});
}

export function ed25519Verify(
	publicKey: string | Uint8Array,
	message: Uint8Array,
	signature: Uint8Array,
): boolean {
	if (signature.byteLength !== 64) return false;
	try {
		const rawPub = parseEd25519PublicKeyRaw(publicKey);
		return ed25519.verify(signature, message, rawPub, { zip215: false });
	} catch {
		return false;
	}
}

export function x25519Keygen(): X25519KeyPair {
	const pair = x25519.keygen();
	return { privateKey: toOwnedBytes(pair.secretKey), publicKey: toOwnedBytes(pair.publicKey) };
}

export function x25519PublicKeyFromPrivate(privateKey: Uint8Array): CryptoBytes {
	if (privateKey.length !== 32) {
		throw new CryptoError({ code: "invalid_key", message: "X25519 private key must be 32 bytes" });
	}
	return toOwnedBytes(x25519.getPublicKey(privateKey));
}

export function x25519Agree(privateKey: Uint8Array, peerPublicKey: Uint8Array): CryptoBytes {
	if (privateKey.length !== 32 || peerPublicKey.length !== 32) {
		throw new CryptoError({ code: "invalid_key", message: "X25519 keys must each be 32 bytes" });
	}
	let shared: CryptoBytes;
	try {
		shared = toOwnedBytes(x25519.getSharedSecret(privateKey, peerPublicKey));
	} catch (cause) {
		throw new CryptoError({
			code: "low_order_point",
			message: "X25519 agreement rejected low-order or invalid peer public key",
			cause,
		});
	}
	let nonZero = 0;
	for (let i = 0; i < shared.length; i++) {
		nonZero |= shared[i] ?? 0;
	}
	// invariant(RFC 7748 §6.1): reject all-zero X25519 shared secrets produced by low-order peer points
	if (nonZero === 0) {
		zeroize(shared);
		throw new CryptoError({
			code: "low_order_point",
			message: "X25519 agreement produced an all-zero shared secret",
		});
	}
	return shared;
}

function readU32Le(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

function writeU32Le(bytes: Uint8Array, offset: number, value: number): void {
	bytes[offset] = value & 0xff;
	bytes[offset + 1] = (value >>> 8) & 0xff;
	bytes[offset + 2] = (value >>> 16) & 0xff;
	bytes[offset + 3] = (value >>> 24) & 0xff;
}

function rotl32(value: number, bits: number): number {
	return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function quarterRound(s: Uint32Array, a: number, b: number, c: number, d: number): void {
	let sa = s[a] as number;
	let sb = s[b] as number;
	let sc = s[c] as number;
	let sd = s[d] as number;
	sa = (sa + sb) >>> 0;
	sd = rotl32(sd ^ sa, 16);
	sc = (sc + sd) >>> 0;
	sb = rotl32(sb ^ sc, 12);
	sa = (sa + sb) >>> 0;
	sd = rotl32(sd ^ sa, 8);
	sc = (sc + sd) >>> 0;
	sb = rotl32(sb ^ sc, 7);
	s[a] = sa;
	s[b] = sb;
	s[c] = sc;
	s[d] = sd;
}

function chacha20Block(
	key: Uint8Array,
	counter: number,
	nonce: Uint8Array,
	out: Uint8Array,
	state: Uint32Array,
	working: Uint32Array,
): void {
	state[0] = chachaConstants[0] as number;
	state[1] = chachaConstants[1] as number;
	state[2] = chachaConstants[2] as number;
	state[3] = chachaConstants[3] as number;
	for (let i = 0; i < 8; i++) state[4 + i] = readU32Le(key, i * 4);
	state[12] = counter >>> 0;
	state[13] = readU32Le(nonce, 0);
	state[14] = readU32Le(nonce, 4);
	state[15] = readU32Le(nonce, 8);
	working.set(state);
	for (let i = 0; i < 10; i++) {
		quarterRound(working, 0, 4, 8, 12);
		quarterRound(working, 1, 5, 9, 13);
		quarterRound(working, 2, 6, 10, 14);
		quarterRound(working, 3, 7, 11, 15);
		quarterRound(working, 0, 5, 10, 15);
		quarterRound(working, 1, 6, 11, 12);
		quarterRound(working, 2, 7, 8, 13);
		quarterRound(working, 3, 4, 9, 14);
	}
	for (let i = 0; i < 16; i++) {
		writeU32Le(out, i * 4, ((working[i] as number) + (state[i] as number)) >>> 0);
	}
}

function chacha20Xor(
	key: Uint8Array,
	nonce: Uint8Array,
	initialCounter: number,
	input: Uint8Array,
	output: Uint8Array,
): void {
	const state = new Uint32Array(16);
	const working = new Uint32Array(16);
	const block = new Uint8Array(64);
	let counter = initialCounter >>> 0;
	try {
		for (let offset = 0; offset < input.length; offset += 64) {
			chacha20Block(key, counter, nonce, block, state, working);
			counter = (counter + 1) >>> 0;
			const take = Math.min(64, input.length - offset);
			for (let i = 0; i < take; i++) {
				output[offset + i] = (input[offset + i] as number) ^ (block[i] as number);
			}
		}
	} finally {
		state.fill(0);
		working.fill(0);
		block.fill(0);
	}
}

function poly1305Mac(otk: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): CryptoBytes {
	const rBytes = new Uint8Array(16);
	rBytes.set(otk.subarray(0, 16));
	rBytes[3] = (rBytes[3] as number) & 15;
	rBytes[7] = (rBytes[7] as number) & 15;
	rBytes[11] = (rBytes[11] as number) & 15;
	rBytes[15] = (rBytes[15] as number) & 15;
	rBytes[4] = (rBytes[4] as number) & 252;
	rBytes[8] = (rBytes[8] as number) & 252;
	rBytes[12] = (rBytes[12] as number) & 252;

	const r = new Int32Array(10);
	const t0 = readU32Le(rBytes, 0);
	const t1 = readU32Le(rBytes, 4);
	const t2 = readU32Le(rBytes, 8);
	const t3 = readU32Le(rBytes, 12);
	r[0] = t0 & 0x1fff;
	r[1] = (t0 >>> 13) & 0x1fff;
	r[2] = ((t0 >>> 26) | (t1 << 6)) & 0x1fff;
	r[3] = (t1 >>> 7) & 0x1fff;
	r[4] = ((t1 >>> 20) | (t2 << 12)) & 0x1fff;
	r[5] = (t2 >>> 1) & 0x1fff;
	r[6] = (t2 >>> 14) & 0x1fff;
	r[7] = ((t2 >>> 27) | (t3 << 5)) & 0x1fff;
	r[8] = (t3 >>> 8) & 0x1fff;
	r[9] = (t3 >>> 21) & 0x1fff;

	const h = new Float64Array(10);
	const d = new Float64Array(10);
	const block = new Uint8Array(16);

	const processBlock = (bytes: Uint8Array, offset: number, length: number): void => {
		let b0: number;
		let b1: number;
		let b2: number;
		let b3: number;
		if (length === 16) {
			b0 = readU32Le(bytes, offset);
			b1 = readU32Le(bytes, offset + 4);
			b2 = readU32Le(bytes, offset + 8);
			b3 = readU32Le(bytes, offset + 12);
		} else {
			block.fill(0);
			block.set(bytes.subarray(offset, offset + length));
			b0 = readU32Le(block, 0);
			b1 = readU32Le(block, 4);
			b2 = readU32Le(block, 8);
			b3 = readU32Le(block, 12);
		}
		h[0] = (h[0] as number) + (b0 & 0x1fff);
		h[1] = (h[1] as number) + ((b0 >>> 13) & 0x1fff);
		h[2] = (h[2] as number) + (((b0 >>> 26) | (b1 << 6)) & 0x1fff);
		h[3] = (h[3] as number) + ((b1 >>> 7) & 0x1fff);
		h[4] = (h[4] as number) + (((b1 >>> 20) | (b2 << 12)) & 0x1fff);
		h[5] = (h[5] as number) + ((b2 >>> 1) & 0x1fff);
		h[6] = (h[6] as number) + ((b2 >>> 14) & 0x1fff);
		h[7] = (h[7] as number) + (((b2 >>> 27) | (b3 << 5)) & 0x1fff);
		h[8] = (h[8] as number) + ((b3 >>> 8) & 0x1fff);
		h[9] = (h[9] as number) + ((b3 >>> 21) | (1 << 11));

		for (let i = 0; i < 10; i++) {
			let sum = 0;
			for (let j = 0; j <= i; j++) {
				sum += (h[j] as number) * (r[i - j] as number);
			}
			for (let j = i + 1; j < 10; j++) {
				sum += (h[j] as number) * (r[10 + i - j] as number) * 5;
			}
			d[i] = sum;
		}
		let carry = 0;
		for (let i = 0; i < 10; i++) {
			const v = (d[i] as number) + carry;
			carry = Math.floor(v / 8192);
			h[i] = v - carry * 8192;
		}
		const c0 = (h[0] as number) + carry * 5;
		carry = Math.floor(c0 / 8192);
		h[0] = c0 - carry * 8192;
		h[1] = (h[1] as number) + carry;
	};

	const feedPadded = (data: Uint8Array): void => {
		let offset = 0;
		while (offset + 16 <= data.length) {
			processBlock(data, offset, 16);
			offset += 16;
		}
		if (offset < data.length) {
			processBlock(data, offset, data.length - offset);
		}
	};

	feedPadded(aad);
	feedPadded(ciphertext);

	const lengths = new Uint8Array(16);
	const view = new DataView(lengths.buffer);
	view.setBigUint64(0, BigInt(aad.length), true);
	view.setBigUint64(8, BigInt(ciphertext.length), true);
	processBlock(lengths, 0, 16);

	let carry = 0;
	for (let i = 0; i < 10; i++) {
		const v = (h[i] as number) + carry;
		carry = Math.floor(v / 8192);
		h[i] = v - carry * 8192;
	}
	const h0Next = (h[0] as number) + carry * 5;
	carry = Math.floor(h0Next / 8192);
	h[0] = h0Next - carry * 8192;
	for (let i = 1; i < 10; i++) {
		const v = (h[i] as number) + carry;
		carry = Math.floor(v / 8192);
		h[i] = v - carry * 8192;
	}
	h[0] = (h[0] as number) + carry * 5;

	const g = new Int32Array(10);
	let gCarry = 5;
	for (let i = 0; i < 10; i++) {
		const v = ((h[i] as number) | 0) + gCarry;
		g[i] = v & 0x1fff;
		gCarry = v >>> 13;
	}
	const mask = -gCarry;
	const invMask = ~mask;
	for (let i = 0; i < 10; i++) {
		h[i] = (((h[i] as number) | 0) & invMask) | ((g[i] as number) & mask);
	}

	const h0 = (h[0] as number) | 0;
	const h1 = (h[1] as number) | 0;
	const h2 = (h[2] as number) | 0;
	const h3 = (h[3] as number) | 0;
	const h4 = (h[4] as number) | 0;
	const h5 = (h[5] as number) | 0;
	const h6 = (h[6] as number) | 0;
	const h7 = (h[7] as number) | 0;
	const h8 = (h[8] as number) | 0;
	const h9 = (h[9] as number) | 0;

	const w0 = (h0 | (h1 << 13) | (h2 << 26)) >>> 0;
	const w1 = ((h2 >>> 6) | (h3 << 7) | (h4 << 20)) >>> 0;
	const w2 = ((h4 >>> 12) | (h5 << 1) | (h6 << 14) | (h7 << 27)) >>> 0;
	const w3 = ((h7 >>> 5) | (h8 << 8) | (h9 << 21)) >>> 0;

	const f0 = w0 + readU32Le(otk, 16);
	const f1 = w1 + readU32Le(otk, 20) + Math.floor(f0 / 0x1_0000_0000);
	const f2 = w2 + readU32Le(otk, 24) + Math.floor(f1 / 0x1_0000_0000);
	const f3 = w3 + readU32Le(otk, 28) + Math.floor(f2 / 0x1_0000_0000);

	const tag = new Uint8Array(16);
	writeU32Le(tag, 0, f0 >>> 0);
	writeU32Le(tag, 4, f1 >>> 0);
	writeU32Le(tag, 8, f2 >>> 0);
	writeU32Le(tag, 12, f3 >>> 0);
	rBytes.fill(0);
	r.fill(0);
	h.fill(0);
	d.fill(0);
	g.fill(0);
	block.fill(0);
	return tag;
}

export function chacha20Poly1305Seal(
	key: Uint8Array,
	nonce: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array = emptyBytes,
): CryptoBytes {
	if (key.length !== 32) {
		throw new CryptoError({
			code: "invalid_key",
			message: "ChaCha20-Poly1305 requires a 32-byte key",
		});
	}
	if (nonce.length !== 12) {
		throw new CryptoError({
			code: "invalid_nonce",
			message: "ChaCha20-Poly1305 requires a 12-byte nonce",
		});
	}
	const otkBlock = new Uint8Array(64);
	const state = new Uint32Array(16);
	const working = new Uint32Array(16);
	try {
		chacha20Block(key, 0, nonce, otkBlock, state, working);
		const output = new Uint8Array(plaintext.length + 16);
		const ciphertext = output.subarray(0, plaintext.length);
		chacha20Xor(key, nonce, 1, plaintext, ciphertext);
		const tag = poly1305Mac(otkBlock.subarray(0, 32), aad, ciphertext);
		output.set(tag, plaintext.length);
		return output;
	} finally {
		otkBlock.fill(0);
		state.fill(0);
		working.fill(0);
	}
}

export function chacha20Poly1305Open(
	key: Uint8Array,
	nonce: Uint8Array,
	ciphertextAndTag: Uint8Array,
	aad: Uint8Array = emptyBytes,
): CryptoBytes {
	if (key.length !== 32) {
		throw new CryptoError({
			code: "invalid_key",
			message: "ChaCha20-Poly1305 requires a 32-byte key",
		});
	}
	if (nonce.length !== 12) {
		throw new CryptoError({
			code: "invalid_nonce",
			message: "ChaCha20-Poly1305 requires a 12-byte nonce",
		});
	}
	if (ciphertextAndTag.length < 16) {
		throw new CryptoError({
			code: "authentication_failed",
			message: "ChaCha20-Poly1305 ciphertext is shorter than the 16-byte authentication tag",
		});
	}
	const ciphertextLength = ciphertextAndTag.length - 16;
	const ciphertext = ciphertextAndTag.subarray(0, ciphertextLength);
	const providedTag = ciphertextAndTag.subarray(ciphertextLength);
	const otkBlock = new Uint8Array(64);
	const state = new Uint32Array(16);
	const working = new Uint32Array(16);
	try {
		chacha20Block(key, 0, nonce, otkBlock, state, working);
		const expectedTag = poly1305Mac(otkBlock.subarray(0, 32), aad, ciphertext);
		if (!constantTimeEqual(expectedTag, providedTag)) {
			throw new CryptoError({
				code: "authentication_failed",
				message: "ChaCha20-Poly1305 authentication tag verification failed",
			});
		}
		const plaintext = new Uint8Array(ciphertextLength);
		chacha20Xor(key, nonce, 1, ciphertext, plaintext);
		return plaintext;
	} finally {
		otkBlock.fill(0);
		state.fill(0);
		working.fill(0);
	}
}

export async function importAes256GcmKey(
	rawKey: Uint8Array,
	extractable = false,
): Promise<CryptoKey> {
	if (rawKey.length !== 32) {
		throw new CryptoError({ code: "invalid_key", message: "AES-256-GCM requires a 32-byte key" });
	}
	return crypto.subtle.importKey("raw", toOwnedBytes(rawKey), { name: "AES-GCM" }, extractable, [
		"encrypt",
		"decrypt",
	]);
}

function assertAes256CryptoKey(key: CryptoKey): void {
	if (
		key.algorithm.name !== "AES-GCM" ||
		!("length" in key.algorithm) ||
		key.algorithm.length !== 256
	) {
		throw new CryptoError({
			code: "invalid_key",
			message: "AES-256-GCM requires a 256-bit AES-GCM CryptoKey",
		});
	}
}

export async function aes256GcmSeal(
	key: Uint8Array | CryptoKey,
	nonce: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array = emptyBytes,
): Promise<CryptoBytes> {
	if (nonce.length !== 12) {
		throw new CryptoError({
			code: "invalid_nonce",
			message: "AES-256-GCM requires a 12-byte nonce",
		});
	}
	const cryptoKey = key instanceof Uint8Array ? await importAes256GcmKey(key) : key;
	assertAes256CryptoKey(cryptoKey);
	const encrypted = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: toOwnedBytes(nonce), additionalData: toOwnedBytes(aad), tagLength: 128 },
		cryptoKey,
		toOwnedBytes(plaintext),
	);
	return new Uint8Array(encrypted);
}

export async function aes256GcmOpen(
	key: Uint8Array | CryptoKey,
	nonce: Uint8Array,
	ciphertextAndTag: Uint8Array,
	aad: Uint8Array = emptyBytes,
): Promise<CryptoBytes> {
	if (nonce.length !== 12) {
		throw new CryptoError({
			code: "invalid_nonce",
			message: "AES-256-GCM requires a 12-byte nonce",
		});
	}
	if (ciphertextAndTag.length < 16) {
		throw new CryptoError({
			code: "authentication_failed",
			message: "AES-256-GCM ciphertext is shorter than the 16-byte authentication tag",
		});
	}
	const cryptoKey = key instanceof Uint8Array ? await importAes256GcmKey(key) : key;
	assertAes256CryptoKey(cryptoKey);
	try {
		const decrypted = await crypto.subtle.decrypt(
			{
				name: "AES-GCM",
				iv: toOwnedBytes(nonce),
				additionalData: toOwnedBytes(aad),
				tagLength: 128,
			},
			cryptoKey,
			toOwnedBytes(ciphertextAndTag),
		);
		return new Uint8Array(decrypted);
	} catch (cause) {
		throw new CryptoError({
			code: "authentication_failed",
			message: "AES-256-GCM authentication failed",
			cause,
		});
	}
}
