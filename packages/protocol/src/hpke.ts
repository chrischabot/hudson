import {
	AeadId,
	Aes256Gcm,
	CipherSuite,
	DhkemP256HkdfSha256,
	DhkemX25519HkdfSha256,
	HkdfSha256,
} from "@hpke/core";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
	aes256GcmOpen,
	aes256GcmSeal,
	type CryptoBytes,
	chacha20Poly1305Open,
	chacha20Poly1305Seal,
	constantTimeEqual,
	createSha256,
	importAes256GcmKey,
	randomBytes,
	toOwnedBytes,
	zeroize,
} from "./crypto.ts";

export type HpkeKemAlgorithm = "p256" | "x25519";
export type HpkeAeadAlgorithm = "aes-256-gcm" | "chacha20-poly1305";

type HpkeErrorCode =
	| "invalid_key"
	| "invalid_chunk_size"
	| "invalid_ciphertext"
	| "nonce_exhausted"
	| "seal_failed"
	| "open_failed"
	| "integrity_mismatch";

export class HpkeError extends Data.TaggedError("HpkeError")<{
	readonly code: HpkeErrorCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

interface HpkeBox {
	readonly enc: CryptoBytes;
	readonly ciphertext: CryptoBytes;
}

interface HpkeKeyPair {
	readonly kem: HpkeKemAlgorithm;
	readonly privateKey: CryptoKey;
	readonly publicKey: CryptoKey;
	readonly rawPublicKey: CryptoBytes;
}

interface ChunkedStreamIntegrity {
	readonly plaintextBytes: number;
	readonly plaintextSha256: CryptoBytes;
	readonly chunkCount: number;
}

interface ChunkedStreamOptions {
	readonly chunkSize: number;
	readonly aead?: HpkeAeadAlgorithm;
	readonly baseAad?: Uint8Array;
	readonly additionalData?: (index: number, last: boolean) => Uint8Array;
	readonly onComplete?: (integrity: ChunkedStreamIntegrity) => void;
	readonly expectedPlaintextBytes?: number;
	readonly expectedPlaintextSha256?: Uint8Array;
}

export const HPKE_P256_ENC_BYTES = 65;
const HPKE_X25519_ENC_BYTES = 32;

const STREAM_NONCE_SIZE = 12;
const STREAM_PREFIX_SIZE = 7;
const STREAM_TAG_SIZE = 16;
const EMPTY_BYTES = new Uint8Array(0);
const TEXT_ENCODER = new TextEncoder();

class Chacha20Poly1305Context {
	readonly #key: CryptoBytes;

	constructor(key: ArrayBuffer) {
		this.#key = toOwnedBytes(new Uint8Array(key));
	}

	async seal(iv: ArrayBuffer, data: ArrayBuffer, aad: ArrayBuffer): Promise<ArrayBuffer> {
		const out = chacha20Poly1305Seal(
			this.#key,
			new Uint8Array(iv),
			new Uint8Array(data),
			new Uint8Array(aad),
		);
		return out.buffer;
	}

	async open(iv: ArrayBuffer, data: ArrayBuffer, aad: ArrayBuffer): Promise<ArrayBuffer> {
		const out = chacha20Poly1305Open(
			this.#key,
			new Uint8Array(iv),
			new Uint8Array(data),
			new Uint8Array(aad),
		);
		return out.buffer;
	}
}

class Chacha20Poly1305HpkeAead {
	readonly id: AeadId = AeadId.Chacha20Poly1305;
	readonly keySize = 32;
	readonly nonceSize = 12;
	readonly tagSize = 16;

