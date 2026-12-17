import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	type P256PublicJwk,
	p256JwkToPublicKey,
	zeroize,
} from "@hudson/protocol/crypto";
import { jkt } from "@hudson/protocol/dpop";
import { hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import type {
	CredentialLeaseId,
	HostId,
	InferenceProfileId,
	PrincipalId,
	SessionId,
	ThreadId,
} from "@hudson/protocol/ids";
import type { SqlError, SqlExecutor, SqlTransaction } from "@hudson/shared/sql";
import { createDeterministicRandom, monotonicDeltaMs, NANOS_PER_MS } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { computeTokenId, type ProtectedSessionStoreService, redactToken } from "./credstore.ts";
import type { CustodyControllerService, RefreshCoordinatorService } from "./custody.ts";
import {
	CRED_LEASE_DOMAIN,
	CredentialError,
	DESIRED_TOKEN_VALIDITY_MS,
	hasSubscriptionProvenance,
	isSubscriptionToken,
	LEASE_MAX_TTL_MS,
	LEASE_RENEW_BEFORE_MS,
	LEASE_RENEW_JITTER_MS,
	LEASE_WATCHDOG_MS,
	LeaseError,
	RUNNER_MIN_VALIDITY_MS,
	type RunnerBinding,
	type RunnerCredentials,
	type TokenGrant,
	type TokenRequest,
} from "./types.ts";

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const LEASE_MAX_TTL_SECONDS = Math.floor(LEASE_MAX_TTL_MS / 1_000);

interface LeaseGrantAad {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly generation: number;
	readonly expiresAtMs: number;
	readonly expiresInS: number;
}

export interface SealedLeaseGrant {
	readonly type: "grant";
	readonly domain: typeof CRED_LEASE_DOMAIN;
	readonly leaseId: CredentialLeaseId;
	readonly generation: number;
	readonly enc: string;
	readonly sealed: string;
	readonly aad: LeaseGrantAad;
}

interface SealGrantInput {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly recipientPublicKey: CryptoKey | Uint8Array | P256PublicJwk;
	readonly accessToken: Redacted.Redacted<string> | string;
	readonly tokenId?: string;
	readonly generation: number;
	readonly expiresAtMs: number;
	readonly nowMs: number;
}

interface OpenedLeaseGrant {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly accessToken: Redacted.Redacted<string>;
	readonly tokenId: string;
	readonly generation: number;
	readonly expiresAtMs: number;
	readonly expiresInS: number;
}

interface OpenGrantExpected {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isP256Jwk(value: CryptoKey | Uint8Array | P256PublicJwk): value is P256PublicJwk {
	return (
		!(value instanceof Uint8Array) &&
		typeof value === "object" &&
		value !== null &&
		"kty" in value &&
		value.kty === "EC" &&
		"crv" in value &&
		value.crv === "P-256"
	);
}

export function sealGrant(input: SealGrantInput): Effect.Effect<SealedLeaseGrant, LeaseError> {
	return Effect.gen(function* () {
		const rawToken = Redacted.isRedacted(input.accessToken)
			? Redacted.value(input.accessToken)
			: input.accessToken;
		if (
			!isSubscriptionToken(rawToken) ||
			!Number.isSafeInteger(input.generation) ||
			input.generation < 1 ||
			!Number.isSafeInteger(input.placementEpoch) ||
			input.placementEpoch < 0 ||
			!Number.isSafeInteger(input.expiresAtMs) ||
			!Number.isSafeInteger(input.nowMs)
		) {
			return yield* Effect.fail(
				new LeaseError({
					code: "seal_failed",
					message: "Invalid credential lease parameters for HPKE sealing",
				}),
			);
		}
		const ttlMs = input.expiresAtMs - input.nowMs;
		if (ttlMs <= 0) {
			return yield* Effect.fail(
				new LeaseError({
					code: "expired",
					message: "Cannot seal an already expired credential grant",
				}),
			);
		}
		// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): sealed access-only lease TTL must never exceed 3,600 seconds.
		if (ttlMs > LEASE_MAX_TTL_MS) {
			return yield* Effect.fail(
				new LeaseError({
					code: "ttl_exceeded",
					message: `Lease TTL ${ttlMs}ms exceeds maximum ${LEASE_MAX_TTL_MS}ms`,
				}),
			);
		}
		const expiresInS = Math.floor(ttlMs / 1_000);
		if (expiresInS <= 0 || expiresInS > LEASE_MAX_TTL_SECONDS) {
			return yield* Effect.fail(
				new LeaseError({
					code: expiresInS <= 0 ? "expired" : "ttl_exceeded",
					message: `Lease expiresInS ${expiresInS} is outside (0, ${LEASE_MAX_TTL_SECONDS}]`,
				}),
			);
		}
		const tokenId = input.tokenId ?? computeTokenId(rawToken);
		const aad: LeaseGrantAad = {
			leaseId: input.leaseId,
			hostId: input.hostId,
			recipientId: input.recipientId,
			profileId: input.profileId,
			placementEpoch: input.placementEpoch,
			generation: input.generation,
			expiresAtMs: input.expiresAtMs,
			expiresInS,
		};
		const recipientKey: CryptoKey | Uint8Array = isP256Jwk(input.recipientPublicKey)
			? yield* Effect.try({
					try: () => p256JwkToPublicKey(input.recipientPublicKey as P256PublicJwk),
					catch: (error) =>
						new LeaseError({
							code: "seal_failed",
							message: error instanceof Error ? error.message : String(error),
						}),
				})
			: input.recipientPublicKey;

		// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): lease plaintext carries access token only and never refresh credentials.
		const plaintext = canonicalBytes({
			accessToken: rawToken,
			tokenId,
			expiresInS,
		});
		const box = yield* hpkeSeal({
			recipientPublicKey: recipientKey,
			info: CRED_LEASE_DOMAIN,
			aad: canonicalBytes(aad),
			plaintext,
			kem: "p256",
			aead: "aes-256-gcm",
		}).pipe(
			Effect.mapError(
				(error) =>
					new LeaseError({
						code: "seal_failed",
						message: `HPKE seal failed for lease ${input.leaseId}: ${error.message}`,
					}),
			),
			Effect.ensuring(
				Effect.sync(() => {
					zeroize(plaintext);
				}),
			),
		);

		return {
			type: "grant" as const,
			domain: CRED_LEASE_DOMAIN,
			leaseId: input.leaseId,
			generation: input.generation,
			enc: base64UrlEncode(box.enc),
			sealed: base64UrlEncode(box.ciphertext),
			aad,
		};
	});
}

export function openGrant(
	expected: OpenGrantExpected,
	recipientKey: CryptoKeyPair | CryptoKey | Uint8Array,
	grant: SealedLeaseGrant,
): Effect.Effect<OpenedLeaseGrant, LeaseError> {
	return Effect.gen(function* () {
		if (
			grant.type !== "grant" ||
			grant.domain !== CRED_LEASE_DOMAIN ||
			grant.leaseId !== expected.leaseId ||
			grant.aad.leaseId !== expected.leaseId ||
			grant.aad.hostId !== expected.hostId ||
			grant.aad.recipientId !== expected.recipientId ||
			grant.aad.profileId !== expected.profileId ||
			grant.aad.generation !== grant.generation
		) {
			return yield* Effect.fail(
				new LeaseError({
					code: "unauthorized",
					message: "Sealed lease grant destination or AAD binding mismatch",
				}),
			);
		}
		if (
			expected.placementEpoch !== undefined &&
			grant.aad.placementEpoch !== expected.placementEpoch
		) {
			return yield* Effect.fail(
				new LeaseError({
					code: "unauthorized",
					message: `Lease placementEpoch ${grant.aad.placementEpoch} does not match expected ${expected.placementEpoch}`,
				}),
			);
		}
		if (
			!Number.isSafeInteger(grant.aad.expiresInS) ||
			grant.aad.expiresInS <= 0 ||
			grant.aad.expiresInS > LEASE_MAX_TTL_SECONDS ||
			!Number.isSafeInteger(grant.aad.expiresAtMs) ||
			grant.aad.expiresAtMs <= 0
		) {
			return yield* Effect.fail(
				new LeaseError({
					code: grant.aad.expiresInS > LEASE_MAX_TTL_SECONDS ? "ttl_exceeded" : "expired",
					message: `Sealed lease expiry (expiresInS ${String(grant.aad.expiresInS)}, expiresAtMs ${String(grant.aad.expiresAtMs)}) is invalid`,
				}),
			);
		}

		const box = yield* Effect.try({
			try: () => ({
				enc: base64UrlDecode(grant.enc),
				ciphertext: base64UrlDecode(grant.sealed),
			}),
			catch: (error) =>
				new LeaseError({
					code: "open_failed",
					message: `Malformed base64url HPKE box: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});

		const decrypted = yield* hpkeOpen({
			recipientKey,
			info: CRED_LEASE_DOMAIN,
			aad: canonicalBytes(grant.aad),
			box,
			kem: "p256",
			aead: "aes-256-gcm",
		}).pipe(
			Effect.mapError(
				(error) =>
					new LeaseError({
						code: "open_failed",
						message: `HPKE open failed for lease ${grant.leaseId}: ${error.message}`,
					}),
			),
		);

		return yield* Effect.try({
			try: () => {
				const parsed: unknown = JSON.parse(TEXT_DECODER.decode(decrypted));
				if (
					!isPlainObject(parsed) ||
					"refreshToken" in parsed ||
					"refresh_token" in parsed ||
					!isSubscriptionToken(parsed.accessToken) ||
					typeof parsed.tokenId !== "string" ||
					parsed.tokenId.length === 0 ||
					parsed.expiresInS !== grant.aad.expiresInS
				) {
					throw new LeaseError({
						code: "open_failed",
						message: "Decrypted lease grant payload failed access-only validation",
					});
				}
				return {
					leaseId: grant.leaseId,
					hostId: grant.aad.hostId,
					recipientId: grant.aad.recipientId,
					profileId: grant.aad.profileId,
					placementEpoch: grant.aad.placementEpoch,
					accessToken: redactToken(parsed.accessToken, "hudson.inference.leased_access_token"),
					tokenId: parsed.tokenId,
					generation: grant.generation,
					expiresAtMs: grant.aad.expiresAtMs,
					expiresInS: grant.aad.expiresInS,
				};
			},
			catch: (error) =>
				error instanceof LeaseError
					? error
					: new LeaseError({
							code: "open_failed",
							message: `Failed to decode decrypted lease grant: ${error instanceof Error ? error.message : String(error)}`,
						}),
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					zeroize(decrypted);
				}),
			),
		);
	});
}

interface LeaseUsageWindow {
	readonly startMs: number;
	readonly endMs: number;
}

export interface CommittedLeaseRecord {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly recipientThumbprint: string;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly generation: number;
	readonly credentialGeneration: number;
	readonly membershipSeq: number;
	readonly threads: readonly ThreadId[];
	readonly grantedAtMs: number;
	readonly expiresAtMs: number;
	readonly revokedAtMs: number | null;
	readonly usageWindows: readonly LeaseUsageWindow[];
}

type RecipientPlacementEvidence =
	| {
			readonly kind: "admitted";
			readonly publicKey: P256PublicJwk;
			readonly revision: string;
			readonly membershipSeq: number;
			readonly placementEpoch: number;
	  }
	| {
			readonly kind: "denied";
			readonly code: "unauthorized" | "revoked";
			readonly message?: string;
	  };

export interface LeaseRevocationNotice {
	readonly type: "revoked";
	readonly scope: "lease" | "profile" | "account";
	readonly profileId?: InferenceProfileId;
	readonly recipientId?: PrincipalId;
	readonly reason: "signout" | "reauth_required" | "principal_revoked" | "account_halt" | "unknown";
	readonly revokedAtMs: number;
	readonly leases?: readonly { readonly leaseId: CredentialLeaseId; readonly generation: number }[];
}

type RevocationEvent =
	| {
			readonly kind: "profile";
			readonly profileId: InferenceProfileId;
			readonly reason: "signout" | "reauth_required" | "unknown";
			readonly atMs: number;
	  }
	| {
			readonly kind: "principal";
			readonly recipientId: PrincipalId;
			readonly membershipSeq: number;
			readonly atMs: number;
	  }
	| {
			readonly kind: "account_halt";
			readonly recipientId?: PrincipalId;
			readonly atMs: number;
	  };

interface CommitGrantParams {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly recipientThumbprint: string;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly generation: number;
	readonly credentialGeneration: number;
	readonly membershipSeq: number;
	readonly threads: readonly ThreadId[];
	readonly grantedAtMs: number;
	readonly expiresAtMs: number;
}

interface CustodianLeaseStore {
	readonly getLease: (
		leaseId: CredentialLeaseId,
	) => Effect.Effect<CommittedLeaseRecord | null, LeaseError>;
	readonly listLeases: () => Effect.Effect<readonly CommittedLeaseRecord[], LeaseError>;
	readonly isPrincipalRevoked: (
		recipientId: PrincipalId,
		membershipSeq: number,
	) => Effect.Effect<boolean, LeaseError>;
	readonly commitGrant: (
		params: CommitGrantParams,
	) => Effect.Effect<CommittedLeaseRecord, LeaseError>;
	readonly fenceRevocation: (
		event: RevocationEvent,
	) => Effect.Effect<readonly LeaseRevocationNotice[], LeaseError>;
}

function mergeUsageWindows(
	existing: readonly LeaseUsageWindow[],
	next: LeaseUsageWindow,
): readonly LeaseUsageWindow[] {
	const merged: LeaseUsageWindow[] = [];
	let startMs = next.startMs;
	let endMs = next.endMs;
	for (const win of existing) {
		if (win.endMs >= startMs && win.startMs <= endMs) {
			startMs = Math.min(startMs, win.startMs);
			endMs = Math.max(endMs, win.endMs);
		} else {
			merged.push(win);
		}
	}
	merged.push({ startMs, endMs });
	merged.sort((a, b) => a.startMs - b.startMs);
	return merged;
}

function trimUsageWindows(
	windows: readonly LeaseUsageWindow[],
	atMs: number,
): readonly LeaseUsageWindow[] {
	const out: LeaseUsageWindow[] = [];
	for (const win of windows) {
		if (win.startMs >= atMs) continue;
		out.push({ startMs: win.startMs, endMs: Math.min(win.endMs, atMs) });
	}
	return out;
}

const CUSTODIAN_LEASE_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS inference_custodian_leases (
		lease_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		recipient_id TEXT NOT NULL,
		recipient_thumbprint TEXT NOT NULL,
		profile_id TEXT NOT NULL,
		placement_epoch INTEGER NOT NULL CHECK (placement_epoch >= 0),
		generation INTEGER NOT NULL CHECK (generation >= 1),
		credential_generation INTEGER NOT NULL CHECK (credential_generation >= 1),
		membership_seq INTEGER NOT NULL CHECK (membership_seq >= 0),
		threads_json TEXT NOT NULL,
		granted_at_ms INTEGER NOT NULL,
		expires_at_ms INTEGER NOT NULL,
		revoked_at_ms INTEGER,
		usage_windows_json TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS inference_custodian_leases_live
		ON inference_custodian_leases(revoked_at_ms, recipient_id, profile_id)`,
	`CREATE TABLE IF NOT EXISTS inference_custodian_principal_fences (
		recipient_id TEXT PRIMARY KEY,
		membership_seq INTEGER NOT NULL CHECK (membership_seq >= 0)
	)`,
];

const CUSTODIAN_LEASE_RETENTION_MS = 30 * 86_400_000;

interface CustodianLeaseRow {
	readonly lease_id: string;
	readonly host_id: string;
	readonly recipient_id: string;
	readonly recipient_thumbprint: string;
	readonly profile_id: string;
	readonly placement_epoch: number;
	readonly generation: number;
	readonly credential_generation: number;
	readonly membership_seq: number;
	readonly threads_json: string;
	readonly granted_at_ms: number;
	readonly expires_at_ms: number;
	readonly revoked_at_ms: number | null;
	readonly usage_windows_json: string;
}

const CUSTODIAN_LEASE_COLUMNS =
	"lease_id, host_id, recipient_id, recipient_thumbprint, profile_id, placement_epoch, generation, credential_generation, membership_seq, threads_json, granted_at_ms, expires_at_ms, revoked_at_ms, usage_windows_json";

const leaseStorageFailure = (error: SqlError): LeaseError =>
	new LeaseError({
		code: "storage_failed",
		message: `Credential lease store failed: ${error.message}`,
	});

const asLeaseError = (error: LeaseError | SqlError): LeaseError =>
	error._tag === "SqlError" ? leaseStorageFailure(error) : error;

function decodeLeaseRow(row: CustodianLeaseRow): CommittedLeaseRecord {
	return {
		leaseId: row.lease_id as CredentialLeaseId,
		hostId: row.host_id as HostId,
		recipientId: row.recipient_id as PrincipalId,
		recipientThumbprint: row.recipient_thumbprint,
		profileId: row.profile_id as InferenceProfileId,
		placementEpoch: row.placement_epoch,
		generation: row.generation,
		credentialGeneration: row.credential_generation,
		membershipSeq: row.membership_seq,
		threads: JSON.parse(row.threads_json) as ThreadId[],
		grantedAtMs: row.granted_at_ms,
		expiresAtMs: row.expires_at_ms,
		revokedAtMs: row.revoked_at_ms,
		usageWindows: JSON.parse(row.usage_windows_json) as LeaseUsageWindow[],
	};
}

function writeLeaseRow(
	tx: SqlTransaction,
	record: CommittedLeaseRecord,
): Effect.Effect<void, SqlError> {
	return tx.run(
		`INSERT INTO inference_custodian_leases(${CUSTODIAN_LEASE_COLUMNS})
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(lease_id) DO UPDATE SET
			host_id = excluded.host_id,
			recipient_id = excluded.recipient_id,
			recipient_thumbprint = excluded.recipient_thumbprint,
			profile_id = excluded.profile_id,
			placement_epoch = excluded.placement_epoch,
			generation = excluded.generation,
			credential_generation = excluded.credential_generation,
			membership_seq = excluded.membership_seq,
			threads_json = excluded.threads_json,
			granted_at_ms = excluded.granted_at_ms,
			expires_at_ms = excluded.expires_at_ms,
			revoked_at_ms = excluded.revoked_at_ms,
			usage_windows_json = excluded.usage_windows_json`,
		record.leaseId,
		record.hostId,
		record.recipientId,
		record.recipientThumbprint,
		record.profileId,
		record.placementEpoch,
		record.generation,
		record.credentialGeneration,
		record.membershipSeq,
		JSON.stringify(record.threads),
		record.grantedAtMs,
		record.expiresAtMs,
		record.revokedAtMs,
		JSON.stringify(record.usageWindows),
	);
}

function readLeaseRow(
	tx: SqlTransaction,
	leaseId: CredentialLeaseId,
): Effect.Effect<CommittedLeaseRecord | null, SqlError> {
	return tx
		.get<CustodianLeaseRow>(
			`SELECT ${CUSTODIAN_LEASE_COLUMNS} FROM inference_custodian_leases WHERE lease_id = ?`,
			leaseId,
		)
		.pipe(Effect.map((row) => (Option.isSome(row) ? decodeLeaseRow(row.value) : null)));
}

function principalFenced(
	tx: SqlTransaction,
	recipientId: PrincipalId,
	membershipSeq: number,
): Effect.Effect<boolean, SqlError> {
	return tx
		.get<{ readonly membership_seq: number }>(
			"SELECT membership_seq FROM inference_custodian_principal_fences WHERE recipient_id = ?",
			recipientId,
		)
		.pipe(Effect.map((row) => Option.isSome(row) && row.value.membership_seq >= membershipSeq));
}

function groupRevocationNotices(
	event: RevocationEvent,
	affected: readonly CommittedLeaseRecord[],
): readonly LeaseRevocationNotice[] {
	const grouped = new Map<
		string,
		{
			readonly recipientId: PrincipalId;
			readonly profileId: InferenceProfileId;
			readonly items: { readonly leaseId: CredentialLeaseId; readonly generation: number }[];
		}
	>();
	for (const item of affected) {
		const key = `${item.profileId}/${item.recipientId}`;
		const entry = grouped.get(key);
		if (entry) {
			entry.items.push({ leaseId: item.leaseId, generation: item.generation });
		} else {
			grouped.set(key, {
				recipientId: item.recipientId,
				profileId: item.profileId,
				items: [{ leaseId: item.leaseId, generation: item.generation }],
			});
		}
	}
	const notices: LeaseRevocationNotice[] = [];
	for (const group of grouped.values()) {
		notices.push({
			type: "revoked",
			scope: event.kind === "account_halt" ? "account" : "lease",
			profileId: group.profileId,
			recipientId: group.recipientId,
			reason:
				event.kind === "profile"
					? event.reason
					: event.kind === "principal"
						? "principal_revoked"
						: "account_halt",
			revokedAtMs: event.atMs,
			leases: group.items,
		});
	}
	return notices;
}

function makeSqlCustodianLeaseStore(
	db: SqlExecutor,
): Effect.Effect<CustodianLeaseStore, LeaseError> {
	return Effect.gen(function* () {
		yield* db
			.transaction((tx) => Effect.forEach(CUSTODIAN_LEASE_DDL, (ddl) => tx.run(ddl)))
			.pipe(Effect.mapError(leaseStorageFailure));
		const read = <A>(run: (tx: SqlTransaction) => Effect.Effect<A, SqlError>) =>
			(db.readTransaction ?? db.transaction)(run).pipe(Effect.mapError(leaseStorageFailure));

		const commitGrant: CustodianLeaseStore["commitGrant"] = (params) =>
			db
				.transaction((tx) =>
					Effect.gen(function* () {
						const existing = yield* readLeaseRow(tx, params.leaseId);
						if (existing) {
							if (
								existing.profileId !== params.profileId ||
								existing.recipientId !== params.recipientId ||
								existing.hostId !== params.hostId ||
								existing.recipientThumbprint !== params.recipientThumbprint
							) {
								return yield* Effect.fail(
									new LeaseError({
										code: "unauthorized",
										message: `Lease ${params.leaseId} is bound to a different recipient or profile`,
									}),
								);
							}
							if (existing.revokedAtMs !== null) {
								return yield* Effect.fail(
									new LeaseError({
										code: "revoked",
										message: `Lease ${params.leaseId} has been revoked`,
									}),
								);
							}
							if (existing.credentialGeneration > params.credentialGeneration) {
								return yield* Effect.fail(
									new LeaseError({
										code: "generation_stale",
										message: `Cannot commit credential generation ${params.credentialGeneration} below leased ${existing.credentialGeneration}`,
									}),
								);
							}
						}
						if (yield* principalFenced(tx, params.recipientId, params.membershipSeq)) {
							return yield* Effect.fail(
								new LeaseError({
									code: "revoked",
									message: `Recipient ${params.recipientId} has been revoked`,
								}),
							);
						}
						// invariant(specs/tla/siwc SiwcLeaseWithoutLeaseSequence): each committed grant takes exactly the next lease generation, so a lessee that installs strictly newer generations accepts every renewal and refuses every replay.
						const expected = (existing?.generation ?? 0) + 1;
						if (params.generation !== expected) {
							return yield* Effect.fail(
								new LeaseError({
									code: "generation_stale",
									message: `Lease ${params.leaseId} advanced to generation ${expected - 1} while generation ${params.generation} was sealed`,
								}),
							);
						}
						const threads = [...new Set([...(existing?.threads ?? []), ...params.threads])];
						const committed: CommittedLeaseRecord = {
							leaseId: params.leaseId,
							hostId: params.hostId,
							recipientId: params.recipientId,
							recipientThumbprint: params.recipientThumbprint,
							profileId: params.profileId,
							placementEpoch: params.placementEpoch,
							generation: params.generation,
							credentialGeneration: params.credentialGeneration,
							membershipSeq: params.membershipSeq,
							threads,
							grantedAtMs: params.grantedAtMs,
							expiresAtMs: params.expiresAtMs,
							revokedAtMs: null,
							usageWindows: mergeUsageWindows(existing?.usageWindows ?? [], {
								startMs: params.grantedAtMs,
								endMs: params.expiresAtMs,
							}),
						};
						yield* writeLeaseRow(tx, committed);
						yield* tx.run(
							"DELETE FROM inference_custodian_leases WHERE expires_at_ms < ? AND lease_id <> ?",
							params.grantedAtMs - CUSTODIAN_LEASE_RETENTION_MS,
							params.leaseId,
						);
						return committed;
					}),
				)
				.pipe(Effect.mapError(asLeaseError));

		const fenceRevocation: CustodianLeaseStore["fenceRevocation"] = (event) =>
			db
				.transaction((tx) =>
					Effect.gen(function* () {
						if (event.kind === "principal") {
							if (yield* principalFenced(tx, event.recipientId, event.membershipSeq)) return [];
							yield* tx.run(
								`INSERT INTO inference_custodian_principal_fences(recipient_id, membership_seq)
								VALUES(?, ?)
								ON CONFLICT(recipient_id) DO UPDATE SET membership_seq = excluded.membership_seq`,
								event.recipientId,
								event.membershipSeq,
							);
						}
						const live = yield* tx.all<CustodianLeaseRow>(
							`SELECT ${CUSTODIAN_LEASE_COLUMNS} FROM inference_custodian_leases WHERE revoked_at_ms IS NULL ORDER BY lease_id`,
						);
						const affected: CommittedLeaseRecord[] = [];
						for (const row of live) {
							const record = decodeLeaseRow(row);
							const matches =
								event.kind === "profile"
									? record.profileId === event.profileId
									: event.kind === "principal"
										? record.recipientId === event.recipientId &&
											record.membershipSeq <= event.membershipSeq
										: event.recipientId === undefined || record.recipientId === event.recipientId;
							if (!matches) continue;
							const updated: CommittedLeaseRecord = {
								...record,
								revokedAtMs: event.atMs,
								usageWindows: trimUsageWindows(record.usageWindows, event.atMs),
							};
							yield* writeLeaseRow(tx, updated);
							if (record.expiresAtMs > event.atMs) affected.push(updated);
						}
						return groupRevocationNotices(event, affected);
					}),
				)
				.pipe(Effect.mapError(leaseStorageFailure));

		return {
			getLease: (leaseId) => read((tx) => readLeaseRow(tx, leaseId)),
			listLeases: () =>
				read((tx) =>
					tx
						.all<CustodianLeaseRow>(
							`SELECT ${CUSTODIAN_LEASE_COLUMNS} FROM inference_custodian_leases ORDER BY granted_at_ms, lease_id`,
						)
						.pipe(Effect.map((rows) => rows.map(decodeLeaseRow))),
				),
			isPrincipalRevoked: (recipientId, membershipSeq) =>
				read((tx) => principalFenced(tx, recipientId, membershipSeq)),
			commitGrant,
			fenceRevocation,
		};
	});
}

interface CustodianIssueRequest {
	readonly leaseId: CredentialLeaseId;
	readonly hostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly threads: readonly ThreadId[];
	readonly minValidityMs?: number;
	readonly requestedTtlMs?: number;
	readonly rejectedTokenId?: string;
}

interface CustodianCredentialSource {
	readonly getAccessToken: (params: {
		readonly profileId: InferenceProfileId;
		readonly minValidityMs: number;
		readonly rejectedTokenId?: string;
	}) => Effect.Effect<
		{
			readonly accessToken: Redacted.Redacted<string>;
			readonly tokenId: string;
			readonly generation: number;
			readonly expiresAtMs: number;
		},
		LeaseError
	>;
}

interface CredentialCustodianOptions {
	readonly db: SqlExecutor;
	readonly verifyRecipientPlacement: (params: {
		readonly hostId: HostId;
		readonly recipientId: PrincipalId;
		readonly profileId: InferenceProfileId;
		readonly threads: readonly ThreadId[];
	}) => Effect.Effect<RecipientPlacementEvidence, LeaseError>;
	readonly credentialSource: CustodianCredentialSource;
	readonly isProfileAllowed?: (profileId: InferenceProfileId) => Effect.Effect<boolean>;
	readonly onRevocationNotice?: (notice: LeaseRevocationNotice) => Effect.Effect<void>;
}

interface CredentialCustodianService {
	readonly issueGrant: (
		request: CustodianIssueRequest,
	) => Effect.Effect<SealedLeaseGrant, LeaseError>;
	readonly revokeProfile: (
		profileId: InferenceProfileId,
		reason: "signout" | "reauth_required" | "unknown",
	) => Effect.Effect<readonly LeaseRevocationNotice[], LeaseError>;
	readonly revokePrincipal: (
		recipientId: PrincipalId,
		membershipSeq: number,
	) => Effect.Effect<readonly LeaseRevocationNotice[], LeaseError>;
	readonly revokeAccountHalt: (
		recipientId?: PrincipalId,
	) => Effect.Effect<readonly LeaseRevocationNotice[], LeaseError>;
	readonly getLease: (
		leaseId: CredentialLeaseId,
	) => Effect.Effect<CommittedLeaseRecord | null, LeaseError>;
	readonly listLeases: () => Effect.Effect<readonly CommittedLeaseRecord[], LeaseError>;
}

export function makeCredentialCustodian(
	options: CredentialCustodianOptions,
): Effect.Effect<CredentialCustodianService, LeaseError> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const leaseStore = yield* makeSqlCustodianLeaseStore(options.db);
		const leaseSemaphores = new Map<string, Semaphore.Semaphore>();

		const semForLease = (leaseId: CredentialLeaseId): Semaphore.Semaphore => {
			let sem = leaseSemaphores.get(leaseId);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				leaseSemaphores.set(leaseId, sem);
			}
			return sem;
		};

		const verifyEligibility = (
			request: CustodianIssueRequest,
			membershipSeq: number,
			thumbprint: string,
		): Effect.Effect<CommittedLeaseRecord | null, LeaseError> =>
			Effect.gen(function* () {
				if (!Number.isSafeInteger(membershipSeq) || membershipSeq < 0) {
					return yield* Effect.fail(
						new LeaseError({
							code: "unauthorized",
							message: "Invalid membership sequence for recipient",
						}),
					);
				}
				if (yield* leaseStore.isPrincipalRevoked(request.recipientId, membershipSeq)) {
					return yield* Effect.fail(
						new LeaseError({
							code: "revoked",
							message: `Recipient ${request.recipientId} has been revoked`,
						}),
					);
				}
				if (options.isProfileAllowed) {
					const allowed = yield* options.isProfileAllowed(request.profileId);
					if (!allowed) {
						return yield* Effect.fail(
							new LeaseError({
								code: "unauthorized",
								message: `Profile ${request.profileId} is not authorized for lease grants`,
							}),
						);
					}
				}
				const existing = yield* leaseStore.getLease(request.leaseId);
				if (existing) {
					if (
						existing.profileId !== request.profileId ||
						existing.recipientId !== request.recipientId ||
						existing.hostId !== request.hostId ||
						existing.recipientThumbprint !== thumbprint
					) {
						return yield* Effect.fail(
							new LeaseError({
								code: "unauthorized",
								message: `Lease ${request.leaseId} recipient or profile binding mismatch`,
							}),
						);
					}
					if (existing.revokedAtMs !== null) {
						return yield* Effect.fail(
							new LeaseError({
								code: "revoked",
								message: `Lease ${request.leaseId} is revoked`,
							}),
						);
					}
				}
				return existing;
			});

		const issueGrant: CredentialCustodianService["issueGrant"] = (request) =>
			semForLease(request.leaseId).withPermit(
				Effect.gen(function* () {
					if (request.threads.length === 0) {
						return yield* Effect.fail(
							new LeaseError({
								code: "unauthorized",
								message: "Lease request must reference at least one placed thread",
							}),
						);
					}
					if (request.requestedTtlMs !== undefined) {
						if (!Number.isSafeInteger(request.requestedTtlMs) || request.requestedTtlMs <= 0) {
							return yield* Effect.fail(
								new LeaseError({
									code: "expired",
									message: "Requested lease TTL must be positive",
								}),
							);
						}
						if (request.requestedTtlMs > LEASE_MAX_TTL_MS) {
							return yield* Effect.fail(
								new LeaseError({
									code: "ttl_exceeded",
									message: `Requested lease TTL ${request.requestedTtlMs}ms exceeds ${LEASE_MAX_TTL_MS}ms`,
								}),
							);
						}
					}

					const preProof = yield* options.verifyRecipientPlacement({
						hostId: request.hostId,
						recipientId: request.recipientId,
						profileId: request.profileId,
						threads: request.threads,
					});
					// @guard:inference-lease-placement
					if (preProof.kind === "denied") {
						return yield* Effect.fail(
							new LeaseError({
								code: preProof.code,
								message: preProof.message ?? "Recipient placement denied",
							}),
						);
					}
					const preThumbprint = jkt(preProof.publicKey);
					const existingLease = yield* verifyEligibility(
						request,
						preProof.membershipSeq,
						preThumbprint,
					);

					const minValidityMs = Math.max(request.minValidityMs ?? RUNNER_MIN_VALIDITY_MS, 1_000);
					const token = yield* options.credentialSource.getAccessToken({
						profileId: request.profileId,
						minValidityMs,
						...(request.rejectedTokenId !== undefined
							? { rejectedTokenId: request.rejectedTokenId }
							: {}),
					});

					// invariant(specs/tla/siwc SiwcLease): a renewal at the leased credential generation extends the lease; only a credential older than the one already leased is stale.
					if (existingLease && existingLease.credentialGeneration > token.generation) {
						return yield* Effect.fail(
							new LeaseError({
								code: "generation_stale",
								message: `Credential generation ${token.generation} is older than leased credential generation ${existingLease.credentialGeneration}`,
							}),
						);
					}
					const leaseGeneration = (existingLease?.generation ?? 0) + 1;

					const sealNowMs = clock.currentTimeMillisUnsafe();
					const boundedExpiryMs =
						request.requestedTtlMs !== undefined
							? Math.min(token.expiresAtMs, sealNowMs + request.requestedTtlMs)
							: token.expiresAtMs;
					if (boundedExpiryMs - sealNowMs > LEASE_MAX_TTL_MS) {
						return yield* Effect.fail(
							new LeaseError({
								code: "ttl_exceeded",
								message: `Grant lifetime ${boundedExpiryMs - sealNowMs}ms exceeds ${LEASE_MAX_TTL_MS}ms`,
							}),
						);
					}

					const sealed = yield* sealGrant({
						leaseId: request.leaseId,
						hostId: request.hostId,
						recipientId: request.recipientId,
						profileId: request.profileId,
						placementEpoch: preProof.placementEpoch,
						recipientPublicKey: preProof.publicKey,
						accessToken: token.accessToken,
						tokenId: token.tokenId,
						generation: leaseGeneration,
						expiresAtMs: boundedExpiryMs,
						nowMs: sealNowMs,
					});

					// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): recheck recipient placement, key thumbprint, revision, membership, and revocation AFTER HPKE crypto before committing lease.
					const postProof = yield* options.verifyRecipientPlacement({
						hostId: request.hostId,
						recipientId: request.recipientId,
						profileId: request.profileId,
						threads: request.threads,
					});
					if (postProof.kind === "denied") {
						return yield* Effect.fail(
							new LeaseError({
								code: postProof.code,
								message: postProof.message ?? "Recipient placement revoked during sealing",
							}),
						);
					}
					const postThumbprint = jkt(postProof.publicKey);
					if (
						postThumbprint !== preThumbprint ||
						postProof.revision !== preProof.revision ||
						postProof.membershipSeq !== preProof.membershipSeq ||
						postProof.placementEpoch !== preProof.placementEpoch
					) {
						return yield* Effect.fail(
							new LeaseError({
								code: "unauthorized",
								message: "Recipient authority changed during HPKE sealing",
							}),
						);
					}
					const latestLease = yield* verifyEligibility(
						request,
						postProof.membershipSeq,
						postThumbprint,
					);
					const commitNowMs = clock.currentTimeMillisUnsafe();
					if (
						(latestLease?.generation ?? 0) !== (existingLease?.generation ?? 0) ||
						(latestLease !== null && latestLease.credentialGeneration > token.generation)
					) {
						return yield* Effect.fail(
							new LeaseError({
								code: "generation_stale",
								message: "Newer generation committed concurrently during HPKE sealing",
							}),
						);
					}
					const effectiveExpiryMs = sealNowMs + sealed.aad.expiresInS * 1_000;
					if (effectiveExpiryMs <= commitNowMs) {
						return yield* Effect.fail(
							new LeaseError({
								code: "expired",
								message: "Lease grant expired before commit",
							}),
						);
					}

					yield* leaseStore.commitGrant({
						leaseId: request.leaseId,
						hostId: request.hostId,
						recipientId: request.recipientId,
						recipientThumbprint: postThumbprint,
						profileId: request.profileId,
						placementEpoch: postProof.placementEpoch,
						generation: sealed.generation,
						credentialGeneration: token.generation,
						membershipSeq: postProof.membershipSeq,
						threads: request.threads,
						grantedAtMs: sealNowMs,
						expiresAtMs: effectiveExpiryMs,
					});

					return sealed;
				}),
			);

		const deliverRevocations = (
			notices: readonly LeaseRevocationNotice[],
		): Effect.Effect<readonly LeaseRevocationNotice[]> =>
			Effect.gen(function* () {
				if (options.onRevocationNotice) {
					for (const notice of notices) {
						yield* options.onRevocationNotice(notice);
					}
				}
				return notices;
			});

		const revokeProfile: CredentialCustodianService["revokeProfile"] = (profileId, reason) =>
			Effect.gen(function* () {
				const atMs = clock.currentTimeMillisUnsafe();
				// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): fence revocation durably in lease store BEFORE delivering notices.
				const notices = yield* leaseStore.fenceRevocation({
					kind: "profile",
					profileId,
					reason,
					atMs,
				});
				return yield* deliverRevocations(notices);
			});

		const revokePrincipal: CredentialCustodianService["revokePrincipal"] = (
			recipientId,
			membershipSeq,
		) =>
			Effect.gen(function* () {
				const atMs = clock.currentTimeMillisUnsafe();
				const notices = yield* leaseStore.fenceRevocation({
					kind: "principal",
					recipientId,
					membershipSeq,
					atMs,
				});
				return yield* deliverRevocations(notices);
			});

		const revokeAccountHalt: CredentialCustodianService["revokeAccountHalt"] = (recipientId) =>
			Effect.gen(function* () {
				const atMs = clock.currentTimeMillisUnsafe();
				const notices = yield* leaseStore.fenceRevocation({
					kind: "account_halt",
					...(recipientId !== undefined ? { recipientId } : {}),
					atMs,
				});
				return yield* deliverRevocations(notices);
			});

		return {
			issueGrant,
			revokeProfile,
			revokePrincipal,
			revokeAccountHalt,
			getLease: (leaseId) => leaseStore.getLease(leaseId),
			listLeases: () => leaseStore.listLeases(),
		};
	});
}

export function computeLeaseRenewalDelayMs(lifetimeMs: number, randomSample: number): number {
	if (!Number.isFinite(lifetimeMs) || !(randomSample >= 0 && randomSample < 1)) {
		throw new RangeError("Invalid lease renewal timing inputs");
	}
	const jitterOffsetMs = Math.round((randomSample * 2 - 1) * LEASE_RENEW_JITTER_MS);
	return Math.max(0, lifetimeMs - LEASE_RENEW_BEFORE_MS + jitterOffsetMs);
}

export function computeLeaseRenewalAtMs(expiresAtMs: number, randomSample: number): number {
	if (!Number.isFinite(expiresAtMs) || !(randomSample >= 0 && randomSample < 1)) {
		throw new RangeError("Invalid lease renewal timestamp inputs");
	}
	return (
		expiresAtMs - LEASE_RENEW_BEFORE_MS + Math.round((randomSample * 2 - 1) * LEASE_RENEW_JITTER_MS)
	);
}

type LesseeAdmissionState = "unchecked" | "ok" | "denied" | "revoked";
type LesseeAvailability = "available" | "authority_unreachable" | "revoked";

type LesseeRenewalReason =
	| { readonly reason: "start" | "expiring" }
	| { readonly reason: "unauthorized"; readonly rejectedTokenId: string };

const LESSEE_LEASE_DDL = `CREATE TABLE IF NOT EXISTS inference_lessee_leases (
	lease_id TEXT PRIMARY KEY,
	custodian_host_id TEXT NOT NULL,
	profile_id TEXT NOT NULL,
	generation INTEGER NOT NULL CHECK (generation >= 0),
	revoked_at_ms INTEGER,
	updated_at_ms INTEGER NOT NULL
)`;

interface LesseeLeaseRow {
	readonly custodian_host_id: string;
	readonly profile_id: string;
	readonly generation: number;
	readonly revoked_at_ms: number | null;
}

interface CredentialLesseeOptions {
	readonly db: SqlExecutor;
	readonly leaseId: CredentialLeaseId;
	readonly custodianHostId: HostId;
	readonly recipientId: PrincipalId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch?: number;
	readonly recipientKey: CryptoKeyPair | CryptoKey | Uint8Array;
	readonly admit?: (accessToken: Redacted.Redacted<string>) => Effect.Effect<boolean>;
	readonly requestRenewal?: (
		request: LesseeRenewalReason,
	) => Effect.Effect<SealedLeaseGrant | null, LeaseError>;
	readonly onRevokeFence?: (notice: LeaseRevocationNotice) => Effect.Effect<void>;
	readonly onAvailabilityChange?: (state: LesseeAvailability) => Effect.Effect<void>;
	readonly onGrantInstalled?: (info: {
		readonly generation: number;
		readonly nextRenewalDelayMs?: number;
	}) => Effect.Effect<void>;
	readonly jitterSeed?: number;
	readonly enableBackgroundTasks?: boolean;
	readonly watchdogIntervalMs?: number;
}

export interface CredentialLesseeService extends RunnerCredentials {
	readonly installGrant: (
		originHostId: HostId,
		grant: SealedLeaseGrant,
	) => Effect.Effect<LesseeAdmissionState, LeaseError>;
	readonly revoke: (
		originHostId: HostId,
		notice: LeaseRevocationNotice,
	) => Effect.Effect<boolean, LeaseError>;
	readonly state: () => Effect.Effect<{
		readonly admission: LesseeAdmissionState;
		readonly availability: LesseeAvailability;
		readonly generation: number;
		readonly tokenId: string | null;
		readonly remainingMonotonicMs: number;
	}>;
}

interface InstalledLeaseToken {
	readonly accessToken: Redacted.Redacted<string>;
	readonly tokenId: string;
	readonly generation: number;
	readonly installedAtMonotonicNs: bigint;
	readonly expiresAtMonotonicNs: bigint;
}

export function makeCredentialLessee(
	options: CredentialLesseeOptions,
): Effect.Effect<CredentialLesseeService, LeaseError, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const random = createDeterministicRandom(options.jitterSeed ?? 1);
		const watchdogIntervalMs = options.watchdogIntervalMs ?? LEASE_WATCHDOG_MS;
		const installSem = Semaphore.makeUnsafe(1);

		const recovered = yield* options.db
			.transaction((tx) =>
				tx
					.run(LESSEE_LEASE_DDL)
					.pipe(
						Effect.andThen(
							tx.get<LesseeLeaseRow>(
								"SELECT custodian_host_id, profile_id, generation, revoked_at_ms FROM inference_lessee_leases WHERE lease_id = ?",
								options.leaseId,
							),
						),
					),
			)
			.pipe(Effect.mapError(leaseStorageFailure));
		if (
			Option.isSome(recovered) &&
			(recovered.value.custodian_host_id !== options.custodianHostId ||
				recovered.value.profile_id !== options.profileId)
		) {
			return yield* Effect.fail(
				new LeaseError({
					code: "unauthorized",
					message: `Lease ${options.leaseId} is already bound to another custodian or profile on this host`,
				}),
			);
		}
		const recoveredGeneration = Option.isSome(recovered) ? recovered.value.generation : 0;
		const recoveredRevoked = Option.isSome(recovered) && recovered.value.revoked_at_ms !== null;

		const persistInstalled = (nextGeneration: number): Effect.Effect<void, LeaseError> =>
			options.db
				.transaction((tx) =>
					Effect.gen(function* () {
						const row = yield* tx.get<LesseeLeaseRow>(
							"SELECT custodian_host_id, profile_id, generation, revoked_at_ms FROM inference_lessee_leases WHERE lease_id = ?",
							options.leaseId,
						);
						if (Option.isSome(row) && row.value.revoked_at_ms !== null) {
							return yield* Effect.fail(
								new LeaseError({ code: "revoked", message: "Lessee lease has been revoked" }),
							);
						}
						if (Option.isSome(row) && row.value.generation >= nextGeneration) {
							return yield* Effect.fail(
								new LeaseError({
									code: "generation_stale",
									message: `Incoming lease generation ${nextGeneration} is not strictly greater than ${row.value.generation}`,
								}),
							);
						}
						yield* tx.run(
							`INSERT INTO inference_lessee_leases(lease_id, custodian_host_id, profile_id, generation, revoked_at_ms, updated_at_ms)
							VALUES(?, ?, ?, ?, NULL, ?)
							ON CONFLICT(lease_id) DO UPDATE SET generation = excluded.generation, updated_at_ms = excluded.updated_at_ms`,
							options.leaseId,
							options.custodianHostId,
							options.profileId,
							nextGeneration,
							clock.currentTimeMillisUnsafe(),
						);
					}),
				)
				.pipe(Effect.mapError(asLeaseError));

		const persistRevoked = (floor: number, atMs: number): Effect.Effect<void, LeaseError> =>
			options.db
				.transaction((tx) =>
					tx.run(
						`INSERT INTO inference_lessee_leases(lease_id, custodian_host_id, profile_id, generation, revoked_at_ms, updated_at_ms)
						VALUES(?, ?, ?, ?, ?, ?)
						ON CONFLICT(lease_id) DO UPDATE SET
							generation = MAX(generation, excluded.generation),
							revoked_at_ms = COALESCE(revoked_at_ms, excluded.revoked_at_ms),
							updated_at_ms = excluded.updated_at_ms`,
						options.leaseId,
						options.custodianHostId,
						options.profileId,
						floor,
						atMs,
						clock.currentTimeMillisUnsafe(),
					),
				)
				.pipe(Effect.mapError(leaseStorageFailure));

		let admissionState: LesseeAdmissionState = recoveredRevoked ? "revoked" : "unchecked";
		let availability: LesseeAvailability = recoveredRevoked ? "revoked" : "available";
		let current: InstalledLeaseToken | undefined;
		let generation = recoveredGeneration;
		let revokedFloorGeneration = recoveredRevoked ? recoveredGeneration : 0;
		let challengedTokenId: string | undefined;
		let renewalStartedMonotonicNs: bigint | undefined;
		let renewalBackoffAttempt = 0;
		let scheduledRenewalFiber: Fiber.Fiber<void, never> | undefined;
		const lesseeScope = yield* Effect.scope;
		const RENEWAL_RETRY_BASE_MS = 1_000;
		const RENEWAL_RETRY_MAX_MS = 30_000;

		const setAvailability = (next: LesseeAvailability): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (availability === next) return;
				availability = next;
				if (options.onAvailabilityChange) {
					yield* options.onAvailabilityChange(next);
				}
			});

		const remainingMonotonicMs = (): number => {
			if (!current) return 0;
			const nowNs = clock.monotonicTimeNanosUnsafe();
			if (nowNs >= current.expiresAtMonotonicNs) return 0;
			return Math.floor(monotonicDeltaMs(nowNs, current.expiresAtMonotonicNs));
		};

		const cancelScheduledRenewal = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const existing = scheduledRenewalFiber;
				scheduledRenewalFiber = undefined;
				if (existing && existing !== Fiber.getCurrent()) {
					yield* Fiber.interrupt(existing);
				}
			});

		const triggerRenewal = (request: LesseeRenewalReason): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				if (admissionState === "revoked" || !options.requestRenewal) return false;
				renewalStartedMonotonicNs ??= clock.monotonicTimeNanosUnsafe();
				const outcome = yield* Effect.result(options.requestRenewal(request));
				if (outcome._tag === "Failure") {
					if (outcome.failure.code === "revoked") {
						yield* applyRevocation({
							type: "revoked",
							scope: "lease",
							profileId: options.profileId,
							recipientId: options.recipientId,
							reason: "principal_revoked",
							revokedAtMs: clock.currentTimeMillisUnsafe(),
							leases: [{ leaseId: options.leaseId, generation }],
						}).pipe(Effect.ignore);
					}
					return false;
				}
				const sealed = outcome.success;
				if (!sealed) return false;
				const installOutcome = yield* Effect.result(installGrant(options.custodianHostId, sealed));
				if (installOutcome._tag === "Success" && installOutcome.success === "ok") {
					renewalStartedMonotonicNs = undefined;
					yield* setAvailability("available");
					return true;
				}
				return false;
			});

		const scheduleRenewalRetry = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (
					admissionState === "revoked" ||
					options.enableBackgroundTasks === false ||
					!options.requestRenewal
				) {
					return;
				}
				if (scheduledRenewalFiber !== undefined) return;
				const attempt = renewalBackoffAttempt;
				renewalBackoffAttempt += 1;
				const delayMs = Math.min(
					RENEWAL_RETRY_MAX_MS,
					RENEWAL_RETRY_BASE_MS * 2 ** Math.min(attempt, 5),
				);
				let selfFiber: Fiber.Fiber<void, never> | undefined;
				const nextFiber = yield* Effect.forkIn(
					clock.sleep(Duration.millis(delayMs)).pipe(
						Effect.flatMap(() =>
							Effect.gen(function* () {
								if (selfFiber !== undefined && scheduledRenewalFiber !== selfFiber) {
									return;
								}
								scheduledRenewalFiber = undefined;
								const ok = yield* triggerRenewal({ reason: "expiring" });
								if (!ok && admissionState !== "revoked") {
									if (remainingMonotonicMs() <= 0) {
										current = undefined;
										yield* setAvailability("authority_unreachable");
									}
									yield* scheduleRenewalRetry();
								}
							}),
						),
						Effect.asVoid,
					),
					lesseeScope,
				);
				selfFiber = nextFiber;
				scheduledRenewalFiber = nextFiber;
			});

		const scheduleNextRenewal = (lifetimeMs: number): Effect.Effect<number | undefined> =>
			Effect.gen(function* () {
				yield* cancelScheduledRenewal();
				if (
					admissionState === "revoked" ||
					options.enableBackgroundTasks === false ||
					!options.requestRenewal
				) {
					return undefined;
				}
				let selfFiber: Fiber.Fiber<void, never> | undefined;
				// invariant(specs/tla/siwc SiwcLeaseWithoutIssuedExpiry): a grant shortened by its issued expiry still waits before renewing, so a lessee whose clock runs ahead of its custodian never renews in a tight loop.
				const delayMs = Math.max(
					computeLeaseRenewalDelayMs(lifetimeMs, random()),
					Math.min(
						RENEWAL_RETRY_MAX_MS,
						Math.max(RENEWAL_RETRY_BASE_MS, Math.floor(lifetimeMs / 2)),
					),
				);
				const nextFiber = yield* Effect.forkIn(
					clock.sleep(Duration.millis(delayMs)).pipe(
						Effect.flatMap(() =>
							Effect.gen(function* () {
								if (selfFiber !== undefined && scheduledRenewalFiber !== selfFiber) {
									return;
								}
								scheduledRenewalFiber = undefined;
								const ok = yield* triggerRenewal({ reason: "expiring" });
								if (!ok && admissionState !== "revoked") {
									if (remainingMonotonicMs() <= 0) {
										current = undefined;
										yield* setAvailability("authority_unreachable");
									}
									// invariant(01-inference-and-credentials §2.7.3): a transient renewal failure backs off from 1s to 30s until a fresh grant arrives or the lessee is revoked/closed.
									yield* scheduleRenewalRetry();
								}
							}),
						),
						Effect.asVoid,
					),
					lesseeScope,
				);
				selfFiber = nextFiber;
				scheduledRenewalFiber = nextFiber;
				return delayMs;
			});

		const applyRevocation = (notice: LeaseRevocationNotice): Effect.Effect<void, LeaseError> =>
			Effect.gen(function* () {
				// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): persist/fence revocation durably BEFORE wiping state and delivering revocation notifications.
				const fenced = yield* Effect.result(
					persistRevoked(Math.max(revokedFloorGeneration, generation), notice.revokedAtMs),
				);
				if (options.onRevokeFence) {
					yield* options.onRevokeFence(notice);
				}
				revokedFloorGeneration = Math.max(revokedFloorGeneration, generation);
				admissionState = "revoked";
				current = undefined;
				renewalStartedMonotonicNs = undefined;
				yield* cancelScheduledRenewal();
				yield* setAvailability("revoked");
				if (fenced._tag === "Failure") return yield* Effect.fail(fenced.failure);
			});

		const installGrant: CredentialLesseeService["installGrant"] = (originHostId, grant) =>
			installSem.withPermit(
				Effect.gen(function* () {
					if (originHostId !== options.custodianHostId) {
						return yield* Effect.fail(
							new LeaseError({
								code: "unauthorized",
								message: `Unexpected lease grant origin ${originHostId}`,
							}),
						);
					}
					if (admissionState === "revoked") {
						return yield* Effect.fail(
							new LeaseError({
								code: "revoked",
								message: "Lessee lease has been revoked",
							}),
						);
					}

					const opened = yield* openGrant(
						{
							leaseId: options.leaseId,
							hostId: options.custodianHostId,
							recipientId: options.recipientId,
							profileId: options.profileId,
							...(options.placementEpoch !== undefined
								? { placementEpoch: options.placementEpoch }
								: {}),
						},
						options.recipientKey,
						grant,
					);

					// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): lessee installs strictly newer generations only.
					if (opened.generation <= generation || opened.generation <= revokedFloorGeneration) {
						return yield* Effect.fail(
							new LeaseError({
								code: "generation_stale",
								message: `Incoming lease generation ${opened.generation} is not strictly greater than ${Math.max(generation, revokedFloorGeneration)}`,
							}),
						);
					}

					const issuedLifetimeMs = opened.expiresInS * 1_000;
					if (issuedLifetimeMs <= 0 || issuedLifetimeMs > LEASE_MAX_TTL_MS) {
						return yield* Effect.fail(
							new LeaseError({
								code: issuedLifetimeMs > LEASE_MAX_TTL_MS ? "ttl_exceeded" : "expired",
								message: `Lease lifetime ${issuedLifetimeMs}ms violates monotonic <= ${LEASE_MAX_TTL_MS}ms cap`,
							}),
						);
					}
					// invariant(specs/tla/siwc SiwcLeaseWithoutIssuedExpiry): a grant lives until the absolute expiry the custodian bound into its AAD, never a fresh lifetime from receipt, so a late or replayed grant cannot outlive its issue.
					const remainingLifetimeMs = () =>
						Math.min(issuedLifetimeMs, opened.expiresAtMs - clock.currentTimeMillisUnsafe());
					const refuseExpired = () =>
						new LeaseError({
							code: "expired",
							message: `Lease grant generation ${opened.generation} expired at ${opened.expiresAtMs} before it could install`,
						});
					if (remainingLifetimeMs() <= 0) return yield* Effect.fail(refuseExpired());

					if (admissionState === "unchecked" && options.admit) {
						const admitted = yield* options.admit(opened.accessToken);
						if (!admitted) {
							admissionState = "denied";
							return yield* Effect.fail(
								new LeaseError({
									code: "admission_denied",
									message: `Local admission denied leased token for profile ${options.profileId}`,
								}),
							);
						}
					}

					if (remainingLifetimeMs() <= 0) return yield* Effect.fail(refuseExpired());
					// invariant(specs/tla/siwc SiwcLeaseWithoutDurableLessee): the installed generation is durable before the token serves, so a grant replayed after a restart can never install again.
					yield* persistInstalled(opened.generation);
					const lifetimeMs = Math.max(0, Math.floor(remainingLifetimeMs()));
					const nowNs = clock.monotonicTimeNanosUnsafe();
					const lifetimeNs = BigInt(lifetimeMs) * NANOS_PER_MS;
					current = {
						accessToken: opened.accessToken,
						tokenId: opened.tokenId,
						generation: opened.generation,
						installedAtMonotonicNs: nowNs,
						expiresAtMonotonicNs: nowNs + lifetimeNs,
					};
					generation = opened.generation;
					admissionState = "ok";
					challengedTokenId = undefined;
					renewalStartedMonotonicNs = undefined;
					renewalBackoffAttempt = 0;
					yield* setAvailability("available");
					const nextRenewalDelayMs = yield* scheduleNextRenewal(lifetimeMs);
					if (options.onGrantInstalled) {
						yield* options.onGrantInstalled({
							generation,
							...(nextRenewalDelayMs !== undefined ? { nextRenewalDelayMs } : {}),
						});
					}
					return admissionState;
				}),
			);

		const revoke: CredentialLesseeService["revoke"] = (originHostId, notice) =>
			installSem.withPermit(
				Effect.gen(function* () {
					if (originHostId !== options.custodianHostId) return false;
					if (notice.scope === "account") {
						if (notice.recipientId !== undefined && notice.recipientId !== options.recipientId) {
							return false;
						}
						yield* applyRevocation(notice);
						return true;
					}
					if (notice.profileId !== options.profileId) return false;
					if (notice.scope === "lease" && notice.leases) {
						const matches = notice.leases.some(
							(entry) => entry.leaseId === options.leaseId && entry.generation >= generation,
						);
						if (!matches) return false;
					}
					yield* applyRevocation(notice);
					return true;
				}),
			);

		const token: RunnerCredentials["token"] = (request) =>
			Effect.gen(function* () {
				if (request.binding.profileId !== options.profileId) {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: `Lessee is bound to ${options.profileId}, not ${request.binding.profileId}`,
						}),
					);
				}
				if (admissionState === "revoked") {
					return yield* Effect.fail(
						new CredentialError({
							code: "revoked",
							message: "Credential lease has been revoked",
						}),
					);
				}
				if (admissionState === "denied") {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Credential lease failed local admission",
						}),
					);
				}

				const neededMs = Math.max(
					request.minValidityMs ?? RUNNER_MIN_VALIDITY_MS,
					RUNNER_MIN_VALIDITY_MS,
				);

				if (
					request.rejectedTokenId !== undefined &&
					current !== undefined &&
					request.rejectedTokenId === current.tokenId
				) {
					// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): permit exactly one immediate rejected-token renewal challenge per tokenId.
					if (challengedTokenId === request.rejectedTokenId) {
						return yield* Effect.fail(
							new CredentialError({
								code: "revoked",
								detail: "token_rejected",
								message: `Token ${request.rejectedTokenId} was already challenged once`,
							}),
						);
					}
					challengedTokenId = request.rejectedTokenId;
					const previousTokenId = current.tokenId;
					const renewed = yield* triggerRenewal({
						reason: "unauthorized",
						rejectedTokenId: request.rejectedTokenId,
					});
					if (!renewed || !current || current.tokenId === previousTokenId) {
						return yield* Effect.fail(
							new CredentialError({
								code: "revoked",
								detail: "token_rejected",
								message: "Rejected leased token could not be replaced on challenge",
							}),
						);
					}
				}

				if (!current || remainingMonotonicMs() < neededMs) {
					if (options.requestRenewal) {
						yield* triggerRenewal({ reason: current ? "expiring" : "start" });
					}
				}

				const remaining = remainingMonotonicMs();
				if (!current || remaining < RUNNER_MIN_VALIDITY_MS) {
					if (remaining <= 0) current = undefined;
					return yield* Effect.fail(
						new CredentialError({
							code: "expired",
							message: "Leased access token is unavailable or below 60s minimum validity",
						}),
					);
				}

				const wallNowMs = clock.currentTimeMillisUnsafe();
				const expiresAtMs = wallNowMs + remaining;
				return {
					accessToken: current.accessToken,
					tokenId: current.tokenId,
					expiresAtMs,
					generation: current.generation,
					shortGrant: remaining < DESIRED_TOKEN_VALIDITY_MS,
					profileId: options.profileId,
				};
			});

		if (
			options.enableBackgroundTasks !== false &&
			Number.isFinite(watchdogIntervalMs) &&
			watchdogIntervalMs > 0
		) {
			// invariant(02-agent-runner-inference-and-harnesses §Host-kept sandbox / container): 30s scoped watchdog fiber detects authority outage without leaking past scope close.
			yield* Effect.forkScoped(
				Effect.forever(
					clock.sleep(Duration.millis(watchdogIntervalMs)).pipe(
						Effect.flatMap(() =>
							Effect.gen(function* () {
								if (admissionState === "revoked") return;
								const remaining = remainingMonotonicMs();
								if (remaining <= 0) {
									current = undefined;
								}
								if (renewalStartedMonotonicNs !== undefined) {
									const elapsedMs = monotonicDeltaMs(
										renewalStartedMonotonicNs,
										clock.monotonicTimeNanosUnsafe(),
									);
									if (elapsedMs >= watchdogIntervalMs && remaining < RUNNER_MIN_VALIDITY_MS) {
										yield* setAvailability("authority_unreachable");
									}
									if (scheduledRenewalFiber === undefined && options.requestRenewal) {
										yield* scheduleRenewalRetry();
									}
								} else if (remaining < RUNNER_MIN_VALIDITY_MS && current !== undefined) {
									const ok = yield* triggerRenewal({ reason: "expiring" });
									if (!ok) {
										yield* scheduleRenewalRetry();
									}
								}
							}),
						),
					),
				),
			);
		}

		const state: CredentialLesseeService["state"] = () =>
			Effect.sync(() => ({
				admission: admissionState,
				availability,
				generation,
				tokenId: current?.tokenId ?? null,
				remainingMonotonicMs: remainingMonotonicMs(),
			}));

		return {
			installGrant,
			revoke,
			token,
			state,
		};
	});
}

