import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { canonicalBytes } from "./canonical.ts";

export { buildNoisePrologue } from "./noise-prologue.ts";

import {
	aes256GcmOpen,
	aes256GcmSeal,
	base64UrlEncode,
	type CryptoBytes,
	CryptoError,
	concatBytes,
	constantTimeEqual,
	hmacSha256,
	importAes256GcmKey,
	sha256,
	toOwnedBytes,
	type X25519KeyPair,
	x25519Agree,
	x25519Keygen,
	zeroize,
} from "./crypto.ts";
import {
	applyAgedPendingEntries,
	detectMembershipFork,
	MembershipEntryEnvelopeSchema,
	MembershipError,
	type MembershipForkEvidence,
	type MembershipHead,
	MembershipHeadSchema,
	type MembershipResolution,
	MembershipSignerTypeSchema,
	membershipEntryHash,
	P256PublicJwkSchema,
	type PendingMembershipEntry,
	PrincipalRecordSchema,
	type VerifiedMembershipState,
	type VerifiedPasskey,
	type VerifiedPrincipal,
	type VerifiedRecoveryKey,
	verifyMembershipChain,
	verifyMembershipSuffix,
} from "./trust.ts";

const NOISE_PROTOCOL_NAME = "Noise_IK_25519_AESGCM_SHA256";
const NOISE_MAX_MESSAGE_BYTES = 65_535;
export const NOISE_TAG_BYTES = 16;
export const NOISE_MAX_PLAINTEXT_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES;
const NOISE_MAX_RECORDS_PER_DIRECTION = 0x1_0000_0000n;
const NOISE_MAX_SESSION_NANOS = 86_400_000_000_000n;
const MEMBERSHIP_CHECKPOINT_VERSION = 1 as const;

const NOISE_MAX_NONCE = 0xffff_ffff_ffff_ffffn;
const EMPTY_BYTES = new Uint8Array(0);
const ZERO_KEY_32 = new Uint8Array(32);
const TEXT_ENCODER = new TextEncoder();
const PROTOCOL_NAME_BYTES = TEXT_ENCODER.encode(NOISE_PROTOCOL_NAME);

type NoiseErrorCode =
	| "invalid_key"
	| "invalid_message"
	| "handshake_consumed"
	| "handshake_failed"
	| "cipher_retired"
	| "nonce_exhausted"
	| "session_expired"
	| "authentication_failed"
	| "membership_fork"
	| "membership_invalid"
	| "peer_unauthorized"
	| "checkpoint_corrupt"
	| "commit_failed";

export class NoiseError extends Data.TaggedError("NoiseError")<{
	readonly code: NoiseErrorCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type NoiseStaticKey =
	| X25519KeyPair
	| {
			readonly publicKey: CryptoBytes;
			agree(remotePublicKey: CryptoBytes): CryptoBytes | Promise<CryptoBytes>;
	  };

function wrapNoiseError(code: NoiseErrorCode, error: unknown): NoiseError {
	if (error instanceof NoiseError) return error;
	return new NoiseError({
		code,
		message: error instanceof Error ? error.message : String(error),
		cause: error,
	});
}

function encodeNoiseNonce(counter: bigint): CryptoBytes {
	const nonce = new Uint8Array(12);
	// external(Noise Protocol Framework Rev 34 §4.2): AESGCM nonces encode the 64-bit counter in big-endian at bytes 4..12
	new DataView(nonce.buffer).setBigUint64(4, counter, false);
	return nonce;
}

function noiseHkdf2(
	chainingKey: CryptoBytes,
	input: Uint8Array,
): readonly [CryptoBytes, CryptoBytes] {
	const tempKey = hmacSha256(chainingKey, input);
	try {
		const out1 = hmacSha256(tempKey, Uint8Array.of(1));
		const out2Input = concatBytes(out1, Uint8Array.of(2));
		try {
			const out2 = hmacSha256(tempKey, out2Input);
			return [out1, out2] as const;
		} finally {
			zeroize(out2Input);
		}
	} finally {
		zeroize(tempKey);
	}
}

async function dhAgree(local: NoiseStaticKey, remotePublicKey: Uint8Array): Promise<CryptoBytes> {
	if (remotePublicKey.length !== 32) {
		throw new NoiseError({
			code: "invalid_key",
			message: "Noise X25519 public key must be 32 bytes",
		});
	}
	const ownedRemote = toOwnedBytes(remotePublicKey);
	try {
		const shared =
			"agree" in local
				? await local.agree(ownedRemote)
				: x25519Agree(local.privateKey, ownedRemote);
		if (shared.length !== 32) {
			zeroize(shared);
			throw new NoiseError({
				code: "invalid_key",
				message: "Noise X25519 shared secret must be 32 bytes",
			});
		}
		let nonZero = 0;
		for (let i = 0; i < 32; i++) nonZero |= shared[i] ?? 0;
		if (nonZero === 0) {
			zeroize(shared);
			throw new NoiseError({
				code: "invalid_key",
				message: "Noise X25519 agreement produced an all-zero shared secret",
			});
		}
		return shared;
	} catch (error) {
		throw wrapNoiseError("invalid_key", error);
	}
}

export class NoiseCipherState {
	#key: CryptoKey | undefined;
	#nonce = 0n;
	#retired = false;
	#serialTail: Promise<void> = Promise.resolve();
	readonly #maxRecords: bigint;

	private constructor(key: CryptoKey | undefined, maxRecords: bigint) {
		this.#key = key;
		this.#maxRecords = maxRecords;
	}

	#enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.#serialTail.then(operation, operation);
		this.#serialTail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	static empty(maxRecords: bigint = NOISE_MAX_RECORDS_PER_DIRECTION): NoiseCipherState {
		return new NoiseCipherState(undefined, maxRecords);
	}