	createEncryptionContext(key: ArrayBuffer): Chacha20Poly1305Context {
		return new Chacha20Poly1305Context(key);
	}
}

// external(@hpke/core): CipherSuite mutates kdf._suiteId in its constructor, so each suite must own dedicated KEM, KDF, and AEAD instances
const suiteP256Aes256Gcm = new CipherSuite({
	kem: new DhkemP256HkdfSha256(),
	kdf: new HkdfSha256(),
	aead: new Aes256Gcm(),
});

const suiteP256ChaCha = new CipherSuite({
	kem: new DhkemP256HkdfSha256(),
	kdf: new HkdfSha256(),
	aead: new Chacha20Poly1305HpkeAead(),
});

const suiteX25519Aes256Gcm = new CipherSuite({
	kem: new DhkemX25519HkdfSha256(),
	kdf: new HkdfSha256(),
	aead: new Aes256Gcm(),
});

const suiteX25519ChaCha = new CipherSuite({
	kem: new DhkemX25519HkdfSha256(),
	kdf: new HkdfSha256(),
	aead: new Chacha20Poly1305HpkeAead(),
});

const p256KemHelper = new DhkemP256HkdfSha256();
const x25519KemHelper = new DhkemX25519HkdfSha256();

function selectSuite(kem: HpkeKemAlgorithm, aead: HpkeAeadAlgorithm): CipherSuite {
	if (kem === "p256") {
		return aead === "aes-256-gcm" ? suiteP256Aes256Gcm : suiteP256ChaCha;
	}
	return aead === "aes-256-gcm" ? suiteX25519Aes256Gcm : suiteX25519ChaCha;
}

function selectKemHelper(kem: HpkeKemAlgorithm): DhkemP256HkdfSha256 | DhkemX25519HkdfSha256 {
	return kem === "p256" ? p256KemHelper : x25519KemHelper;
}

function expectedEncSize(kem: HpkeKemAlgorithm): number {
	return kem === "p256" ? HPKE_P256_ENC_BYTES : HPKE_X25519_ENC_BYTES;
}

function wrapHpkeError(code: HpkeErrorCode, error: unknown): HpkeError {
	if (error instanceof HpkeError) return error;
	return new HpkeError({
		code,
		message: error instanceof Error ? error.message : String(error),
		cause: error,
	});
}

function encodeInfo(info: string | Uint8Array): CryptoBytes {
	return typeof info === "string" ? toOwnedBytes(TEXT_ENCODER.encode(info)) : toOwnedBytes(info);
}

export function generateHpkeKeyPair(
	kem: HpkeKemAlgorithm = "p256",
): Effect.Effect<HpkeKeyPair, HpkeError> {
	return Effect.tryPromise({
		try: async () => {
			const helper = selectKemHelper(kem);
			const pair = await helper.generateKeyPair();
			const rawPublicKey = new Uint8Array(await helper.serializePublicKey(pair.publicKey));
			return { kem, privateKey: pair.privateKey, publicKey: pair.publicKey, rawPublicKey };
		},
		catch: (error) => wrapHpkeError("invalid_key", error),
	});
}

export function deserializeHpkePublicKey(
	rawPublicKey: Uint8Array,
	kem: HpkeKemAlgorithm = "p256",
): Effect.Effect<CryptoKey, HpkeError> {
	const expectedLength = expectedEncSize(kem);
	if (rawPublicKey.byteLength !== expectedLength || (kem === "p256" && rawPublicKey[0] !== 0x04)) {
		return Effect.fail(
			new HpkeError({
				code: "invalid_key",
				message:
					kem === "p256"
						? "DHKEM(P-256) public key must be a 65-byte uncompressed point starting with 0x04"
						: "DHKEM(X25519) public key must be 32 bytes",
			}),
		);
	}
	return Effect.tryPromise({
		try: () => selectKemHelper(kem).deserializePublicKey(toOwnedBytes(rawPublicKey).buffer),
		catch: (error) => wrapHpkeError("invalid_key", error),
	});
}

export function deserializeHpkePrivateKey(
	rawPrivateKey: Uint8Array,
	kem: HpkeKemAlgorithm = "p256",
): Effect.Effect<CryptoKey, HpkeError> {
	if (rawPrivateKey.byteLength !== 32) {
		return Effect.fail(
			new HpkeError({ code: "invalid_key", message: `DHKEM(${kem}) private key must be 32 bytes` }),
		);
	}
	return Effect.tryPromise({
		try: () => selectKemHelper(kem).deserializePrivateKey(toOwnedBytes(rawPrivateKey).buffer),
		catch: (error) => wrapHpkeError("invalid_key", error),
	});
}

export function hpkeSeal(params: {
	readonly recipientPublicKey: CryptoKey | Uint8Array;
	readonly info: string | Uint8Array;
	readonly aad?: Uint8Array;
	readonly plaintext: Uint8Array;
	readonly kem?: HpkeKemAlgorithm;
	readonly aead?: HpkeAeadAlgorithm;
}): Effect.Effect<HpkeBox, HpkeError> {
	return Effect.tryPromise({
		try: async () => {
			const kem = params.kem ?? "p256";
			const aead = params.aead ?? "aes-256-gcm";
			const suite = selectSuite(kem, aead);
			const helper = selectKemHelper(kem);
			let recipientPublicKey: CryptoKey;
			if (params.recipientPublicKey instanceof Uint8Array) {
				const expectedLength = expectedEncSize(kem);
				if (
					params.recipientPublicKey.byteLength !== expectedLength ||
					(kem === "p256" && params.recipientPublicKey[0] !== 0x04)
				) {
					throw new HpkeError({
						code: "invalid_key",
						message: `Invalid ${kem} recipient public key bytes`,
					});
				}
				recipientPublicKey = await helper.deserializePublicKey(
					toOwnedBytes(params.recipientPublicKey).buffer,
				);
			} else {
				recipientPublicKey = params.recipientPublicKey;
			}
			const info = encodeInfo(params.info);
			const aad = toOwnedBytes(params.aad ?? EMPTY_BYTES);
			const plaintext = toOwnedBytes(params.plaintext);
			const result = await suite.seal(
				{ recipientPublicKey, info: info.buffer },
				plaintext.buffer,
				aad.buffer,
			);
			const enc = new Uint8Array(result.enc);
			if (enc.byteLength !== expectedEncSize(kem)) {
				throw new HpkeError({
					code: "seal_failed",
					message: `Unexpected HPKE encapsulated key length ${enc.byteLength}`,
				});
			}
			return { enc, ciphertext: new Uint8Array(result.ct) };
		},
		catch: (error) => wrapHpkeError("seal_failed", error),
	});
}

export function hpkeOpen(params: {
	readonly recipientKey: CryptoKeyPair | CryptoKey | Uint8Array;
	readonly info: string | Uint8Array;
	readonly aad?: Uint8Array;
	readonly box: HpkeBox;
	readonly kem?: HpkeKemAlgorithm;
	readonly aead?: HpkeAeadAlgorithm;
}): Effect.Effect<CryptoBytes, HpkeError> {
	return Effect.tryPromise({
		try: async () => {
			const kem = params.kem ?? "p256";
			const aead = params.aead ?? "aes-256-gcm";
			const expectedLength = expectedEncSize(kem);
			if (
				params.box.enc.byteLength !== expectedLength ||
				(kem === "p256" && params.box.enc[0] !== 0x04)
			) {
				throw new HpkeError({
					code: "invalid_ciphertext",
					message: `Expected ${expectedLength}-byte ${kem} HPKE encapsulated key`,
				});
			}
			const suite = selectSuite(kem, aead);
			const helper = selectKemHelper(kem);
			const recipientKey =
				params.recipientKey instanceof Uint8Array
					? await helper.deserializePrivateKey(toOwnedBytes(params.recipientKey).buffer)
					: params.recipientKey;
			const info = encodeInfo(params.info);
			const aad = toOwnedBytes(params.aad ?? EMPTY_BYTES);
			const opened = await suite.open(
				{ recipientKey, enc: toOwnedBytes(params.box.enc).buffer, info: info.buffer },
				toOwnedBytes(params.box.ciphertext).buffer,
				aad.buffer,
			);
			return new Uint8Array(opened);
		},
		catch: (error) => wrapHpkeError("open_failed", error),
	});
}

async function sealAeadChunk(
	aead: HpkeAeadAlgorithm,
	key: Uint8Array | CryptoKey,
	nonce: CryptoBytes,
	plaintext: Uint8Array,
	aad: Uint8Array,
): Promise<CryptoBytes> {
	if (aead === "aes-256-gcm") {
		return aes256GcmSeal(key, nonce, plaintext, aad);
	}
	if (!(key instanceof Uint8Array)) {
		throw new HpkeError({
			code: "invalid_key",
			message: "ChaCha20-Poly1305 requires a raw 32-byte Uint8Array key",
		});
	}
	return chacha20Poly1305Seal(key, nonce, plaintext, aad);
}

async function openAeadChunk(
	aead: HpkeAeadAlgorithm,
	key: Uint8Array | CryptoKey,
	nonce: CryptoBytes,
	ciphertext: Uint8Array,
	aad: Uint8Array,
): Promise<CryptoBytes> {
	if (aead === "aes-256-gcm") {
		return aes256GcmOpen(key, nonce, ciphertext, aad);
	}
	if (!(key instanceof Uint8Array)) {
		throw new HpkeError({
			code: "invalid_key",
			message: "ChaCha20-Poly1305 requires a raw 32-byte Uint8Array key",
		});
	}
	return chacha20Poly1305Open(key, nonce, ciphertext, aad);
}

export function sealObject(params: {
	readonly key: Uint8Array | CryptoKey;
	readonly aad?: Uint8Array;
	readonly plaintext: Uint8Array;
	readonly aead?: HpkeAeadAlgorithm;
}): Effect.Effect<CryptoBytes, HpkeError> {
	return Effect.tryPromise({
		try: async () => {
			const aead = params.aead ?? "aes-256-gcm";
			const nonce = randomBytes(STREAM_NONCE_SIZE);
			const ciphertext = await sealAeadChunk(
				aead,
				params.key,
				nonce,
				params.plaintext,
				params.aad ?? EMPTY_BYTES,
			);
			const out = new Uint8Array(STREAM_NONCE_SIZE + ciphertext.byteLength);
			out.set(nonce, 0);
			out.set(ciphertext, STREAM_NONCE_SIZE);
			return out;
		},
		catch: (error) => wrapHpkeError("seal_failed", error),
	});
}

export function openObject(params: {
	readonly key: Uint8Array | CryptoKey;
	readonly aad?: Uint8Array;
	readonly sealed: Uint8Array;
	readonly aead?: HpkeAeadAlgorithm;
}): Effect.Effect<CryptoBytes, HpkeError> {
	if (params.sealed.byteLength < STREAM_NONCE_SIZE + STREAM_TAG_SIZE) {
		return Effect.fail(
			new HpkeError({
				code: "invalid_ciphertext",
				message: "Sealed object is shorter than nonce plus authentication tag",
			}),
		);
	}
	return Effect.tryPromise({
		try: async () => {
			const aead = params.aead ?? "aes-256-gcm";
			const nonce = toOwnedBytes(params.sealed.subarray(0, STREAM_NONCE_SIZE));
			const ciphertext = params.sealed.subarray(STREAM_NONCE_SIZE);
			return openAeadChunk(aead, params.key, nonce, ciphertext, params.aad ?? EMPTY_BYTES);
		},
		catch: (error) => wrapHpkeError("open_failed", error),
	});
}

function bindStreamChunkAad(baseAad: Uint8Array, index: number, last: boolean): CryptoBytes {
	if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff) {
		throw new HpkeError({
			code: "nonce_exhausted",
			message: "Stream chunk index exceeds uint32 range",
		});
	}
	const out = new Uint8Array(baseAad.byteLength + 5);
	out.set(baseAad, 0);
	new DataView(out.buffer).setUint32(baseAad.byteLength, index, false);
	out[baseAad.byteLength + 4] = last ? 1 : 0;
	return out;
}

