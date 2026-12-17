import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	BP_INLINE_BODY_THRESHOLD_BYTES,
	type BrokerMethod,
	bpMethodTable,
} from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
	BP_UNKNOWN_COMPUTER_SCRIPT,
	BP_UNKNOWN_OUTCOME,
	type BpFaultCode,
	type BrokerFault,
	brokerFault,
	makeRecordId,
} from "./errors.ts";
import { WEBSITE_DDL } from "./website-store.ts";

const BROKER_SCHEMA_VERSION = 1 as const;

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "rejected"]);

const RESUME_PROOF_EXCLUSIONS = new Set([
	"resumeAfter",
	"resumeDigest",
	"resumeToken",
	"expectedSession",
	"expectedTab",
	"requestId",
	"timeoutMs",
]);

export interface LedgerCallKey {
	readonly threadId: string;
	readonly callId: string;
	readonly controlMethod: string;
	readonly round: number;
}

interface StoredPreEffectError {
	readonly code: BpFaultCode;
	readonly message: string;
	readonly detail?: Readonly<Record<string, unknown>>;
}

export interface StoredReply {
	readonly result: unknown;
	readonly body?: Uint8Array<ArrayBuffer>;
}

type AdmitDecision =
	| { readonly kind: "admitted" }
	| { readonly kind: "replay_outcome"; readonly reply: StoredReply; readonly state: string }
	| { readonly kind: "replay_error"; readonly error: BrokerFault }
	| { readonly kind: "conflict"; readonly expectedDigest: string; readonly actualDigest: string }
	| { readonly kind: "ambiguous"; readonly state: string; readonly method: BrokerMethod };

interface BrokerRequestRow {
	readonly thread_id: string;
	readonly call_id: string;
	readonly control_method: string;
	readonly round: number;
	readonly method: string;
	readonly params_digest: string;
	readonly state: string;
	readonly outcome_json: string | null;
	readonly body_ref: string | null;
	readonly body_sha256: string | null;
	readonly body_bytes: number | null;
	readonly pre_effect_error_json: string | null;
	readonly ambiguous: number;
	readonly created_at: number;
	readonly updated_at: number;
}

interface CompletionOutboxRow {
	readonly outbox_id: string;
	readonly thread_id: string;
	readonly call_id: string;
	readonly control_method: string;
	readonly round: number;
	readonly state: string;
	readonly payload_json: string;
	readonly created_at: number;
	readonly delivered_at: number | null;
}

function stripResumeProofFields(params: unknown): unknown {
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		return params;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
		if (v === undefined || RESUME_PROOF_EXCLUSIONS.has(k)) continue;
		out[k] = v;
	}
	return out;
}

export function computeRequestDigest(method: BrokerMethod, params: unknown): string {
	const canonical = canonicalJson({ method, params: stripResumeProofFields(params) });
	return sha256Hex(canonical);
}

export function classifyAmbiguousOutcome(
	method: BrokerMethod,
	params?: Readonly<Record<string, unknown>>,
): StoredReply | BrokerFault {
	if (method === "computer.call" && params?.tool === "js") {
		return { result: BP_UNKNOWN_COMPUTER_SCRIPT };
	}
	if (method === "mcp.cancel") {
		return { result: { state: "unknown" } };
	}
	const outcomeMethods: ReadonlySet<BrokerMethod> = new Set([
		"mcp.call",
		"mcp.resume",
		"mcp.answer",
		"mcp.resources.read",
		"web.search",
		"web.fetch",
		"web.structured",
		"browser.run",
		"browser.extract",
		"browser.call",
		"browser.execute",
		"browser.tabs",
		"browser.settings",
		"browser.pay",
		"computer.call",
		"website.call",
	]);
	if (outcomeMethods.has(method)) {
		return { result: BP_UNKNOWN_OUTCOME };
	}
	return brokerFault("unavailable", { state: "outcome_unknown", method });
}

export function isSecretBearingMethod(method: BrokerMethod): boolean {
	return bpMethodTable[method].secretInlineOnly || method === "payment.linkToken";
}