	static async fromKeyBytes(
		keyBytes: Uint8Array,
		maxRecords: bigint = NOISE_MAX_RECORDS_PER_DIRECTION,
	): Promise<NoiseCipherState> {
		if (keyBytes.length !== 32) {
			throw new NoiseError({
				code: "invalid_key",
				message: "Noise AES-256-GCM key must be 32 bytes",
			});
		}
		const cryptoKey = await importAes256GcmKey(keyBytes, false);
		return new NoiseCipherState(cryptoKey, maxRecords);
	}

	async initializeKey(keyBytes: Uint8Array): Promise<void> {
		if (keyBytes.length !== 32) {
			throw new NoiseError({
				code: "invalid_key",
				message: "Noise AES-256-GCM key must be 32 bytes",
			});
		}
		this.#key = await importAes256GcmKey(keyBytes, false);
		this.#nonce = 0n;
		this.#retired = false;
	}

	get hasKey(): boolean {
		return this.#key !== undefined && !this.#retired;
	}

	get extractable(): boolean {
		return this.#key?.extractable ?? false;
	}

	get nonce(): bigint {
		return this.#nonce;
	}

	get retired(): boolean {
		return this.#retired;
	}

	seal(plaintext: Uint8Array, ad: Uint8Array = EMPTY_BYTES): Promise<CryptoBytes> {
		return this.#enqueue(async () => {
			if (this.#retired || this.#key === undefined) {
				throw new NoiseError({
					code: "cipher_retired",
					message: "Noise cipher state has no active key",
				});
			}
			if (plaintext.byteLength > NOISE_MAX_PLAINTEXT_BYTES) {
				throw new NoiseError({
					code: "invalid_message",
					message: `Noise plaintext exceeds ${NOISE_MAX_PLAINTEXT_BYTES} bytes`,
				});
			}
			if (this.#nonce >= this.#maxRecords || this.#nonce === NOISE_MAX_NONCE) {
				this.destroy();
				throw new NoiseError({
					code: "nonce_exhausted",
					message: "Noise directional nonce limit exhausted",
				});
			}
			const nonceBytes = encodeNoiseNonce(this.#nonce);
			this.#nonce += 1n;
			try {
				return await aes256GcmSeal(this.#key, nonceBytes, plaintext, ad);
			} catch (error) {
				this.destroy();
				throw wrapNoiseError("authentication_failed", error);
			}
		});
	}

	open(ciphertext: Uint8Array, ad: Uint8Array = EMPTY_BYTES): Promise<CryptoBytes> {
		return this.#enqueue(async () => {
			if (this.#retired || this.#key === undefined) {
				throw new NoiseError({
					code: "cipher_retired",
					message: "Noise cipher state has no active key",
				});
			}
			if (
				ciphertext.byteLength < NOISE_TAG_BYTES ||
				ciphertext.byteLength > NOISE_MAX_MESSAGE_BYTES
			) {
				throw new NoiseError({
					code: "invalid_message",
					message: "Noise ciphertext length is outside permitted bounds",
				});
			}
			if (this.#nonce >= this.#maxRecords || this.#nonce === NOISE_MAX_NONCE) {
				this.destroy();
				throw new NoiseError({
					code: "nonce_exhausted",
					message: "Noise directional nonce limit exhausted",
				});
			}
			const nonceBytes = encodeNoiseNonce(this.#nonce);
			try {
				const plaintext = await aes256GcmOpen(this.#key, nonceBytes, ciphertext, ad);
				this.#nonce += 1n;
				return plaintext;
			} catch (error) {
				if (error instanceof CryptoError) {
					throw new NoiseError({
						code: "authentication_failed",
						message: error.message,
						cause: error,
					});
				}
				throw wrapNoiseError("authentication_failed", error);
			}
		});
	}

	rekey(): Promise<void> {
		return this.#enqueue(async () => {
			if (this.#retired || this.#key === undefined) {
				throw new NoiseError({
					code: "cipher_retired",
					message: "Cannot rekey an inactive or retired Noise cipher state",
				});
			}
			// external(Noise Protocol Framework Rev 34 §4.2): REKEY(k) = ENCRYPT(k, 2^64-1, "", zeros_32)[0..32]
			const maxNonceBytes = encodeNoiseNonce(NOISE_MAX_NONCE);
			const derived = await aes256GcmSeal(this.#key, maxNonceBytes, ZERO_KEY_32, EMPTY_BYTES);
			const nextKeyBytes = toOwnedBytes(derived.subarray(0, 32));
			zeroize(derived);
			try {
				this.#key = await importAes256GcmKey(nextKeyBytes, false);
			} finally {
				zeroize(nextKeyBytes);
			}
		});
	}

	destroy(): void {
		this.#key = undefined;
		this.#retired = true;
	}
}

class NoiseSymmetricState {
	#hash: CryptoBytes;
	#chainingKey: CryptoBytes;
	readonly #cipher: NoiseCipherState;

	constructor() {
		const initial = new Uint8Array(32);
		if (PROTOCOL_NAME_BYTES.length <= 32) {
			initial.set(PROTOCOL_NAME_BYTES);
		} else {
			initial.set(sha256(PROTOCOL_NAME_BYTES));
		}
		this.#hash = toOwnedBytes(initial);
		this.#chainingKey = toOwnedBytes(initial);
		this.#cipher = NoiseCipherState.empty(NOISE_MAX_NONCE);
	}

