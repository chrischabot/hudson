import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	type CryptoBytes,
	constantTimeEqual,
	type P256PublicJwk,
	p256JwkToPublicKey,
	p256Sign,
	p256Verify,
	randomBytes,
	sha256,
	signES256Bytes,
	toOwnedBytes,
} from "./crypto.ts";

export const DPOP_ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60;
export const DPOP_CLOCK_WINDOW_SECONDS = 300;
const DPOP_MAX_JWS_LENGTH = 16_384;

type DpopErrorCode =
	| "invalid_dpop_proof"
	| "clock_skew"
	| "use_dpop_nonce"
	| "dpop_replay"
	| "invalid_uri"
	| "invalid_method"
	| "invalid_key"
	| "invalid_access_token";

export class DpopError extends Data.TaggedError("DpopError")<{
	readonly code: DpopErrorCode;
	readonly message: string;
	readonly serverTime?: number;
}> {}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const METHOD_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const PERCENT_ESCAPE_PATTERN = /%[0-9a-f]{2}/giu;
const UNRESERVED_CHAR_PATTERN = /^[A-Za-z0-9._~-]$/u;
const DIGEST_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;
const DPOP_AUTH_PATTERN = /^DPoP ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/iu;

const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const DigestString = Schema.String.check(Schema.isPattern(DIGEST_PATTERN));
const JtiString = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const NonceString = Schema.String.check(Schema.isPattern(NONCE_PATTERN));

const DpopJwkSchema = Schema.Struct({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: DigestString,
	y: DigestString,
	use: Schema.optionalKey(Schema.Literal("sig")),
	alg: Schema.optionalKey(Schema.Literal("ES256")),
	kid: Schema.optionalKey(Schema.String),
	ext: Schema.optionalKey(Schema.Boolean),
});

const DpopProofHeaderSchema = Schema.Struct({
	typ: Schema.Literal("dpop+jwt"),
	alg: Schema.Literal("ES256"),
	jwk: DpopJwkSchema,
});