function deriveOutcomeState(method: BrokerMethod, result: unknown): string {
	if (
		typeof result === "object" &&
		result !== null &&
		"state" in result &&
		typeof (result as { state?: unknown }).state === "string"
	) {
		const candidate = (result as { state: string }).state;
		if (
			method === "mcp.cancel" ||
			method === "mcp.call" ||
			method === "mcp.resume" ||
			method === "mcp.answer" ||
			method === "browser.run" ||
			method === "browser.call" ||
			method === "browser.execute" ||
			method === "browser.pay" ||
			method === "computer.call" ||
			method === "website.call" ||
			method === "web.search" ||
			method === "web.fetch" ||
			method === "web.structured"
		) {
			return candidate;
		}
	}
	return "completed";
}

const BROKER_V1_DDL = `
CREATE TABLE IF NOT EXISTS broker_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_request (
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	control_method TEXT NOT NULL,
	round INTEGER NOT NULL,
	method TEXT NOT NULL,
	params_digest TEXT NOT NULL,
	state TEXT NOT NULL,
	outcome_json TEXT,
	body_ref TEXT,
	body_sha256 TEXT,
	body_bytes INTEGER,
	pre_effect_error_json TEXT,
	ambiguous INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (thread_id, call_id, control_method, round)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_broker_request_state ON broker_request (state, updated_at);

CREATE TABLE IF NOT EXISTS broker_reply_body (
	body_key TEXT PRIMARY KEY,
	sha256 TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	bytes BLOB NOT NULL,
	created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_completion_outbox (
	outbox_id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	control_method TEXT NOT NULL,
	round INTEGER NOT NULL,
	state TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	delivered_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_broker_outbox_undelivered ON broker_completion_outbox (delivered_at, created_at);

CREATE TABLE IF NOT EXISTS broker_mcp_round (
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	round INTEGER NOT NULL,
	kind TEXT NOT NULL,
	state TEXT NOT NULL,
	server TEXT NOT NULL,
	elicitation_json TEXT,
	request_state TEXT,
	receipt_json TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (thread_id, call_id, round, kind)
) STRICT;

CREATE TABLE IF NOT EXISTS broker_mcp_task (
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	server TEXT NOT NULL,
	task_id TEXT NOT NULL,
	runner_instance_id TEXT NOT NULL,
	protocol_mode TEXT NOT NULL,
	status TEXT NOT NULL,
	round INTEGER NOT NULL,
	input_rounds INTEGER NOT NULL,
	upload_rounds INTEGER NOT NULL,
	poll_ms INTEGER NOT NULL,
	ttl_ms INTEGER,
	started_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	next_poll_at INTEGER NOT NULL,
	request_state TEXT,
	result_json TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (thread_id, call_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_broker_mcp_task_status ON broker_mcp_task (status, next_poll_at);

CREATE TABLE IF NOT EXISTS broker_oauth_grant (
	server TEXT NOT NULL,
	issuer TEXT NOT NULL,
	resource TEXT NOT NULL,
	client_id TEXT,
	redirect_uri TEXT,
	token_endpoint TEXT,
	state_nonce TEXT,
	code_verifier TEXT,
	access_token_sealed BLOB,
	refresh_token_sealed BLOB,
	scopes_json TEXT NOT NULL,
	expires_at INTEGER,
	revoked_at INTEGER,
	discovery_ttl_ms INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (server, issuer, resource)
) STRICT;

CREATE TABLE IF NOT EXISTS broker_catalogue_source (
	source_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	revision TEXT NOT NULL,
	cards_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_skill_revision (
	rev TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	scope TEXT NOT NULL,
	origin TEXT NOT NULL,
	author_thread_id TEXT,
	provenance_sig TEXT,
	description TEXT NOT NULL,
	content_sha256 TEXT NOT NULL,
	files_json TEXT NOT NULL,
	manifest_json TEXT NOT NULL,
	retired INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_skill_binding (
	scope TEXT NOT NULL,
	scope_ref TEXT NOT NULL,
	name TEXT NOT NULL,
	rev TEXT NOT NULL,
	record_id TEXT NOT NULL,
	previous_rev TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (scope, scope_ref, name)
) STRICT;

CREATE TABLE IF NOT EXISTS broker_skill_pin (
	thread_id TEXT NOT NULL,
	name TEXT NOT NULL,
	rev TEXT NOT NULL,
	call_id TEXT NOT NULL,
	pinned_at INTEGER NOT NULL,
	PRIMARY KEY (thread_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS broker_payment_submission (
	thread_id TEXT NOT NULL,
	envelope_id TEXT NOT NULL,
	state TEXT NOT NULL,
	call_id TEXT NOT NULL,
	expected_digest TEXT NOT NULL,
	expected_total_minor INTEGER NOT NULL,
	expected_currency TEXT NOT NULL,
	expected_merchant TEXT,
	rail TEXT,
	spend_request_id TEXT,
	idempotency_key TEXT,
	receipt_json TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (thread_id, envelope_id)
) STRICT;

${WEBSITE_DDL}

CREATE TABLE IF NOT EXISTS broker_browser_step (
	step_key TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL,
	call_id TEXT NOT NULL,
	step_index INTEGER NOT NULL,
	params_digest TEXT NOT NULL,
	state TEXT NOT NULL,
	result_json TEXT,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_profile_lease (
	profile TEXT PRIMARY KEY,
	owner_thread TEXT NOT NULL,
	owner_call TEXT NOT NULL,
	revision INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_profile_metadata (
	profile TEXT PRIMARY KEY,
	current_revision INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_secret_metadata (
	handle TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	vault_id TEXT NOT NULL,
	vault_name TEXT NOT NULL,
	item_id TEXT NOT NULL,
	title TEXT NOT NULL,
	category TEXT NOT NULL,
	scope TEXT NOT NULL DEFAULT 'account',
	owner_thread_id TEXT,
	origins_json TEXT NOT NULL,
	meta_json TEXT NOT NULL,
	fetched_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_vault_secret (
	item_id TEXT PRIMARY KEY,
	handle TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	category TEXT NOT NULL,
	scope TEXT NOT NULL,
	owner_thread_id TEXT,
	origins_json TEXT NOT NULL,
	username_hint TEXT,
	card_hint_json TEXT,
	has_totp INTEGER NOT NULL DEFAULT 0,
	field_labels_json TEXT NOT NULL,
	tags_json TEXT NOT NULL,
	sealed_value BLOB NOT NULL,
	sealed_username BLOB,
	sealed_totp BLOB,
	sealed_card BLOB,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_secret_refresh (
	provider TEXT PRIMARY KEY,
	refreshed_at INTEGER NOT NULL,
	stale INTEGER NOT NULL DEFAULT 0,
	last_error TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS broker_thread_placement (
	thread_id TEXT PRIMARY KEY,
	placement_epoch INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS broker_ticket_nonce (
	nonce TEXT PRIMARY KEY,
	expires_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_broker_ticket_nonce_exp ON broker_ticket_nonce (expires_at_ms);
`;

