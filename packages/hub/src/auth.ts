import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	type P256PublicJwk,
	p256Verify,
	randomBytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import {
	DPOP_CLOCK_WINDOW_SECONDS,
	type DpopError,
	type DpopReplayStore,
	type VerifiedDpopProof,
	verifyDpopProof,
} from "@hudson/protocol/dpop";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

const DPOP_NONCE_TTL_SECONDS = 300;
const DPOP_REPLAY_TTL_SECONDS = DPOP_CLOCK_WINDOW_SECONDS * 2;
const TEXT_ENCODER = new TextEncoder();

export type ActorKind = "device" | "browser" | "host" | "sandbox" | "container";

export interface ResolvedPrincipalAuthority {
	readonly account: string;
	readonly principal: string;
	readonly kind: ActorKind;
	readonly role: string;
	readonly hostId?: string;
	readonly thumbprint: string;
	readonly sigJwk: P256PublicJwk;
	readonly kxJwk: P256PublicJwk;
	readonly nxPub: string;
	readonly epoch: number;
	readonly scope: string;
	readonly mseq: number;
	readonly pendingResume?: { readonly expectEpoch: number };
	readonly custodyKind?: "host_kept" | "self_kept";
	readonly delegatedBy?: string;
	readonly standingBootKey?: string;
	readonly keeperGeneration?: number;
}

interface DelegatedIdentityInput {
	readonly accountId: string;
	readonly principalId: string;
	readonly hostId: string;
	readonly custodyKind: "host_kept" | "self_kept";
	readonly delegatedBy: string;
	readonly sigJwk: P256PublicJwk;
	readonly sigJkt: string;
	readonly kxJwk: P256PublicJwk;
	readonly nxPub: string;
	readonly epoch: number;
	readonly notAfter: number;
	readonly standingBootKey?: string;
	readonly keeperGeneration?: number;
}

interface NoiseEnrollmentRecord {
	readonly principalId: string;
	readonly kind: ActorKind;
	readonly hostId?: string;
	readonly nxPub: string;
	readonly kxJwk: P256PublicJwk;
	readonly epoch: number;
}

export interface AuthServiceApi {
	readonly replayStore: DpopReplayStore;
	readonly resolveLiveAuthority: (params: {
		readonly accountId: string;
		readonly principalId: string;
		readonly thumbprint: string;
		readonly expectedEpoch?: number;
	}) => Effect.Effect<ResolvedPrincipalAuthority, HubError>;
	readonly exchangeToken: (params: {
		readonly accountId: string;
		readonly principalId: string;
		readonly proof: string;
		readonly request: { readonly method: string; readonly url: string };
		readonly requireNonce?: boolean;
	}) => Effect.Effect<
		{ readonly authority: ResolvedPrincipalAuthority; readonly proof: VerifiedDpopProof },
		HubError
	>;
	readonly consumeDpopProof: (params: {
		readonly proof: VerifiedDpopProof;
		readonly requireNonce?: boolean;
	}) => Effect.Effect<void, HubError>;
	readonly issueNonce: (binding: {
		readonly thumbprint: string;
		readonly method: string;
		readonly uri: string;
	}) => Effect.Effect<string, HubError>;
	readonly registerDelegatedIdentity: (
		input: DelegatedIdentityInput,
	) => Effect.Effect<ResolvedPrincipalAuthority, HubError>;
	readonly verifyStandingBootProof: (params: {
		readonly accountId: string;
		readonly hostId: string;
		readonly nonce: string;
		readonly signature: string;
		readonly generation: number;
	}) => Effect.Effect<boolean, HubError>;
	readonly setPendingResumeEpoch: (params: {
		readonly principalId: string;
		readonly expectEpoch: number | null;
	}) => Effect.Effect<void, HubError>;
	readonly advancePrincipalEpoch: (params: {
		readonly principalId: string;
		readonly nextEpoch: number;
	}) => Effect.Effect<void, HubError>;
	readonly listNoiseRecipients: (
		accountId: string,
		filterKind?: "host" | "device",
	) => Effect.Effect<readonly NoiseEnrollmentRecord[], HubError>;
	readonly getNoiseEnrollment: (
		accountId: string,
		targetId: string,
	) => Effect.Effect<NoiseEnrollmentRecord | undefined, HubError>;
	readonly verifyEd25519Signature: (params: {
		readonly publicKeyRaw: Uint8Array;
		readonly message: Uint8Array;
		readonly signature: Uint8Array;
	}) => Effect.Effect<boolean, HubError>;
	readonly signEd25519: (params: {
		readonly privateKey: CryptoKey;
		readonly message: Uint8Array;
	}) => Effect.Effect<Uint8Array<ArrayBuffer>, HubError>;
	readonly pruneExpiredNonces: () => Effect.Effect<number, HubError>;
}