	mixHash(data: Uint8Array): void {
		const combined = concatBytes(this.#hash, data);
		this.#hash = sha256(combined);
	}

	async mixKey(inputKeyMaterial: Uint8Array): Promise<void> {
		const [nextCk, tempKey] = noiseHkdf2(this.#chainingKey, inputKeyMaterial);
		try {
			zeroize(this.#chainingKey);
			this.#chainingKey = nextCk;
			await this.#cipher.initializeKey(tempKey);
		} finally {
			zeroize(tempKey);
		}
	}

	async mixDh(local: NoiseStaticKey, remotePublicKey: Uint8Array): Promise<void> {
		const shared = await dhAgree(local, remotePublicKey);
		try {
			await this.mixKey(shared);
		} finally {
			zeroize(shared);
		}
	}

	async encryptAndHash(plaintext: Uint8Array): Promise<CryptoBytes> {
		const output = this.#cipher.hasKey
			? await this.#cipher.seal(plaintext, this.#hash)
			: toOwnedBytes(plaintext);
		this.mixHash(output);
		return output;
	}

	async decryptAndHash(ciphertext: Uint8Array): Promise<CryptoBytes> {
		const output = this.#cipher.hasKey
			? await this.#cipher.open(ciphertext, this.#hash)
			: toOwnedBytes(ciphertext);
		this.mixHash(ciphertext);
		return output;
	}

	async split(): Promise<{
		readonly initiatorToResponder: NoiseCipherState;
		readonly responderToInitiator: NoiseCipherState;
		readonly handshakeHash: CryptoBytes;
	}> {
		const [k1, k2] = noiseHkdf2(this.#chainingKey, EMPTY_BYTES);
		try {
			const [initiatorToResponder, responderToInitiator] = await Promise.all([
				NoiseCipherState.fromKeyBytes(k1, NOISE_MAX_RECORDS_PER_DIRECTION),
				NoiseCipherState.fromKeyBytes(k2, NOISE_MAX_RECORDS_PER_DIRECTION),
			]);
			return {
				initiatorToResponder,
				responderToInitiator,
				handshakeHash: toOwnedBytes(this.#hash),
			};
		} finally {
			zeroize(k1);
			zeroize(k2);
			this.discard();
		}
	}

	discard(): void {
		zeroize(this.#chainingKey);
		this.#cipher.destroy();
	}
}

export class NoiseTransportSession {
	readonly role: "initiator" | "responder";
	readonly sendCipher: NoiseCipherState;
	readonly receiveCipher: NoiseCipherState;
	readonly handshakeHash: CryptoBytes;
	readonly remoteStaticPublicKey: CryptoBytes;
	readonly createdAtNanos: bigint;
	readonly #sendMutex = Semaphore.makeUnsafe(1);
	readonly #receiveMutex = Semaphore.makeUnsafe(1);
	#retired = false;

	constructor(params: {
		readonly role: "initiator" | "responder";
		readonly sendCipher: NoiseCipherState;
		readonly receiveCipher: NoiseCipherState;
		readonly handshakeHash: CryptoBytes;
		readonly remoteStaticPublicKey: CryptoBytes;
		readonly createdAtNanos: bigint;
	}) {
		this.role = params.role;
		this.sendCipher = params.sendCipher;
		this.receiveCipher = params.receiveCipher;
		this.handshakeHash = params.handshakeHash;
		this.remoteStaticPublicKey = params.remoteStaticPublicKey;
		this.createdAtNanos = params.createdAtNanos;
	}

	get retired(): boolean {
		return this.#retired || this.sendCipher.retired || this.receiveCipher.retired;
	}

	#checkActiveAt(nowNanos: bigint): void {
		if (this.retired) {
			throw new NoiseError({
				code: "cipher_retired",
				message: "Noise transport session has been retired",
			});
		}
		// invariant(04 §2.12): enforce 24-hour maximum session lifetime on monotonic time so wall-clock jumps never extend it
		if (nowNanos - this.createdAtNanos >= NOISE_MAX_SESSION_NANOS) {
			this.destroy();
			throw new NoiseError({
				code: "session_expired",
				message: "Noise transport session exceeded the 24-hour maximum lifetime",
			});
		}
	}

	assertActive(): Effect.Effect<void, NoiseError> {
		const self = this;
		return Effect.gen(function* () {
			const nowNanos = yield* Clock.monotonicTimeNanos;
			yield* Effect.try({
				try: () => self.#checkActiveAt(nowNanos),
				catch: (error) => wrapNoiseError("session_expired", error),
			});
		});
	}

	seal(
		plaintext: Uint8Array,
		ad: Uint8Array = EMPTY_BYTES,
	): Effect.Effect<CryptoBytes, NoiseError> {
		const self = this;
		return this.#sendMutex.withPermits(1)(
			Effect.gen(function* () {
				yield* self.assertActive();
				const beforeNonce = self.sendCipher.nonce;
				// invariant(05 NoiseLinkLive): interruption after entering cipher state retires the session so nonce counters can never desynchronize
				return yield* Effect.tryPromise({
					try: () => self.sendCipher.seal(plaintext, ad),
					catch: (error) => {
						if (self.sendCipher.nonce !== beforeNonce) self.destroy();
						return wrapNoiseError("authentication_failed", error);
					},
				}).pipe(Effect.onInterrupt(() => Effect.sync(() => self.destroy())));
			}),
		);
	}

	open(
		ciphertext: Uint8Array,
		ad: Uint8Array = EMPTY_BYTES,
	): Effect.Effect<CryptoBytes, NoiseError> {
		const self = this;
		return this.#receiveMutex.withPermits(1)(
			Effect.gen(function* () {
				yield* self.assertActive();
				return yield* Effect.tryPromise({
					try: () => self.receiveCipher.open(ciphertext, ad),
					catch: (error) => {
						// invariant(05 NoiseLinkLive): retire route on failed transport decryption
						self.destroy();
						return wrapNoiseError("authentication_failed", error);
					},
				}).pipe(Effect.onInterrupt(() => Effect.sync(() => self.destroy())));
			}),
		);
	}

	rekeySend(): Effect.Effect<void, NoiseError> {
		const self = this;
		return this.#sendMutex.withPermits(1)(
			Effect.gen(function* () {
				yield* self.assertActive();
				yield* Effect.tryPromise({
					try: () => self.sendCipher.rekey(),
					catch: (error) => {
						self.destroy();
						return wrapNoiseError("cipher_retired", error);
					},
				}).pipe(Effect.onInterrupt(() => Effect.sync(() => self.destroy())));
			}),
		);
	}

	rekeyReceive(): Effect.Effect<void, NoiseError> {
		const self = this;
		return this.#receiveMutex.withPermits(1)(
			Effect.gen(function* () {
				yield* self.assertActive();
				yield* Effect.tryPromise({
					try: () => self.receiveCipher.rekey(),
					catch: (error) => {
						self.destroy();
						return wrapNoiseError("cipher_retired", error);
					},
				}).pipe(Effect.onInterrupt(() => Effect.sync(() => self.destroy())));
			}),
		);
	}

	destroy(): void {
		this.#retired = true;
		this.sendCipher.destroy();
		this.receiveCipher.destroy();
	}
}

export interface NoiseInitiatorPending {
	readonly message1: CryptoBytes;
	finish(message2: Uint8Array): Effect.Effect<
		{
			readonly payload: CryptoBytes;
			readonly session: NoiseTransportSession;
		},
		NoiseError
	>;
	discard(): void;
}

interface NoiseResponderPending {
	readonly payload: CryptoBytes;
	readonly remoteStaticPublicKey: CryptoBytes;
	respond(
		payload: Uint8Array,
		options?: { readonly ephemeral?: X25519KeyPair },
	): Effect.Effect<
		{
			readonly message2: CryptoBytes;
			readonly session: NoiseTransportSession;
		},
		NoiseError
	>;
	discard(): void;
}

function initializeIkState(
	prologue: Uint8Array,
	responderStaticPublicKey: Uint8Array,
): NoiseSymmetricState {
	if (responderStaticPublicKey.length !== 32) {
		throw new NoiseError({
			code: "invalid_key",
			message: "Responder static X25519 public key must be 32 bytes",
		});
	}
	const state = new NoiseSymmetricState();
	state.mixHash(prologue);
	state.mixHash(responderStaticPublicKey);
	return state;
}

export function createNoiseInitiator(params: {
	readonly staticKey: NoiseStaticKey;
	readonly responderStaticPublicKey: Uint8Array;
	readonly prologue?: Uint8Array;
	readonly payload?: Uint8Array;
	readonly ephemeral?: X25519KeyPair;
}): Effect.Effect<NoiseInitiatorPending, NoiseError> {
	return Effect.tryPromise({
		try: async () => {
			const prologue = params.prologue ?? EMPTY_BYTES;
			const payload = params.payload ?? EMPTY_BYTES;
			if (payload.byteLength > NOISE_MAX_MESSAGE_BYTES - 96) {
				throw new NoiseError({
					code: "invalid_message",
					message: "Noise_IK message 1 payload exceeds maximum frame size",
				});
			}
			const ephemeral = params.ephemeral ?? x25519Keygen();
			const ownsEphemeral = params.ephemeral === undefined;
			const responderStatic = toOwnedBytes(params.responderStaticPublicKey);
			const state = initializeIkState(prologue, responderStatic);
			try {
				state.mixHash(ephemeral.publicKey);
				await state.mixDh(ephemeral, responderStatic);
				const encryptedStatic = await state.encryptAndHash(params.staticKey.publicKey);
				await state.mixDh(params.staticKey, responderStatic);
				const encryptedPayload = await state.encryptAndHash(payload);
				const message1 = concatBytes(ephemeral.publicKey, encryptedStatic, encryptedPayload);
				let consumed = false;
				const cleanup = (): void => {
					state.discard();
					if (ownsEphemeral) zeroize(ephemeral.privateKey);
				};
				return {
					message1,
					finish(message2: Uint8Array) {
						return Effect.gen(function* () {
							if (consumed) {
								return yield* Effect.fail(
									new NoiseError({
										code: "handshake_consumed",
										message: "Noise_IK initiator handshake has already been consumed",
									}),
								);
							}
							consumed = true;
							const createdAtNanos = yield* Clock.monotonicTimeNanos;
							return yield* Effect.tryPromise({
								try: async () => {
									try {
										if (message2.byteLength < 48 || message2.byteLength > NOISE_MAX_MESSAGE_BYTES) {
											throw new NoiseError({
												code: "invalid_message",
												message: "Invalid Noise_IK message 2 length",
											});
										}
										const remoteEphemeral = message2.subarray(0, 32);
										state.mixHash(remoteEphemeral);
										await state.mixDh(ephemeral, remoteEphemeral);
										await state.mixDh(params.staticKey, remoteEphemeral);
										const remotePayload = await state.decryptAndHash(message2.subarray(32));
										const split = await state.split();
										return {
											payload: remotePayload,
											session: new NoiseTransportSession({
												role: "initiator",
												sendCipher: split.initiatorToResponder,
												receiveCipher: split.responderToInitiator,
												handshakeHash: split.handshakeHash,
												remoteStaticPublicKey: responderStatic,
												createdAtNanos,
											}),
										};
									} finally {
										cleanup();
									}
								},
								catch: (error) => wrapNoiseError("handshake_failed", error),
							});
						});
					},
					discard() {
						consumed = true;
						cleanup();
					},
				};
			} catch (error) {
				state.discard();
				if (ownsEphemeral) zeroize(ephemeral.privateKey);
				throw error;
			}
		},
		catch: (error) => wrapNoiseError("handshake_failed", error),
	});
}

export function acceptNoiseResponder(params: {
	readonly staticKey: NoiseStaticKey;
	readonly message1: Uint8Array;
	readonly prologue?: Uint8Array;
}): Effect.Effect<NoiseResponderPending, NoiseError> {
	return Effect.tryPromise({
		try: async () => {
			const prologue = params.prologue ?? EMPTY_BYTES;
			if (params.message1.byteLength < 96 || params.message1.byteLength > NOISE_MAX_MESSAGE_BYTES) {
				throw new NoiseError({
					code: "invalid_message",
					message: "Invalid Noise_IK message 1 length",
				});
			}
			const state = initializeIkState(prologue, params.staticKey.publicKey);
			try {
				const remoteEphemeral = toOwnedBytes(params.message1.subarray(0, 32));
				state.mixHash(remoteEphemeral);
				await state.mixDh(params.staticKey, remoteEphemeral);
				const remoteStatic = await state.decryptAndHash(params.message1.subarray(32, 80));
				await state.mixDh(params.staticKey, remoteStatic);
				const payload = await state.decryptAndHash(params.message1.subarray(80));
				let consumed = false;
				return {
					payload,
					remoteStaticPublicKey: remoteStatic,
					respond(responsePayload: Uint8Array, options?: { readonly ephemeral?: X25519KeyPair }) {
						return Effect.gen(function* () {
							if (consumed) {
								return yield* Effect.fail(
									new NoiseError({
										code: "handshake_consumed",
										message: "Noise_IK responder handshake has already been consumed",
									}),
								);
							}
							consumed = true;
							const createdAtNanos = yield* Clock.monotonicTimeNanos;
							return yield* Effect.tryPromise({
								try: async () => {
									const ephemeral = options?.ephemeral ?? x25519Keygen();
									const ownsEphemeral = options?.ephemeral === undefined;
									try {
										if (responsePayload.byteLength > NOISE_MAX_MESSAGE_BYTES - 48) {
											throw new NoiseError({
												code: "invalid_message",
												message: "Noise_IK message 2 payload exceeds maximum frame size",
											});
										}
										state.mixHash(ephemeral.publicKey);
										await state.mixDh(ephemeral, remoteEphemeral);
										await state.mixDh(ephemeral, remoteStatic);
										const encryptedPayload = await state.encryptAndHash(responsePayload);
										const message2 = concatBytes(ephemeral.publicKey, encryptedPayload);
										const split = await state.split();
										return {
											message2,
											session: new NoiseTransportSession({
												role: "responder",
												sendCipher: split.responderToInitiator,
												receiveCipher: split.initiatorToResponder,
												handshakeHash: split.handshakeHash,
												remoteStaticPublicKey: remoteStatic,
												createdAtNanos,
											}),
										};
									} finally {
										state.discard();
										if (ownsEphemeral) zeroize(ephemeral.privateKey);
									}
								},
								catch: (error) => wrapNoiseError("handshake_failed", error),
							});
						});
					},
					discard() {
						consumed = true;
						state.discard();
					},
				};
			} catch (error) {
				state.discard();
				throw error;
			}
		},
		catch: (error) => wrapNoiseError("handshake_failed", error),
	});
}

export function openScopedNoiseInitiator(params: {
	readonly staticKey: NoiseStaticKey;
	readonly responderStaticPublicKey: Uint8Array;
	readonly prologue?: Uint8Array;
	readonly payload?: Uint8Array;
	readonly exchange: (message1: CryptoBytes) => Effect.Effect<Uint8Array, NoiseError>;
}): Effect.Effect<
	{ readonly payload: CryptoBytes; readonly session: NoiseTransportSession },
	NoiseError,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const pending = yield* Effect.acquireRelease(createNoiseInitiator(params), (handle) =>
			Effect.sync(() => handle.discard()),
		);
		const message2 = yield* params.exchange(pending.message1);
		return yield* Effect.uninterruptible(
			Effect.gen(function* () {
				const finished = yield* pending.finish(message2);
				yield* Scope.addFinalizer(
					scope,
					Effect.sync(() => finished.session.destroy()),
				);
				return finished;
			}),
		);
	});
}