export interface BrokerProfileSnapshot {
	readonly profileId: InferenceProfileId;
	readonly sessionRef: SessionId | null;
	readonly role: "none" | "authority" | "lessee";
	readonly connection: "connected" | "disconnected" | "reauth_required";
	readonly planUsage: "enabled" | "disabled";
	readonly admission:
		| "ok"
		| "unchecked"
		| "region_blocked"
		| "not_eligible"
		| "app_not_enabled"
		| "failed";
	readonly limitState: "ok" | "limited" | "unavailable";
	readonly detail?: string | null;
}

interface BrokerAuthorizationPort {
	readonly verifyCallerBinding: (
		binding: RunnerBinding,
		purpose?: TokenRequest["purpose"],
	) => Effect.Effect<boolean, CredentialError>;
	readonly lookupProfile: (
		profileId: InferenceProfileId,
	) => Effect.Effect<BrokerProfileSnapshot | null, CredentialError>;
	readonly onTokenRejected?: (
		profileId: InferenceProfileId,
		tokenId: string,
	) => Effect.Effect<void>;
}

interface CredentialBrokerOptions {
	readonly sessionStore: ProtectedSessionStoreService;
	readonly refresher: RefreshCoordinatorService;
	readonly authorization: BrokerAuthorizationPort;
	readonly custody?: CustodyControllerService;
	readonly lesseeForProfile?: (
		profileId: InferenceProfileId,
	) => Effect.Effect<RunnerCredentials | null>;
}

