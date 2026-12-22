import type { Database } from "bun:sqlite";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import type { StreamRecord } from "./storage.ts";

const SECRET_CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
	"botToken",
	"signingSecret",
	"privateKey",
	"webhookSecret",
	"accessToken",
	"installationToken",
	"appToken",
	"apiKey",
	"secret",
	"appSecret",
	"verifyToken",
	"socketForwardingSecret",
]);

export function stripSecretCredentials(
	credentials: Readonly<Record<string, string>>,
): Record<string, string> {
	const sanitized: Record<string, string> = {};
	for (const [key, value] of Object.entries(credentials)) {
		if (!SECRET_CREDENTIAL_KEYS.has(key)) sanitized[key] = value;
	}
	return sanitized;
}

const STREAM_LEASE_ALTER_STATEMENTS: readonly (readonly [string, string])[] = [
	["lease_owner", "ALTER TABLE channel_streams ADD COLUMN lease_owner TEXT"],
	["lease_expires_at", "ALTER TABLE channel_streams ADD COLUMN lease_expires_at INTEGER"],
	[
		"retry_attempt",
		"ALTER TABLE channel_streams ADD COLUMN retry_attempt INTEGER NOT NULL DEFAULT 0",
	],
	["next_attempt_at", "ALTER TABLE channel_streams ADD COLUMN next_attempt_at INTEGER"],
];

export function ensureStreamLeaseColumns(db: Database): void {
	const existing = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(channel_streams)")
			.all()
			.map((row) => row.name),
	);
	for (const [col, ddl] of STREAM_LEASE_ALTER_STATEMENTS) {
		if (!existing.has(col)) db.exec(ddl);
	}
}

export function loadChannelStreams(db: Database, target: Map<string, StreamRecord>): void {
	for (const r of db
		.query<
			{
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				from_thread_id: string | null;
				kind: string;
				received_revision: number;
				applied_revision: number;
				closed: number;
				open_digest: string;
				close_digest: string | null;
				body_sealed: Uint8Array | null;
				split_ids_json: string;
				sent_ids_json: string;
				updated_at: number;
				lease_owner: string | null;
				lease_expires_at: number | null;
				retry_attempt: number;
				next_attempt_at: number | null;
			},
			[]
		>("SELECT * FROM channel_streams")
		.all()) {
		target.set(r.outbound_id, {
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			fromThreadId: r.from_thread_id,
			kind: r.kind as StreamRecord["kind"],
			receivedRevision: r.received_revision,
			appliedRevision: r.applied_revision,
			closed: r.closed === 1,
			openDigest: r.open_digest,
			closeDigest: r.close_digest,
			bodySealed: r.body_sealed === null ? null : toOwnedBytes(r.body_sealed),
			splitIds: JSON.parse(r.split_ids_json) as readonly string[],
			sentIds: JSON.parse(r.sent_ids_json) as readonly string[],
			updatedAt: r.updated_at,
			leaseOwner: r.lease_owner,
			leaseExpiresAt: r.lease_expires_at,
			retryAttempt: r.retry_attempt,
			nextAttemptAt: r.next_attempt_at,
		});
	}
}

export function upsertChannelStream(db: Database, v: StreamRecord): void {
	db.query(
		`INSERT OR REPLACE INTO channel_streams(
			outbound_id, binding_id, conversation_id, from_thread_id, kind,
			received_revision, applied_revision, closed, open_digest, close_digest,
			body_sealed, split_ids_json, sent_ids_json, updated_at,
			lease_owner, lease_expires_at, retry_attempt, next_attempt_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		v.outboundId,
		v.bindingId,
		v.conversationId,
		v.fromThreadId,
		v.kind,
		v.receivedRevision,
		v.appliedRevision,
		v.closed ? 1 : 0,
		v.openDigest,
		v.closeDigest,
		v.bodySealed,
		JSON.stringify(v.splitIds),
		JSON.stringify(v.sentIds),
		v.updatedAt,
		v.leaseOwner ?? null,
		v.leaseExpiresAt ?? null,
		v.retryAttempt ?? 0,
		v.nextAttemptAt ?? null,
	);
}
