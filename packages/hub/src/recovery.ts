import {
	base64UrlEncode,
	type CryptoBytes,
	constantTimeEqual,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { verifyDpopProof } from "@hudson/protocol/dpop";
import type { SignedMembershipEntry, VerifiedRecoveryKey } from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { makeDurableDpopReplayStore } from "./auth.ts";
import { type HubError, hubError } from "./errors.ts";
import {
	type DurableStoragePort,
	execRun,
	fromSqlBlob,
	queryAll,
	queryOne,
	runTx,
	toSqlBlob,
} from "./storage.ts";

const TEXT_ENCODER = new TextEncoder();

interface KeyWrapRecord {
	readonly wrapId: string;
	readonly epoch: number;
	readonly recipientId: string;
	readonly recipientKind: "principal" | "recovery";
	readonly wrappedBlob: CryptoBytes;
	readonly aadDigest: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface RecoveryServiceApi {
	readonly putKeyWrap: (params: {
		readonly epoch: number;
		readonly recipientId: string;
		readonly recipientKind: "principal" | "recovery";
		readonly wrappedBlob: Uint8Array;
	}) => Effect.Effect<KeyWrapRecord, HubError>;
	readonly getKeyWrap: (params: {
		readonly epoch: number;
		readonly recipientId: string;
	}) => Effect.Effect<KeyWrapRecord | undefined, HubError>;
	readonly listKeyWrapsForRecipient: (
		recipientId: string,
	) => Effect.Effect<readonly KeyWrapRecord[], HubError>;
	readonly listRecoveryKeyWraps: () => Effect.Effect<readonly KeyWrapRecord[], HubError>;
	readonly verifyRecoveryKeyThumbprint: (params: {
		readonly accountId: string;
		readonly thumbprint: string;
	}) => Effect.Effect<VerifiedRecoveryKey, HubError>;
	readonly authenticateBareDpopRecovery: (params: {
		readonly accountId: string;
		readonly proof: string;
		readonly request: { readonly method: string; readonly url: string };
	}) => Effect.Effect<
		{
			readonly recoveryKey: VerifiedRecoveryKey;
			readonly entries: readonly SignedMembershipEntry[];
			readonly wraps: readonly KeyWrapRecord[];
		},
		HubError
	>;
}

interface KeyWrapRow extends Record<string, unknown> {
	readonly wrap_id: string;
	readonly epoch: number;
	readonly recipient_id: string;
	readonly recipient_kind: string;
	readonly wrapped_blob: unknown;
	readonly aad_digest: string;
	readonly created_at: number;
	readonly updated_at: number;
}

function rowToWrap(row: KeyWrapRow): KeyWrapRecord {
	return {
		wrapId: row.wrap_id,
		epoch: row.epoch,
		recipientId: row.recipient_id,
		recipientKind: row.recipient_kind as "principal" | "recovery",
		wrappedBlob: fromSqlBlob(row.wrapped_blob),
		aadDigest: row.aad_digest,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export function makeRecoveryService(storage: DurableStoragePort): RecoveryServiceApi {
	const replayStore = makeDurableDpopReplayStore(storage);

	return {
		putKeyWrap(params) {
			return Effect.gen(function* () {
				if (!Number.isSafeInteger(params.epoch) || params.epoch < 1) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Key wrap epoch must be >= 1"),
					);
				}
				const now = yield* Clock.currentTimeMillis;
				const bytes = toOwnedBytes(params.wrappedBlob);
				const aadDigest = base64UrlEncode(sha256(bytes));
				const wrapId = `kw_${params.epoch}_${params.recipientId}`;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO key_wraps
							(wrap_id, epoch, recipient_id, recipient_kind, wrapped_blob, aad_digest, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						wrapId,
						params.epoch,
						params.recipientId,
						params.recipientKind,
						toSqlBlob(bytes),
						aadDigest,
						now,
						now,
					);
					return {
						wrapId,
						epoch: params.epoch,
						recipientId: params.recipientId,
						recipientKind: params.recipientKind,
						wrappedBlob: bytes,
						aadDigest,
						createdAt: now,
						updatedAt: now,
					};
				});
			});
		},

		getKeyWrap(params) {
			return runTx(storage, () => {
				const row = queryOne<KeyWrapRow>(
					storage.sql,
					`SELECT * FROM key_wraps WHERE epoch = ? AND recipient_id = ?`,
					params.epoch,
					params.recipientId,
				);
				return row ? rowToWrap(row) : undefined;
			});
		},

		listKeyWrapsForRecipient(recipientId) {
			return runTx(storage, () => {
				const rows = queryAll<KeyWrapRow>(
					storage.sql,
					`SELECT * FROM key_wraps WHERE recipient_id = ? ORDER BY epoch ASC`,
					recipientId,
				);
				return rows.map(rowToWrap);
			});
		},

		listRecoveryKeyWraps() {
			return runTx(storage, () => {
				const rows = queryAll<KeyWrapRow>(
					storage.sql,
					`SELECT * FROM key_wraps WHERE recipient_kind = 'recovery' ORDER BY epoch ASC`,
				);
				return rows.map(rowToWrap);
			});
		},

		verifyRecoveryKeyThumbprint(params) {
			return runTx(storage, () => {
				const storedAccount = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'account_id'`,
				)?.value;
				if (storedAccount !== params.accountId) {
					throw hubError("not_found", 404, "Account not found");
				}
				const rawRecovery = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'recovery_json'`,
				)?.value;
				if (!rawRecovery) {
					throw hubError("forbidden", 403, "No recovery key configured on account");
				}
				const recoveryKey = JSON.parse(rawRecovery) as VerifiedRecoveryKey;
				if (
					!constantTimeEqual(
						TEXT_ENCODER.encode(recoveryKey.kid),
						TEXT_ENCODER.encode(params.thumbprint),
					)
				) {
					throw hubError("forbidden", 403, "DPoP key does not match account recovery key");
				}
				return recoveryKey;
			});
		},

		authenticateBareDpopRecovery(params) {
			return Effect.gen(function* () {
				const verified = yield* verifyDpopProof({
					proof: params.proof,
					request: params.request,
					replayStore,
				}).pipe(Effect.mapError((error) => hubError("invalid_dpop", 401, error.message)));
				return yield* runTx(storage, () => {
					const storedAccount = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'account_id'`,
					)?.value;
					if (storedAccount !== params.accountId) {
						throw hubError("not_found", 404, "Account not found");
					}
					const rawRecovery = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'recovery_json'`,
					)?.value;
					if (!rawRecovery) {
						throw hubError("forbidden", 403, "No recovery key configured on account");
					}
					const recoveryKey = JSON.parse(rawRecovery) as VerifiedRecoveryKey;
					if (
						!constantTimeEqual(
							TEXT_ENCODER.encode(recoveryKey.kid),
							TEXT_ENCODER.encode(verified.thumbprint),
						)
					) {
						throw hubError("forbidden", 403, "DPoP key does not match account recovery key");
					}
					const entryRows = queryAll<{ entry_json: string }>(
						storage.sql,
						`SELECT entry_json FROM membership_entries ORDER BY seq ASC`,
					);
					const wrapRows = queryAll<KeyWrapRow>(
						storage.sql,
						`SELECT * FROM key_wraps WHERE recipient_kind = 'recovery' ORDER BY epoch ASC`,
					);
					return {
						recoveryKey,
						entries: entryRows.map((row) => JSON.parse(row.entry_json) as SignedMembershipEntry),
						wraps: wrapRows.map(rowToWrap),
					};
				});
			});
		},
	};
}
