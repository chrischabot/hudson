import {
	CHANNEL_MEDIA_TICKET_DOMAIN,
	CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS,
	makeChannelMediaTicketSigner,
	mediaObjectKey,
} from "@hudson/channels/attachments-edge";
import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

export { CHANNEL_MEDIA_TICKET_DOMAIN, CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS, mediaObjectKey };

interface BlobGrantPart {
	readonly partNumber: number;
	readonly etag: string;
}

interface BlobGrantRecord {
	readonly blobId: string;
	readonly accountId: string;
	readonly r2Key: string;
	readonly generation: string;
	readonly leaseId: string;
	readonly expectedBytes: number;
	readonly expectedParts: number;
	readonly uploadId?: string;
	readonly parts: readonly BlobGrantPart[];
	readonly complete: boolean;
	readonly deleted: boolean;
	readonly createdAt: number;
	readonly expiresAt: number;
}

interface KeptBlobRecord {
	readonly keptId: string;
	readonly hostId: string;
	readonly threadId?: string;
	readonly placementEpoch: number;
	readonly r2Key: string;
	readonly byteLength: number;
	readonly sha256: string;
	readonly createdAt: number;
	readonly expiresAt: number | null;
}

export interface BlobServiceApi {
	readonly createGrant: (params: {
		readonly accountId: string;
		readonly expectedBytes: number;
		readonly expectedParts: number;
		readonly ttlSeconds?: number;
	}) => Effect.Effect<BlobGrantRecord, HubError>;
	readonly getGrant: (blobId: string) => Effect.Effect<BlobGrantRecord | undefined, HubError>;
	readonly recordUploadStart: (params: {
		readonly blobId: string;
		readonly leaseId: string;
		readonly uploadId: string;
	}) => Effect.Effect<BlobGrantRecord, HubError>;
	readonly recordPart: (params: {
		readonly blobId: string;
		readonly leaseId: string;
		readonly partNumber: number;
		readonly etag: string;
	}) => Effect.Effect<BlobGrantRecord, HubError>;
	readonly completeGrant: (params: {
		readonly blobId: string;
		readonly leaseId: string;
	}) => Effect.Effect<BlobGrantRecord, HubError>;
	readonly markDeleted: (params: {
		readonly blobId: string;
		readonly leaseId: string;
	}) => Effect.Effect<BlobGrantRecord, HubError>;
	readonly retainKeptBlob: (params: {
		readonly hostId: string;
		readonly threadId?: string;
		readonly placementEpoch: number;
		readonly r2Key: string;
		readonly byteLength: number;
		readonly sha256: string;
		readonly expiresAt?: number | null;
	}) => Effect.Effect<KeptBlobRecord, HubError>;
	readonly listKeptBlobsForHost: (
		hostId: string,
	) => Effect.Effect<readonly KeptBlobRecord[], HubError>;
	readonly releaseKeptBlobsBelowEpoch: (params: {
		readonly threadId: string;
		readonly minEpoch: number;
	}) => Effect.Effect<readonly KeptBlobRecord[], HubError>;
	readonly mintChannelMediaTicket: (params: {
		readonly accountId: string;
		readonly secret: string;
		readonly origin: string;
		readonly hash: string;
		readonly ttlMs?: number;
	}) => Effect.Effect<string, HubError>;
	readonly verifyChannelMediaTicket: (params: {
		readonly accountId: string;
		readonly secret: string;
		readonly hash: string;
		readonly query: URLSearchParams;
	}) => Effect.Effect<string | null, HubError>;
}

interface BlobGrantRow extends Record<string, unknown> {
	readonly blob_id: string;
	readonly account_id: string;
	readonly r2_key: string;
	readonly generation: string;
	readonly lease_id: string;
	readonly expected_bytes: number;
	readonly expected_parts: number;
	readonly upload_id: string | null;
	readonly parts_json: string;
	readonly complete: number;
	readonly deleted: number;
	readonly created_at: number;
	readonly expires_at: number;
}

interface KeptBlobRow extends Record<string, unknown> {
	readonly kept_id: string;
	readonly host_id: string;
	readonly thread_id: string | null;
	readonly placement_epoch: number;
	readonly r2_key: string;
	readonly byte_length: number;
	readonly sha256: string;
	readonly created_at: number;
	readonly expires_at: number | null;
}

function rowToGrant(row: BlobGrantRow): BlobGrantRecord {
	return {
		blobId: row.blob_id,
		accountId: row.account_id,
		r2Key: row.r2_key,
		generation: row.generation,
		leaseId: row.lease_id,
		expectedBytes: row.expected_bytes,
		expectedParts: row.expected_parts,
		...(row.upload_id !== null ? { uploadId: row.upload_id } : {}),
		parts: JSON.parse(row.parts_json) as BlobGrantPart[],
		complete: row.complete === 1,
		deleted: row.deleted === 1,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
	};
}