export interface BrokerLedgerService {
	readonly db: Database;
	readonly path: string;
	readonly withTx: <A>(fn: (db: Database) => A) => Effect.Effect<A, BrokerFault>;
	readonly admitOrReplay: (
		key: LedgerCallKey,
		method: BrokerMethod,
		paramsDigest: string,
		options?: { readonly isResume?: boolean },
	) => Effect.Effect<AdmitDecision, BrokerFault>;
	readonly commitOutcome: (
		key: LedgerCallKey,
		method: BrokerMethod,
		reply: StoredReply,
		options?: { readonly forceState?: string },
	) => Effect.Effect<{ readonly applied: boolean; readonly state: string }, BrokerFault>;
	readonly commitPreEffectError: (
		key: LedgerCallKey,
		error: BrokerFault,
	) => Effect.Effect<{ readonly applied: boolean }, BrokerFault>;
	readonly recoverRunningAsAmbiguous: () => Effect.Effect<number, BrokerFault>;
	readonly readRequest: (key: LedgerCallKey) => Effect.Effect<BrokerRequestRow | undefined>;
	readonly listPendingOutbox: (limit?: number) => Effect.Effect<readonly CompletionOutboxRow[]>;
	readonly ackOutbox: (outboxId: string) => Effect.Effect<void>;
	readonly hasSecretReplyBodyCached: () => Effect.Effect<boolean>;
	readonly getPlacementEpoch: (threadId: string) => Effect.Effect<number | undefined>;
	readonly setPlacementEpoch: (threadId: string, epoch: number) => Effect.Effect<void, BrokerFault>;
	readonly hasTicketNonce: (nonce: string, nowMs: number) => Effect.Effect<boolean>;
	readonly recordTicketNonce: (
		nonce: string,
		expiresAtMs: number,
		nowMs: number,
	) => Effect.Effect<boolean, BrokerFault>;
}