export function openScopedNoiseResponder(params: {
	readonly staticKey: NoiseStaticKey;
	readonly message1: Uint8Array;
	readonly prologue?: Uint8Array;
	readonly authorize: (
		remoteStaticPublicKey: CryptoBytes,
		payload: CryptoBytes,
	) => Effect.Effect<Uint8Array, NoiseError>;
}): Effect.Effect<
	{
		readonly payload: CryptoBytes;
		readonly message2: CryptoBytes;
		readonly session: NoiseTransportSession;
	},
	NoiseError,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const pending = yield* Effect.acquireRelease(acceptNoiseResponder(params), (handle) =>
			Effect.sync(() => handle.discard()),
		);
		const responsePayload = yield* params.authorize(pending.remoteStaticPublicKey, pending.payload);
		return yield* Effect.uninterruptible(
			Effect.gen(function* () {
				const result = yield* pending.respond(responsePayload);
				yield* Scope.addFinalizer(
					scope,
					Effect.sync(() => result.session.destroy()),
				);
				return { payload: pending.payload, message2: result.message2, session: result.session };
			}),
		);
	});
}

const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const SerializedRevocationSchema = Schema.Struct({
	by: MembershipSignerTypeSchema,
	observedAt: NonNegativeInt,
	reason: Schema.optionalKey(NonEmptyString),
});