function buildStreamNonce(prefix: CryptoBytes, index: number, last: boolean): CryptoBytes {
	if (index > 0xffff_ffff) {
		throw new HpkeError({
			code: "nonce_exhausted",
			message: "Chunked stream exhausted its 32-bit chunk counter",
		});
	}
	const nonce = new Uint8Array(STREAM_NONCE_SIZE);
	nonce.set(prefix, 0);
	new DataView(nonce.buffer).setUint32(STREAM_PREFIX_SIZE, index, false);
	nonce[STREAM_NONCE_SIZE - 1] = last ? 1 : 0;
	return nonce;
}

function assertValidChunkSize(chunkSize: number): void {
	if (
		!Number.isSafeInteger(chunkSize) ||
		chunkSize < 1 ||
		chunkSize > 0xffff_ffff - STREAM_TAG_SIZE
	) {
		throw new HpkeError({
			code: "invalid_chunk_size",
			message: "Chunk size must be a positive integer below 4 GiB minus tag size",
		});
	}
}

function resolveChunkAad(options: ChunkedStreamOptions, index: number, last: boolean): Uint8Array {
	if (options.additionalData !== undefined) {
		return options.additionalData(index, last);
	}
	return bindStreamChunkAad(options.baseAad ?? EMPTY_BYTES, index, last);
}

