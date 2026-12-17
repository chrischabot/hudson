import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	constantTimeEqual,
	hmacSha256,
	type P256PublicJwk,
	p256Verify,
	randomBytes,
	sha256,
	signatureFromDer,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import type { WebAuthnAssertion } from "@hudson/protocol/trust";
import {
	generateAuthenticationOptions,
	type VerifyAuthenticationResponseOpts,
	verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, fromSqlBlob, queryOne, runTx } from "./storage.ts";

export const PASSKEY_DISCOVERY_EXPIRY_SECONDS = 120;
export const PASSKEY_DISCOVERY_PACKET_BYTES = 72;
const PASSKEY_DISCOVERY_DOMAIN = "hudson/passkey-discovery/v1";
const TEXT_ENCODER = new TextEncoder();

interface PasskeyDiscoveryOptions {
	readonly challenge: string;
	readonly rpId: string;
	readonly timeout: number;
	readonly userVerification: "required";
}

interface VerifiedDiscoveryPacket {
	readonly challenge: string;
	readonly expiresAt: number;
}

interface PasskeyAssertionInput {
	readonly accountId: string;
	readonly origin: string;
	readonly rpId: string;
	readonly challenge: string;
	readonly expiresAt: number;
	readonly credId: string;
	readonly assertion: WebAuthnAssertion;
	readonly simpleWebAuthnResponse?: VerifyAuthenticationResponseOpts["response"];
}

interface DesktopExchangeRecord {
	readonly code: string;
	readonly challenge: string;
	readonly principalId: string;
	readonly credId: string;
	readonly sealed?: string;
	readonly expiresAt: number;
}

export interface PasskeyServiceApi {
	readonly createDiscoveryOptions: (params: {
		readonly origin: string;
		readonly rpId: string;
		readonly secret: Uint8Array;
	}) => Effect.Effect<PasskeyDiscoveryOptions, HubError>;
	readonly verifyDiscoveryPacket: (params: {
		readonly challenge: string;
		readonly origin: string;
		readonly secret: Uint8Array;
	}) => Effect.Effect<VerifiedDiscoveryPacket, HubError>;
	readonly verifyAndRecordAssertion: (
		input: PasskeyAssertionInput,
	) => Effect.Effect<{ readonly credId: string; readonly newSignCount: number }, HubError>;
	readonly issueDesktopExchangeCode: (params: {
		readonly challenge: string;
		readonly principalId: string;
		readonly credId: string;
		readonly sealed?: string;
	}) => Effect.Effect<DesktopExchangeRecord, HubError>;
	readonly consumeDesktopExchangeCode: (
		code: string,
	) => Effect.Effect<DesktopExchangeRecord, HubError>;
	readonly buildWebAuthnOptions: (params: {
		readonly rpId: string;
		readonly challenge: string;
		readonly allowCredIds?: readonly string[];
	}) => Effect.Effect<Awaited<ReturnType<typeof generateAuthenticationOptions>>, HubError>;
	readonly pruneExpiredReplays: () => Effect.Effect<number, HubError>;
}

function discoveryChallengeMac(
	secret: Uint8Array,
	origin: string,
	prefix40: Uint8Array,
): Uint8Array<ArrayBuffer> {
	return hmacSha256(
		secret,
		canonicalBytes({
			domain: PASSKEY_DISCOVERY_DOMAIN,
			origin,
			challenge: base64UrlEncode(prefix40),
		}),
	);
}

function readAuthenticatorSignCount(authenticatorDataBase64Url: string): {
	readonly uv: boolean;
	readonly up: boolean;
	readonly signCount: number;
} {
	const raw = base64UrlDecode(authenticatorDataBase64Url);
	if (raw.byteLength < 37) {
		throw hubError("invalid_request", 400, "Authenticator data is truncated");
	}
	const flags = raw[32] ?? 0;
	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	const signCount = view.getUint32(33, false);
	return {
		up: (flags & 0x01) !== 0,
		uv: (flags & 0x04) !== 0,
		signCount,
	};
}

