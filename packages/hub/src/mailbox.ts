import {
	base64UrlEncode,
	type CryptoBytes,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import {
	hubLimits,
	MAILBOX_LIFETIME_SECONDS,
	type MailAckStatus,
	mailAckCodes,
} from "@hudson/protocol/hub";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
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

interface MailPutInput {
	readonly hostId: string;
	readonly requestId: string;
	readonly senderPrincipal: string;
	readonly audience: "host" | "device";
	readonly threadId?: string;
	readonly placementEpoch?: number;
	readonly sealed: Uint8Array;
	readonly ttlSeconds?: number;
	readonly isHostOnline?: boolean;
}

type MailPutOutcome =
	| {
			readonly kind: "queued" | "duplicate";
			readonly mailId: string;
			readonly hostId: string;
			readonly requestId: string;
			readonly wakeNeeded: boolean;
	  }
	| {
			readonly kind: "settled";
			readonly hostId: string;
			readonly requestId: string;
			readonly status: MailAckStatus;
			readonly code: number;
			readonly detail?: Readonly<Record<string, unknown>>;
	  };

interface OfferedMailItem {
	readonly mailId: string;
	readonly hostId: string;
	readonly requestId: string;
	readonly threadId?: string;
	readonly placementEpoch?: number;
	readonly sealed: CryptoBytes;
}

interface MailReceiptRecord {
	readonly hostId: string;
	readonly requestId: string;
	readonly status: MailAckStatus;
	readonly code: number;
	readonly detail?: Readonly<Record<string, unknown>>;
	readonly settledAt: number;
}

interface MailboxHooks {
	readonly onWakeOfflineHost?: (hostId: string, reason: string) => Effect.Effect<void>;
}

export interface MailboxServiceApi {
	readonly putMail: (input: MailPutInput) => Effect.Effect<MailPutOutcome, HubError>;
	readonly withdrawMail: (params: {
		readonly hostId: string;
		readonly requestId: string;
		readonly senderPrincipal: string;
	}) => Effect.Effect<{ readonly withdrawn: boolean }, HubError>;
	readonly offerPendingForHost: (params: {
		readonly hostId: string;
		readonly connId: string;
		readonly limit?: number;
	}) => Effect.Effect<readonly OfferedMailItem[], HubError>;
	readonly ackMail: (params: {
		readonly hostId: string;
		readonly connId: string;
		readonly requestId: string;
		readonly status: MailAckStatus;
		readonly detail?: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<MailReceiptRecord, HubError>;
	readonly lookupReceipt: (params: {
		readonly hostId: string;
		readonly requestId: string;
	}) => Effect.Effect<
		| { readonly state: "pending"; readonly hostId: string; readonly requestId: string }
		| { readonly state: "settled"; readonly receipt: MailReceiptRecord }
		| { readonly state: "not_found" },
		HubError
	>;
	readonly repointThreadMail: (params: {
		readonly threadId: string;
		readonly fromHostId: string;
		readonly toHostId: string;
		readonly nextEpoch: number;
	}) => Effect.Effect<number, HubError>;
	readonly putConnectorCallback: (params: {
		readonly hostId: string;
		readonly state: string;
		readonly recipientId: string;
		readonly sealed: Uint8Array;
	}) => Effect.Effect<{ readonly requestId: string; readonly accepted: boolean }, HubError>;
	readonly countPendingForHost: (hostId: string) => Effect.Effect<number, HubError>;
	readonly expirePendingMail: () => Effect.Effect<number, HubError>;
}

interface MailItemRow extends Record<string, unknown> {
	readonly mail_id: string;
	readonly host_id: string;
	readonly request_id: string;
	readonly sender_principal: string;
	readonly audience: string;
	readonly thread_id: string | null;
	readonly placement_epoch: number | null;
	readonly digest: string;
	readonly sealed: unknown;
	readonly state: string;
	readonly offered_conn: string | null;
	readonly created_at: number;
	readonly expires_at: number;
	readonly updated_at: number;
}

interface MailReceiptRow extends Record<string, unknown> {
	readonly host_id: string;
	readonly request_id: string;
	readonly digest: string;
	readonly status: MailAckStatus;
	readonly code: number;
	readonly detail_json: string | null;
	readonly settled_at: number;
	readonly expires_at: number;
}

function mailDigest(hostId: string, requestId: string, sealed: Uint8Array): string {
	const header = new TextEncoder().encode(`${hostId}\0${requestId}\0`);
	const buf = new Uint8Array(header.byteLength + sealed.byteLength);
	buf.set(header, 0);
	buf.set(sealed, header.byteLength);
	return base64UrlEncode(sha256(buf));
}

const CONNECTOR_CALLBACK_MAX_PENDING_PER_HOST = 64;

export function makeMailboxService(
	storage: DurableStoragePort,
	hooks: MailboxHooks = {},
): MailboxServiceApi {
	const putMailWithCap = (
		input: MailPutInput,
		pendingCap?: { readonly requestPrefix: string; readonly maxPending: number },
	): Effect.Effect<MailPutOutcome, HubError> =>
		Effect.gen(function* () {
			if (input.sealed.byteLength === 0 || input.sealed.byteLength > hubLimits.maxMailItem) {
				return yield* Effect.fail(
					hubError(
						"payload_too_large",
						413,
						`Sealed mail item must be 1..${hubLimits.maxMailItem} bytes`,
					),
				);
			}
			const nowMs = yield* Clock.currentTimeMillis;
			const ttlSeconds = Math.min(
				MAILBOX_LIFETIME_SECONDS,
				Math.max(1, input.ttlSeconds ?? MAILBOX_LIFETIME_SECONDS),
			);
			const expiresAt = nowMs + ttlSeconds * 1000;
			const digest = mailDigest(input.hostId, input.requestId, input.sealed);

			const outcome = yield* runTx(storage, (): MailPutOutcome => {
				const settled = queryOne<MailReceiptRow>(
					storage.sql,
					`SELECT * FROM mail_receipts WHERE host_id = ? AND request_id = ?`,
					input.hostId,
					input.requestId,
				);
				if (settled) {
					if (settled.digest !== digest) {
						throw hubError("conflict", 409, "Request ID already settled with different payload");
					}
					return {
						kind: "settled",
						hostId: settled.host_id,
						requestId: settled.request_id,
						status: settled.code as MailAckStatus,
						code: settled.code,
						...(settled.detail_json !== null
							? { detail: JSON.parse(settled.detail_json) as Readonly<Record<string, unknown>> }
							: {}),
					};
				}

				const existing = queryOne<MailItemRow>(
					storage.sql,
					`SELECT * FROM mail_items WHERE host_id = ? AND request_id = ?`,
					input.hostId,
					input.requestId,
				);
				if (existing) {
					if (existing.digest !== digest) {
						throw hubError("conflict", 409, "Request ID already queued with different payload");
					}
					return {
						kind: "duplicate",
						mailId: existing.mail_id,
						hostId: existing.host_id,
						requestId: existing.request_id,
						wakeNeeded: input.isHostOnline === false,
					};
				}

				if (pendingCap) {
					// invariant(AD-16): cap pending anonymous connector callbacks per host atomically inside the insert transaction
					const pending = queryOne<{ count: number }>(
						storage.sql,
						`SELECT COUNT(*) AS count FROM mail_items
						 WHERE host_id = ? AND request_id LIKE ? AND expires_at > ?`,
						input.hostId,
						`${pendingCap.requestPrefix}%`,
						nowMs,
					);
					if ((pending?.count ?? 0) >= pendingCap.maxPending) {
						throw hubError(
							"rate_limited",
							429,
							`Pending connector callback limit (${pendingCap.maxPending}) exceeded for host`,
						);
					}
				}

				const mailId = `mail_${base64UrlEncode(randomBytes(12))}`;
				execRun(
					storage.sql,
					`INSERT INTO mail_items (
						mail_id, host_id, request_id, sender_principal, audience, thread_id,
						placement_epoch, digest, sealed, state, offered_conn, created_at, expires_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)`,
					mailId,
					input.hostId,
					input.requestId,
					input.senderPrincipal,
					input.audience,
					input.threadId ?? null,
					input.placementEpoch ?? null,
					digest,
					toSqlBlob(input.sealed),
					nowMs,
					expiresAt,
					nowMs,
				);
				return {
					kind: "queued",
					mailId,
					hostId: input.hostId,
					requestId: input.requestId,
					wakeNeeded: input.isHostOnline === false,
				};
			});

			if (outcome.kind !== "settled" && outcome.wakeNeeded && hooks.onWakeOfflineHost) {
				yield* hooks.onWakeOfflineHost(input.hostId, "mail");
			}
			return outcome;
		});

	return {
		putMail(input) {
			return putMailWithCap(input);
		},

		withdrawMail(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const existing = queryOne<MailItemRow>(
						storage.sql,
						`SELECT * FROM mail_items WHERE host_id = ? AND request_id = ?`,
						params.hostId,
						params.requestId,
					);
					if (!existing) return { withdrawn: false };
					if (existing.sender_principal !== params.senderPrincipal) {
						throw hubError("forbidden", 403, "Only mail sender can withdraw");
					}
					execRun(storage.sql, `DELETE FROM mail_items WHERE mail_id = ?`, existing.mail_id);
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO mail_receipts
							(host_id, request_id, digest, status, code, detail_json, settled_at, expires_at)
						 VALUES (?, ?, ?, 'invalid', ?, ?, ?, ?)`,
						existing.host_id,
						existing.request_id,
						existing.digest,
						mailAckCodes.invalid,
						JSON.stringify({ withdrawn: true }),
						nowMs,
						existing.expires_at,
					);
					return { withdrawn: true };
				});
			});
		},

		offerPendingForHost(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const limit = Math.max(1, Math.min(params.limit ?? 64, 128));
				return yield* runTx(storage, () => {
					const rows = queryAll<MailItemRow>(
						storage.sql,
						`SELECT * FROM mail_items
						 WHERE host_id = ? AND state IN ('pending', 'offered') AND expires_at > ?
						   AND NOT (state = 'offered' AND offered_conn = ?)
						 ORDER BY created_at ASC
						 LIMIT ?`,
						params.hostId,
						nowMs,
						params.connId,
						limit,
					);
					const items: OfferedMailItem[] = [];
					for (const row of rows) {
						if (row.sealed === null) continue;
						execRun(
							storage.sql,
							`UPDATE mail_items SET state = 'offered', offered_conn = ?, updated_at = ? WHERE mail_id = ?`,
							params.connId,
							nowMs,
							row.mail_id,
						);
						items.push({
							mailId: row.mail_id,
							hostId: row.host_id,
							requestId: row.request_id,
							...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
							...(row.placement_epoch !== null ? { placementEpoch: row.placement_epoch } : {}),
							sealed: fromSqlBlob(row.sealed),
						});
					}
					return items;
				});
			});
		},

		ackMail(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					// invariant(AD-13): MAIL_ACK requires a currently offered item for this host/connection
					const item = queryOne<MailItemRow>(
						storage.sql,
						`SELECT * FROM mail_items WHERE host_id = ? AND request_id = ?`,
						params.hostId,
						params.requestId,
					);
					if (item?.state !== "offered" || item.offered_conn !== params.connId) {
						throw hubError("precondition_failed", 412, "MAIL_ACK does not match an offered item");
					}
					const code = params.status;
					execRun(storage.sql, `DELETE FROM mail_items WHERE mail_id = ?`, item.mail_id);
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO mail_receipts
							(host_id, request_id, digest, status, code, detail_json, settled_at, expires_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						item.host_id,
						item.request_id,
						item.digest,
						String(params.status),
						code,
						params.detail !== undefined ? JSON.stringify(params.detail) : null,
						nowMs,
						item.expires_at,
					);
					return {
						hostId: item.host_id,
						requestId: item.request_id,
						status: params.status,
						code,
						...(params.detail !== undefined ? { detail: params.detail } : {}),
						settledAt: nowMs,
					};
				});
			});
		},

		lookupReceipt(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const settled = queryOne<MailReceiptRow>(
						storage.sql,
						`SELECT * FROM mail_receipts WHERE host_id = ? AND request_id = ?`,
						params.hostId,
						params.requestId,
					);
					if (settled) {
						return {
							state: "settled" as const,
							receipt: {
								hostId: settled.host_id,
								requestId: settled.request_id,
								status: settled.code as MailAckStatus,
								code: settled.code,
								...(settled.detail_json !== null
									? { detail: JSON.parse(settled.detail_json) as Readonly<Record<string, unknown>> }
									: {}),
								settledAt: settled.settled_at,
							},
						};
					}
					const pending = queryOne<{ expires_at: number }>(
						storage.sql,
						`SELECT expires_at FROM mail_items WHERE host_id = ? AND request_id = ?`,
						params.hostId,
						params.requestId,
					);
					if (pending && pending.expires_at > nowMs) {
						return {
							state: "pending" as const,
							hostId: params.hostId,
							requestId: params.requestId,
						};
					}
					return { state: "not_found" as const };
				});
			});
		},

		repointThreadMail(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () =>
					execRun(
						storage.sql,
						`UPDATE mail_items
						 SET host_id = ?, placement_epoch = ?, state = 'pending', offered_conn = NULL, updated_at = ?
						 WHERE thread_id = ? AND host_id = ? AND (placement_epoch IS NULL OR placement_epoch < ?)`,
						params.toHostId,
						params.nextEpoch,
						nowMs,
						params.threadId,
						params.fromHostId,
						params.nextEpoch,
					),
				);
			});
		},

		putConnectorCallback(params) {
			return Effect.gen(function* () {
				const requestId = `oauth_${base64UrlEncode(
					sha256(
						new TextEncoder().encode(
							`hudson/connector-callback/v1\0${params.hostId}\0${params.state}`,
						),
					),
				).slice(0, 24)}`;
				const result = yield* putMailWithCap(
					{
						hostId: params.hostId,
						requestId,
						senderPrincipal: params.recipientId,
						audience: "host",
						sealed: toOwnedBytes(params.sealed),
						ttlSeconds: 600,
					},
					{
						requestPrefix: "oauth_",
						maxPending: CONNECTOR_CALLBACK_MAX_PENDING_PER_HOST,
					},
				);
				return {
					requestId,
					accepted: result.kind === "queued" || result.kind === "duplicate",
				};
			});
		},

		countPendingForHost(hostId) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<{ count: number }>(
						storage.sql,
						`SELECT COUNT(*) AS count FROM mail_items WHERE host_id = ? AND expires_at > ?`,
						hostId,
						nowMs,
					);
					return row?.count ?? 0;
				});
			});
		},

		expirePendingMail() {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const expired = queryAll<MailItemRow>(
						storage.sql,
						`SELECT * FROM mail_items WHERE expires_at <= ?`,
						nowMs,
					);
					for (const item of expired) {
						execRun(storage.sql, `DELETE FROM mail_items WHERE mail_id = ?`, item.mail_id);
						execRun(
							storage.sql,
							`INSERT OR REPLACE INTO mail_receipts
								(host_id, request_id, digest, status, code, detail_json, settled_at, expires_at)
							 VALUES (?, ?, ?, 'expired', ?, NULL, ?, ?)`,
							item.host_id,
							item.request_id,
							item.digest,
							mailAckCodes.expired,
							nowMs,
							nowMs + 86_400_000,
						);
					}
					execRun(storage.sql, `DELETE FROM mail_receipts WHERE expires_at <= ?`, nowMs);
					return expired.length;
				});
			});
		},
	};
}