const SerializedPrincipalSchema = Schema.Struct({
	principalId: NonEmptyString,
	record: PrincipalRecordSchema,
	kid: NonEmptyString,
	admissionSigners: Schema.Array(MembershipSignerTypeSchema),
	revoked: Schema.optionalKey(SerializedRevocationSchema),
});

const SerializedPasskeySchema = Schema.Struct({
	credId: NonEmptyString,
	kid: NonEmptyString,
	publicKey: P256PublicJwkSchema,
	rpId: NonEmptyString,
	transports: Schema.Array(NonEmptyString),
});

const SerializedRecoverySchema = Schema.Struct({
	sig: P256PublicJwkSchema,
	kx: P256PublicJwkSchema,
	kid: NonEmptyString,
});

const SerializedPendingSchema = Schema.Struct({
	seq: NonNegativeInt,
	entry: MembershipEntryEnvelopeSchema,
	hash: NonEmptyString,
	observedAt: NonNegativeInt,
	rpId: Schema.NullOr(NonEmptyString),
});

const MembershipResolutionSchema = Schema.Literals([
	"countersigned",
	"vetoed",
	"aged",
	"superseded",
]);

const CheckpointPayloadSchema = Schema.Struct({
	version: Schema.Literal(MEMBERSHIP_CHECKPOINT_VERSION),
	pinnedGenesis: NonEmptyString,
	account: NonEmptyString,
	head: MembershipHeadSchema,
	historyHashes: Schema.Array(Schema.Struct({ seq: NonNegativeInt, hash: NonEmptyString })),
	principals: Schema.Array(SerializedPrincipalSchema),
	passkeys: Schema.Array(SerializedPasskeySchema),
	recovery: Schema.NullOr(SerializedRecoverySchema),
	pending: Schema.Array(SerializedPendingSchema),
	resolutions: Schema.Array(
		Schema.Struct({ seq: NonNegativeInt, resolution: MembershipResolutionSchema }),
	),
	firstSeen: Schema.Array(Schema.Struct({ hash: NonEmptyString, observedAt: NonNegativeInt })),
	lastSeenAt: NonNegativeInt,
	origin: Schema.NullOr(NonEmptyString),
	rpId: Schema.NullOr(NonEmptyString),
});

