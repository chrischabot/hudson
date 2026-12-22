import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	constantTimeEqual,
	type P256PublicJwk,
	randomBytes,
} from "@hudson/protocol/crypto";
import {
	PAIRING_MAX_MISMATCHES,
	type PairingKind,
	type PairingPlatform as PairingPlatformSchema,
	type PairingState,
	pairingLifetimeSeconds,
	transitionPairingState,
} from "@hudson/protocol/hub";

export type PairingPlatformName = typeof PairingPlatformSchema.Type;

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryOne, runTx } from "./storage.ts";

const TEXT_ENCODER = new TextEncoder();

interface PairingView {
	readonly pairingId: string;
	readonly kind: PairingKind;
	readonly state: PairingState;
	readonly creatorPrincipal: string;
	readonly creatorNonce?: string;
	readonly receiptToken?: string;
	readonly guestCommitment?: string;
	readonly guestMac?: string;
	readonly guestSigJwk?: P256PublicJwk;
	readonly guestKxJwk?: P256PublicJwk;
	readonly guestNx?: string;
	readonly guestPlatform?: PairingPlatformName;
	readonly guestPrincipal?: string;
	readonly guestHostId?: string;
	readonly guestNetwork?: string;
	readonly mismatchCount: number;
	readonly admittedSeq?: number;
	readonly sealedWelcome?: string;
	readonly delegatedResult?: Readonly<Record<string, unknown>>;
	readonly createdAt: number;
	readonly expiresAt: number;
}

