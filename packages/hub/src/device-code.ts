import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base32Encode,
	base64UrlEncode,
	constantTimeEqual,
	type P256PublicJwk,
	randomBytes,
} from "@hudson/protocol/crypto";
import {
	hostIdFromSigningKey,
	jwkThumbprint,
	membershipEntryHash,
	type SignedMembershipEntry,
	verifyMembershipChain,
} from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

const DEVICE_CODE_LIFETIME_SECONDS = 600;
const DEVICE_CODE_MAX_MISSES = 5;
const TEXT_ENCODER = new TextEncoder();

interface DeviceCodeCreated {
	readonly attemptId: string;
	readonly userCode: string;
	readonly nonce: string;
	readonly expiresAt: number;
}

type DeviceCodePollOutcome =
	| { readonly status: 202; readonly state: "pending"; readonly expiresAt: number }
	| {
			readonly status: 200;
			readonly state: "approved";
			readonly seq: number;
			readonly hash: string;
	  }
	| { readonly status: 404; readonly state: "not_found" }
	| { readonly status: 410; readonly state: "expired" | "cancelled" };

interface DeviceCodeInspectOutcome {
	readonly attemptId: string;
	readonly candidateJkt: string;
	readonly observedAddress?: string;
	readonly confirmed: boolean;
	readonly missCount: number;
	readonly expiresAt: number;
	readonly admission?: Readonly<Record<string, unknown>>;
}

export interface DeviceCodeServiceApi {
	readonly setEnabled: (
		enabled: boolean,
	) => Effect.Effect<{ readonly enabled: boolean; readonly clearedAttempts: number }, HubError>;
	readonly isEnabled: () => Effect.Effect<boolean, HubError>;
	readonly createAttempt: (params: {
		readonly candidateSigJwk: P256PublicJwk;
		readonly candidateKxJwk: P256PublicJwk;
		readonly candidateNx: string;
		readonly admissionDraft: Readonly<Record<string, unknown>>;
		readonly observedAddress?: string;
	}) => Effect.Effect<DeviceCodeCreated, HubError>;
	readonly inspect: (attemptId: string) => Effect.Effect<DeviceCodeInspectOutcome, HubError>;
	readonly inspectAndConfirm: (params: {
		readonly attemptId: string;
		readonly suppliedCode: string;
		readonly adminPrincipal: string;
		readonly adminJkt: string;
	}) => Effect.Effect<DeviceCodeInspectOutcome, HubError>;
	readonly approveAndAppend: (params: {
		readonly accountId: string;
		readonly attemptId: string;
		readonly adminPrincipal: string;
		readonly adminJkt: string;
		readonly signedAdmissionEntry: SignedMembershipEntry;
	}) => Effect.Effect<{ readonly seq: number; readonly hash: string }, HubError>;
	readonly poll: (params: {
		readonly attemptId: string;
		readonly candidateJkt: string;
	}) => Effect.Effect<DeviceCodePollOutcome, HubError>;
}

interface DeviceCodeRow extends Record<string, unknown> {
	readonly attempt_id: string;
	readonly user_code: string;
	readonly candidate_jkt: string;
	readonly candidate_sig_jwk: string;
	readonly candidate_kx_jwk: string;
	readonly candidate_nx: string;
	readonly nonce: string;
	readonly admission_json: string;
	readonly observed_address: string | null;
	readonly status: string;
	readonly confirmed_by_jkt: string | null;
	readonly confirmed_by_principal: string | null;
	readonly miss_count: number;
	readonly approved_seq: number | null;
	readonly approved_hash: string | null;
	readonly created_at: number;
	readonly expires_at: number;
	readonly updated_at: number;
}