export type ByteSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

async function* rechunkSource(
	source: ByteSource,
	chunkSize: number,
): AsyncGenerator<{ readonly bytes: CryptoBytes; readonly last: boolean }> {
	let block = new Uint8Array(chunkSize);
	let used = 0;
	for await (const incoming of source) {
		let offset = 0;
		while (offset < incoming.byteLength) {
			if (used === chunkSize) {
				yield { bytes: block, last: false };
				block = new Uint8Array(chunkSize);
				used = 0;
			}
			const count = Math.min(incoming.byteLength - offset, chunkSize - used);
			block.set(incoming.subarray(offset, offset + count), used);
			offset += count;
			used += count;
		}
	}
	yield { bytes: block.subarray(0, used), last: true };
}

async function resolveStreamKey(
	aead: HpkeAeadAlgorithm,
	key: Uint8Array | CryptoKey,
): Promise<{ readonly key: Uint8Array | CryptoKey; readonly ownedRaw: Uint8Array | undefined }> {
	if (aead === "aes-256-gcm") {
		if (key instanceof Uint8Array) {
			return { key: await importAes256GcmKey(key), ownedRaw: undefined };
		}
		return { key, ownedRaw: undefined };
	}
	if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
		throw new HpkeError({
			code: "invalid_key",
			message: "ChaCha20-Poly1305 chunked stream requires a 32-byte key",
		});
	}
	const copy = toOwnedBytes(key);
	return { key: copy, ownedRaw: copy };
}