export interface PairingServiceApi {
	readonly open: (params: {
		readonly kind: PairingKind;
		readonly creatorPrincipal: string;
		readonly creatorJkt: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly commit: (params: {
		readonly pairingId: string;
		readonly commitment: string;
		readonly mac: string;
		readonly network?: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly reveal: (params: {
		readonly pairingId: string;
		readonly sigJwk: P256PublicJwk;
		readonly kxJwk: P256PublicJwk;
		readonly nx: string;
		readonly platform: PairingPlatformName;
		readonly principal?: string;
		readonly hostId?: string;
		readonly network?: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly confirm: (params: {
		readonly pairingId: string;
		readonly creatorPrincipal: string;
		readonly requestId: string;
		readonly matched: boolean;
	}) => Effect.Effect<PairingView, HubError>;
	readonly welcome: (params: {
		readonly pairingId: string;
		readonly creatorPrincipal: string;
		readonly admittedSeq: number;
		readonly expectedSigJwk: P256PublicJwk;
		readonly expectedKxJwk: P256PublicJwk;
		readonly expectedPlatform: PairingPlatformName;
		readonly sealedWelcome: string;
		readonly delegatedResult?: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<PairingView, HubError>;
	readonly cancel: (params: {
		readonly pairingId: string;
		readonly creatorPrincipal: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly getForCreator: (params: {
		readonly pairingId: string;
		readonly creatorPrincipal: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly getWithReceipt: (params: {
		readonly pairingId: string;
		readonly receiptToken: string;
	}) => Effect.Effect<PairingView, HubError>;
	readonly pruneExpired: () => Effect.Effect<number, HubError>;
}

interface PairingRow extends Record<string, unknown> {
	readonly pairing_id: string;
	readonly kind: PairingKind;
	readonly state: PairingState;
	readonly creator_principal: string;
	readonly creator_jkt: string;
	readonly creator_nonce: string;
	readonly receipt_token: string;
	readonly guest_commitment: string | null;
	readonly guest_mac: string | null;
	readonly guest_sig_jwk: string | null;
	readonly guest_kx_jwk: string | null;
	readonly guest_nx: string | null;
	readonly guest_platform: string | null;
	readonly guest_principal: string | null;
	readonly guest_host_id: string | null;
	readonly guest_network: string | null;
	readonly mismatch_count: number;
	readonly confirmed_request_id: string | null;
	readonly admitted_seq: number | null;
	readonly sealed_welcome: string | null;
	readonly delegated_result_json: string | null;
	readonly created_at: number;
	readonly expires_at: number;
	readonly updated_at: number;
}

function rowToView(row: PairingRow, includeSecrets: boolean): PairingView {
	return {
		pairingId: row.pairing_id,
		kind: row.kind,
		state: row.state,
		creatorPrincipal: row.creator_principal,
		...(includeSecrets ? { creatorNonce: row.creator_nonce, receiptToken: row.receipt_token } : {}),
		...(row.guest_commitment !== null ? { guestCommitment: row.guest_commitment } : {}),
		...(row.guest_mac !== null ? { guestMac: row.guest_mac } : {}),
		...(row.guest_sig_jwk !== null
			? { guestSigJwk: JSON.parse(row.guest_sig_jwk) as P256PublicJwk }
			: {}),
		...(row.guest_kx_jwk !== null
			? { guestKxJwk: JSON.parse(row.guest_kx_jwk) as P256PublicJwk }
			: {}),
		...(row.guest_nx !== null ? { guestNx: row.guest_nx } : {}),
		...(row.guest_platform !== null
			? { guestPlatform: JSON.parse(row.guest_platform) as PairingPlatformName }
			: {}),
		...(row.guest_principal !== null ? { guestPrincipal: row.guest_principal } : {}),
		...(row.guest_host_id !== null ? { guestHostId: row.guest_host_id } : {}),
		...(row.guest_network !== null ? { guestNetwork: row.guest_network } : {}),
		mismatchCount: row.mismatch_count,
		...(row.admitted_seq !== null ? { admittedSeq: row.admitted_seq } : {}),
		...(row.sealed_welcome !== null ? { sealedWelcome: row.sealed_welcome } : {}),
		...(row.delegated_result_json !== null
			? {
					delegatedResult: JSON.parse(row.delegated_result_json) as Readonly<
						Record<string, unknown>
					>,
				}
			: {}),
		createdAt: row.created_at,
		expiresAt: row.expires_at,
	};
}

function loadPairingRow(
	storage: DurableStoragePort,
	pairingId: string,
	nowSeconds: number,
): PairingRow {
	const row = queryOne<PairingRow>(
		storage.sql,
		`SELECT * FROM pairings WHERE pairing_id = ?`,
		pairingId,
	);
	if (!row) {
		throw hubError("not_found", 404, "Pairing not found");
	}
	if (
		row.state !== "welcomed" &&
		row.state !== "cancelled" &&
		row.state !== "expired" &&
		row.expires_at <= nowSeconds
	) {
		execRun(
			storage.sql,
			`UPDATE pairings SET state = 'expired', updated_at = ? WHERE pairing_id = ?`,
			nowSeconds,
			pairingId,
		);
		throw hubError("expired", 410, "Pairing has expired");
	}
	if (row.state === "expired") {
		throw hubError("expired", 410, "Pairing has expired");
	}
	if (row.state === "cancelled") {
		throw hubError("cancelled", 410, "Pairing was cancelled");
	}
	return row;
}

export function makePairingService(storage: DurableStoragePort): PairingServiceApi {
	return {
		open(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const lifetime = pairingLifetimeSeconds[params.kind];
				const pairingId = `pair_${base64UrlEncode(randomBytes(16))}`;
				const creatorNonce = base64UrlEncode(randomBytes(24));
				const receiptToken = base64UrlEncode(randomBytes(24));
				const expiresAt = nowSeconds + lifetime;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT INTO pairings (
							pairing_id, kind, state, creator_principal, creator_jkt, creator_nonce, receipt_token,
							mismatch_count, created_at, expires_at, updated_at
						) VALUES (?, ?, 'open', ?, ?, ?, ?, 0, ?, ?, ?)`,
						pairingId,
						params.kind,
						params.creatorPrincipal,
						params.creatorJkt,
						creatorNonce,
						receiptToken,
						nowSeconds,
						expiresAt,
						nowSeconds,
					);
					const row = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						pairingId,
					);
					if (!row) throw hubError("storage_error", 500, "Failed to read opened pairing");
					return rowToView(row, true);
				});
			});
		},

		commit(params) {
			return Effect.gen(function* () {
				if (
					typeof params.commitment !== "string" ||
					params.commitment.trim().length === 0 ||
					typeof params.mac !== "string" ||
					params.mac.trim().length === 0
				) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Pairing commit requires commitment and mac"),
					);
				}
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (row.state === "committed") {
						if (
							constantTimeEqual(
								TEXT_ENCODER.encode(row.guest_commitment ?? ""),
								TEXT_ENCODER.encode(params.commitment),
							) &&
							constantTimeEqual(
								TEXT_ENCODER.encode(row.guest_mac ?? ""),
								TEXT_ENCODER.encode(params.mac),
							)
						) {
							return rowToView(row, false);
						}
						throw hubError("conflict", 409, "Pairing already committed with different guest");
					}
					let nextState: PairingState;
					try {
						nextState = transitionPairingState(row.state, "PAIR_COMMIT", row.mismatch_count).state;
					} catch {
						throw hubError("conflict", 409, `Cannot commit pairing in state ${row.state}`);
					}
					const updatedCount = execRun(
						storage.sql,
						`UPDATE pairings
						 SET state = ?, guest_commitment = ?, guest_mac = ?, guest_network = ?, updated_at = ?
						 WHERE pairing_id = ? AND state = 'open'`,
						nextState,
						params.commitment,
						params.mac,
						params.network ?? null,
						nowSeconds,
						params.pairingId,
					);
					if (updatedCount !== 1) {
						throw hubError("conflict", 409, "Pairing already committed");
					}
					const updated = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing pairing after commit");
					return {
						...rowToView(updated, false),
						creatorNonce: updated.creator_nonce,
					};
				});
			});
		},

		reveal(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (
						row.kind === "device" &&
						(params.principal !== undefined || params.hostId !== undefined)
					) {
						throw hubError(
							"invalid_request",
							400,
							"Device pairing reveal must not supply principal or hostId",
						);
					}
					const sigJson = canonicalJson(params.sigJwk);
					const kxJson = canonicalJson(params.kxJwk);
					const platformJson = canonicalJson(params.platform);
					if (row.state === "revealed" || row.state === "welcomed") {
						if (
							row.guest_sig_jwk === sigJson &&
							row.guest_kx_jwk === kxJson &&
							row.guest_nx === params.nx &&
							row.guest_platform === platformJson &&
							row.guest_principal === (params.principal ?? null) &&
							row.guest_host_id === (params.hostId ?? null)
						) {
							return rowToView(row, false);
						}
						throw hubError("conflict", 409, "Pairing already revealed with different keys");
					}
					let nextState: PairingState;
					if (row.kind !== "device" && row.state === "open") {
						nextState = "revealed";
					} else {
						try {
							nextState = transitionPairingState(
								row.state,
								"PAIR_REVEAL",
								row.mismatch_count,
							).state;
						} catch {
							throw hubError("conflict", 409, `Cannot reveal pairing in state ${row.state}`);
						}
					}
					const updatedCount = execRun(
						storage.sql,
						`UPDATE pairings
						 SET state = ?, guest_sig_jwk = ?, guest_kx_jwk = ?, guest_nx = ?, guest_platform = ?,
						     guest_principal = ?, guest_host_id = ?, guest_network = COALESCE(?, guest_network),
						     updated_at = ?
						 WHERE pairing_id = ? AND state = ?`,
						nextState,
						sigJson,
						kxJson,
						params.nx,
						platformJson,
						params.principal ?? null,
						params.hostId ?? null,
						params.network ?? null,
						nowSeconds,
						params.pairingId,
						row.state,
					);
					if (updatedCount !== 1) {
						throw hubError("conflict", 409, "Pairing state changed during reveal");
					}
					const updated = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing pairing after reveal");
					return {
						...rowToView(updated, false),
						receiptToken: updated.receipt_token,
					};
				});
			});
		},

		confirm(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (row.creator_principal !== params.creatorPrincipal) {
						throw hubError("forbidden", 403, "Only pairing creator can confirm");
					}
					if (!params.matched) {
						const nextMismatch = row.mismatch_count + 1;
						const nextState: PairingState =
							nextMismatch >= PAIRING_MAX_MISMATCHES ? "cancelled" : row.state;
						execRun(
							storage.sql,
							`UPDATE pairings SET mismatch_count = ?, state = ?, updated_at = ? WHERE pairing_id = ?`,
							nextMismatch,
							nextState,
							nowSeconds,
							params.pairingId,
						);
						const updated = queryOne<PairingRow>(
							storage.sql,
							`SELECT * FROM pairings WHERE pairing_id = ?`,
							params.pairingId,
						);
						if (!updated) throw hubError("storage_error", 500, "Missing pairing after mismatch");
						return rowToView(updated, true);
					}
					execRun(
						storage.sql,
						`UPDATE pairings SET confirmed_request_id = ?, updated_at = ? WHERE pairing_id = ?`,
						params.requestId,
						nowSeconds,
						params.pairingId,
					);
					const updated = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing pairing after confirm");
					return rowToView(updated, true);
				});
			});
		},

		welcome(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (row.creator_principal !== params.creatorPrincipal) {
						throw hubError("forbidden", 403, "Only pairing creator can issue welcome");
					}
					const expectedSig = canonicalJson(params.expectedSigJwk);
					const expectedKx = canonicalJson(params.expectedKxJwk);
					const expectedPlatform = canonicalJson(params.expectedPlatform);
					if (
						row.guest_sig_jwk !== expectedSig ||
						row.guest_kx_jwk !== expectedKx ||
						row.guest_platform !== expectedPlatform
					) {
						throw hubError("conflict", 409, "Welcome keys or platform do not match revealed guest");
					}
					if (row.state === "welcomed") {
						if (
							row.admitted_seq === params.admittedSeq &&
							row.sealed_welcome === params.sealedWelcome
						) {
							return rowToView(row, true);
						}
						throw hubError("conflict", 409, "Pairing already welcomed with different payload");
					}
					const entryRow = queryOne<{ seq: number; op: string; entry_json: string }>(
						storage.sql,
						`SELECT seq, op, entry_json FROM membership_entries WHERE seq = ?`,
						params.admittedSeq,
					);
					if (row.kind !== "sandbox") {
						if (!entryRow) {
							throw hubError(
								"precondition_failed",
								412,
								"Membership admission sequence not committed",
							);
						}
						if (entryRow.op !== "add_principal") {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq does not admit a new principal",
							);
						}
						let parsedEntry: {
							readonly body?: {
								readonly kind?: unknown;
								readonly principalId?: unknown;
								readonly sig?: unknown;
								readonly kx?: unknown;
								readonly nx?: unknown;
							};
						};
						try {
							parsedEntry = JSON.parse(entryRow.entry_json) as typeof parsedEntry;
						} catch {
							throw hubError("storage_error", 500, "Corrupt membership entry at admittedSeq");
						}
						const admittedBody = parsedEntry.body;
						if (
							!admittedBody ||
							typeof admittedBody !== "object" ||
							!admittedBody.sig ||
							!admittedBody.kx
						) {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq lacks admitted signing and exchange keys",
							);
						}
						const admittedSig = canonicalJson(admittedBody.sig);
						const admittedKx = canonicalJson(admittedBody.kx);
						if (admittedSig !== expectedSig || admittedKx !== expectedKx) {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq does not match revealed principal keys",
							);
						}
						if (
							row.guest_nx !== null &&
							typeof admittedBody.nx === "string" &&
							admittedBody.nx !== row.guest_nx
						) {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq does not match revealed Noise key",
							);
						}
						if (
							row.guest_principal !== null &&
							typeof admittedBody.principalId === "string" &&
							admittedBody.principalId !== row.guest_principal
						) {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq does not match revealed principal ID",
							);
						}
						const expectedKinds =
							row.kind === "host" ? new Set(["host"]) : new Set(["device", "browser"]);
						if (typeof admittedBody.kind !== "string" || !expectedKinds.has(admittedBody.kind)) {
							throw hubError(
								"forbidden",
								403,
								"Membership entry at admittedSeq does not match pairing kind",
							);
						}
					}
					let nextState: PairingState;
					try {
						nextState = transitionPairingState(row.state, "PAIR_WELCOME", row.mismatch_count).state;
					} catch {
						throw hubError("conflict", 409, `Cannot welcome pairing in state ${row.state}`);
					}
					execRun(
						storage.sql,
						`UPDATE pairings
						 SET state = ?, admitted_seq = ?, sealed_welcome = ?, delegated_result_json = ?, updated_at = ?
						 WHERE pairing_id = ?`,
						nextState,
						params.admittedSeq,
						params.sealedWelcome,
						params.delegatedResult !== undefined ? JSON.stringify(params.delegatedResult) : null,
						nowSeconds,
						params.pairingId,
					);
					const updated = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing pairing after welcome");
					return rowToView(updated, true);
				});
			});
		},

		cancel(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!row) throw hubError("not_found", 404, "Pairing not found");
					if (row.creator_principal !== params.creatorPrincipal) {
						throw hubError("forbidden", 403, "Only pairing creator can cancel");
					}
					execRun(
						storage.sql,
						`UPDATE pairings SET state = 'cancelled', updated_at = ? WHERE pairing_id = ?`,
						nowSeconds,
						params.pairingId,
					);
					const updated = queryOne<PairingRow>(
						storage.sql,
						`SELECT * FROM pairings WHERE pairing_id = ?`,
						params.pairingId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing pairing after cancel");
					return rowToView(updated, true);
				});
			});
		},

		getForCreator(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (row.creator_principal !== params.creatorPrincipal) {
						throw hubError("forbidden", 403, "Pairing belongs to another principal");
					}
					return rowToView(row, true);
				});
			});
		},

		getWithReceipt(params) {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () => {
					const row = loadPairingRow(storage, params.pairingId, nowSeconds);
					if (
						!constantTimeEqual(
							TEXT_ENCODER.encode(row.receipt_token),
							TEXT_ENCODER.encode(params.receiptToken),
						)
					) {
						throw hubError("forbidden", 403, "Invalid pairing receipt");
					}
					return rowToView(row, false);
				});
			});
		},

		pruneExpired() {
			return Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return yield* runTx(storage, () =>
					execRun(
						storage.sql,
						`UPDATE pairings
						 SET state = 'expired', updated_at = ?
						 WHERE state IN ('open', 'committed', 'revealed') AND expires_at <= ?`,
						nowSeconds,
						nowSeconds,
					),
				);
			});
		},
	};
}