export function makePasskeyService(storage: DurableStoragePort): PasskeyServiceApi {
	return {
		createDiscoveryOptions(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (params.secret.byteLength < 16) {
					return yield* Effect.fail(
						hubError("unavailable", 503, "Passkey discovery key unconfigured"),
					);
				}
				const packet = randomBytes(PASSKEY_DISCOVERY_PACKET_BYTES);
				const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
				view.setBigUint64(0, BigInt(nowSeconds + PASSKEY_DISCOVERY_EXPIRY_SECONDS), false);
				const mac = discoveryChallengeMac(params.secret, params.origin, packet.subarray(0, 40));
				packet.set(mac, 40);
				return {
					challenge: base64UrlEncode(packet),
					rpId: params.rpId,
					timeout: PASSKEY_DISCOVERY_EXPIRY_SECONDS * 1000,
					userVerification: "required" as const,
				};
			});
		},

		verifyDiscoveryPacket(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				let packet: Uint8Array<ArrayBuffer>;
				try {
					packet = base64UrlDecode(params.challenge);
				} catch {
					return yield* Effect.fail(hubError("forbidden", 403, "Invalid discovery challenge"));
				}
				if (packet.byteLength !== PASSKEY_DISCOVERY_PACKET_BYTES) {
					return yield* Effect.fail(hubError("forbidden", 403, "Invalid discovery packet size"));
				}
				const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
				const expiresAt = Number(view.getBigUint64(0, false));
				if (
					!Number.isSafeInteger(expiresAt) ||
					expiresAt <= nowSeconds ||
					expiresAt > nowSeconds + PASSKEY_DISCOVERY_EXPIRY_SECONDS
				) {
					return yield* Effect.fail(hubError("expired", 403, "Discovery challenge expired"));
				}
				const expectedMac = discoveryChallengeMac(
					params.secret,
					params.origin,
					packet.subarray(0, 40),
				);
				if (!constantTimeEqual(packet.subarray(40), expectedMac)) {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Discovery challenge origin mismatch"),
					);
				}
				return { challenge: params.challenge, expiresAt };
			});
		},

		verifyAndRecordAssertion(input) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (input.expiresAt <= nowSeconds) {
					return yield* Effect.fail(hubError("expired", 403, "Passkey challenge expired"));
				}
				const credential = yield* runTx(storage, () => {
					const accountRow = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'account_id'`,
					);
					const storedOrigin = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'origin'`,
					)?.value;
					const storedRpId = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'rp_id'`,
					)?.value;
					if (!accountRow || accountRow.value !== input.accountId) {
						throw hubError("not_found", 404, "Account not found");
					}
					if (
						(storedOrigin !== undefined && storedOrigin !== input.origin) ||
						(storedRpId !== undefined && storedRpId !== input.rpId)
					) {
						throw hubError("forbidden", 403, "Passkey origin or RP ID mismatch");
					}
					const row = queryOne<{
						cred_id: string;
						rp_id: string;
						public_key_jwk: string;
						cose_public_key: unknown;
						sign_count: number;
						revoked_at: number | null;
					}>(
						storage.sql,
						`SELECT cred_id, rp_id, public_key_jwk, cose_public_key, sign_count, revoked_at
						 FROM passkeys
						 WHERE cred_id = ?`,
						input.credId,
					);
					if (!row || row.revoked_at !== null) {
						throw hubError("forbidden", 403, "Passkey credential is not active");
					}
					if (row.rp_id !== input.rpId) {
						throw hubError("forbidden", 403, "Passkey RP ID mismatch");
					}
					const replay = queryOne<{ challenge: string }>(
						storage.sql,
						`SELECT challenge FROM passkey_replays WHERE challenge = ?`,
						input.challenge,
					);
					if (replay) {
						throw hubError("conflict", 403, "Passkey challenge already used");
					}
					return row;
				});

				let newSignCount = credential.sign_count;

				if (input.simpleWebAuthnResponse && credential.cose_public_key) {
					const verification = yield* Effect.tryPromise({
						try: () =>
							verifyAuthenticationResponse({
								response:
									input.simpleWebAuthnResponse as VerifyAuthenticationResponseOpts["response"],
								expectedChallenge: input.challenge,
								expectedOrigin: input.origin,
								expectedRPID: input.rpId,
								requireUserVerification: true,
								credential: {
									id: credential.cred_id,
									publicKey: fromSqlBlob(credential.cose_public_key),
									counter: credential.sign_count,
								},
							}),
						catch: (error) =>
							hubError("forbidden", 403, error instanceof Error ? error.message : String(error)),
					});
					if (!verification.verified) {
						return yield* Effect.fail(hubError("forbidden", 403, "WebAuthn assertion failed"));
					}
					newSignCount = verification.authenticationInfo.newCounter;
				} else {
					const authMeta = readAuthenticatorSignCount(input.assertion.response.authenticatorData);
					if (!authMeta.up || !authMeta.uv) {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Passkey user verification is required"),
						);
					}
					if (
						credential.sign_count > 0 &&
						authMeta.signCount > 0 &&
						authMeta.signCount <= credential.sign_count
					) {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Passkey signature counter did not advance"),
						);
					}
					const publicKey = JSON.parse(credential.public_key_jwk) as P256PublicJwk;
					const authDataBytes = base64UrlDecode(input.assertion.response.authenticatorData);
					const expectedRpHash = sha256(TEXT_ENCODER.encode(input.rpId));
					if (!constantTimeEqual(authDataBytes.subarray(0, 32), expectedRpHash)) {
						return yield* Effect.fail(hubError("forbidden", 403, "Passkey RP ID hash mismatch"));
					}
					const clientBytes = base64UrlDecode(input.assertion.response.clientDataJSON);
					let clientData: {
						readonly type?: string;
						readonly challenge?: string;
						readonly origin?: string;
					};
					try {
						clientData = JSON.parse(
							new TextDecoder("utf-8", { fatal: true }).decode(clientBytes),
						) as typeof clientData;
					} catch {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Malformed WebAuthn clientDataJSON"),
						);
					}
					if (
						clientData.type !== "webauthn.get" ||
						clientData.origin !== input.origin ||
						typeof clientData.challenge !== "string" ||
						!constantTimeEqual(
							TEXT_ENCODER.encode(clientData.challenge),
							TEXT_ENCODER.encode(input.challenge),
						)
					) {
						return yield* Effect.fail(hubError("forbidden", 403, "Passkey clientData mismatch"));
					}
					const sigRaw = signatureFromDer(base64UrlDecode(input.assertion.response.signature));
					const signedPayload = concatBytes(authDataBytes, sha256(clientBytes));
					// external(W3C WebAuthn L2): hardware and platform authenticators emit standard ECDSA signatures that are not low-S normalized
					const valid = p256Verify(publicKey, signedPayload, sigRaw, "raw", { allowHighS: true });
					if (!valid) {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Passkey cryptographic verification failed"),
						);
					}
					newSignCount = Math.max(credential.sign_count, authMeta.signCount);
				}

				yield* runTx(storage, () => {
					// invariant(AD-13): challenge replay marker and counter advance commit atomically
					const existing = queryOne<{ challenge: string }>(
						storage.sql,
						`SELECT challenge FROM passkey_replays WHERE challenge = ?`,
						input.challenge,
					);
					if (existing) {
						throw hubError("conflict", 403, "Passkey challenge already consumed");
					}
					execRun(
						storage.sql,
						`INSERT INTO passkey_replays (challenge, kind, payload_json, expires_at, consumed)
						 VALUES (?, 'assertion', ?, ?, 1)`,
						input.challenge,
						JSON.stringify({ credId: input.credId }),
						input.expiresAt,
					);
					execRun(
						storage.sql,
						`UPDATE passkeys SET sign_count = ? WHERE cred_id = ?`,
						newSignCount,
						input.credId,
					);
				});

				return { credId: input.credId, newSignCount };
			});
		},

		issueDesktopExchangeCode(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const code = base64UrlEncode(randomBytes(24));
				const expiresAt = nowSeconds + PASSKEY_DISCOVERY_EXPIRY_SECONDS;
				const record: DesktopExchangeRecord = {
					code,
					challenge: params.challenge,
					principalId: params.principalId,
					credId: params.credId,
					...(params.sealed !== undefined ? { sealed: params.sealed } : {}),
					expiresAt,
				};
				yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT INTO passkey_replays (challenge, kind, payload_json, expires_at, consumed)
						 VALUES (?, 'desktop_code', ?, ?, 0)`,
						`desktop:${code}`,
						JSON.stringify(record),
						expiresAt,
					);
				});
				return record;
			});
		},

		consumeDesktopExchangeCode(code) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const key = `desktop:${code}`;
					const row = queryOne<{ payload_json: string; expires_at: number; consumed: number }>(
						storage.sql,
						`SELECT payload_json, expires_at, consumed
						 FROM passkey_replays
						 WHERE challenge = ? AND kind = 'desktop_code'`,
						key,
					);
					if (!row) {
						throw hubError("not_found", 404, "Desktop exchange code not found");
					}
					if (row.consumed !== 0) {
						throw hubError("conflict", 410, "Desktop exchange code already consumed");
					}
					if (row.expires_at <= nowSeconds) {
						throw hubError("expired", 410, "Desktop exchange code expired");
					}
					execRun(storage.sql, `UPDATE passkey_replays SET consumed = 1 WHERE challenge = ?`, key);
					return JSON.parse(row.payload_json) as DesktopExchangeRecord;
				});
			});
		},

		buildWebAuthnOptions(params) {
			return Effect.tryPromise({
				try: () =>
					generateAuthenticationOptions({
						rpID: params.rpId,
						challenge: toOwnedBytes(TEXT_ENCODER.encode(params.challenge)),
						timeout: PASSKEY_DISCOVERY_EXPIRY_SECONDS * 1000,
						userVerification: "required",
						...(params.allowCredIds !== undefined
							? {
									allowCredentials: params.allowCredIds.map((id) => ({ id })),
								}
							: {}),
					}),
				catch: (error) =>
					hubError("crypto_error", 500, error instanceof Error ? error.message : String(error)),
			});
		},

		pruneExpiredReplays() {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () =>
					execRun(storage.sql, `DELETE FROM passkey_replays WHERE expires_at <= ?`, nowSeconds),
				);
			});
		},
	};
}