export async function* sealChunkedStream(
	key: Uint8Array | CryptoKey,
	options: ChunkedStreamOptions,
	source: ByteSource,
): AsyncGenerator<CryptoBytes> {
	assertValidChunkSize(options.chunkSize);
	const aead = options.aead ?? "aes-256-gcm";
	const resolved = await resolveStreamKey(aead, key);
	const prefix = randomBytes(STREAM_PREFIX_SIZE);
	const hasher = createSha256();
	let plaintextBytes = 0;
	let index = 0;
	try {
		yield toOwnedBytes(prefix);
		for await (const { bytes, last } of rechunkSource(source, options.chunkSize)) {
			hasher.update(bytes);
			plaintextBytes += bytes.byteLength;
			const nonce = buildStreamNonce(prefix, index, last);
			const aad = resolveChunkAad(options, index, last);
			const encrypted = await sealAeadChunk(aead, resolved.key, nonce, bytes, aad);
			yield encrypted;
			index++;
		}
		if (options.onComplete !== undefined) {
			options.onComplete({ plaintextBytes, plaintextSha256: hasher.digest(), chunkCount: index });
		}
	} finally {
		if (resolved.ownedRaw !== undefined) zeroize(resolved.ownedRaw);
	}
}

export async function* openChunkedStream(
	key: Uint8Array | CryptoKey,
	options: ChunkedStreamOptions,
	source: ByteSource,
): AsyncGenerator<CryptoBytes> {
	assertValidChunkSize(options.chunkSize);
	const aead = options.aead ?? "aes-256-gcm";
	const resolved = await resolveStreamKey(aead, key);
	const prefix = new Uint8Array(STREAM_PREFIX_SIZE);
	const hasher = createSha256();
	let plaintextBytes = 0;
	let index = 0;
	async function* ciphertextBody(): AsyncGenerator<Uint8Array> {
		let used = 0;
		for await (const incoming of source) {
			if (used < STREAM_PREFIX_SIZE) {
				const take = Math.min(STREAM_PREFIX_SIZE - used, incoming.byteLength);
				prefix.set(incoming.subarray(0, take), used);
				used += take;
				if (take < incoming.byteLength) {
					yield incoming.subarray(take);
				}
			} else {
				yield incoming;
			}
		}
		if (used !== STREAM_PREFIX_SIZE) {
			throw new HpkeError({
				code: "invalid_ciphertext",
				message: "Incomplete chunked stream nonce prefix",
			});
		}
	}
	try {
		for await (const { bytes, last } of rechunkSource(
			ciphertextBody(),
			options.chunkSize + STREAM_TAG_SIZE,
		)) {
			if (bytes.byteLength < STREAM_TAG_SIZE) {
				throw new HpkeError({
					code: "invalid_ciphertext",
					message: "Incomplete chunked stream authentication tag",
				});
			}
			const nonce = buildStreamNonce(prefix, index, last);
			const aad = resolveChunkAad(options, index, last);
			let decrypted: CryptoBytes;
			try {
				decrypted = await openAeadChunk(aead, resolved.key, nonce, bytes, aad);
			} catch (error) {
				throw wrapHpkeError("open_failed", error);
			}
			hasher.update(decrypted);
			plaintextBytes += decrypted.byteLength;
			index++;
			if (last) {
				const digest = hasher.digest();
				// invariant(04 §3.7): verify declared size and plaintext digest before completing atomic download
				if (
					options.expectedPlaintextBytes !== undefined &&
					plaintextBytes !== options.expectedPlaintextBytes
				) {
					throw new HpkeError({
						code: "integrity_mismatch",
						message: `Plaintext size ${plaintextBytes} does not match expected ${options.expectedPlaintextBytes}`,
					});
				}
				if (
					options.expectedPlaintextSha256 !== undefined &&
					!constantTimeEqual(digest, options.expectedPlaintextSha256)
				) {
					throw new HpkeError({
						code: "integrity_mismatch",
						message: "Plaintext SHA-256 digest does not match expected value",
					});
				}
				if (options.onComplete !== undefined) {
					options.onComplete({ plaintextBytes, plaintextSha256: digest, chunkCount: index });
				}
			}
			yield decrypted;
		}
	} finally {
		if (resolved.ownedRaw !== undefined) zeroize(resolved.ownedRaw);
	}
}

export function sealEffectStream(
	key: Uint8Array | CryptoKey,
	options: ChunkedStreamOptions,
	source: ByteSource | (() => ByteSource),
): Stream.Stream<CryptoBytes, HpkeError> {
	return Stream.suspend(() => {
		const resolvedSource = typeof source === "function" ? source() : source;
		return Stream.fromAsyncIterable(sealChunkedStream(key, options, resolvedSource), (error) =>
			wrapHpkeError("seal_failed", error),
		);
	});
}

export function openEffectStream(
	key: Uint8Array | CryptoKey,
	options: ChunkedStreamOptions,
	source: ByteSource | (() => ByteSource),
): Stream.Stream<CryptoBytes, HpkeError> {
	return Stream.suspend(() => {
		const resolvedSource = typeof source === "function" ? source() : source;
		return Stream.fromAsyncIterable(openChunkedStream(key, options, resolvedSource), (error) =>
			wrapHpkeError("open_failed", error),
		);
	});
}