const VerifiedMembershipCheckpointSchema = Schema.Struct({
	...CheckpointPayloadSchema.fields,
	integrityDigest: NonEmptyString,
});
type VerifiedMembershipCheckpoint = Schema.Schema.Type<typeof VerifiedMembershipCheckpointSchema>;

type CheckpointPayload = Schema.Schema.Type<typeof CheckpointPayloadSchema>;

function computeCheckpointDigest(payload: CheckpointPayload): string {
	return base64UrlEncode(sha256(canonicalBytes(payload)));
}

export function serializeMembershipCheckpoint(
	state: VerifiedMembershipState,
): VerifiedMembershipCheckpoint {
	const historyHashes = [...state.historyHashes.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([seq, hash]) => ({ seq, hash }));
	const principals = [...state.principals.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([principalId, principal]) => ({
			principalId,
			record: principal.record,
			kid: principal.kid,
			admissionSigners: [...principal.admissionSigners],
			...(principal.revoked !== undefined ? { revoked: principal.revoked } : {}),
		}));
	const passkeys = [...state.passkeys.values()]
		.sort((a, b) => (a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0))
		.map((pk) => ({
			credId: pk.credId,
			kid: pk.kid,
			publicKey: pk.publicKey,
			rpId: pk.rpId,
			transports: [...pk.transports],
		}));
	const pending = [...state.pending.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([seq, item]) => ({
			seq,
			entry: item.entry,
			hash: item.hash,
			observedAt: item.observedAt,
			rpId: item.rpId,
		}));
	const resolutions = [...state.resolutions.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([seq, resolution]) => ({ seq, resolution }));
	const firstSeen = [...state.firstSeen.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([hash, observedAt]) => ({ hash, observedAt }));

	const payload: CheckpointPayload = {
		version: MEMBERSHIP_CHECKPOINT_VERSION,
		pinnedGenesis: state.pinnedGenesis,
		account: state.account,
		head: { seq: state.head.seq, hash: state.head.hash },
		historyHashes,
		principals,
		passkeys,
		recovery: state.recovery,
		pending,
		resolutions,
		firstSeen,
		lastSeenAt: state.lastSeenAt,
		origin: state.origin,
		rpId: state.rpId,
	};
	return { ...payload, integrityDigest: computeCheckpointDigest(payload) };
}

export function deserializeMembershipCheckpoint(
	raw: unknown,
	expectedPinnedGenesis: string,
): VerifiedMembershipState | undefined {
	let parsed: VerifiedMembershipCheckpoint;
	try {
		parsed = Schema.decodeUnknownSync(VerifiedMembershipCheckpointSchema)(raw);
	} catch {
		return undefined;
	}
	if (
		parsed.version !== MEMBERSHIP_CHECKPOINT_VERSION ||
		parsed.pinnedGenesis !== expectedPinnedGenesis
	) {
		return undefined;
	}
	const { integrityDigest, ...payload } = parsed;
	const expectedDigest = computeCheckpointDigest(payload);
	if (
		!constantTimeEqual(TEXT_ENCODER.encode(integrityDigest), TEXT_ENCODER.encode(expectedDigest))
	) {
		return undefined;
	}
	const historyHashes = new Map<number, string>();
	for (const item of payload.historyHashes) {
		if (historyHashes.has(item.seq)) return undefined;
		historyHashes.set(item.seq, item.hash);
	}
	if (historyHashes.size !== payload.head.seq + 1) return undefined;
	for (let seq = 0; seq <= payload.head.seq; seq++) {
		if (!historyHashes.has(seq)) return undefined;
	}
	if (
		historyHashes.get(0) !== expectedPinnedGenesis ||
		historyHashes.get(payload.head.seq) !== payload.head.hash
	) {
		return undefined;
	}
	const principals = new Map<string, VerifiedPrincipal>();
	for (const item of payload.principals) {
		if (item.admissionSigners.length === 0) return undefined;
		const [firstSigner, ...restSigners] = item.admissionSigners;
		if (firstSigner === undefined) return undefined;
		principals.set(item.principalId, {
			record: item.record,
			kid: item.kid,
			admissionSigners: [firstSigner, ...restSigners],
			...(item.revoked !== undefined ? { revoked: item.revoked } : {}),
		});
	}
	const passkeys = new Map<string, VerifiedPasskey>();
	for (const pk of payload.passkeys) {
		passkeys.set(pk.kid, pk);
	}
	const recovery: VerifiedRecoveryKey | null = payload.recovery;
	const pending = new Map<number, PendingMembershipEntry>();
	for (const item of payload.pending) {
		pending.set(item.seq, {
			entry: item.entry,
			hash: item.hash,
			observedAt: item.observedAt,
			rpId: item.rpId,
		});
	}
	const resolutions = new Map<number, MembershipResolution>();
	for (const item of payload.resolutions) {
		resolutions.set(item.seq, item.resolution);
	}
	const firstSeen = new Map<string, number>();
	for (const item of payload.firstSeen) {
		firstSeen.set(item.hash, item.observedAt);
	}
	return {
		account: payload.account,
		pinnedGenesis: payload.pinnedGenesis,
		head: { seq: payload.head.seq, hash: payload.head.hash },
		historyHashes,
		principals,
		passkeys,
		recovery,
		pending,
		resolutions,
		firstSeen,
		lastSeenAt: payload.lastSeenAt,
		origin: payload.origin,
		rpId: payload.rpId,
	};
}

