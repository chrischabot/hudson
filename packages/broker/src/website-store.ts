import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { constantTimeEqual, hexEncode, hmacSha256 } from "@hudson/protocol/crypto";
import type { BrokerLedgerService } from "./ledger.ts";

export const WEBSITE_DDL = `
CREATE TABLE IF NOT EXISTS broker_website_job (
	job_id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	operation TEXT NOT NULL,
	version INTEGER NOT NULL,
	job_state TEXT NOT NULL,
	effect_state TEXT NOT NULL,
	attempts INTEGER NOT NULL,
	misses INTEGER NOT NULL,
	input_json TEXT NOT NULL,
	evidence_json TEXT NOT NULL,
	result_json TEXT,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_broker_website_job_thread ON broker_website_job (thread_id, call_id);


CREATE TABLE IF NOT EXISTS broker_website_document (
	id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	payload TEXT NOT NULL,
	signature TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS broker_website_revision (
	name TEXT NOT NULL,
	version INTEGER NOT NULL,
	owner_thread_id TEXT NOT NULL,
	draft_id TEXT NOT NULL UNIQUE,
	scope TEXT NOT NULL,
	program_json TEXT NOT NULL,
	digest TEXT NOT NULL,
	signature TEXT NOT NULL,
	published_at INTEGER NOT NULL,
	PRIMARY KEY(name, version)
) STRICT;
`;

const encoder = new TextEncoder();
export function signWebsiteData(key: Uint8Array, data: unknown): string {
	return hexEncode(hmacSha256(key, encoder.encode(canonicalJson(["hudson.website/1", data]))));
}
export function authenticWebsiteData(key: Uint8Array, data: unknown, signature: string) {
	return constantTimeEqual(encoder.encode(signWebsiteData(key, data)), encoder.encode(signature));
}
type Kind = "recording" | "draft";
export function storeWebsiteDocument(
	ledger: BrokerLedgerService,
	key: Uint8Array,
	threadId: string,
	kind: Kind,
	data: unknown,
) {
	const payload = canonicalJson(data);
	const id = `${kind}_${sha256Hex(canonicalJson([threadId, kind, payload]))}`;
	const signature = signWebsiteData(key, [id, threadId, kind, payload]);
	return ledger.withTx((db) => {
		db.query(
			"INSERT INTO broker_website_document(id,thread_id,kind,payload,signature) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
		).run(id, threadId, kind, payload, signature);
		return id;
	});
}
export function readWebsiteDocument(
	ledger: BrokerLedgerService,
	key: Uint8Array,
	threadId: string,
	kind: Kind,
	id: unknown,
): unknown {
	if (typeof id !== "string") return;
	const row = ledger.db
		.query<{ payload: string; signature: string }, [string, string, string]>(
			"SELECT payload,signature FROM broker_website_document WHERE id=? AND thread_id=? AND kind=?",
		)
		.get(id, threadId, kind);
	if (!row || !authenticWebsiteData(key, [id, threadId, kind, row.payload], row.signature)) return;
	return JSON.parse(row.payload);
}