interface CredentialBrokerService extends RunnerCredentials {
	readonly forRunner: (binding: RunnerBinding) => RunnerCredentials;
}

export function makeCredentialBroker(
	options: CredentialBrokerOptions,
): Effect.Effect<CredentialBrokerService> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const challengedBySession = new Map<string, string>();

		const verifyAuthorized = (
			binding: RunnerBinding,
			purpose?: TokenRequest["purpose"],
		): Effect.Effect<BrokerProfileSnapshot, CredentialError> =>
			Effect.gen(function* () {
				if (options.custody) {
					yield* options.custody.assertActive();
				}
				if (
					!binding.hostId ||
					!binding.threadId ||
					!binding.profileId ||
					!binding.role ||
					!Number.isSafeInteger(binding.placementEpoch) ||
					binding.placementEpoch < 0
				) {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Incomplete or invalid runner binding",
						}),
					);
				}
				const bound = yield* options.authorization.verifyCallerBinding(binding, purpose);
				if (!bound) {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: `Caller binding rejected for thread ${binding.threadId} and profile ${binding.profileId}`,
						}),
					);
				}
				const profile = yield* options.authorization.lookupProfile(binding.profileId);
				if (!profile || profile.role === "none") {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `No active credential profile on host for ${binding.profileId}`,
						}),
					);
				}
				if (
					profile.connection !== "connected" ||
					profile.admission !== "ok" ||
					profile.detail === "token_rejected"
				) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Profile ${binding.profileId} is not ready (connection=${profile.connection}, admission=${profile.admission})`,
						}),
					);
				}
				if (profile.planUsage !== "enabled") {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: `Plan usage is disabled for profile ${binding.profileId}`,
						}),
					);
				}
				if (profile.limitState === "limited") {
					return yield* Effect.fail(
						new CredentialError({
							code: "rate_limited",
							message: `Profile ${binding.profileId} is currently plan-limited`,
						}),
					);
				}
				return profile;
			});

		const reverifyBeforeReturn = (
			request: TokenRequest,
			initial: BrokerProfileSnapshot,
			grant: TokenGrant,
		): Effect.Effect<TokenGrant, CredentialError> =>
			Effect.gen(function* () {
				// invariant(02-agent-runner-inference-and-harnesses §Store and serve): re-verify caller binding, profile, placement, role, admission, and limits AFTER async grant work and BEFORE returning token.
				const latest = yield* verifyAuthorized(request.binding, request.purpose);
				if (
					grant.profileId !== initial.profileId ||
					!isSubscriptionToken(Redacted.value(grant.accessToken)) ||
					latest.role !== initial.role ||
					latest.sessionRef !== initial.sessionRef
				) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: "Profile role or session changed during token grant",
						}),
					);
				}
				return grant;
			});

		const buildGrant = (
			accessToken: string,
			tokenId: string | null,
			expiresAtMs: number,
			generation: number,
			profileId: InferenceProfileId,
		): Effect.Effect<TokenGrant, CredentialError> =>
			Effect.gen(function* () {
				const nowMs = clock.currentTimeMillisUnsafe();
				const remainingMs = expiresAtMs - nowMs;
				if (remainingMs < RUNNER_MIN_VALIDITY_MS) {
					return yield* Effect.fail(
						new CredentialError({
							code: "expired",
							message: `Access token remaining validity ${remainingMs}ms is below minimum ${RUNNER_MIN_VALIDITY_MS}ms`,
						}),
					);
				}
				return {
					accessToken: redactToken(accessToken, "hudson.inference.access_token"),
					tokenId: tokenId ?? computeTokenId(accessToken),
					expiresAtMs,
					generation,
					shortGrant: remainingMs < DESIRED_TOKEN_VALIDITY_MS,
					profileId,
				};
			});

		const token: CredentialBrokerService["token"] = (request) =>
			Effect.gen(function* () {
				const initialProfile = yield* verifyAuthorized(request.binding, request.purpose);
				const neededMs = Math.max(
					request.minValidityMs ?? DESIRED_TOKEN_VALIDITY_MS,
					RUNNER_MIN_VALIDITY_MS,
				);

				if (initialProfile.role === "lessee") {
					const lessee = options.lesseeForProfile
						? yield* options.lesseeForProfile(initialProfile.profileId)
						: null;
					if (!lessee) {
						return yield* Effect.fail(
							new CredentialError({
								code: "unauthenticated",
								message: `No lessee registered for profile ${initialProfile.profileId}`,
							}),
						);
					}
					const leasedGrant = yield* lessee.token(request);
					return yield* reverifyBeforeReturn(request, initialProfile, leasedGrant);
				}

				const sessionRef = initialProfile.sessionRef;
				if (!sessionRef) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Authority profile ${initialProfile.profileId} has no sessionRef`,
						}),
					);
				}

				const current = yield* options.sessionStore
					.read(sessionRef)
					.pipe(
						Effect.mapError(
							(err) => new CredentialError({ code: "storage_failed", message: err.message }),
						),
					);
				if (!current || current.profileId !== initialProfile.profileId) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Protected session ${sessionRef} not found for profile ${initialProfile.profileId}`,
						}),
					);
				}
				if (current.state === "plan_disabled" || !hasSubscriptionProvenance(current)) {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Session plan usage scope is disabled",
						}),
					);
				}
				if (current.state !== "ok") {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Session ${sessionRef} requires re-authentication`,
						}),
					);
				}

				const nowMs = clock.currentTimeMillisUnsafe();
				const remainingMs = current.expiresAtMs - nowMs;
				const currentTokenId =
					current.tokenId ?? (current.accessToken ? computeTokenId(current.accessToken) : null);
				const rejectedCurrent =
					request.rejectedTokenId !== undefined &&
					currentTokenId !== null &&
					request.rejectedTokenId === currentTokenId;

				if (rejectedCurrent && challengedBySession.get(sessionRef) === request.rejectedTokenId) {
					if (options.authorization.onTokenRejected) {
						yield* options.authorization.onTokenRejected(
							initialProfile.profileId,
							request.rejectedTokenId as string,
						);
					}
					return yield* Effect.fail(
						new CredentialError({
							code: "revoked",
							detail: "token_rejected",
							message: `Rejected token ${request.rejectedTokenId} was already challenged`,
						}),
					);
				}

				if (
					!current.pendingRotation &&
					!rejectedCurrent &&
					current.accessToken !== null &&
					remainingMs >= neededMs
				) {
					const grant = yield* buildGrant(
						current.accessToken,
						currentTokenId,
						current.expiresAtMs,
						current.generation,
						current.profileId,
					);
					return yield* reverifyBeforeReturn(request, initialProfile, grant);
				}

				if (
					!current.pendingRotation &&
					current.earliestRefreshAtMs !== null &&
					current.earliestRefreshAtMs > nowMs
				) {
					if (
						!rejectedCurrent &&
						current.accessToken !== null &&
						remainingMs >= RUNNER_MIN_VALIDITY_MS
					) {
						const grant = yield* buildGrant(
							current.accessToken,
							currentTokenId,
							current.expiresAtMs,
							current.generation,
							current.profileId,
						);
						return yield* reverifyBeforeReturn(request, initialProfile, grant);
					}
					return yield* Effect.fail(
						new CredentialError({
							code: "rate_limited",
							retryAtMs: current.earliestRefreshAtMs,
							detail: "refresh_not_ready",
							message: `Refresh floor prevents rotation until ${current.earliestRefreshAtMs}`,
						}),
					);
				}

				const refreshedOutcome = yield* Effect.result(
					options.refresher.refresh(sessionRef, { expectedGeneration: current.generation }),
				);
				if (refreshedOutcome._tag === "Failure") {
					const err = refreshedOutcome.failure;
					if (
						(err.code === "transient" || err.code === "rate_limited") &&
						!rejectedCurrent &&
						current.accessToken !== null &&
						remainingMs >= RUNNER_MIN_VALIDITY_MS
					) {
						const fallbackGrant = yield* buildGrant(
							current.accessToken,
							currentTokenId,
							current.expiresAtMs,
							current.generation,
							current.profileId,
						);
						return yield* reverifyBeforeReturn(request, initialProfile, fallbackGrant);
					}
					return yield* Effect.fail(err);
				}

				const updated = refreshedOutcome.success;
				if (updated.state === "plan_disabled") {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Refreshed session lost plan usage scope",
						}),
					);
				}
				if (
					updated.state !== "ok" ||
					updated.profileId !== initialProfile.profileId ||
					!hasSubscriptionProvenance(updated) ||
					!isSubscriptionToken(updated.accessToken)
				) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: "Refreshed session has no usable access token",
						}),
					);
				}
				const grant = yield* buildGrant(
					updated.accessToken,
					updated.tokenId,
					updated.expiresAtMs,
					updated.generation,
					updated.profileId,
				);
				if (rejectedCurrent) {
					challengedBySession.set(sessionRef, grant.tokenId);
				}
				return yield* reverifyBeforeReturn(request, initialProfile, grant);
			});

		const forRunner: CredentialBrokerService["forRunner"] = (boundRunner) => ({
			token: (request) => {
				if (
					request.binding.threadId !== boundRunner.threadId ||
					request.binding.hostId !== boundRunner.hostId ||
					request.binding.profileId !== boundRunner.profileId ||
					request.binding.placementEpoch !== boundRunner.placementEpoch
				) {
					return Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Token request binding does not match authenticated runner binding",
						}),
					);
				}
				return token(request);
			},
		});

		return {
			token,
			forRunner,
		};
	});
}
