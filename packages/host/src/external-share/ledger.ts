import * as Effect from "effect/Effect";
import { HostStoreError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { ExternalShareAudience, ExternalShareTargetKind } from "./preflight.ts";

type ExternalShareState = "pending" | "published" | "revoking" | "revoked" | "failed";

export interface ExternalShareLedgerRow {
	readonly shareId: string;
	readonly sourceType: "brief" | "artifact" | "thread" | "review";
	readonly sourceId: string;
	readonly artifactDigest: string;
	readonly targetKind: ExternalShareTargetKind;
	readonly targetLabel: string;
	readonly audience: ExternalShareAudience;
	readonly payloadSha256: string;
	readonly externalId: string | null;
	readonly externalUrl: string | null;
	readonly revokeUrl: string | null;
	readonly approvalReceiptId: string | null;
	readonly state: ExternalShareState;
	readonly revokeDeadlineMs: number | null;
	readonly errorMessage: string | null;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
}

const EXTERNAL_SHARES_DDL = `CREATE TABLE IF NOT EXISTS external_shares (
  share_id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK(source_type IN ('brief', 'artifact', 'thread', 'review')),
  source_id TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('github-gist', 'byo-http')),
  target_label TEXT NOT NULL,
  audience TEXT NOT NULL CHECK(audience IN ('secret', 'unlisted', 'public', 'anyone_with_link')),
  payload_sha256 TEXT NOT NULL,
  external_id TEXT,
  external_url TEXT,
  revoke_url TEXT,
  approval_receipt_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending', 'published', 'revoking', 'revoked', 'failed')),
  revoke_deadline_ms INTEGER,
  error_message TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`;

const EXTERNAL_SHARES_IDX_DDL = `CREATE INDEX IF NOT EXISTS idx_external_shares_source ON external_shares(source_id, target_kind, created_ms DESC)`;

type RawRow = {
	readonly share_id: string;
	readonly source_type: "brief" | "artifact" | "thread" | "review";
	readonly source_id: string;
	readonly artifact_digest: string;
	readonly target_kind: ExternalShareTargetKind;
	readonly target_label: string;
	readonly audience: ExternalShareAudience;
	readonly payload_sha256: string;
	readonly external_id: string | null;
	readonly external_url: string | null;
	readonly revoke_url: string | null;
	readonly approval_receipt_id: string | null;
	readonly state: ExternalShareState;
	readonly revoke_deadline_ms: number | null;
	readonly error_message: string | null;
	readonly created_ms: number;
	readonly updated_ms: number;
};

function mapRow(row: RawRow): ExternalShareLedgerRow {
	return {
		shareId: row.share_id,
		sourceType: row.source_type,
		sourceId: row.source_id,
		artifactDigest: row.artifact_digest,
		targetKind: row.target_kind,
		targetLabel: row.target_label,
		audience: row.audience,
		payloadSha256: row.payload_sha256,
		externalId: row.external_id,
		externalUrl: row.external_url,
		revokeUrl: row.revoke_url,
		approvalReceiptId: row.approval_receipt_id,
		state: row.state,
		revokeDeadlineMs: row.revoke_deadline_ms,
		errorMessage: row.error_message,
		createdAtMs: row.created_ms,
		updatedAtMs: row.updated_ms,
	};
}

export interface ExternalShareLedger {
	readonly ensureSchema: () => Effect.Effect<void, HostStoreError>;
	readonly getShare: (
		shareId: string,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly listShares: (
		sourceId?: string,
	) => Effect.Effect<readonly ExternalShareLedgerRow[], HostStoreError>;
	readonly findActiveForSource: (
		sourceId: string,
		targetKind: ExternalShareTargetKind,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly reservePending: (input: {
		readonly shareId: string;
		readonly sourceType: "brief" | "artifact" | "thread" | "review";
		readonly sourceId: string;
		readonly artifactDigest: string;
		readonly targetKind: ExternalShareTargetKind;
		readonly targetLabel: string;
		readonly audience: ExternalShareAudience;
		readonly payloadSha256: string;
		readonly approvalReceiptId: string;
	}) => Effect.Effect<ExternalShareLedgerRow, HostStoreError>;
	readonly markPublished: (input: {
		readonly shareId: string;
		readonly externalId: string;
		readonly externalUrl: string;
		readonly revokeUrl?: string | undefined;
	}) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly markRevoking: (
		shareId: string,
		deadlineMs: number,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly cancelRevoking: (
		shareId: string,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly markRevoked: (
		shareId: string,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
	readonly markFailed: (
		shareId: string,
		errorMessage: string,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostStoreError>;
}

export function makeExternalShareLedger(store: HostStoreWorkerService): ExternalShareLedger {
	let initialized = false;
	const ensureSchema = (): Effect.Effect<void, HostStoreError> =>
		initialized
			? Effect.void
			: store
					.write((tx) => {
						tx.exec(EXTERNAL_SHARES_DDL);
						tx.exec(EXTERNAL_SHARES_IDX_DDL);
					})
					.pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								initialized = true;
							}),
						),
					);

	const selectOne = (shareId: string) =>
		store.read((tx) => {
			const row = tx.get<RawRow>("SELECT * FROM external_shares WHERE share_id = ?", shareId);
			return row ? mapRow(row) : undefined;
		});

	return {
		ensureSchema,
		getShare: (shareId) => ensureSchema().pipe(Effect.andThen(selectOne(shareId))),
		listShares: (sourceId) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.read((tx) =>
						(sourceId !== undefined
							? tx.all<RawRow>(
									"SELECT * FROM external_shares WHERE source_id = ? ORDER BY created_ms DESC",
									sourceId,
								)
							: tx.all<RawRow>("SELECT * FROM external_shares ORDER BY created_ms DESC LIMIT 200")
						).map(mapRow),
					),
				),
			),
		findActiveForSource: (sourceId, targetKind) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.read((tx) => {
						const row = tx.get<RawRow>(
							"SELECT * FROM external_shares WHERE source_id = ? AND target_kind = ? AND state IN ('published', 'revoking') ORDER BY created_ms DESC LIMIT 1",
							sourceId,
							targetKind,
						);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
		reservePending: (input) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							`INSERT INTO external_shares(
							  share_id, source_type, source_id, artifact_digest, target_kind, target_label,
							  audience, payload_sha256, external_id, external_url, revoke_url, approval_receipt_id,
							  state, revoke_deadline_ms, error_message, created_ms, updated_ms
							) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'pending', NULL, NULL, ?, ?)`,
							input.shareId,
							input.sourceType,
							input.sourceId,
							input.artifactDigest,
							input.targetKind,
							input.targetLabel,
							input.audience,
							input.payloadSha256,
							input.approvalReceiptId,
							nowMs,
							nowMs,
						);
						const row = tx.get<RawRow>(
							"SELECT * FROM external_shares WHERE share_id = ?",
							input.shareId,
						);
						if (!row) {
							throw new HostStoreError({
								code: "io",
								message: `Failed to insert external share ${input.shareId}`,
							});
						}
						return mapRow(row);
					}),
				),
			),
		markPublished: (input) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							"UPDATE external_shares SET state = 'published', external_id = ?, external_url = ?, revoke_url = ?, error_message = NULL, updated_ms = ? WHERE share_id = ?",
							input.externalId,
							input.externalUrl,
							input.revokeUrl ?? null,
							nowMs,
							input.shareId,
						);
						const row = tx.get<RawRow>(
							"SELECT * FROM external_shares WHERE share_id = ?",
							input.shareId,
						);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
		markRevoking: (shareId, deadlineMs) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							"UPDATE external_shares SET state = 'revoking', revoke_deadline_ms = ?, updated_ms = ? WHERE share_id = ? AND state IN ('published', 'revoking')",
							deadlineMs,
							nowMs,
							shareId,
						);
						const row = tx.get<RawRow>("SELECT * FROM external_shares WHERE share_id = ?", shareId);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
		cancelRevoking: (shareId) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							"UPDATE external_shares SET state = 'published', revoke_deadline_ms = NULL, updated_ms = ? WHERE share_id = ? AND state = 'revoking'",
							nowMs,
							shareId,
						);
						const row = tx.get<RawRow>("SELECT * FROM external_shares WHERE share_id = ?", shareId);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
		markRevoked: (shareId) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							"UPDATE external_shares SET state = 'revoked', revoke_deadline_ms = NULL, updated_ms = ? WHERE share_id = ?",
							nowMs,
							shareId,
						);
						const row = tx.get<RawRow>("SELECT * FROM external_shares WHERE share_id = ?", shareId);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
		markFailed: (shareId, errorMessage) =>
			ensureSchema().pipe(
				Effect.andThen(
					store.write((tx, nowMs) => {
						tx.run(
							"UPDATE external_shares SET state = 'failed', error_message = ?, updated_ms = ? WHERE share_id = ?",
							errorMessage,
							nowMs,
							shareId,
						);
						const row = tx.get<RawRow>("SELECT * FROM external_shares WHERE share_id = ?", shareId);
						return row ? mapRow(row) : undefined;
					}),
				),
			),
	};
}