export class BrokerLedger extends Context.Service<BrokerLedger, BrokerLedgerService>()(
	"@hudson/broker/BrokerLedger",
) {}

function configureBrokerDatabase(db: Database, nowMs: number): void {
	db.exec("PRAGMA trusted_schema = 0");
	db.exec("PRAGMA cell_size_check = 1");
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = FULL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(BROKER_V1_DDL);
	db.query(
		"INSERT INTO broker_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO NOTHING",
	).run(String(BROKER_SCHEMA_VERSION));
	db.query(
		"INSERT INTO broker_meta (key, value) VALUES ('initialized_at', ?) ON CONFLICT(key) DO NOTHING",
	).run(String(nowMs));
}

function openBrokerLedgerDatabase(path: string, nowMs: number): Database {
	if (path !== ":memory:") {
		try {
			ensurePrivateDirectorySync(dirname(path), { recursive: true });
		} catch {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
	}
	const db = new Database(path, { create: true, strict: false });
	try {
		if (path !== ":memory:") chmodSync(path, 0o600);
		configureBrokerDatabase(db, nowMs);
	} catch (cause) {
		db.close();
		throw cause;
	}
	return db;
}

export function makeBrokerLedger(
	path: string,
): Effect.Effect<BrokerLedgerService, BrokerFault, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const db = yield* Effect.try({
				try: () => openBrokerLedgerDatabase(path, nowMs),
				catch: (cause) =>
					brokerFault(
						"unavailable",
						{ path },
						{ message: `Failed to open broker ledger: ${String(cause)}`, cause },
					),
			});

			const runInImmediateTx = <A>(fn: (database: Database) => A): A => {
				db.exec("BEGIN IMMEDIATE");
				try {
					const out = fn(db);
					db.exec("COMMIT");
					return out;
				} catch (error) {
					try {
						db.exec("ROLLBACK");
					} catch {}
					throw error;
				}
			};

			const withTx = <A>(fn: (database: Database) => A): Effect.Effect<A, BrokerFault> =>
				Effect.try({
					try: () => runInImmediateTx(fn),
					catch: (cause) =>
						cause instanceof Error && cause.name === "BrokerFault"
							? (cause as BrokerFault)
							: brokerFault("internal", undefined, {
									message: cause instanceof Error ? cause.message : String(cause),
									cause,
								}),
				});

			const loadBody = (
				database: Database,
				bodyRef: string | null,
			): Uint8Array<ArrayBuffer> | undefined => {
				if (!bodyRef) return undefined;
				const row = database
					.query<{ bytes: Uint8Array }, [string]>(
						"SELECT bytes FROM broker_reply_body WHERE body_key = ?",
					)
					.get(bodyRef);
				if (!row) return undefined;
				const copy = new Uint8Array(new ArrayBuffer(row.bytes.byteLength));
				copy.set(row.bytes);
				return copy;
			};

			const admitOrReplay = (
				key: LedgerCallKey,
				method: BrokerMethod,
				paramsDigest: string,
				options?: { readonly isResume?: boolean },
			): Effect.Effect<AdmitDecision, BrokerFault> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					return yield* withTx((database): AdmitDecision => {
						const existing = database
							.query<BrokerRequestRow, [string, string, string, number]>(
								`SELECT thread_id, call_id, control_method, round, method, params_digest, state,
								outcome_json, body_ref, body_sha256, body_bytes, pre_effect_error_json,
								ambiguous, created_at, updated_at
								FROM broker_request
								WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?`,
							)
							.get(key.threadId, key.callId, key.controlMethod, key.round);

						if (!existing) {
							// invariant(03-host-broker §152): commit admitted/running durably BEFORE dispatching to operator
							database
								.query<unknown, SQLQueryBindings[]>(
									`INSERT INTO broker_request (
										thread_id, call_id, control_method, round, method, params_digest,
										state, ambiguous, created_at, updated_at
									) VALUES (?, ?, ?, ?, ?, ?, 'running', 0, ?, ?)`,
								)
								.run(
									key.threadId,
									key.callId,
									key.controlMethod,
									key.round,
									method,
									paramsDigest,
									ts,
									ts,
								);
							return { kind: "admitted" };
						}

						if (existing.params_digest !== paramsDigest || existing.method !== method) {
							return {
								kind: "conflict",
								expectedDigest: existing.params_digest,
								actualDigest: paramsDigest,
							};
						}

						if (existing.state === "guard" && options?.isResume === true) {
							database
								.query<unknown, SQLQueryBindings[]>(
									`UPDATE broker_request
									SET state = 'running', outcome_json = NULL, body_ref = NULL, body_sha256 = NULL, body_bytes = NULL, updated_at = ?
									WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?`,
								)
								.run(ts, key.threadId, key.callId, key.controlMethod, key.round);
							return { kind: "admitted" };
						}

						if (existing.state === "rejected" && existing.pre_effect_error_json !== null) {
							const parsed = JSON.parse(existing.pre_effect_error_json) as StoredPreEffectError;
							return {
								kind: "replay_error",
								error: brokerFault(parsed.code, parsed.detail, {
									message: parsed.message,
									preEffect: true,
								}),
							};
						}

						if (
							existing.outcome_json !== null &&
							(TERMINAL_STATES.has(existing.state) ||
								existing.state === "input_required" ||
								existing.state === "task_pending" ||
								existing.state === "backgrounded" ||
								existing.state === "guard" ||
								existing.state === "restarted")
						) {
							// invariant(03-host-broker §152): never replay cached secret plaintext from SQLite
							if (isSecretBearingMethod(existing.method as BrokerMethod)) {
								return {
									kind: "replay_error",
									error: brokerFault(
										"conflict",
										{ reason: "secret_replay_not_cached", method: existing.method },
										{ message: "Secret-bearing broker replies are never cached or replayed" },
									),
								};
							}
							const result: unknown = JSON.parse(existing.outcome_json);
							const body = loadBody(database, existing.body_ref);
							return {
								kind: "replay_outcome",
								state: existing.state,
								reply: body !== undefined ? { result, body } : { result },
							};
						}

						return {
							kind: "ambiguous",
							state: existing.state,
							method: existing.method as BrokerMethod,
						};
					});
				});

			const commitOutcome = (
				key: LedgerCallKey,
				method: BrokerMethod,
				reply: StoredReply,
				options?: { readonly forceState?: string },
			): Effect.Effect<{ readonly applied: boolean; readonly state: string }, BrokerFault> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					const state = options?.forceState ?? deriveOutcomeState(method, reply.result);
					const isSecretMethod = isSecretBearingMethod(method);
					// invariant(03-host-broker §152): never persist raw secret values in SQLite outcome_json, reply_body, or WAL
					const outcomeJson = isSecretMethod
						? JSON.stringify({ redacted: true, secretMethod: true })
						: JSON.stringify(reply.result);

					return yield* withTx((database) => {
						const existing = database
							.query<{ state: string }, [string, string, string, number]>(
								`SELECT state FROM broker_request
								WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?`,
							)
							.get(key.threadId, key.callId, key.controlMethod, key.round);

						if (!existing) {
							return { applied: false, state: "missing" };
						}
						// invariant(03-host-broker §152): late completion MUST NEVER overwrite a terminal state
						if (TERMINAL_STATES.has(existing.state)) {
							return { applied: false, state: existing.state };
						}

						let bodyRef: string | null = null;
						let bodySha256: string | null = null;
						let bodyBytes: number | null = null;

						if (
							reply.body !== undefined &&
							reply.body.byteLength > 0 &&
							!isSecretMethod &&
							reply.body.byteLength <= BP_INLINE_BODY_THRESHOLD_BYTES * 64
						) {
							bodySha256 = hexEncode(sha256(reply.body));
							bodyBytes = reply.body.byteLength;
							bodyRef = `body_${bodySha256}`;
							database
								.query<unknown, SQLQueryBindings[]>(
									`INSERT INTO broker_reply_body (body_key, sha256, size_bytes, bytes, created_at)
									VALUES (?, ?, ?, ?, ?)
									ON CONFLICT(body_key) DO NOTHING`,
								)
								.run(bodyRef, bodySha256, bodyBytes, reply.body, ts);
						}

						const updated = database
							.query<unknown, SQLQueryBindings[]>(
								`UPDATE broker_request
								SET state = ?, outcome_json = ?, body_ref = ?, body_sha256 = ?, body_bytes = ?,
								ambiguous = ?, updated_at = ?
								WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?
								AND state NOT IN ('completed', 'failed', 'cancelled', 'rejected')`,
							)
							.run(
								state,
								outcomeJson,
								bodyRef,
								bodySha256,
								bodyBytes,
								state === "unknown" ? 1 : 0,
								ts,
								key.threadId,
								key.callId,
								key.controlMethod,
								key.round,
							);

						if (updated.changes === 0) {
							return { applied: false, state: existing.state };
						}

						const outboxId = makeRecordId(
							"obx",
							key.threadId,
							key.callId,
							key.controlMethod,
							String(key.round),
							state,
						);
						const outboxPayload = JSON.stringify({
							threadId: key.threadId,
							callId: key.callId,
							controlMethod: key.controlMethod,
							round: key.round,
							method,
							state,
							bodyRef,
							bodySha256,
							bodyBytes,
						});
						database
							.query<unknown, SQLQueryBindings[]>(
								`INSERT INTO broker_completion_outbox (
									outbox_id, thread_id, call_id, control_method, round, state, payload_json, created_at
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
								ON CONFLICT(outbox_id) DO NOTHING`,
							)
							.run(
								outboxId,
								key.threadId,
								key.callId,
								key.controlMethod,
								key.round,
								state,
								outboxPayload,
								ts,
							);

						return { applied: true, state };
					});
				});

			const commitPreEffectError = (
				key: LedgerCallKey,
				error: BrokerFault,
			): Effect.Effect<{ readonly applied: boolean }, BrokerFault> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					const stored: StoredPreEffectError = {
						code: error.code,
						message: error.message,
						...(error.detail !== undefined ? { detail: error.detail } : {}),
					};
					const errorJson = JSON.stringify(stored);
					return yield* withTx((database) => {
						const updated = database
							.query<unknown, SQLQueryBindings[]>(
								`UPDATE broker_request
								SET state = 'rejected', pre_effect_error_json = ?, updated_at = ?
								WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?
								AND state NOT IN ('completed', 'failed', 'cancelled', 'rejected')`,
							)
							.run(errorJson, ts, key.threadId, key.callId, key.controlMethod, key.round);
						return { applied: updated.changes > 0 };
					});
				});

			const recoverRunningAsAmbiguous = (): Effect.Effect<number, BrokerFault> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					return yield* withTx((database) => {
						const res = database
							.query<unknown, SQLQueryBindings[]>(
								`UPDATE broker_request
								SET state = 'unknown', ambiguous = 1, updated_at = ?
								WHERE state = 'running'`,
							)
							.run(ts);
						return res.changes;
					});
				});

			const readRequest = (key: LedgerCallKey): Effect.Effect<BrokerRequestRow | undefined> =>
				Effect.sync(
					() =>
						db
							.query<BrokerRequestRow, [string, string, string, number]>(
								`SELECT thread_id, call_id, control_method, round, method, params_digest, state,
							outcome_json, body_ref, body_sha256, body_bytes, pre_effect_error_json,
							ambiguous, created_at, updated_at
							FROM broker_request
							WHERE thread_id = ? AND call_id = ? AND control_method = ? AND round = ?`,
							)
							.get(key.threadId, key.callId, key.controlMethod, key.round) ?? undefined,
				);

			const listPendingOutbox = (limit = 100): Effect.Effect<readonly CompletionOutboxRow[]> =>
				Effect.sync(() =>
					db
						.query<CompletionOutboxRow, [number]>(
							`SELECT outbox_id, thread_id, call_id, control_method, round, state, payload_json, created_at, delivered_at
							FROM broker_completion_outbox
							WHERE delivered_at IS NULL
							ORDER BY created_at ASC
							LIMIT ?`,
						)
						.all(limit),
				);

			const ackOutbox = (outboxId: string): Effect.Effect<void> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					yield* Effect.sync(() => {
						db.query(
							"UPDATE broker_completion_outbox SET delivered_at = ? WHERE outbox_id = ?",
						).run(ts, outboxId);
					});
				});

			const hasSecretReplyBodyCached = (): Effect.Effect<boolean> =>
				Effect.sync(() => {
					const row = db
						.query<{ cnt: number }, []>(
							`SELECT COUNT(*) AS cnt FROM broker_request
							WHERE method IN ('secrets.resolveForRemoteFill', 'secrets.resolveForCommand', 'mcp.elicitation.secrets', 'git.credential', 'payment.linkToken')
							AND (
								body_ref IS NOT NULL
								OR (outcome_json IS NOT NULL AND outcome_json != '{"redacted":true,"secretMethod":true}')
							)`,
						)
						.get();
					return (row?.cnt ?? 0) > 0;
				});

			const getPlacementEpoch = (threadId: string): Effect.Effect<number | undefined> =>
				Effect.sync(() => {
					const row = db
						.query<{ placement_epoch: number }, [string]>(
							"SELECT placement_epoch FROM broker_thread_placement WHERE thread_id = ?",
						)
						.get(threadId);
					return row?.placement_epoch;
				});

			const setPlacementEpoch = (
				threadId: string,
				epoch: number,
			): Effect.Effect<void, BrokerFault> =>
				Effect.gen(function* () {
					const ts = yield* Clock.currentTimeMillis;
					yield* withTx((database) => {
						database
							.query(
								`INSERT INTO broker_thread_placement (thread_id, placement_epoch, updated_at)
								VALUES (?, ?, ?)
								ON CONFLICT(thread_id) DO UPDATE SET
									placement_epoch = MAX(broker_thread_placement.placement_epoch, excluded.placement_epoch),
									updated_at = excluded.updated_at`,
							)
							.run(threadId, epoch, ts);
					});
				});

			const hasTicketNonce = (nonce: string, nowMs: number): Effect.Effect<boolean> =>
				Effect.sync(() => {
					const row = db
						.query<{ nonce: string }, [string, number]>(
							"SELECT nonce FROM broker_ticket_nonce WHERE nonce = ? AND expires_at_ms >= ?",
						)
						.get(nonce, nowMs);
					return row !== null;
				});

			const recordTicketNonce = (
				nonce: string,
				expiresAtMs: number,
				nowMs: number,
			): Effect.Effect<boolean, BrokerFault> =>
				withTx((database) => {
					database.query("DELETE FROM broker_ticket_nonce WHERE expires_at_ms < ?").run(nowMs);
					const res = database
						.query(
							"INSERT INTO broker_ticket_nonce (nonce, expires_at_ms) VALUES (?, ?) ON CONFLICT(nonce) DO NOTHING",
						)
						.run(nonce, expiresAtMs);
					return res.changes > 0;
				});

			return {
				db,
				path,
				withTx,
				admitOrReplay,
				commitOutcome,
				commitPreEffectError,
				recoverRunningAsAmbiguous,
				readRequest,
				listPendingOutbox,
				ackOutbox,
				hasSecretReplyBodyCached,
				getPlacementEpoch,
				setPlacementEpoch,
				hasTicketNonce,
				recordTicketNonce,
			} satisfies BrokerLedgerService;
		}),
		(service) =>
			Effect.sync(() => {
				try {
					service.db.close(false);
				} catch {}
			}),
	);
}