interface MembershipFullChainSnapshot {
	readonly entries: readonly unknown[];
	readonly firstSeen: ReadonlyMap<string, number>;
}

interface MembershipCheckpointPorts {
	readonly pinnedGenesis: string;
	readonly loadCheckpoint: () => Effect.Effect<unknown, NoiseError>;
	readonly loadFullChain: () => Effect.Effect<MembershipFullChainSnapshot, NoiseError>;
	readonly loadFirstSeen?: () => Effect.Effect<ReadonlyMap<string, number>, NoiseError>;
	readonly fetchSuffix: (
		after: MembershipHead,
		through: MembershipHead,
	) => Effect.Effect<readonly unknown[], NoiseError>;
	readonly commitSuffix: (
		expectedHead: MembershipHead,
		suffix: readonly unknown[],
		checkpoint: VerifiedMembershipCheckpoint,
		firstSeen: ReadonlyMap<string, number>,
	) => Effect.Effect<void, NoiseError>;
	readonly saveCheckpoint?: (
		checkpoint: VerifiedMembershipCheckpoint,
		firstSeen: ReadonlyMap<string, number>,
	) => Effect.Effect<void, NoiseError>;
	readonly recordFork: (fork: MembershipForkEvidence) => Effect.Effect<void, NoiseError>;
}

interface VerifiedMembershipHistoryHandle {
	readonly rebuiltFromFullChain: boolean;
	readonly state: () => Effect.Effect<VerifiedMembershipState>;
	readonly head: () => Effect.Effect<MembershipHead>;
	readonly checkpoint: () => Effect.Effect<VerifiedMembershipCheckpoint>;
	readonly headAt: (seq: number) => Effect.Effect<MembershipHead | undefined>;
	readonly checkHead: (claimed: MembershipHead) => Effect.Effect<void, NoiseError>;
	readonly synchronize: (
		through: MembershipHead,
	) => Effect.Effect<VerifiedMembershipState, NoiseError>;
	readonly resolvePeerByStaticKey: (
		remoteStaticPublicKey: Uint8Array,
		claimedHead?: MembershipHead,
	) => Effect.Effect<VerifiedPrincipal, NoiseError>;
}

function mapMembershipError(error: unknown): NoiseError {
	if (error instanceof NoiseError) return error;
	if (error instanceof MembershipError) {
		return new NoiseError({
			code: error.code === "fork_detected" ? "membership_fork" : "membership_invalid",
			message: error.message,
			cause: error,
		});
	}
	return wrapNoiseError("membership_invalid", error);
}