const DpopProofClaimsSchema = Schema.StructWithRest(
	Schema.Struct({
		jti: JtiString,
		htm: Schema.String.check(Schema.isMinLength(1)),
		htu: Schema.String.check(Schema.isMinLength(1)),
		iat: NonNegativeInt,
		ath: Schema.optionalKey(DigestString),
		nonce: Schema.optionalKey(NonceString),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);

const AccessTokenHeaderSchema = Schema.Struct({
	typ: Schema.Literal("hudson-at+jwt"),
	alg: Schema.Literal("ES256"),
	kid: DigestString,
});

export const DpopAccessTokenClaimsSchema = Schema.StructWithRest(
	Schema.Struct({
		iss: Schema.String.check(Schema.isMinLength(1)),
		aud: Schema.String.check(Schema.isMinLength(1)),
		sub: Schema.String.check(Schema.isMinLength(1)),
		acct: Schema.String.check(Schema.isMinLength(1)),
		scope: Schema.String.check(Schema.isMinLength(1)),
		cnf: Schema.Struct({ jkt: DigestString }),
		iat: NonNegativeInt,
		exp: NonNegativeInt,
		jti: JtiString,
		kind: Schema.optionalKey(
			Schema.Literals(["device", "browser", "host", "sandbox", "container"]),
		),
		mseq: Schema.optionalKey(NonNegativeInt),
		epoch: Schema.optionalKey(
			Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
		),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type DpopAccessTokenClaims = Schema.Schema.Type<typeof DpopAccessTokenClaimsSchema>;

export type DpopSigner =
	| Uint8Array
	| CryptoKey
	| {
			readonly sign: (bytes: CryptoBytes) => Effect.Effect<CryptoBytes, DpopError>;
	  };

interface DpopProofRequest {
	readonly method: string;
	readonly url: string;
}

interface CreateDpopProofInput {
	readonly request: DpopProofRequest;
	readonly publicKey: P256PublicJwk;
	readonly accessToken?: string;
	readonly nonce?: string;
	readonly jti?: string;
}

export interface VerifiedDpopProof {
	readonly thumbprint: string;
	readonly jti: string;
	readonly method: string;
	readonly uri: string;
	readonly iat: number;
	readonly expiresAt: number;
	readonly nonce?: string;
	readonly ath?: string;
}

interface DpopNonceRecord {
	readonly value: string;
	readonly thumbprint: string;
	readonly method: string;
	readonly uri: string;
	readonly expiresAt: number;
}

export interface DpopReplayStore {
	readonly issueNonce: (binding: {
		readonly thumbprint: string;
		readonly method: string;
		readonly uri: string;
	}) => Effect.Effect<string, DpopError>;
	readonly consumeNonceAndRememberProof: (
		proof: VerifiedDpopProof,
		constraints: { readonly nowSeconds: number; readonly requireNonce: boolean },
	) => Effect.Effect<"accepted" | "use_dpop_nonce" | "dpop_replay", DpopError>;
}

interface VerifyDpopProofInput {
	readonly proof: string;
	readonly request: DpopProofRequest;
	readonly authorizationHeader?: string | null;
	readonly access?: {
		readonly token: string;
		readonly thumbprint: string;
	};
	readonly clockWindowSeconds?: number;
	readonly expectedNonce?: string;
	readonly requireNonce?: boolean;
	readonly replayStore?: DpopReplayStore;
}

function hasPrivateJwkField(candidate: unknown): boolean {
	if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
		return false;
	}
	const record = candidate as Record<string, unknown>;
	return Object.hasOwn(record, "d") && record.d !== undefined;
}

export function jkt(publicKey: P256PublicJwk): string {
	if (typeof publicKey !== "object" || publicKey === null || Array.isArray(publicKey)) {
		throw new DpopError({ code: "invalid_key", message: "DPoP public JWK must be an object" });
	}
	if (hasPrivateJwkField(publicKey)) {
		throw new DpopError({
			code: "invalid_key",
			message: "DPoP public JWK must not contain private coordinate d",
		});
	}
	try {
		const decoded = Schema.decodeUnknownSync(DpopJwkSchema)(publicKey);
		const minimal: P256PublicJwk = {
			kty: decoded.kty,
			crv: decoded.crv,
			x: decoded.x,
			y: decoded.y,
		};
		p256JwkToPublicKey(minimal);
		return base64UrlEncode(sha256(canonicalBytes(minimal)));
	} catch (error) {
		if (error instanceof DpopError) throw error;
		throw new DpopError({
			code: "invalid_key",
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

export function normalizeDpopUri(target: string): string {
	let url: URL;
	try {
		url = new URL(target);
	} catch {
		throw new DpopError({
			code: "invalid_uri",
			message: "DPoP htu must be a valid HTTP or HTTPS URI",
		});
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
		throw new DpopError({
			code: "invalid_uri",
			message: "DPoP requires an HTTP or HTTPS URI without userinfo",
		});
	}
	const normalizedPath = url.pathname.replace(PERCENT_ESCAPE_PATTERN, (encoded) => {
		const ch = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
		return UNRESERVED_CHAR_PATTERN.test(ch) ? ch : encoded.toUpperCase();
	});
	return `${url.origin}${normalizedPath}`;
}

export function extractDpopAuthorization(
	authorizationHeader: string | null | undefined,
): string | undefined {
	if (!authorizationHeader) return undefined;
	return DPOP_AUTH_PATTERN.exec(authorizationHeader)?.[1];
}

function hashAccessToken(accessToken: string): string {
	return base64UrlEncode(sha256(TEXT_ENCODER.encode(accessToken)));
}

function signCompactJws(
	header: unknown,
	claims: unknown,
	signer: DpopSigner,
): Effect.Effect<string, DpopError> {
	return Effect.gen(function* () {
		const signingInput = `${base64UrlEncode(canonicalBytes(header))}.${base64UrlEncode(canonicalBytes(claims))}`;
		const signingBytes = toOwnedBytes(TEXT_ENCODER.encode(signingInput));
		let signature: CryptoBytes;
		if (signer instanceof Uint8Array) {
			signature = yield* Effect.try({
				try: () => p256Sign(signer, signingBytes, "raw"),
				catch: (error) =>
					new DpopError({
						code: "invalid_key",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
		} else if ("sign" in signer) {
			signature = yield* signer.sign(signingBytes);
		} else {
			signature = yield* Effect.tryPromise({
				try: () => signES256Bytes(signer, signingBytes, "raw"),
				catch: (error) =>
					new DpopError({
						code: "invalid_key",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
		}
		if (signature.byteLength !== 64) {
			return yield* Effect.fail(
				new DpopError({
					code: "invalid_key",
					message: "ES256 signer must return a 64-byte raw signature",
				}),
			);
		}
		return `${signingInput}.${base64UrlEncode(signature)}`;
	});
}

function parseCompactJws(compact: string): {
	readonly header: unknown;
	readonly claims: unknown;
	readonly signature: CryptoBytes;
	readonly signingInput: CryptoBytes;
} {
	if (compact.length > DPOP_MAX_JWS_LENGTH) {
		throw new DpopError({
			code: "invalid_dpop_proof",
			message: "Compact JWS exceeds maximum length",
		});
	}
	const parts = compact.split(".");
	const [encodedHeader, encodedPayload, encodedSignature] = parts;
	if (parts.length !== 3 || !encodedHeader || !encodedPayload || !encodedSignature) {
		throw new DpopError({ code: "invalid_dpop_proof", message: "Malformed compact JWS structure" });
	}
	const signature = base64UrlDecode(encodedSignature);
	if (signature.byteLength !== 64) {
		throw new DpopError({
			code: "invalid_dpop_proof",
			message: "ES256 compact JWS signature must be 64 bytes",
		});
	}
	const header: unknown = JSON.parse(TEXT_DECODER.decode(base64UrlDecode(encodedHeader)));
	const claims: unknown = JSON.parse(TEXT_DECODER.decode(base64UrlDecode(encodedPayload)));
	return {
		header,
		claims,
		signature,
		signingInput: toOwnedBytes(TEXT_ENCODER.encode(`${encodedHeader}.${encodedPayload}`)),
	};
}

export function createDpopProof(
	input: CreateDpopProofInput,
	signer: DpopSigner,
): Effect.Effect<string, DpopError> {
	return Effect.gen(function* () {
		if (!METHOD_PATTERN.test(input.request.method)) {
			return yield* Effect.fail(
				new DpopError({
					code: "invalid_method",
					message: "Invalid HTTP method token for DPoP proof",
				}),
			);
		}
		const publicKey = yield* Effect.try({
			try: () => {
				if (hasPrivateJwkField(input.publicKey)) {
					throw new DpopError({
						code: "invalid_key",
						message: "DPoP public JWK must not contain private coordinate d",
					});
				}
				const decoded = Schema.decodeUnknownSync(DpopJwkSchema)(input.publicKey);
				const minimal: P256PublicJwk = {
					kty: decoded.kty,
					crv: decoded.crv,
					x: decoded.x,
					y: decoded.y,
				};
				p256JwkToPublicKey(minimal);
				return minimal;
			},
			catch: (error) =>
				error instanceof DpopError
					? error
					: new DpopError({
							code: "invalid_key",
							message: error instanceof Error ? error.message : String(error),
						}),
		});
		const htu = yield* Effect.try({
			try: () => normalizeDpopUri(input.request.url),
			catch: (error) =>
				error instanceof DpopError
					? error
					: new DpopError({
							code: "invalid_uri",
							message: error instanceof Error ? error.message : String(error),
						}),
		});
		const nowMs = yield* Clock.currentTimeMillis;
		const iat = Math.floor(nowMs / 1000);
		const jti = input.jti ?? base64UrlEncode(randomBytes(16));
		const claims: Record<string, unknown> = { jti, htm: input.request.method, htu, iat };
		if (input.accessToken !== undefined) {
			claims.ath = hashAccessToken(input.accessToken);
		}
		if (input.nonce !== undefined) {
			if (!NONCE_PATTERN.test(input.nonce)) {
				return yield* Effect.fail(
					new DpopError({ code: "use_dpop_nonce", message: "Invalid DPoP nonce format" }),
				);
			}
			claims.nonce = input.nonce;
		}
		return yield* signCompactJws({ typ: "dpop+jwt", alg: "ES256", jwk: publicKey }, claims, signer);
	});
}

export function verifyDpopProof(
	input: VerifyDpopProofInput,
): Effect.Effect<VerifiedDpopProof, DpopError> {
	return Effect.gen(function* () {
		const invalid = (message: string): DpopError =>
			new DpopError({ code: "invalid_dpop_proof", message });
		if (!input.proof || !METHOD_PATTERN.test(input.request.method)) {
			return yield* Effect.fail(invalid("Missing DPoP proof or invalid HTTP method"));
		}
		const targetUri = yield* Effect.try({
			try: () => normalizeDpopUri(input.request.url),
			catch: () => invalid("Invalid target request URI"),
		});
		const parsed = yield* Effect.try({
			try: () => parseCompactJws(input.proof),
			catch: (error) => (error instanceof DpopError ? error : invalid("Malformed DPoP JWS")),
		});
		const rawHeader =
			typeof parsed.header === "object" && parsed.header !== null && !Array.isArray(parsed.header)
				? (parsed.header as Record<string, unknown>)
				: undefined;
		if (rawHeader !== undefined && hasPrivateJwkField(rawHeader.jwk)) {
			return yield* Effect.fail(invalid("DPoP header JWK must not contain private coordinate d"));
		}
		const header = yield* Effect.try({
			try: () => Schema.decodeUnknownSync(DpopProofHeaderSchema)(parsed.header),
			catch: () => invalid("Invalid DPoP protected header"),
		});
		const claims = yield* Effect.try({
			try: () => Schema.decodeUnknownSync(DpopProofClaimsSchema)(parsed.claims),
			catch: () => invalid("Invalid DPoP proof claims"),
		});
		if (
			claims.htu.includes("?") ||
			claims.htu.includes("#") ||
			claims.htm !== input.request.method
		) {
			return yield* Effect.fail(invalid("DPoP htm or htu does not match request"));
		}
		const normalizedClaimUri = yield* Effect.try({
			try: () => normalizeDpopUri(claims.htu),
			catch: () => invalid("Invalid DPoP htu claim"),
		});
		if (normalizedClaimUri !== targetUri) {
			return yield* Effect.fail(invalid("DPoP htu URI mismatch"));
		}
		const publicKey: P256PublicJwk = {
			kty: header.jwk.kty,
			crv: header.jwk.crv,
			x: header.jwk.x,
			y: header.jwk.y,
		};
		// external(RFC 7518 §3.4): standard ES256 JWS permits both low-S and high-S ECDSA signatures
		const signatureValid = p256Verify(publicKey, parsed.signingInput, parsed.signature, "raw", {
			allowHighS: true,
		});
		if (!signatureValid) {
			return yield* Effect.fail(invalid("DPoP ES256 signature verification failed"));
		}
		const thumbprint = yield* Effect.try({
			try: () => jkt(publicKey),
			catch: () => invalid("Unable to derive DPoP JWK thumbprint"),
		});
		if (input.access !== undefined) {
			if (input.authorizationHeader !== undefined) {
				const extracted = extractDpopAuthorization(input.authorizationHeader);
				if (
					extracted === undefined ||
					!constantTimeEqual(
						TEXT_ENCODER.encode(extracted),
						TEXT_ENCODER.encode(input.access.token),
					)
				) {
					return yield* Effect.fail(invalid("Authorization header does not match DPoP token"));
				}
			}
			const expectedAth = hashAccessToken(input.access.token);
			if (
				claims.ath === undefined ||
				!constantTimeEqual(TEXT_ENCODER.encode(claims.ath), TEXT_ENCODER.encode(expectedAth)) ||
				!constantTimeEqual(
					TEXT_ENCODER.encode(thumbprint),
					TEXT_ENCODER.encode(input.access.thumbprint),
				)
			) {
				return yield* Effect.fail(invalid("DPoP access token hash or key thumbprint mismatch"));
			}
		} else {
			if (claims.ath !== undefined) {
				return yield* Effect.fail(invalid("Unexpected ath claim without bound access token"));
			}
			if (input.authorizationHeader) {
				return yield* Effect.fail(
					invalid("Unexpected Authorization header without access binding"),
				);
			}
		}

		const nowMs = yield* Clock.currentTimeMillis;
		const nowSeconds = Math.floor(nowMs / 1000);
		const clockWindow = input.clockWindowSeconds ?? DPOP_CLOCK_WINDOW_SECONDS;
		if (Math.abs(claims.iat - nowSeconds) > clockWindow) {
			return yield* Effect.fail(
				new DpopError({
					code: "clock_skew",
					message: "DPoP proof iat falls outside permitted clock skew window",
					serverTime: nowSeconds,
				}),
			);
		}
		if (
			input.requireNonce &&
			input.expectedNonce === undefined &&
			input.replayStore === undefined
		) {
			return yield* Effect.fail(
				new DpopError({
					code: "use_dpop_nonce",
					message:
						"requireNonce requires expectedNonce or replayStore for authoritative nonce verification",
				}),
			);
		}
		if (input.expectedNonce !== undefined) {
			if (
				claims.nonce === undefined ||
				!constantTimeEqual(
					TEXT_ENCODER.encode(claims.nonce),
					TEXT_ENCODER.encode(input.expectedNonce),
				)
			) {
				return yield* Effect.fail(
					new DpopError({
						code: "use_dpop_nonce",
						message: "DPoP proof nonce is missing or does not match expected nonce",
					}),
				);
			}
		} else if (input.requireNonce && claims.nonce === undefined) {
			return yield* Effect.fail(
				new DpopError({ code: "use_dpop_nonce", message: "DPoP nonce is required" }),
			);
		}

		const verified: VerifiedDpopProof = {
			thumbprint,
			jti: claims.jti,
			method: input.request.method,
			uri: targetUri,
			iat: claims.iat,
			expiresAt: claims.iat + clockWindow + 1,
			...(claims.nonce !== undefined ? { nonce: claims.nonce } : {}),
			...(claims.ath !== undefined ? { ath: claims.ath } : {}),
		};

		if (input.replayStore !== undefined) {
			const outcome = yield* input.replayStore.consumeNonceAndRememberProof(verified, {
				nowSeconds,
				requireNonce: input.requireNonce ?? false,
			});
			if (outcome !== "accepted") {
				return yield* Effect.fail(
					new DpopError({
						code: outcome,
						message:
							outcome === "dpop_replay"
								? "DPoP proof jti has already been replayed"
								: "DPoP nonce is missing, expired, or mismatched",
					}),
				);
			}
		}

		return verified;
	});
}

interface InMemoryDpopStoreState {
	readonly nonces: ReadonlyMap<string, DpopNonceRecord>;
	readonly seenProofs: ReadonlyMap<string, number>;
}

export function makeInMemoryDpopReplayStore(
	clockWindowSeconds = DPOP_CLOCK_WINDOW_SECONDS,
): Effect.Effect<DpopReplayStore> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make<InMemoryDpopStoreState>({
			nonces: new Map(),
			seenProofs: new Map(),
		});

		const issueNonce: DpopReplayStore["issueNonce"] = (binding) =>
			Effect.gen(function* () {
				const uri = yield* Effect.try({
					try: () => normalizeDpopUri(binding.uri),
					catch: (error) =>
						error instanceof DpopError
							? error
							: new DpopError({
									code: "invalid_uri",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const nowMs = yield* Clock.currentTimeMillis;
				const nowSeconds = Math.floor(nowMs / 1000);
				const value = base64UrlEncode(randomBytes(32));
				const record: DpopNonceRecord = {
					value,
					thumbprint: binding.thumbprint,
					method: binding.method,
					uri,
					expiresAt: nowSeconds + clockWindowSeconds,
				};
				yield* Ref.update(stateRef, (current) => {
					const nextNonces = new Map<string, DpopNonceRecord>();
					for (const [key, item] of current.nonces) {
						if (item.expiresAt > nowSeconds) nextNonces.set(key, item);
					}
					nextNonces.set(value, record);
					return { nonces: nextNonces, seenProofs: current.seenProofs };
				});
				return value;
			});

		const consumeNonceAndRememberProof: DpopReplayStore["consumeNonceAndRememberProof"] = (
			proof,
			constraints,
		) => {
			const proofKey = `${proof.thumbprint}\0${proof.jti}`;
			// invariant(04 §2.5): check replay, consume nonce, and remember proof in one atomic state transition
			return Ref.modify(stateRef, (current) => {
				const nextSeen = new Map<string, number>();
				for (const [key, expiresAt] of current.seenProofs) {
					if (expiresAt > constraints.nowSeconds) nextSeen.set(key, expiresAt);
				}
				const nextNonces = new Map<string, DpopNonceRecord>();
				for (const [key, item] of current.nonces) {
					if (item.expiresAt > constraints.nowSeconds) nextNonces.set(key, item);
				}
				if (nextSeen.has(proofKey)) {
					return ["dpop_replay", { nonces: nextNonces, seenProofs: nextSeen }] as const;
				}
				if (constraints.requireNonce || proof.nonce !== undefined) {
					const nonceValue = proof.nonce;
					if (nonceValue === undefined) {
						return ["use_dpop_nonce", { nonces: nextNonces, seenProofs: nextSeen }] as const;
					}
					const found = nextNonces.get(nonceValue);
					if (
						found === undefined ||
						found.thumbprint !== proof.thumbprint ||
						found.method !== proof.method ||
						found.uri !== proof.uri
					) {
						return ["use_dpop_nonce", { nonces: nextNonces, seenProofs: nextSeen }] as const;
					}
					nextNonces.delete(nonceValue);
				}
				nextSeen.set(proofKey, proof.expiresAt);
				return ["accepted", { nonces: nextNonces, seenProofs: nextSeen }] as const;
			});
		};

		return { issueNonce, consumeNonceAndRememberProof };
	});
}

interface IssueDpopAccessTokenInput {
	readonly iss: string;
	readonly aud: string;
	readonly sub: string;
	readonly acct: string;
	readonly scope: string;
	readonly thumbprint: string;
	readonly kid: string;
	readonly lifetimeSeconds?: number;
	readonly kind?: "device" | "browser" | "host" | "sandbox" | "container";
	readonly mseq?: number;
	readonly epoch?: number;
}

export function issueDpopAccessToken(
	input: IssueDpopAccessTokenInput,
	signer: DpopSigner,
): Effect.Effect<string, DpopError> {
	return Effect.gen(function* () {
		const lifetime = input.lifetimeSeconds ?? DPOP_ACCESS_TOKEN_LIFETIME_SECONDS;
		if (
			!Number.isSafeInteger(lifetime) ||
			lifetime < 1 ||
			lifetime > DPOP_ACCESS_TOKEN_LIFETIME_SECONDS
		) {
			return yield* Effect.fail(
				new DpopError({
					code: "invalid_access_token",
					message: "DPoP access token lifetime must be between 1 and 900 seconds",
				}),
			);
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const iat = Math.floor(nowMs / 1000);
		const claims = yield* Effect.try({
			try: () =>
				Schema.decodeUnknownSync(DpopAccessTokenClaimsSchema)({
					iss: input.iss,
					aud: input.aud,
					sub: input.sub,
					acct: input.acct,
					scope: input.scope,
					cnf: { jkt: input.thumbprint },
					iat,
					exp: iat + lifetime,
					jti: base64UrlEncode(randomBytes(16)),
					...(input.kind !== undefined ? { kind: input.kind } : {}),
					...(input.mseq !== undefined ? { mseq: input.mseq } : {}),
					...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
				}),
			catch: (error) =>
				new DpopError({
					code: "invalid_access_token",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const header = yield* Effect.try({
			try: () =>
				Schema.decodeUnknownSync(AccessTokenHeaderSchema)({
					typ: "hudson-at+jwt",
					alg: "ES256",
					kid: input.kid,
				}),
			catch: (error) =>
				new DpopError({
					code: "invalid_access_token",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		return yield* signCompactJws(header, claims, signer);
	});
}

export function verifyDpopAccessToken(params: {
	readonly token: string;
	readonly issuer: string;
	readonly audience?: string;
	readonly resolveKey: (
		kid: string,
	) => Effect.Effect<P256PublicJwk | Uint8Array | undefined, DpopError>;
}): Effect.Effect<DpopAccessTokenClaims, DpopError> {
	return Effect.gen(function* () {
		const failToken = (message: string): DpopError =>
			new DpopError({ code: "invalid_access_token", message });
		const parsed = yield* Effect.try({
			try: () => parseCompactJws(params.token),
			catch: () => failToken("Malformed access token JWS"),
		});
		const header = yield* Effect.try({
			try: () => Schema.decodeUnknownSync(AccessTokenHeaderSchema)(parsed.header),
			catch: () => failToken("Invalid access token header"),
		});
		const claims = yield* Effect.try({
			try: () => Schema.decodeUnknownSync(DpopAccessTokenClaimsSchema)(parsed.claims),
			catch: () => failToken("Invalid access token claims"),
		});
		const expectedAudience = params.audience ?? params.issuer;
		const nowMs = yield* Clock.currentTimeMillis;
		const nowSeconds = Math.floor(nowMs / 1000);
		if (
			claims.iss !== params.issuer ||
			claims.aud !== expectedAudience ||
			claims.iat > nowSeconds ||
			claims.exp <= nowSeconds ||
			claims.exp - claims.iat > DPOP_ACCESS_TOKEN_LIFETIME_SECONDS
		) {
			return yield* Effect.fail(
				failToken("Access token issuer, audience, or validity window invalid"),
			);
		}
		const publicKey = yield* params.resolveKey(header.kid);
		if (publicKey === undefined) {
			return yield* Effect.fail(failToken("Unknown access token signing key kid"));
		}
		// external(RFC 7518 §3.4): standard ES256 JWS permits both low-S and high-S ECDSA signatures
		if (
			!p256Verify(publicKey, parsed.signingInput, parsed.signature, "raw", { allowHighS: true })
		) {
			return yield* Effect.fail(failToken("Access token ES256 signature verification failed"));
		}
		return claims;
	});
}
