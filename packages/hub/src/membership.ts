import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hmacSha256,
	p256Verify,
	sha256,
} from "@hudson/protocol/crypto";
import type { HubAttestation as HubAttestationSchema } from "@hudson/protocol/hub";
import {
	accountIdFromGenesis,
	hostIdFromSigningKey,
	jwkThumbprint,
	MembershipError,
	type MembershipHead,
	membershipEntryHash,
	type SignedMembershipEntry,
	type VerifiedMembershipState,
	verifyMembershipChain,
} from "@hudson/protocol/trust";

type HubAttestationRecord = typeof HubAttestationSchema.Type;

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

const TEXT_ENCODER = new TextEncoder();

interface AccountBootstrapResult {
	readonly accountId: string;
	readonly head: MembershipHead;
	readonly origin: string | null;
	readonly rpId: string | null;
	readonly entries: readonly SignedMembershipEntry[];
}

interface AppendMembershipResult {
	readonly accountId: string;
	readonly head: MembershipHead;
	readonly appended: readonly SignedMembershipEntry[];
	readonly revokedPrincipals: readonly string[];
	readonly state: VerifiedMembershipState;
}

interface AccountErasureReceipt {
	readonly accountId: string;
	readonly status: "pending_offline" | "conditional_receipt" | "erased";
	readonly headSeq: number;
	readonly headHash: string;
	readonly requestedAt: number;
	readonly graceUntil: number;
	readonly hostReceipts: Readonly<Record<string, number>>;
}

interface VoluntaryRetirementRecord {
	readonly accountId: string;
	readonly principalId: string;
	readonly retiredAt: number;
	readonly reason: string;
}

interface MembershipHooks {
	readonly onPrincipalsRevoked?: (principalIds: readonly string[]) => Effect.Effect<void>;
}

export interface MembershipServiceApi {
	readonly registerGenesis: (params: {
		readonly entries: readonly unknown[];
		readonly expectedAccountId?: string;
		readonly invitePolicy?: {
			readonly mode: "open" | "invite" | "closed";
			readonly inviteSecret?: string;
			readonly suppliedInvite?: string | null;
		};
	}) => Effect.Effect<AccountBootstrapResult, HubError>;
	readonly appendEntries: (params: {
		readonly accountId: string;
		readonly entries: readonly unknown[];
	}) => Effect.Effect<AppendMembershipResult, HubError>;
	readonly loadVerifiedState: (
		accountId: string,
	) => Effect.Effect<VerifiedMembershipState, HubError>;
	readonly getHead: (accountId: string) => Effect.Effect<MembershipHead | undefined, HubError>;
	readonly listEntries: (
		accountId: string,
		sinceSeq?: number,
	) => Effect.Effect<readonly SignedMembershipEntry[], HubError>;
	readonly recordAttestation: (params: {
		readonly accountId: string;
		readonly principalId: string;
		readonly seq: number;
		readonly hash: string;
		readonly ts: number;
		readonly sig: string;
	}) => Effect.Effect<HubAttestationRecord, HubError>;
	readonly listAttestations: (
		accountId: string,
	) => Effect.Effect<readonly HubAttestationRecord[], HubError>;
	readonly recordVoluntaryRetirement: (params: {
		readonly accountId: string;
		readonly principalId: string;
		readonly reason: string;
	}) => Effect.Effect<VoluntaryRetirementRecord, HubError>;
	readonly requestAccountErasure: (params: {
		readonly accountId: string;
		readonly graceSeconds?: number;
	}) => Effect.Effect<AccountErasureReceipt, HubError>;
	readonly recordHostErasureObservation: (params: {
		readonly accountId: string;
		readonly hostId: string;
	}) => Effect.Effect<AccountErasureReceipt, HubError>;
	readonly getErasureState: (
		accountId: string,
	) => Effect.Effect<AccountErasureReceipt | undefined, HubError>;
	readonly archiveAccount: (
		accountId: string,
	) => Effect.Effect<{ readonly archivedAt: number }, HubError>;
	readonly isArchived: (accountId: string) => Effect.Effect<boolean, HubError>;
}

export function computeRegistrationInvite(secret: string): string {
	return base64UrlEncode(
		hmacSha256(TEXT_ENCODER.encode(secret), TEXT_ENCODER.encode("hudson/account-invite/v1")),
	);
}