export function openVerifiedMembershipHistory(
	ports: MembershipCheckpointPorts,
): Effect.Effect<VerifiedMembershipHistoryHandle, NoiseError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const nowSeconds = Math.floor(nowMs / 1000);
		const persistedRaw = yield* ports
			.loadCheckpoint()
			.pipe(Effect.catch(() => Effect.succeed<unknown>(undefined)));
		const hydrated = deserializeMembershipCheckpoint(persistedRaw, ports.pinnedGenesis);

		let initialState: VerifiedMembershipState;
		let rebuiltFromFullChain = false;

		if (hydrated !== undefined) {
			initialState = yield* Effect.try({
				try: () => applyAgedPendingEntries(hydrated, nowSeconds),
				catch: mapMembershipError,
			});
		} else {
			rebuiltFromFullChain = true;
			const loaded: unknown = yield* ports.loadFullChain();
			if (
				typeof loaded !== "object" ||
				loaded === null ||
				Array.isArray(loaded) ||
				!Array.isArray((loaded as Partial<MembershipFullChainSnapshot>).entries) ||
				!((loaded as Partial<MembershipFullChainSnapshot>).firstSeen instanceof Map)
			) {
				return yield* Effect.fail(
					new NoiseError({
						code: "membership_invalid",
						message:
							"Full-chain rebuild requires a { entries, firstSeen } snapshot with persisted observation timestamps",
					}),
				);
			}
			const snapshot = loaded as MembershipFullChainSnapshot;
			const mergedFirstSeen = new Map<string, number>(snapshot.firstSeen);
			if (ports.loadFirstSeen !== undefined) {
				const extraFirstSeen = yield* ports.loadFirstSeen();
				for (const [hash, ts] of extraFirstSeen) mergedFirstSeen.set(hash, ts);
			}
			// invariant(04 §3.5): require persisted firstSeen timestamps for every non-genesis entry so checkpoint loss cannot rewind 24h waiting periods
			for (let seq = 1; seq < snapshot.entries.length; seq++) {
				const entryHash = yield* Effect.try({
					try: () => membershipEntryHash(snapshot.entries[seq]),
					catch: mapMembershipError,
				});
				if (!mergedFirstSeen.has(entryHash)) {
					return yield* Effect.fail(
						new NoiseError({
							code: "membership_invalid",
							message: `Missing persisted firstSeen timestamp for membership entry ${seq} during full-chain rebuild`,
						}),
					);
				}
			}
			initialState = yield* Effect.try({
				try: () =>
					verifyMembershipChain(ports.pinnedGenesis, snapshot.entries, {
						now: nowSeconds,
						firstSeen: mergedFirstSeen,
					}),
				catch: mapMembershipError,
			});
			if (ports.saveCheckpoint !== undefined) {
				const rebuiltCheckpoint = serializeMembershipCheckpoint(initialState);
				yield* ports.saveCheckpoint(rebuiltCheckpoint, initialState.firstSeen);
			}
		}

		const stateRef = yield* Ref.make(initialState);
		const commitMutex = yield* Semaphore.make(1);

		const state = (): Effect.Effect<VerifiedMembershipState> => Ref.get(stateRef);
		const head = (): Effect.Effect<MembershipHead> =>
			Ref.get(stateRef).pipe(Effect.map((current) => current.head));
		const checkpoint = (): Effect.Effect<VerifiedMembershipCheckpoint> =>
			Ref.get(stateRef).pipe(Effect.map(serializeMembershipCheckpoint));

		const headAt = (seq: number): Effect.Effect<MembershipHead | undefined> =>
			Ref.get(stateRef).pipe(
				Effect.map((current) => {
					const hash = current.historyHashes.get(seq);
					return hash !== undefined ? { seq, hash } : undefined;
				}),
			);

		const checkHead = (claimed: MembershipHead): Effect.Effect<void, NoiseError> =>
			Effect.gen(function* () {
				const current = yield* Ref.get(stateRef);
				const fork = detectMembershipFork(current, claimed);
				if (fork !== undefined) {
					yield* ports.recordFork(fork);
					return yield* Effect.fail(
						new NoiseError({ code: "membership_fork", message: fork.message }),
					);
				}
			});

		const synchronize = (
			through: MembershipHead,
		): Effect.Effect<VerifiedMembershipState, NoiseError> =>
			commitMutex.withPermits(1)(
				Effect.gen(function* () {
					const current = yield* Ref.get(stateRef);
					if (through.seq <= current.head.seq) {
						const fork = detectMembershipFork(current, through);
						if (fork !== undefined) {
							yield* ports.recordFork(fork);
							return yield* Effect.fail(
								new NoiseError({ code: "membership_fork", message: fork.message }),
							);
						}
						return current;
					}
					const suffix = yield* ports.fetchSuffix(current.head, through);
					if (suffix.length !== through.seq - current.head.seq) {
						return yield* Effect.fail(
							new NoiseError({
								code: "membership_invalid",
								message: `Expected ${through.seq - current.head.seq} suffix entries, received ${suffix.length}`,
							}),
						);
					}
					const syncNowMs = yield* Clock.currentTimeMillis;
					const syncNowSeconds = Math.floor(syncNowMs / 1000);
					const next = yield* Effect.try({
						try: () =>
							verifyMembershipSuffix(current, suffix, {
								now: syncNowSeconds,
								firstSeen: current.firstSeen,
							}),
						catch: mapMembershipError,
					});
					if (next.head.hash !== through.hash) {
						const fork: MembershipForkEvidence = {
							account: current.account,
							seq: through.seq,
							verifiedHead: next.head,
							receivedHead: through,
							forkId: JSON.stringify([
								current.account,
								through.seq,
								...[next.head.hash, through.hash].sort(),
							]),
							message: `Verified suffix head ${next.head.hash} differs from claimed head ${through.hash}`,
						};
						yield* ports.recordFork(fork);
						return yield* Effect.fail(
							new NoiseError({ code: "membership_fork", message: fork.message }),
						);
					}
					const nextCheckpoint = serializeMembershipCheckpoint(next);
					// invariant(04 §3.5): durably commit verified suffix, checkpoint, and firstSeen then publish in-memory state uninterruptibly
					yield* Effect.uninterruptible(
						Effect.gen(function* () {
							yield* ports.commitSuffix(current.head, suffix, nextCheckpoint, next.firstSeen);
							yield* Ref.set(stateRef, next);
						}),
					);
					return next;
				}),
			);

		const resolvePeerByStaticKey = (
			remoteStaticPublicKey: Uint8Array,
			claimedHead?: MembershipHead,
		): Effect.Effect<VerifiedPrincipal, NoiseError> =>
			Effect.gen(function* () {
				if (claimedHead !== undefined) {
					yield* synchronize(claimedHead);
				}
				const current = yield* Ref.get(stateRef);
				const resolveNowMs = yield* Clock.currentTimeMillis;
				const resolveNowSeconds = Math.floor(resolveNowMs / 1000);
				const aged = yield* Effect.try({
					try: () => applyAgedPendingEntries(current, resolveNowSeconds),
					catch: mapMembershipError,
				});
				if (aged !== current) {
					yield* Ref.set(stateRef, aged);
				}
				const encodedStatic = base64UrlEncode(remoteStaticPublicKey);
				for (const principal of aged.principals.values()) {
					const active =
						principal.revoked === undefined &&
						(principal.record.notAfter === null || resolveNowSeconds < principal.record.notAfter);
					if (active && principal.record.nx === encodedStatic) {
						return principal;
					}
				}
				return yield* Effect.fail(
					new NoiseError({
						code: "peer_unauthorized",
						message: "No active principal matches the peer Noise static key",
					}),
				);
			});

		return {
			rebuiltFromFullChain,
			state,
			head,
			checkpoint,
			headAt,
			checkHead,
			synchronize,
			resolvePeerByStaticKey,
		};
	});
}