function defaultScopesFor(kind: ActorKind, role: string): string {
	if (kind === "host" || kind === "sandbox" || kind === "container") {
		return "cp:hub cp:dir cp:mail cp:blob.put cp:blob.get cp:events cp:keeper cp:channels cp:push";
	}
	if (role === "admin") {
		return "cp:hub cp:dir cp:mail cp:blob.put cp:blob.get cp:membership cp:pairings cp:channels cp:push cp:keeper cp:events";
	}
	return "cp:hub cp:dir cp:mail cp:blob.get cp:push";
}

function mapDpopError(error: DpopError): HubError {
	if (error.code === "use_dpop_nonce") {
		return hubError("use_dpop_nonce", 401, error.message);
	}
	if (error.code === "dpop_replay") {
		return hubError("dpop_replay", 401, error.message);
	}
	if (error.code === "clock_skew") {
		return hubError(
			"clock_skew",
			401,
			error.message,
			error.serverTime !== undefined ? { serverTime: error.serverTime } : undefined,
		);
	}
	return hubError("invalid_dpop", 401, error.message);
}

export function makeDurableDpopReplayStore(storage: DurableStoragePort): DpopReplayStore {
	return {
		issueNonce(binding) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const nonce = base64UrlEncode(randomBytes(24));
				const expiresAt = nowSeconds + DPOP_NONCE_TTL_SECONDS;
				storage.transactionSync(() => {
					execRun(storage.sql, `DELETE FROM dpop_nonces WHERE expires_at <= ?`, nowSeconds);
					execRun(
						storage.sql,
						`INSERT INTO dpop_nonces (key, kind, thumbprint, method, uri, expires_at, consumed)
						 VALUES (?, 'nonce', ?, ?, ?, ?, 0)`,
						`nonce:${nonce}`,
						binding.thumbprint,
						binding.method,
						binding.uri,
						expiresAt,
					);
				});
				return nonce;
			});
		},

		consumeNonceAndRememberProof(proof, constraints) {
			return Effect.sync(() =>
				storage.transactionSync(() => {
					// invariant(AD-13): nonce consumption and JTI replay marking happen atomically in one DO SQLite transaction
					execRun(
						storage.sql,
						`DELETE FROM dpop_nonces WHERE expires_at <= ?`,
						constraints.nowSeconds,
					);
					if (constraints.requireNonce || proof.nonce !== undefined) {
						if (!proof.nonce) return "use_dpop_nonce" as const;
						const nonceKey = `nonce:${proof.nonce}`;
						const nonceRow = queryOne<{
							thumbprint: string;
							method: string;
							uri: string;
							expires_at: number;
							consumed: number;
						}>(
							storage.sql,
							`SELECT thumbprint, method, uri, expires_at, consumed
							 FROM dpop_nonces
							 WHERE key = ? AND kind = 'nonce'`,
							nonceKey,
						);
						if (
							nonceRow?.consumed !== 0 ||
							nonceRow.expires_at <= constraints.nowSeconds ||
							!constantTimeEqual(
								TEXT_ENCODER.encode(nonceRow.thumbprint),
								TEXT_ENCODER.encode(proof.thumbprint),
							) ||
							nonceRow.method !== proof.method ||
							nonceRow.uri !== proof.uri
						) {
							return "use_dpop_nonce" as const;
						}
						execRun(storage.sql, `UPDATE dpop_nonces SET consumed = 1 WHERE key = ?`, nonceKey);
					}
					const jtiKey = `jti:${proof.thumbprint}:${proof.jti}`;
					const existingJti = queryOne<{ key: string }>(
						storage.sql,
						`SELECT key FROM dpop_nonces WHERE key = ? AND kind = 'jti'`,
						jtiKey,
					);
					if (existingJti) {
						return "dpop_replay" as const;
					}
					execRun(
						storage.sql,
						`INSERT INTO dpop_nonces (key, kind, thumbprint, method, uri, expires_at, consumed)
						 VALUES (?, 'jti', ?, ?, ?, ?, 1)`,
						jtiKey,
						proof.thumbprint,
						proof.method,
						proof.uri,
						Math.max(proof.expiresAt, constraints.nowSeconds + DPOP_REPLAY_TTL_SECONDS),
					);
					return "accepted" as const;
				}),
			);
		},
	};
}