function rowToKept(row: KeptBlobRow): KeptBlobRecord {
	return {
		keptId: row.kept_id,
		hostId: row.host_id,
		...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
		placementEpoch: row.placement_epoch,
		r2Key: row.r2_key,
		byteLength: row.byte_length,
		sha256: row.sha256,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
	};
}

export function makeBlobService(storage: DurableStoragePort): BlobServiceApi {
	return {
		createGrant(params) {
			return Effect.gen(function* () {
				if (params.expectedBytes <= 0 || params.expectedParts <= 0) {
					return yield* Effect.fail(hubError("invalid_request", 400, "Invalid blob grant bounds"));
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const blobId = `blb_${base64UrlEncode(randomBytes(16))}`;
				const generation = base64UrlEncode(randomBytes(12));
				const leaseId = base64UrlEncode(randomBytes(12));
				const r2Key = `blobs/${params.accountId}/${blobId}`;
				const expiresAt = nowMs + (params.ttlSeconds ?? 3600) * 1000;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT INTO blob_grants (
							blob_id, account_id, r2_key, generation, lease_id, expected_bytes, expected_parts,
							upload_id, parts_json, complete, deleted, created_at, expires_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', 0, 0, ?, ?)`,
						blobId,
						params.accountId,
						r2Key,
						generation,
						leaseId,
						params.expectedBytes,
						params.expectedParts,
						nowMs,
						expiresAt,
					);
					const row = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						blobId,
					);
					if (!row) throw hubError("storage_error", 500, "Missing created blob grant");
					return rowToGrant(row);
				});
			});
		},

		getGrant(blobId) {
			return runTx(storage, () => {
				const row = queryOne<BlobGrantRow>(
					storage.sql,
					`SELECT * FROM blob_grants WHERE blob_id = ?`,
					blobId,
				);
				return row ? rowToGrant(row) : undefined;
			});
		},

		recordUploadStart(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!row || row.deleted === 1) throw hubError("not_found", 404, "Blob grant not found");
					if (row.lease_id !== params.leaseId) throw hubError("forbidden", 403, "Lease mismatch");
					if (row.expires_at <= nowMs) throw hubError("expired", 410, "Blob grant expired");
					if (row.complete === 1) throw hubError("conflict", 409, "Blob grant already completed");
					if (row.upload_id !== null && row.upload_id !== params.uploadId) {
						throw hubError("conflict", 409, "Blob upload already started");
					}
					execRun(
						storage.sql,
						`UPDATE blob_grants SET upload_id = ? WHERE blob_id = ?`,
						params.uploadId,
						params.blobId,
					);
					const updated = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing grant after upload start");
					return rowToGrant(updated);
				});
			});
		},

		recordPart(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!row || row.deleted === 1) throw hubError("not_found", 404, "Blob grant not found");
					if (row.lease_id !== params.leaseId) throw hubError("forbidden", 403, "Lease mismatch");
					if (row.expires_at <= nowMs) throw hubError("expired", 410, "Blob grant expired");
					if (row.complete === 1) throw hubError("conflict", 409, "Blob grant already completed");
					if (params.etag.trim().length === 0) {
						throw hubError("invalid_request", 400, "Blob part etag must be non-empty");
					}
					if (row.expected_parts > 1 && row.upload_id === null) {
						throw hubError("precondition_failed", 412, "Multipart blob upload has not started");
					}
					if (
						!Number.isSafeInteger(params.partNumber) ||
						params.partNumber < 1 ||
						params.partNumber > row.expected_parts
					) {
						throw hubError("invalid_request", 400, "Invalid blob part number");
					}
					const parts = JSON.parse(row.parts_json) as BlobGrantPart[];
					const filtered = parts.filter((p) => p.partNumber !== params.partNumber);
					filtered.push({ partNumber: params.partNumber, etag: params.etag });
					filtered.sort((a, b) => a.partNumber - b.partNumber);
					execRun(
						storage.sql,
						`UPDATE blob_grants SET parts_json = ? WHERE blob_id = ?`,
						JSON.stringify(filtered),
						params.blobId,
					);
					const updated = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing grant after part record");
					return rowToGrant(updated);
				});
			});
		},

		completeGrant(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!row || row.deleted === 1) throw hubError("not_found", 404, "Blob grant not found");
					if (row.lease_id !== params.leaseId) throw hubError("forbidden", 403, "Lease mismatch");
					if (row.complete === 1) return rowToGrant(row);
					if (row.expires_at <= nowMs) throw hubError("expired", 410, "Blob grant expired");
					const parts = JSON.parse(row.parts_json) as BlobGrantPart[];
					const partNumbers = new Set(parts.map((part) => part.partNumber));
					if (parts.length !== row.expected_parts || partNumbers.size !== row.expected_parts) {
						throw hubError("precondition_failed", 412, "Missing blob upload parts");
					}
					for (let part = 1; part <= row.expected_parts; part++) {
						if (!partNumbers.has(part)) {
							throw hubError("precondition_failed", 412, "Missing blob upload parts");
						}
					}
					execRun(
						storage.sql,
						`UPDATE blob_grants SET complete = 1 WHERE blob_id = ?`,
						params.blobId,
					);
					const updated = queryOne<BlobGrantRow>(
						storage.sql,
						`SELECT * FROM blob_grants WHERE blob_id = ?`,
						params.blobId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing grant after completion");
					return rowToGrant(updated);
				});
			});
		},

		markDeleted(params) {
			return runTx(storage, () => {
				const row = queryOne<BlobGrantRow>(
					storage.sql,
					`SELECT * FROM blob_grants WHERE blob_id = ?`,
					params.blobId,
				);
				if (!row) throw hubError("not_found", 404, "Blob grant not found");
				if (row.lease_id !== params.leaseId) throw hubError("forbidden", 403, "Lease mismatch");
				execRun(storage.sql, `UPDATE blob_grants SET deleted = 1 WHERE blob_id = ?`, params.blobId);
				const updated = queryOne<BlobGrantRow>(
					storage.sql,
					`SELECT * FROM blob_grants WHERE blob_id = ?`,
					params.blobId,
				);
				if (!updated) throw hubError("storage_error", 500, "Missing grant after deletion");
				return rowToGrant(updated);
			});
		},

		retainKeptBlob(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const keptId = `kept_${base64UrlEncode(randomBytes(12))}`;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT INTO kept_blobs (
							kept_id, host_id, thread_id, placement_epoch, r2_key, byte_length, sha256, created_at, expires_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						keptId,
						params.hostId,
						params.threadId ?? null,
						params.placementEpoch,
						params.r2Key,
						params.byteLength,
						params.sha256,
						nowMs,
						params.expiresAt ?? null,
					);
					return {
						keptId,
						hostId: params.hostId,
						...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
						placementEpoch: params.placementEpoch,
						r2Key: params.r2Key,
						byteLength: params.byteLength,
						sha256: params.sha256,
						createdAt: nowMs,
						expiresAt: params.expiresAt ?? null,
					};
				});
			});
		},

		listKeptBlobsForHost(hostId) {
			return runTx(storage, () => {
				const rows = queryAll<KeptBlobRow>(
					storage.sql,
					`SELECT * FROM kept_blobs WHERE host_id = ? ORDER BY created_at DESC`,
					hostId,
				);
				return rows.map(rowToKept);
			});
		},

		releaseKeptBlobsBelowEpoch(params) {
			return runTx(storage, () => {
				const rows = queryAll<KeptBlobRow>(
					storage.sql,
					`SELECT * FROM kept_blobs WHERE thread_id = ? AND placement_epoch < ?`,
					params.threadId,
					params.minEpoch,
				);
				if (rows.length > 0) {
					execRun(
						storage.sql,
						`DELETE FROM kept_blobs WHERE thread_id = ? AND placement_epoch < ?`,
						params.threadId,
						params.minEpoch,
					);
				}
				return rows.map(rowToKept);
			});
		},

		mintChannelMediaTicket(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const ttlMs = Math.min(
					CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS,
					Math.max(1_000, params.ttlMs ?? CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS),
				);
				const signer = yield* makeChannelMediaTicketSigner(params.accountId, params.secret).pipe(
					Effect.mapError((error) => hubError("invalid_request", 400, error.message)),
				);
				return yield* signer
					.mint({
						origin: params.origin,
						hash: params.hash,
						expiresAt: nowMs + ttlMs,
					})
					.pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
			});
		},

		verifyChannelMediaTicket(params) {
			return Effect.gen(function* () {
				const signer = yield* makeChannelMediaTicketSigner(params.accountId, params.secret).pipe(
					Effect.mapError((error) => hubError("forbidden", 403, error.message)),
				);
				return yield* signer
					.verify({
						hash: params.hash,
						query: params.query,
					})
					.pipe(Effect.mapError((error) => hubError("forbidden", 403, error.message)));
			});
		},
	};
}