function generateUserCode(): string {
	const raw = base32Encode(randomBytes(5)).toUpperCase().slice(0, 8);
	return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function makeDeviceCodeService(storage: DurableStoragePort): DeviceCodeServiceApi {
	const checkEnabledSync = (): boolean => {
		const row = queryOne<{ value: string }>(
			storage.sql,
			`SELECT value FROM account_meta WHERE key = 'device_codes_enabled'`,
		);
		return row?.value === "1";
	};

	return {
		setEnabled(enabled) {
			return runTx(storage, () => {
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES ('device_codes_enabled', ?)`,
					enabled ? "1" : "0",
				);
				const clearedAttempts = enabled ? 0 : execRun(storage.sql, `DELETE FROM device_codes`);
				return { enabled, clearedAttempts };
			});
		},

		isEnabled() {
			return runTx(storage, checkEnabledSync);
		},

		createAttempt(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const candidateJkt = jwkThumbprint(params.candidateSigJwk);
				const attemptId = `dc_${base64UrlEncode(randomBytes(16))}`;
				const userCode = generateUserCode();
				const nonce = base64UrlEncode(randomBytes(16));
				const expiresAt = nowSeconds + DEVICE_CODE_LIFETIME_SECONDS;
				return yield* runTx(storage, () => {
					if (!checkEnabledSync()) {
						throw hubError("forbidden", 403, "Device codes are disabled on this account");
					}
					execRun(
						storage.sql,
						`INSERT INTO device_codes (
							attempt_id, user_code, candidate_jkt, candidate_sig_jwk, candidate_kx_jwk,
							candidate_nx, nonce, admission_json, observed_address, status,
							miss_count, created_at, expires_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
						attemptId,
						userCode,
						candidateJkt,
						canonicalJson(params.candidateSigJwk),
						canonicalJson(params.candidateKxJwk),
						params.candidateNx,
						nonce,
						canonicalJson(params.admissionDraft),
						params.observedAddress ?? null,
						nowSeconds,
						expiresAt,
						nowSeconds,
					);
					return { attemptId, userCode, nonce, expiresAt };
				});
			});
		},

		inspect(attemptId) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = queryOne<DeviceCodeRow>(
						storage.sql,
						`SELECT * FROM device_codes WHERE attempt_id = ?`,
						attemptId,
					);
					if (!row) {
						throw hubError("not_found", 404, "Device code attempt not found");
					}
					if (
						row.status === "cancelled" ||
						row.status === "expired" ||
						row.expires_at <= nowSeconds
					) {
						if (row.status === "pending" && row.expires_at <= nowSeconds) {
							execRun(
								storage.sql,
								`UPDATE device_codes SET status = 'expired', updated_at = ? WHERE attempt_id = ?`,
								nowSeconds,
								attemptId,
							);
						}
						throw hubError("expired", 410, "Device code attempt is no longer active");
					}
					return {
						attemptId: row.attempt_id,
						candidateJkt: row.candidate_jkt,
						...(row.observed_address !== null ? { observedAddress: row.observed_address } : {}),
						confirmed: row.confirmed_by_jkt !== null,
						missCount: row.miss_count,
						expiresAt: row.expires_at,
					};
				});
			});
		},

		inspectAndConfirm(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				// invariant(AD-13): miss_count and 5-miss cancellation must commit to SQLite before returning the error
				const txResult = yield* runTx(
					storage,
					():
						| { readonly ok: true; readonly outcome: DeviceCodeInspectOutcome }
						| { readonly ok: false; readonly error: HubError } => {
						const row = queryOne<DeviceCodeRow>(
							storage.sql,
							`SELECT * FROM device_codes WHERE attempt_id = ?`,
							params.attemptId,
						);
						if (!row) {
							return {
								ok: false,
								error: hubError("not_found", 404, "Device code attempt not found"),
							};
						}
						if (
							row.status === "cancelled" ||
							row.status === "expired" ||
							row.expires_at <= nowSeconds
						) {
							if (row.status === "pending" && row.expires_at <= nowSeconds) {
								execRun(
									storage.sql,
									`UPDATE device_codes SET status = 'expired', updated_at = ? WHERE attempt_id = ?`,
									nowSeconds,
									params.attemptId,
								);
							}
							return {
								ok: false,
								error: hubError("expired", 410, "Device code attempt is no longer active"),
							};
						}
						if (row.status === "approved") {
							return {
								ok: false,
								error: hubError("conflict", 409, "Device code attempt already approved"),
							};
						}
						const normalizedExpected = row.user_code.trim().toUpperCase();
						const normalizedSupplied = params.suppliedCode.trim().toUpperCase();
						const matched = constantTimeEqual(
							TEXT_ENCODER.encode(normalizedExpected),
							TEXT_ENCODER.encode(normalizedSupplied),
						);
						if (!matched) {
							const nextMisses = row.miss_count + 1;
							const nextStatus = nextMisses >= DEVICE_CODE_MAX_MISSES ? "cancelled" : "pending";
							execRun(
								storage.sql,
								`UPDATE device_codes
								 SET miss_count = ?, status = ?, confirmed_by_jkt = NULL,
								     confirmed_by_principal = NULL, updated_at = ?
								 WHERE attempt_id = ?`,
								nextMisses,
								nextStatus,
								nowSeconds,
								params.attemptId,
							);
							if (nextStatus === "cancelled") {
								return {
									ok: false,
									error: hubError(
										"cancelled",
										410,
										"Device code terminated after 5 incorrect attempts",
									),
								};
							}
							return {
								ok: false,
								error: hubError("forbidden", 403, "Incorrect device code", {
									missCount: nextMisses,
								}),
							};
						}
						execRun(
							storage.sql,
							`UPDATE device_codes
							 SET confirmed_by_jkt = ?, confirmed_by_principal = ?, updated_at = ?
							 WHERE attempt_id = ?`,
							params.adminJkt,
							params.adminPrincipal,
							nowSeconds,
							params.attemptId,
						);
						return {
							ok: true,
							outcome: {
								attemptId: row.attempt_id,
								candidateJkt: row.candidate_jkt,
								...(row.observed_address !== null ? { observedAddress: row.observed_address } : {}),
								confirmed: true,
								missCount: row.miss_count,
								expiresAt: row.expires_at,
								admission: {
									...(JSON.parse(row.admission_json) as Record<string, unknown>),
									sig: JSON.parse(row.candidate_sig_jwk) as P256PublicJwk,
									kx: JSON.parse(row.candidate_kx_jwk) as P256PublicJwk,
									nx: row.candidate_nx,
								},
							},
						};
					},
				);
				if (!txResult.ok) {
					return yield* Effect.fail(txResult.error);
				}
				return txResult.outcome;
			});
		},

		approveAndAppend(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					// invariant(AD-13): device code approval and membership entry append execute atomically in one transaction
					const row = queryOne<DeviceCodeRow>(
						storage.sql,
						`SELECT * FROM device_codes WHERE attempt_id = ?`,
						params.attemptId,
					);
					if (!row) {
						throw hubError("not_found", 404, "Device code attempt not found");
					}
					if (
						row.status === "cancelled" ||
						row.status === "expired" ||
						row.expires_at <= nowSeconds
					) {
						throw hubError("expired", 410, "Device code attempt is expired or cancelled");
					}
					if (
						row.status === "approved" &&
						row.approved_seq !== null &&
						row.approved_hash !== null
					) {
						return { seq: row.approved_seq, hash: row.approved_hash };
					}
					if (
						row.confirmed_by_jkt === null ||
						row.confirmed_by_principal !== params.adminPrincipal ||
						!constantTimeEqual(
							TEXT_ENCODER.encode(row.confirmed_by_jkt),
							TEXT_ENCODER.encode(params.adminJkt),
						)
					) {
						throw hubError(
							"precondition_failed",
							412,
							"Device code must be confirmed by the approving admin thumbprint",
						);
					}
					if (params.signedAdmissionEntry.op !== "add_principal") {
						throw hubError(
							"invalid_request",
							400,
							"Device code approval requires add_principal entry",
						);
					}
					const body = params.signedAdmissionEntry.body as { readonly sig?: P256PublicJwk };
					if (!body.sig || jwkThumbprint(body.sig) !== row.candidate_jkt) {
						throw hubError(
							"conflict",
							409,
							"Signed admission key does not match candidate device code key",
						);
					}
					const pinnedGenesis = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'pinned_genesis'`,
					)?.value;
					const storedAccount = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'account_id'`,
					)?.value;
					if (!pinnedGenesis || storedAccount !== params.accountId) {
						throw hubError("not_found", 404, "Account not registered");
					}
					const existingRows = queryAll<{ hash: string; entry_json: string; observed_at: number }>(
						storage.sql,
						`SELECT hash, entry_json, observed_at FROM membership_entries ORDER BY seq ASC`,
					);
					const firstSeen = new Map<string, number>();
					const existingEntries: SignedMembershipEntry[] = [];
					for (const item of existingRows) {
						existingEntries.push(JSON.parse(item.entry_json) as SignedMembershipEntry);
						firstSeen.set(item.hash, item.observed_at);
					}
					const verified = verifyMembershipChain(
						pinnedGenesis,
						[...existingEntries, params.signedAdmissionEntry],
						{ now: nowSeconds, firstSeen },
					);
					const entryHash = membershipEntryHash(params.signedAdmissionEntry);
					execRun(
						storage.sql,
						`INSERT INTO membership_entries
							(seq, hash, prev_hash, op, signer_id, signer_type, entry_json, observed_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						params.signedAdmissionEntry.seq,
						entryHash,
						params.signedAdmissionEntry.prev,
						params.signedAdmissionEntry.op,
						String(params.signedAdmissionEntry.signer.id ?? ""),
						params.signedAdmissionEntry.signer.type,
						JSON.stringify(params.signedAdmissionEntry),
						nowSeconds,
					);
					for (const [principalId, principal] of verified.principals) {
						const record = principal.record;
						const sigJkt = jwkThumbprint(record.sig);
						const hostId =
							record.hostId ?? (record.kind === "host" ? hostIdFromSigningKey(record.sig) : null);
						const revokedAt = principal.revoked?.observedAt ?? null;
						execRun(
							storage.sql,
							`INSERT INTO principals (
								principal_id, kind, role, host_id, sig_jwk, sig_jkt, prev_sig_jkt, prev_sig_until,
								kx_jwk, nx_pub, not_after, revoked_at, revoked_seq, added_seq, epoch,
								pending_resume_epoch, delegated_by, custody_kind, standing_boot_key, keeper_generation
							) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, NULL, NULL)
							ON CONFLICT(principal_id) DO UPDATE SET
								kind = excluded.kind,
								role = excluded.role,
								host_id = COALESCE(excluded.host_id, principals.host_id),
								sig_jwk = excluded.sig_jwk,
								sig_jkt = excluded.sig_jkt,
								prev_sig_jkt = CASE
									WHEN principals.sig_jkt != excluded.sig_jkt THEN principals.sig_jkt
									ELSE principals.prev_sig_jkt
								END,
								prev_sig_until = CASE
									WHEN principals.sig_jkt != excluded.sig_jkt THEN ?
									ELSE principals.prev_sig_until
								END,
								kx_jwk = excluded.kx_jwk,
								nx_pub = excluded.nx_pub,
								not_after = excluded.not_after,
								revoked_at = excluded.revoked_at,
								revoked_seq = CASE
									WHEN excluded.revoked_at IS NOT NULL THEN COALESCE(principals.revoked_seq, excluded.revoked_seq)
									ELSE NULL
								END,
								added_seq = principals.added_seq`,
							principalId,
							record.kind,
							record.role,
							hostId,
							JSON.stringify(record.sig),
							sigJkt,
							JSON.stringify(record.kx ?? record.sig),
							record.nx,
							record.notAfter,
							revokedAt,
							revokedAt !== null ? verified.head.seq : null,
							verified.head.seq,
							nowSeconds + 900,
						);
					}
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES ('head_seq', ?)`,
						String(verified.head.seq),
					);
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES ('head_hash', ?)`,
						verified.head.hash,
					);
					execRun(
						storage.sql,
						`UPDATE device_codes
						 SET status = 'approved', approved_seq = ?, approved_hash = ?, updated_at = ?
						 WHERE attempt_id = ?`,
						verified.head.seq,
						verified.head.hash,
						nowSeconds,
						params.attemptId,
					);
					return { seq: verified.head.seq, hash: verified.head.hash };
				});
			});
		},

		poll(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = queryOne<DeviceCodeRow>(
						storage.sql,
						`SELECT * FROM device_codes WHERE attempt_id = ?`,
						params.attemptId,
					);
					if (
						!row ||
						!constantTimeEqual(
							TEXT_ENCODER.encode(row.candidate_jkt),
							TEXT_ENCODER.encode(params.candidateJkt),
						)
					) {
						return { status: 404, state: "not_found" } as const;
					}
					if (
						row.status === "approved" &&
						row.approved_seq !== null &&
						row.approved_hash !== null
					) {
						return {
							status: 200,
							state: "approved",
							seq: row.approved_seq,
							hash: row.approved_hash,
						} as const;
					}
					if (row.status === "cancelled") {
						return { status: 410, state: "cancelled" } as const;
					}
					if (row.status === "expired" || row.expires_at <= nowSeconds) {
						if (row.status !== "expired") {
							execRun(
								storage.sql,
								`UPDATE device_codes SET status = 'expired', updated_at = ? WHERE attempt_id = ?`,
								nowSeconds,
								params.attemptId,
							);
						}
						return { status: 410, state: "expired" } as const;
					}
					return { status: 202, state: "pending", expiresAt: row.expires_at } as const;
				});
			});
		},
	};
}