export function makeAuthService(storage: DurableStoragePort): AuthServiceApi {
	const replayStore = makeDurableDpopReplayStore(storage);

	const resolveLiveAuthority: AuthServiceApi["resolveLiveAuthority"] = (params) =>
		Effect.gen(function* () {
			const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
			return yield* runTx(storage, () => {
				const accountRow = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'account_id'`,
				);
				if (!accountRow || accountRow.value !== params.accountId) {
					throw hubError("not_found", 404, "Account not found");
				}
				const archivedRow = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'archived_at'`,
				);
				if (archivedRow !== undefined) {
					throw hubError("forbidden", 403, "Account is archived");
				}
				const row = queryOne<{
					principal_id: string;
					kind: string;
					role: string;
					host_id: string | null;
					sig_jwk: string;
					sig_jkt: string;
					prev_sig_jkt: string | null;
					prev_sig_until: number | null;
					kx_jwk: string;
					nx_pub: string;
					not_after: number | null;
					revoked_at: number | null;
					epoch: number;
					pending_resume_epoch: number | null;
					delegated_by: string | null;
					custody_kind: string | null;
					standing_boot_key: string | null;
					keeper_generation: number | null;
				}>(
					storage.sql,
					`SELECT principal_id, kind, role, host_id, sig_jwk, sig_jkt, prev_sig_jkt, prev_sig_until,
					        kx_jwk, nx_pub, not_after, revoked_at, epoch, pending_resume_epoch,
					        delegated_by, custody_kind, standing_boot_key, keeper_generation
					 FROM principals
					 WHERE principal_id = ?`,
					params.principalId,
				);
				if (!row) {
					throw hubError("forbidden", 403, "Principal not found in membership");
				}
				if (row.revoked_at !== null) {
					throw hubError("revoked", 403, "Principal has been revoked");
				}
				if (row.not_after !== null && row.not_after <= nowSeconds) {
					throw hubError("expired", 401, "Principal membership has expired");
				}
				if (row.delegated_by !== null) {
					const issuer = queryOne<{ revoked_at: number | null; not_after: number | null }>(
						storage.sql,
						`SELECT revoked_at, not_after FROM principals WHERE principal_id = ?`,
						row.delegated_by,
					);
					if (
						!issuer ||
						issuer.revoked_at !== null ||
						(issuer.not_after !== null && issuer.not_after <= nowSeconds)
					) {
						throw hubError("revoked", 403, "Delegating custodian authority is no longer active");
					}
				}
				const matchesCurrent = constantTimeEqual(
					TEXT_ENCODER.encode(row.sig_jkt),
					TEXT_ENCODER.encode(params.thumbprint),
				);
				const matchesPrevious =
					row.prev_sig_jkt !== null &&
					row.prev_sig_until !== null &&
					row.prev_sig_until > nowSeconds &&
					constantTimeEqual(
						TEXT_ENCODER.encode(row.prev_sig_jkt),
						TEXT_ENCODER.encode(params.thumbprint),
					);
				if (!matchesCurrent && !matchesPrevious) {
					throw hubError("forbidden", 403, "Key thumbprint does not match active principal key");
				}
				if (params.expectedEpoch !== undefined && row.epoch > params.expectedEpoch) {
					throw hubError("fenced", 409, "Principal epoch is stale", {
						currentEpoch: row.epoch,
					});
				}
				const headSeqRow = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'head_seq'`,
				);
				const kind = row.kind as ActorKind;
				return {
					account: params.accountId,
					principal: row.principal_id,
					kind,
					role: row.role,
					...(row.host_id !== null ? { hostId: row.host_id } : {}),
					thumbprint: params.thumbprint,
					sigJwk: JSON.parse(row.sig_jwk) as P256PublicJwk,
					kxJwk: JSON.parse(row.kx_jwk) as P256PublicJwk,
					nxPub: row.nx_pub,
					epoch: row.epoch,
					scope: defaultScopesFor(kind, row.role),
					mseq: Number(headSeqRow?.value ?? "0"),
					...(row.pending_resume_epoch !== null
						? { pendingResume: { expectEpoch: row.pending_resume_epoch } }
						: {}),
					...(row.custody_kind === "host_kept"
						? { custodyKind: "host_kept" as const }
						: row.custody_kind === "self_kept"
							? { custodyKind: "self_kept" as const }
							: {}),
					...(row.delegated_by !== null ? { delegatedBy: row.delegated_by } : {}),
					...(row.standing_boot_key !== null ? { standingBootKey: row.standing_boot_key } : {}),
					...(row.keeper_generation !== null ? { keeperGeneration: row.keeper_generation } : {}),
				};
			});
		});

	return {
		replayStore,
		resolveLiveAuthority,

		exchangeToken(params) {
			return Effect.gen(function* () {
				const proof = yield* verifyDpopProof({
					proof: params.proof,
					request: params.request,
					replayStore,
					...(params.requireNonce !== undefined ? { requireNonce: params.requireNonce } : {}),
				}).pipe(Effect.mapError(mapDpopError));
				const authority = yield* resolveLiveAuthority({
					accountId: params.accountId,
					principalId: params.principalId,
					thumbprint: proof.thumbprint,
				});
				return { authority, proof };
			});
		},

		consumeDpopProof(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const status = yield* replayStore
					.consumeNonceAndRememberProof(params.proof, {
						nowSeconds,
						requireNonce: params.requireNonce ?? false,
					})
					.pipe(Effect.mapError(mapDpopError));
				if (status === "use_dpop_nonce") {
					return yield* Effect.fail(hubError("use_dpop_nonce", 401, "Valid DPoP nonce required"));
				}
				if (status === "dpop_replay") {
					return yield* Effect.fail(hubError("dpop_replay", 401, "DPoP proof replay detected"));
				}
			});
		},

		issueNonce(binding) {
			return replayStore.issueNonce(binding).pipe(Effect.mapError(mapDpopError));
		},

		registerDelegatedIdentity(input) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (input.notAfter <= nowSeconds) {
					return yield* Effect.fail(
						hubError("expired", 400, "Delegated certificate already expired"),
					);
				}
				yield* runTx(storage, () => {
					const accountRow = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'account_id'`,
					);
					if (!accountRow || accountRow.value !== input.accountId) {
						throw hubError("not_found", 404, "Account not found");
					}
					const issuer = queryOne<{ revoked_at: number | null; not_after: number | null }>(
						storage.sql,
						`SELECT revoked_at, not_after FROM principals WHERE principal_id = ?`,
						input.delegatedBy,
					);
					if (
						!issuer ||
						issuer.revoked_at !== null ||
						(issuer.not_after !== null && issuer.not_after <= nowSeconds)
					) {
						throw hubError("forbidden", 403, "Delegation issuer is not active");
					}
					const headSeq = Number(
						queryOne<{ value: string }>(
							storage.sql,
							`SELECT value FROM account_meta WHERE key = 'head_seq'`,
						)?.value ?? "0",
					);
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO principals (
							principal_id, kind, role, host_id, sig_jwk, sig_jkt, prev_sig_jkt, prev_sig_until,
							kx_jwk, nx_pub, not_after, revoked_at, revoked_seq, added_seq, epoch,
							pending_resume_epoch, delegated_by, custody_kind, standing_boot_key, keeper_generation
						) VALUES (?, 'sandbox', 'member', ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?)`,
						input.principalId,
						input.hostId,
						JSON.stringify(input.sigJwk),
						input.sigJkt,
						JSON.stringify(input.kxJwk),
						input.nxPub,
						input.notAfter,
						headSeq,
						input.epoch,
						input.delegatedBy,
						input.custodyKind,
						input.standingBootKey ?? null,
						input.keeperGeneration ?? null,
					);
				});
				return yield* resolveLiveAuthority({
					accountId: input.accountId,
					principalId: input.principalId,
					thumbprint: input.sigJkt,
				});
			});
		},

		verifyStandingBootProof(params) {
			return runTx(storage, () => {
				const row = queryOne<{
					sig_jwk: string;
					standing_boot_key: string | null;
					keeper_generation: number | null;
					revoked_at: number | null;
				}>(
					storage.sql,
					`SELECT sig_jwk, standing_boot_key, keeper_generation, revoked_at
					 FROM principals
					 WHERE host_id = ? AND kind = 'sandbox' AND revoked_at IS NULL`,
					params.hostId,
				);
				if (!row || row.standing_boot_key === null) return false;
				if (row.keeper_generation !== null && params.generation < row.keeper_generation) {
					return false;
				}
				const bootJwk = JSON.parse(row.standing_boot_key) as P256PublicJwk;
				const signingInput = canonicalBytes({
					domain: "hudson/sandbox-boot/v1",
					account: params.accountId,
					host: params.hostId,
					nonce: params.nonce,
					generation: params.generation,
				});
				const sigBytes = decodeBase64UrlSafe(params.signature);
				if (!sigBytes) return false;
				return p256Verify(bootJwk, signingInput, sigBytes);
			});
		},

		setPendingResumeEpoch(params) {
			return runTx(storage, () => {
				execRun(
					storage.sql,
					`UPDATE principals SET pending_resume_epoch = ? WHERE principal_id = ?`,
					params.expectEpoch,
					params.principalId,
				);
			});
		},

		advancePrincipalEpoch(params) {
			return runTx(storage, () => {
				const existing = queryOne<{ epoch: number }>(
					storage.sql,
					`SELECT epoch FROM principals WHERE principal_id = ?`,
					params.principalId,
				);
				if (!existing) {
					throw hubError("not_found", 404, "Principal not found");
				}
				if (params.nextEpoch <= existing.epoch) {
					throw hubError("fenced", 409, "Cannot regress principal epoch");
				}
				execRun(
					storage.sql,
					`UPDATE principals SET epoch = ?, pending_resume_epoch = NULL WHERE principal_id = ?`,
					params.nextEpoch,
					params.principalId,
				);
			});
		},

		listNoiseRecipients(accountId, filterKind) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const accountRow = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'account_id'`,
					);
					if (!accountRow || accountRow.value !== accountId) {
						throw hubError("not_found", 404, "Account not found");
					}
					const rows = queryAll<{
						principal_id: string;
						kind: string;
						host_id: string | null;
						nx_pub: string;
						kx_jwk: string;
						epoch: number;
						not_after: number | null;
					}>(
						storage.sql,
						`SELECT principal_id, kind, host_id, nx_pub, kx_jwk, epoch, not_after
						 FROM principals
						 WHERE revoked_at IS NULL`,
					);
					const out: NoiseEnrollmentRecord[] = [];
					for (const row of rows) {
						if (row.not_after !== null && row.not_after <= nowSeconds) continue;
						const kind = row.kind as ActorKind;
						if (
							filterKind === "host" &&
							kind !== "host" &&
							kind !== "sandbox" &&
							kind !== "container"
						) {
							continue;
						}
						if (filterKind === "device" && kind !== "device" && kind !== "browser") {
							continue;
						}
						out.push({
							principalId: row.principal_id,
							kind,
							...(row.host_id !== null ? { hostId: row.host_id } : {}),
							nxPub: row.nx_pub,
							kxJwk: JSON.parse(row.kx_jwk) as P256PublicJwk,
							epoch: row.epoch,
						});
					}
					return out;
				});
			});
		},

		getNoiseEnrollment(accountId, targetId) {
			return Effect.gen(function* () {
				const all = yield* makeAuthService(storage).listNoiseRecipients(accountId);
				return all.find((item) => item.principalId === targetId || item.hostId === targetId);
			});
		},

		verifyEd25519Signature(params) {
			return Effect.tryPromise({
				try: async () => {
					const key = await crypto.subtle.importKey(
						"raw",
						toOwnedBytes(params.publicKeyRaw),
						{ name: "Ed25519" },
						false,
						["verify"],
					);
					return await crypto.subtle.verify(
						"Ed25519",
						key,
						toOwnedBytes(params.signature),
						toOwnedBytes(params.message),
					);
				},
				catch: (error) =>
					hubError("crypto_error", 400, error instanceof Error ? error.message : String(error)),
			});
		},

		signEd25519(params) {
			return Effect.tryPromise({
				try: async () => {
					const sig = await crypto.subtle.sign(
						"Ed25519",
						params.privateKey,
						toOwnedBytes(params.message),
					);
					return new Uint8Array(sig);
				},
				catch: (error) =>
					hubError("crypto_error", 500, error instanceof Error ? error.message : String(error)),
			});
		},

		pruneExpiredNonces() {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () =>
					execRun(storage.sql, `DELETE FROM dpop_nonces WHERE expires_at <= ?`, nowSeconds),
				);
			});
		},
	};
}

function decodeBase64UrlSafe(value: string): Uint8Array<ArrayBuffer> | undefined {
	try {
		return base64UrlDecode(value);
	} catch {
		return undefined;
	}
}