export function verifyRegistrationInvite(
	secret: string,
	supplied: string | null | undefined,
): boolean {
	if (!supplied || !secret) return false;
	const expected = computeRegistrationInvite(secret);
	return constantTimeEqual(TEXT_ENCODER.encode(supplied), TEXT_ENCODER.encode(expected));
}

function getMetaValue(storage: DurableStoragePort, key: string): string | undefined {
	const row = queryOne<{ value: string }>(
		storage.sql,
		`SELECT value FROM account_meta WHERE key = ?`,
		key,
	);
	return row?.value;
}

function setMetaValue(storage: DurableStoragePort, key: string, value: string): void {
	execRun(
		storage.sql,
		`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
		key,
		value,
	);
}

function loadRawLog(storage: DurableStoragePort): {
	readonly entries: SignedMembershipEntry[];
	readonly firstSeen: Map<string, number>;
} {
	const rows = queryAll<{ hash: string; entry_json: string; observed_at: number }>(
		storage.sql,
		`SELECT hash, entry_json, observed_at FROM membership_entries ORDER BY seq ASC`,
	);
	const entries: SignedMembershipEntry[] = [];
	const firstSeen = new Map<string, number>();
	for (const row of rows) {
		entries.push(JSON.parse(row.entry_json) as SignedMembershipEntry);
		firstSeen.set(row.hash, row.observed_at);
	}
	return { entries, firstSeen };
}

function projectStateToSql(
	storage: DurableStoragePort,
	state: VerifiedMembershipState,
	nowSeconds: number,
): readonly string[] {
	const previousActive = new Set<string>();
	const prevKeyByPrincipal = new Map<
		string,
		{
			readonly sigJkt: string;
			readonly prevJkt: string | null;
			readonly prevUntil: number | null;
			readonly epoch: number;
			readonly pendingResume: number | null;
			readonly delegatedBy: string | null;
			readonly custodyKind: string | null;
			readonly standingBootKey: string | null;
			readonly keeperGen: number | null;
		}
	>();
	for (const row of queryAll<{
		principal_id: string;
		sig_jkt: string;
		prev_sig_jkt: string | null;
		prev_sig_until: number | null;
		revoked_at: number | null;
		epoch: number;
		pending_resume_epoch: number | null;
		delegated_by: string | null;
		custody_kind: string | null;
		standing_boot_key: string | null;
		keeper_generation: number | null;
	}>(
		storage.sql,
		`SELECT principal_id, sig_jkt, prev_sig_jkt, prev_sig_until, revoked_at, epoch,
		        pending_resume_epoch, delegated_by, custody_kind, standing_boot_key, keeper_generation
		 FROM principals`,
	)) {
		if (row.revoked_at === null) {
			previousActive.add(row.principal_id);
		}
		prevKeyByPrincipal.set(row.principal_id, {
			sigJkt: row.sig_jkt,
			prevJkt: row.prev_sig_jkt,
			prevUntil: row.prev_sig_until,
			epoch: row.epoch,
			pendingResume: row.pending_resume_epoch,
			delegatedBy: row.delegated_by,
			custodyKind: row.custody_kind,
			standingBootKey: row.standing_boot_key,
			keeperGen: row.keeper_generation,
		});
	}

	const newlyRevoked: string[] = [];

	for (const [principalId, verified] of state.principals) {
		const record = verified.record;
		const existing = prevKeyByPrincipal.get(principalId);
		const sigJkt = jwkThumbprint(record.sig);
		const rotated = existing !== undefined && existing.sigJkt !== sigJkt;
		const prevSigJkt = rotated ? existing.sigJkt : (existing?.prevJkt ?? null);
		const prevSigUntil = rotated ? nowSeconds + 900 : (existing?.prevUntil ?? null);
		const hostId =
			record.hostId ?? (record.kind === "host" ? hostIdFromSigningKey(record.sig) : null);
		const revokedAt = verified.revoked ? verified.revoked.observedAt : null;
		if (revokedAt !== null && previousActive.has(principalId)) {
			newlyRevoked.push(principalId);
		}
		execRun(
			storage.sql,
			`INSERT OR REPLACE INTO principals (
				principal_id, kind, role, host_id, sig_jwk, sig_jkt, prev_sig_jkt, prev_sig_until,
				kx_jwk, nx_pub, not_after, revoked_at, revoked_seq, added_seq, epoch,
				pending_resume_epoch, delegated_by, custody_kind, standing_boot_key, keeper_generation
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			principalId,
			record.kind,
			record.role,
			hostId,
			JSON.stringify(record.sig),
			sigJkt,
			prevSigJkt,
			prevSigUntil,
			JSON.stringify(record.kx ?? record.sig),
			record.nx,
			record.notAfter,
			revokedAt,
			revokedAt !== null ? state.head.seq : null,
			state.head.seq,
			existing?.epoch ?? 1,
			existing?.pendingResume ?? null,
			existing?.delegatedBy ?? null,
			existing?.custodyKind ?? null,
			existing?.standingBootKey ?? null,
			existing?.keeperGen ?? null,
		);
	}

	const activeCredIds = new Set<string>();
	for (const passkey of state.passkeys.values()) {
		activeCredIds.add(passkey.credId);
		const existingPasskey = queryOne<{ sign_count: number; cose_public_key: unknown }>(
			storage.sql,
			`SELECT sign_count, cose_public_key FROM passkeys WHERE cred_id = ?`,
			passkey.credId,
		);
		execRun(
			storage.sql,
			`INSERT OR REPLACE INTO passkeys (
				cred_id, kid, rp_id, public_key_jwk, cose_public_key, sign_count,
				transports_json, revoked_at, added_seq
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			passkey.credId,
			passkey.kid,
			passkey.rpId,
			JSON.stringify(passkey.publicKey),
			(existingPasskey?.cose_public_key as ArrayBuffer | null) ?? null,
			existingPasskey?.sign_count ?? 0,
			JSON.stringify(passkey.transports),
			null,
			state.head.seq,
		);
	}

	for (const existingRow of queryAll<{ cred_id: string }>(
		storage.sql,
		`SELECT cred_id FROM passkeys WHERE revoked_at IS NULL`,
	)) {
		if (!activeCredIds.has(existingRow.cred_id)) {
			execRun(
				storage.sql,
				`UPDATE passkeys SET revoked_at = ? WHERE cred_id = ?`,
				nowSeconds,
				existingRow.cred_id,
			);
		}
	}

	setMetaValue(storage, "account_id", state.account);
	setMetaValue(storage, "pinned_genesis", state.pinnedGenesis);
	setMetaValue(storage, "head_seq", String(state.head.seq));
	setMetaValue(storage, "head_hash", state.head.hash);
	if (state.origin !== null) setMetaValue(storage, "origin", state.origin);
	if (state.rpId !== null) setMetaValue(storage, "rp_id", state.rpId);
	if (state.recovery !== null) {
		setMetaValue(storage, "recovery_json", JSON.stringify(state.recovery));
	}

	return newlyRevoked;
}

function mapMembershipError(error: unknown): HubError {
	if (error instanceof MembershipError) {
		if (error.code === "invalid_signature") {
			return hubError("invalid_signature", 400, error.message);
		}
		if (error.code === "invalid_genesis") {
			return hubError("invalid_genesis", 400, error.message);
		}
		if (error.code === "invalid_chain_link") {
			return hubError("conflict", 409, error.message);
		}
		if (error.code === "unauthorized_signer") {
			return hubError("forbidden", 403, error.message);
		}
		return hubError("invalid_request", 400, error.message);
	}
	if (error instanceof Error && error.name === "HubError") {
		return error as HubError;
	}
	return hubError("invalid_request", 400, error instanceof Error ? error.message : String(error));
}

export function makeMembershipService(
	storage: DurableStoragePort,
	hooks: MembershipHooks = {},
): MembershipServiceApi {
	const loadStateSync = (accountId: string, nowSeconds: number): VerifiedMembershipState => {
		const storedAccount = getMetaValue(storage, "account_id");
		const pinnedGenesis = getMetaValue(storage, "pinned_genesis");
		if (!storedAccount || !pinnedGenesis || storedAccount !== accountId) {
			throw hubError("not_found", 404, "Account not registered");
		}
		const { entries, firstSeen } = loadRawLog(storage);
		return verifyMembershipChain(pinnedGenesis, entries, {
			now: nowSeconds,
			firstSeen,
		});
	};

	return {
		registerGenesis(params) {
			return Effect.gen(function* () {
				if (params.invitePolicy) {
					if (params.invitePolicy.mode === "closed") {
						return yield* Effect.fail(hubError("forbidden", 403, "Account registration closed"));
					}
					if (
						params.invitePolicy.mode === "invite" &&
						!verifyRegistrationInvite(
							params.invitePolicy.inviteSecret ?? "",
							params.invitePolicy.suppliedInvite,
						)
					) {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Valid registration invite required"),
						);
					}
				}
				if (params.entries.length === 0) {
					return yield* Effect.fail(hubError("invalid_genesis", 400, "Entries must not be empty"));
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const nowSeconds = Math.floor(nowMs / 1000);
				return yield* Effect.try({
					try: () =>
						storage.transactionSync(() => {
							const genesisRaw = params.entries[0];
							const genesisHash = membershipEntryHash(genesisRaw);
							const derivedAccount = accountIdFromGenesis(genesisRaw);
							if (
								params.expectedAccountId !== undefined &&
								params.expectedAccountId !== derivedAccount
							) {
								throw hubError("invalid_genesis", 400, "Account ID does not match genesis");
							}
							const existingAccount = getMetaValue(storage, "account_id");
							if (existingAccount !== undefined) {
								const existingGenesis = getMetaValue(storage, "pinned_genesis");
								if (existingAccount === derivedAccount && existingGenesis === genesisHash) {
									const { entries } = loadRawLog(storage);
									const seq = Number(getMetaValue(storage, "head_seq") ?? "0");
									const hash = getMetaValue(storage, "head_hash") ?? genesisHash;
									return {
										accountId: derivedAccount,
										head: { seq, hash },
										origin: getMetaValue(storage, "origin") ?? null,
										rpId: getMetaValue(storage, "rp_id") ?? null,
										entries,
									};
								}
								throw hubError(
									"conflict",
									409,
									"Account already registered with different genesis",
								);
							}

							const verified = verifyMembershipChain(genesisHash, params.entries, {
								now: nowSeconds,
							});
							const parsedEntries = params.entries as readonly SignedMembershipEntry[];
							for (const entry of parsedEntries) {
								const entryHash = membershipEntryHash(entry);
								execRun(
									storage.sql,
									`INSERT INTO membership_entries
										(seq, hash, prev_hash, op, signer_id, signer_type, entry_json, observed_at)
									 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
									entry.seq,
									entryHash,
									entry.prev,
									entry.op,
									String(entry.signer.id ?? ""),
									entry.signer.type,
									JSON.stringify(entry),
									nowSeconds,
								);
							}
							projectStateToSql(storage, verified, nowSeconds);
							return {
								accountId: verified.account,
								head: verified.head,
								origin: verified.origin,
								rpId: verified.rpId,
								entries: parsedEntries,
							};
						}),
					catch: mapMembershipError,
				});
			});
		},

		appendEntries(params) {
			return Effect.gen(function* () {
				if (params.entries.length === 0) {
					return yield* Effect.fail(hubError("invalid_request", 400, "No entries to append"));
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const nowSeconds = Math.floor(nowMs / 1000);
				const outcome = yield* Effect.try({
					try: () =>
						storage.transactionSync(() => {
							const archived = getMetaValue(storage, "archived_at");
							if (archived !== undefined) {
								throw hubError("forbidden", 403, "Account is archived");
							}
							const storedAccount = getMetaValue(storage, "account_id");
							const pinnedGenesis = getMetaValue(storage, "pinned_genesis");
							if (!storedAccount || !pinnedGenesis || storedAccount !== params.accountId) {
								throw hubError("not_found", 404, "Account not registered");
							}
							const { entries: existingEntries, firstSeen } = loadRawLog(storage);
							const combined = [...existingEntries, ...params.entries];
							const verified = verifyMembershipChain(pinnedGenesis, combined, {
								now: nowSeconds,
								firstSeen,
							});
							const appended = params.entries as readonly SignedMembershipEntry[];
							for (const entry of appended) {
								const hash = membershipEntryHash(entry);
								execRun(
									storage.sql,
									`INSERT INTO membership_entries
										(seq, hash, prev_hash, op, signer_id, signer_type, entry_json, observed_at)
									 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
									entry.seq,
									hash,
									entry.prev,
									entry.op,
									String(entry.signer.id ?? ""),
									entry.signer.type,
									JSON.stringify(entry),
									nowSeconds,
								);
							}
							const revokedPrincipals = projectStateToSql(storage, verified, nowSeconds);
							return {
								accountId: verified.account,
								head: verified.head,
								appended,
								revokedPrincipals,
								state: verified,
							};
						}),
					catch: mapMembershipError,
				});
				if (outcome.revokedPrincipals.length > 0 && hooks.onPrincipalsRevoked) {
					yield* hooks.onPrincipalsRevoked(outcome.revokedPrincipals);
				}
				return outcome;
			});
		},

		loadVerifiedState(accountId) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* Effect.try({
					try: () => loadStateSync(accountId, nowSeconds),
					catch: mapMembershipError,
				});
			});
		},

		getHead(accountId) {
			return runTx(storage, () => {
				if (getMetaValue(storage, "account_id") !== accountId) return undefined;
				const seq = getMetaValue(storage, "head_seq");
				const hash = getMetaValue(storage, "head_hash");
				if (seq === undefined || hash === undefined) return undefined;
				return { seq: Number(seq), hash };
			});
		},

		listEntries(accountId, sinceSeq = 0) {
			return runTx(storage, () => {
				if (getMetaValue(storage, "account_id") !== accountId) {
					throw hubError("not_found", 404, "Account not registered");
				}
				const rows = queryAll<{ entry_json: string }>(
					storage.sql,
					`SELECT entry_json FROM membership_entries WHERE seq >= ? ORDER BY seq ASC`,
					sinceSeq,
				);
				return rows.map((row) => JSON.parse(row.entry_json) as SignedMembershipEntry);
			});
		},

		recordAttestation(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					if (getMetaValue(storage, "account_id") !== params.accountId) {
						throw hubError("not_found", 404, "Account not registered");
					}
					const principal = queryOne<{ sig_jwk: string; revoked_at: number | null }>(
						storage.sql,
						`SELECT sig_jwk, revoked_at FROM principals WHERE principal_id = ?`,
						params.principalId,
					);
					if (!principal || principal.revoked_at !== null) {
						throw hubError("forbidden", 403, "Attestation signer is not an active principal");
					}
					const entryRow = queryOne<{ hash: string }>(
						storage.sql,
						`SELECT hash FROM membership_entries WHERE seq = ?`,
						params.seq,
					);
					if (!entryRow || entryRow.hash !== params.hash) {
						throw hubError("conflict", 409, "Attestation head does not match membership log");
					}
					const jwk = JSON.parse(principal.sig_jwk) as {
						readonly kty: "EC";
						readonly crv: "P-256";
						readonly x: string;
						readonly y: string;
					};
					const payload = canonicalBytes({
						domain: "hudson/head-attestation/v1",
						account: params.accountId,
						principal: params.principalId,
						seq: params.seq,
						hash: params.hash,
						ts: params.ts,
					});
					const sigValid = p256Verify(jwk, payload, base64UrlDecode(params.sig));
					if (!sigValid) {
						throw hubError("invalid_signature", 400, "Invalid head attestation signature");
					}
					const rawList = getMetaValue(storage, "attestations_json");
					const existing: HubAttestationRecord[] = rawList
						? (JSON.parse(rawList) as HubAttestationRecord[])
						: [];
					const attestation: HubAttestationRecord = {
						account: params.accountId,
						principal: params.principalId,
						seq: params.seq,
						hash: params.hash,
						ts: params.ts,
						sig: params.sig,
					};
					const filtered = existing.filter((item) => item.principal !== params.principalId);
					filtered.push(attestation);
					setMetaValue(storage, "attestations_json", JSON.stringify(filtered));
					setMetaValue(storage, "attestations_updated_at", String(nowSeconds));
					return attestation;
				});
			});
		},

		listAttestations(accountId) {
			return runTx(storage, () => {
				if (getMetaValue(storage, "account_id") !== accountId) return [];
				const rawList = getMetaValue(storage, "attestations_json");
				return rawList ? (JSON.parse(rawList) as HubAttestationRecord[]) : [];
			});
		},

		recordVoluntaryRetirement(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const record = yield* runTx(storage, () => {
					if (getMetaValue(storage, "account_id") !== params.accountId) {
						throw hubError("not_found", 404, "Account not registered");
					}
					const principal = queryOne<{ revoked_at: number | null }>(
						storage.sql,
						`SELECT revoked_at FROM principals WHERE principal_id = ?`,
						params.principalId,
					);
					if (!principal || principal.revoked_at !== null) {
						throw hubError("not_found", 404, "Active principal not found");
					}
					const retiredSec = Math.floor(nowMs / 1000);
					execRun(
						storage.sql,
						`UPDATE principals SET revoked_at = ? WHERE principal_id = ?`,
						retiredSec,
						params.principalId,
					);
					const raw = getMetaValue(storage, "retirements_json");
					const list: VoluntaryRetirementRecord[] = raw
						? (JSON.parse(raw) as VoluntaryRetirementRecord[])
						: [];
					const entry: VoluntaryRetirementRecord = {
						accountId: params.accountId,
						principalId: params.principalId,
						retiredAt: nowMs,
						reason: params.reason,
					};
					list.push(entry);
					setMetaValue(storage, "retirements_json", JSON.stringify(list));
					return entry;
				});
				if (hooks.onPrincipalsRevoked) {
					yield* hooks.onPrincipalsRevoked([params.principalId]);
				}
				return record;
			});
		},

		requestAccountErasure(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const graceMs = (params.graceSeconds ?? 86_400) * 1000;
				return yield* runTx(storage, () => {
					if (getMetaValue(storage, "account_id") !== params.accountId) {
						throw hubError("not_found", 404, "Account not registered");
					}
					const headSeq = Number(getMetaValue(storage, "head_seq") ?? "0");
					const headHash =
						getMetaValue(storage, "head_hash") ?? base64UrlEncode(sha256(new Uint8Array(0)));
					const existingRaw = getMetaValue(storage, "erasure_json");
					if (existingRaw) {
						return JSON.parse(existingRaw) as AccountErasureReceipt;
					}
					const activeHosts = queryAll<{ host_id: string | null }>(
						storage.sql,
						`SELECT host_id FROM principals WHERE kind = 'host' AND revoked_at IS NULL AND host_id IS NOT NULL`,
					);
					const receipt: AccountErasureReceipt = {
						accountId: params.accountId,
						status: activeHosts.length > 0 ? "pending_offline" : "erased",
						headSeq,
						headHash,
						requestedAt: nowMs,
						graceUntil: nowMs + graceMs,
						hostReceipts: {},
					};
					setMetaValue(storage, "erasure_json", JSON.stringify(receipt));
					return receipt;
				});
			});
		},

		recordHostErasureObservation(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const existingRaw = getMetaValue(storage, "erasure_json");
					if (!existingRaw) {
						throw hubError("not_found", 404, "No account erasure intent recorded");
					}
					const current = JSON.parse(existingRaw) as AccountErasureReceipt;
					if (current.accountId !== params.accountId) {
						throw hubError("forbidden", 403, "Erasure account mismatch");
					}
					const hostReceipts: Record<string, number> = {
						...current.hostReceipts,
						[params.hostId]: nowMs,
					};
					const activeHosts = queryAll<{ host_id: string }>(
						storage.sql,
						`SELECT host_id FROM principals WHERE kind = 'host' AND revoked_at IS NULL AND host_id IS NOT NULL`,
					);
					const allObserved = activeHosts.every((h) => hostReceipts[h.host_id] !== undefined);
					const updated: AccountErasureReceipt = {
						...current,
						status: allObserved ? "erased" : "conditional_receipt",
						hostReceipts,
					};
					setMetaValue(storage, "erasure_json", JSON.stringify(updated));
					return updated;
				});
			});
		},

		getErasureState(accountId) {
			return runTx(storage, () => {
				if (getMetaValue(storage, "account_id") !== accountId) return undefined;
				const raw = getMetaValue(storage, "erasure_json");
				return raw ? (JSON.parse(raw) as AccountErasureReceipt) : undefined;
			});
		},

		archiveAccount(accountId) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					if (getMetaValue(storage, "account_id") !== accountId) {
						throw hubError("not_found", 404, "Account not registered");
					}
					setMetaValue(storage, "archived_at", String(nowMs));
					return { archivedAt: nowMs };
				});
			});
		},

		isArchived(accountId) {
			return runTx(storage, () => {
				if (getMetaValue(storage, "account_id") !== accountId) return false;
				return getMetaValue(storage, "archived_at") !== undefined;
			});
		},
	};
}
