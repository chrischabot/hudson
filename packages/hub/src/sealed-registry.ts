import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	aes256GcmOpen,
	aes256GcmSeal,
	type CryptoBytes,
	hkdfSha256,
	randomBytes,
	toOwnedBytes,
	zeroize,
} from "@hudson/protocol/crypto";
import { hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import {
	type DurableStoragePort,
	execRun,
	fromSqlBlob,
	queryOne,
	runTx,
	toSqlBlob,
} from "./storage.ts";

type SealedDomain = "provider_deposit" | "staging" | "owner_ciphertext" | "keeper_grant";

const DOMAIN_INFO: Readonly<Record<SealedDomain, string>> = {
	provider_deposit: "hudson/sealed-registry/provider-deposit/v1",
	staging: "hudson/sealed-registry/staging/v1",
	owner_ciphertext: "hudson/sealed-registry/owner-ciphertext/v1",
	keeper_grant: "hudson/sealed-registry/keeper-grant/v1",
};

const NONCE_BYTES = 12;
const TEXT_ENCODER = new TextEncoder();

interface SealedRecordEntry {
	readonly domain: SealedDomain;
	readonly selector: string;
	readonly actorId: string;
	readonly keyEpoch: number;
	readonly ciphertext: CryptoBytes;
	readonly aad: Readonly<Record<string, unknown>>;
	readonly createdAt: number;
	readonly expiresAt: number | null;
}

export interface SealedRegistryService {
	readonly sealProviderDeposit: (params: {
		readonly accountId: string;
		readonly selector: string;
		readonly actorId: string;
		readonly plaintext: Uint8Array;
		readonly expiresAt?: number | null;
	}) => Effect.Effect<SealedRecordEntry, HubError>;
	readonly openProviderDeposit: (params: {
		readonly accountId: string;
		readonly selector: string;
	}) => Effect.Effect<CryptoBytes, HubError>;
	readonly sealStagingPayload: (params: {
		readonly accountId: string;
		readonly hookId: string;
		readonly stagingId: string;
		readonly plaintext: Uint8Array;
		readonly expiresAt: number;
	}) => Effect.Effect<CryptoBytes, HubError>;
	readonly openStagingPayload: (params: {
		readonly accountId: string;
		readonly hookId: string;
		readonly stagingId: string;
		readonly expiresAt: number;
		readonly sealed: Uint8Array;
	}) => Effect.Effect<CryptoBytes, HubError>;
	readonly storeOwnerCiphertext: (params: {
		readonly selector: string;
		readonly actorId: string;
		readonly keyEpoch: number;
		readonly ciphertext: Uint8Array;
		readonly aad: Readonly<Record<string, unknown>>;
		readonly expiresAt?: number | null;
	}) => Effect.Effect<SealedRecordEntry, HubError>;
	readonly readOwnerCiphertext: (
		selector: string,
	) => Effect.Effect<SealedRecordEntry | undefined, HubError>;
	readonly sealKeeperGrant: (params: {
		readonly recipientPublicKey: CryptoKey | Uint8Array;
		readonly accountId: string;
		readonly keeperId: string;
		readonly provider: string;
		readonly plaintext: Uint8Array;
	}) => Effect.Effect<CryptoBytes, HubError>;
	readonly openKeeperGrant: (params: {
		readonly recipientKey: CryptoKeyPair | CryptoKey | Uint8Array;
		readonly accountId: string;
		readonly keeperId: string;
		readonly provider: string;
		readonly sealed: Uint8Array;
	}) => Effect.Effect<CryptoBytes, HubError>;
	readonly deleteEntry: (
		domain: SealedDomain,
		selector: string,
	) => Effect.Effect<boolean, HubError>;
	readonly pruneExpired: () => Effect.Effect<number, HubError>;
}

function deriveDomainKey(
	masterKey: Uint8Array,
	domain: SealedDomain,
	accountId: string,
): CryptoBytes {
	// invariant(AD-13): distinct HKDF info per encryption domain prevents cross-domain ciphertext substitution
	return hkdfSha256(
		masterKey,
		TEXT_ENCODER.encode(accountId),
		TEXT_ENCODER.encode(DOMAIN_INFO[domain]),
		32,
	);
}

function packAesGcm(nonce: Uint8Array, ciphertext: Uint8Array): CryptoBytes {
	const out = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
	out.set(nonce, 0);
	out.set(ciphertext, nonce.byteLength);
	return out;
}

function unpackAesGcm(packed: Uint8Array): {
	readonly nonce: CryptoBytes;
	readonly ct: CryptoBytes;
} {
	if (packed.byteLength <= NONCE_BYTES + 16) {
		throw hubError("crypto_error", 400, "Sealed payload is truncated");
	}
	return {
		nonce: toOwnedBytes(packed.subarray(0, NONCE_BYTES)),
		ct: toOwnedBytes(packed.subarray(NONCE_BYTES)),
	};
}

export function makeSealedRegistry(
	storage: DurableStoragePort,
	masterSecret: Uint8Array,
): SealedRegistryService {
	const masterCopy = toOwnedBytes(masterSecret);

	const sealWithDomain = (
		domain: SealedDomain,
		accountId: string,
		aadObj: Readonly<Record<string, unknown>>,
		plaintext: Uint8Array,
	): Effect.Effect<CryptoBytes, HubError> =>
		Effect.acquireUseRelease(
			Effect.sync(() => deriveDomainKey(masterCopy, domain, accountId)),
			(key) =>
				Effect.tryPromise({
					try: async () => {
						const nonce = randomBytes(NONCE_BYTES);
						const aad = canonicalBytes(aadObj);
						const ct = await aes256GcmSeal(key, nonce, plaintext, aad);
						return packAesGcm(nonce, ct);
					},
					catch: (error) =>
						hubError("crypto_error", 500, error instanceof Error ? error.message : String(error)),
				}),
			(key) => Effect.sync(() => zeroize(key)),
		);

	const openWithDomain = (
		domain: SealedDomain,
		accountId: string,
		aadObj: Readonly<Record<string, unknown>>,
		packed: Uint8Array,
	): Effect.Effect<CryptoBytes, HubError> =>
		Effect.acquireUseRelease(
			Effect.sync(() => deriveDomainKey(masterCopy, domain, accountId)),
			(key) =>
				Effect.tryPromise({
					try: async () => {
						const { nonce, ct } = unpackAesGcm(packed);
						const aad = canonicalBytes(aadObj);
						return await aes256GcmOpen(key, nonce, ct, aad);
					},
					catch: (error) =>
						hubError("crypto_error", 400, error instanceof Error ? error.message : String(error)),
				}),
			(key) => Effect.sync(() => zeroize(key)),
		);

	return {
		sealProviderDeposit(params) {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const aad = {
					domain: DOMAIN_INFO.provider_deposit,
					accountId: params.accountId,
					selector: params.selector,
					actorId: params.actorId,
				};
				const ciphertext = yield* sealWithDomain(
					"provider_deposit",
					params.accountId,
					aad,
					params.plaintext,
				);
				const expiresAt = params.expiresAt ?? null;
				yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO sealed_registry
							(domain, selector, actor_id, key_epoch, ciphertext, aad_json, created_at, expires_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						"provider_deposit",
						params.selector,
						params.actorId,
						1,
						toSqlBlob(ciphertext),
						JSON.stringify(aad),
						now,
						expiresAt,
					);
				});
				return {
					domain: "provider_deposit",
					selector: params.selector,
					actorId: params.actorId,
					keyEpoch: 1,
					ciphertext,
					aad,
					createdAt: now,
					expiresAt,
				};
			});
		},

		openProviderDeposit(params) {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const row = yield* runTx(storage, () =>
					queryOne<{
						actor_id: string;
						ciphertext: unknown;
						aad_json: string;
						expires_at: number | null;
					}>(
						storage.sql,
						`SELECT actor_id, ciphertext, aad_json, expires_at
						 FROM sealed_registry
						 WHERE domain = ? AND selector = ?`,
						"provider_deposit",
						params.selector,
					),
				);
				if (!row) {
					return yield* Effect.fail(hubError("not_found", 404, "Provider deposit not found"));
				}
				if (row.expires_at !== null && row.expires_at <= now) {
					return yield* Effect.fail(hubError("expired", 410, "Provider deposit expired"));
				}
				const aad = JSON.parse(row.aad_json) as Readonly<Record<string, unknown>>;
				if (aad.accountId !== params.accountId || aad.selector !== params.selector) {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Provider deposit binding mismatch"),
					);
				}
				return yield* openWithDomain(
					"provider_deposit",
					params.accountId,
					aad,
					fromSqlBlob(row.ciphertext),
				);
			});
		},

		sealStagingPayload(params) {
			const aad = {
				domain: DOMAIN_INFO.staging,
				accountId: params.accountId,
				hookId: params.hookId,
				stagingId: params.stagingId,
				expiresAt: params.expiresAt,
			};
			return sealWithDomain("staging", params.accountId, aad, params.plaintext);
		},

		openStagingPayload(params) {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				if (params.expiresAt <= now) {
					return yield* Effect.fail(hubError("expired", 410, "Staged payload expired"));
				}
				const aad = {
					domain: DOMAIN_INFO.staging,
					accountId: params.accountId,
					hookId: params.hookId,
					stagingId: params.stagingId,
					expiresAt: params.expiresAt,
				};
				return yield* openWithDomain("staging", params.accountId, aad, params.sealed);
			});
		},

		storeOwnerCiphertext(params) {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const ciphertext = toOwnedBytes(params.ciphertext);
				const expiresAt = params.expiresAt ?? null;
				yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO sealed_registry
							(domain, selector, actor_id, key_epoch, ciphertext, aad_json, created_at, expires_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						"owner_ciphertext",
						params.selector,
						params.actorId,
						params.keyEpoch,
						toSqlBlob(ciphertext),
						JSON.stringify(params.aad),
						now,
						expiresAt,
					);
				});
				return {
					domain: "owner_ciphertext",
					selector: params.selector,
					actorId: params.actorId,
					keyEpoch: params.keyEpoch,
					ciphertext,
					aad: params.aad,
					createdAt: now,
					expiresAt,
				};
			});
		},

		readOwnerCiphertext(selector) {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const row = yield* runTx(storage, () =>
					queryOne<{
						actor_id: string;
						key_epoch: number;
						ciphertext: unknown;
						aad_json: string;
						created_at: number;
						expires_at: number | null;
					}>(
						storage.sql,
						`SELECT actor_id, key_epoch, ciphertext, aad_json, created_at, expires_at
						 FROM sealed_registry
						 WHERE domain = ? AND selector = ?`,
						"owner_ciphertext",
						selector,
					),
				);
				if (!row) return undefined;
				if (row.expires_at !== null && row.expires_at <= now) return undefined;
				return {
					domain: "owner_ciphertext",
					selector,
					actorId: row.actor_id,
					keyEpoch: row.key_epoch,
					ciphertext: fromSqlBlob(row.ciphertext),
					aad: JSON.parse(row.aad_json) as Readonly<Record<string, unknown>>,
					createdAt: row.created_at,
					expiresAt: row.expires_at,
				};
			});
		},

		sealKeeperGrant(params) {
			const aad = canonicalBytes({
				domain: DOMAIN_INFO.keeper_grant,
				accountId: params.accountId,
				keeperId: params.keeperId,
				provider: params.provider,
			});
			return hpkeSeal({
				recipientPublicKey: params.recipientPublicKey,
				info: DOMAIN_INFO.keeper_grant,
				aad,
				plaintext: params.plaintext,
				kem: "p256",
				aead: "aes-256-gcm",
			}).pipe(
				Effect.map((box) => {
					const out = new Uint8Array(box.enc.byteLength + box.ciphertext.byteLength);
					out.set(box.enc, 0);
					out.set(box.ciphertext, box.enc.byteLength);
					return out;
				}),
				Effect.mapError((error) => hubError("crypto_error", 500, error.message)),
			);
		},

		openKeeperGrant(params) {
			if (params.sealed.byteLength <= 65 + 16) {
				return Effect.fail(hubError("crypto_error", 400, "Sealed keeper grant is truncated"));
			}
			const aad = canonicalBytes({
				domain: DOMAIN_INFO.keeper_grant,
				accountId: params.accountId,
				keeperId: params.keeperId,
				provider: params.provider,
			});
			const enc = toOwnedBytes(params.sealed.subarray(0, 65));
			const ciphertext = toOwnedBytes(params.sealed.subarray(65));
			return hpkeOpen({
				recipientKey: params.recipientKey,
				info: DOMAIN_INFO.keeper_grant,
				aad,
				box: { enc, ciphertext },
				kem: "p256",
				aead: "aes-256-gcm",
			}).pipe(Effect.mapError((error) => hubError("crypto_error", 403, error.message)));
		},

		deleteEntry(domain, selector) {
			return runTx(storage, () => {
				const count = execRun(
					storage.sql,
					`DELETE FROM sealed_registry WHERE domain = ? AND selector = ?`,
					domain,
					selector,
				);
				return count > 0;
			});
		},

		pruneExpired() {
			return Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () =>
					execRun(
						storage.sql,
						`DELETE FROM sealed_registry WHERE expires_at IS NOT NULL AND expires_at <= ?`,
						now,
					),
				);
			});
		},
	};
}
