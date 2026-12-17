import { decodeEventDraft } from "@hudson/events/wire";
import { sha256Hex } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";

export type DurableSqlBinding = string | number | null | ArrayBuffer | Uint8Array;

export interface DurableSqlCursor<Row extends Record<string, unknown> = Record<string, unknown>>
	extends Iterable<Row> {
	readonly rowsWritten: number;
	readonly toArray: () => Row[];
	readonly one: () => Row;
}

interface DurableSqlPort {
	readonly exec: <Row extends Record<string, unknown> = Record<string, unknown>>(
		statement: string,
		...bindings: readonly DurableSqlBinding[]
	) => DurableSqlCursor<Row>;
}

export interface DurableStoragePort {
	readonly sql: DurableSqlPort;
	readonly transactionSync: <T>(fn: () => T) => T;
	readonly get: <T = unknown>(key: string) => Promise<T | undefined>;
	readonly put: <T = unknown>(key: string, value: T) => Promise<void>;
	readonly delete: (key: string) => Promise<boolean>;
	readonly list: <T = unknown>(options?: {
		readonly prefix?: string;
		readonly limit?: number;
	}) => Promise<Map<string, T>>;
	readonly getAlarm: () => Promise<number | null>;
	readonly setAlarm: (scheduledTime: number) => Promise<void>;
	readonly deleteAlarm: () => Promise<void>;
}

export interface WebSocketPort {
	readonly readyState: number;
	readonly send: (message: string | ArrayBuffer | Uint8Array) => void;
	readonly close: (code?: number, reason?: string) => void;
	readonly serializeAttachment: (value: unknown) => void;
	readonly deserializeAttachment: () => unknown;
}

export interface WebSocketPairResult {
	readonly client: WebSocketPort;
	readonly server: WebSocketPort;
}

export type WebSocketPairFactory = () => WebSocketPairResult;

export type WebSocketUpgradeResponse = Response & {
	readonly webSocket: WebSocketPort;
};

interface CloudflareWebSocketPairConstructor {
	new (): { readonly 0: WebSocketPort; readonly 1: WebSocketPort };
}

export function defaultWebSocketPairFactory(): WebSocketPairResult | undefined {
	const ctor = (
		globalThis as typeof globalThis & {
			readonly WebSocketPair?: CloudflareWebSocketPairConstructor;
		}
	).WebSocketPair;
	if (typeof ctor !== "function") return undefined;
	const pair = new ctor();
	return { client: pair[0], server: pair[1] };
}

export interface InMemoryWebSocketPort extends WebSocketPort {
	readonly received: (string | Uint8Array)[];
	closedCode: number | undefined;
	closedReason: string | undefined;
}

export function makeInMemoryWebSocketPair(): {
	readonly client: InMemoryWebSocketPort;
	readonly server: InMemoryWebSocketPort;
} {
	const cloneMsg = (message: string | ArrayBuffer | Uint8Array): string | Uint8Array => {
		if (typeof message === "string") return message;
		const src = message instanceof Uint8Array ? message : new Uint8Array(message);
		const copy = new Uint8Array(src.byteLength);
		copy.set(src);
		return copy;
	};
	let clientAttachment: unknown;
	let serverAttachment: unknown;
	const clientReceived: (string | Uint8Array)[] = [];
	const serverReceived: (string | Uint8Array)[] = [];
	let clientReady = 1;
	let serverReady = 1;

	const client: InMemoryWebSocketPort = {
		get readyState() {
			return clientReady;
		},
		received: clientReceived,
		closedCode: undefined,
		closedReason: undefined,
		send(message) {
			serverReceived.push(cloneMsg(message));
		},
		close(code = 1000, reason = "") {
			clientReady = 3;
			client.closedCode = code;
			client.closedReason = reason;
		},
		serializeAttachment(value) {
			clientAttachment = value;
		},
		deserializeAttachment() {
			return clientAttachment;
		},
	};

	const server: InMemoryWebSocketPort = {
		get readyState() {
			return serverReady;
		},
		received: serverReceived,
		closedCode: undefined,
		closedReason: undefined,
		send(message) {
			clientReceived.push(cloneMsg(message));
		},
		close(code = 1000, reason = "") {
			serverReady = 3;
			server.closedCode = code;
			server.closedReason = reason;
			clientReady = 3;
			client.closedCode = code;
			client.closedReason = reason;
		},
		serializeAttachment(value) {
			serverAttachment = value;
		},
		deserializeAttachment() {
			return serverAttachment;
		},
	};

	return { client, server };
}

export function makeWebSocketUpgradeResponse(
	client: WebSocketPort,
	headers: Headers,
): WebSocketUpgradeResponse {
	// external(Cloudflare Workers): Response with status 101 and webSocket is native in Workerd, while WHATWG Fetch throws RangeError outside Workerd
	try {
		const init = { status: 101, headers, webSocket: client } as ResponseInit & {
			readonly webSocket: WebSocketPort;
		};
		const native = new Response(null, init) as WebSocketUpgradeResponse;
		if (native.webSocket === client && native.status === 101) {
			return native;
		}
	} catch {}
	const fallback = new Response(null, { status: 200, headers });
	Object.defineProperties(fallback, {
		status: { value: 101, enumerable: true, configurable: true },
		statusText: { value: "Switching Protocols", enumerable: true, configurable: true },
		ok: { value: false, enumerable: true, configurable: true },
		webSocket: { value: client, enumerable: true, configurable: true },
		clone: {
			value: () => makeWebSocketUpgradeResponse(client, new Headers(headers)),
			enumerable: true,
			configurable: true,
		},
	});
	return fallback as WebSocketUpgradeResponse;
}

export interface WebSocketAutoResponsePair {
	readonly request: string;
	readonly response: string;
}

export interface DurableObjectPort {
	readonly storage: DurableStoragePort;
	readonly acceptWebSocket: (ws: WebSocketPort, tags?: readonly string[]) => void;
	readonly getWebSockets: (tag?: string) => readonly WebSocketPort[];
	readonly setWebSocketAutoResponse: (pair?: WebSocketAutoResponsePair) => void;
	readonly getWebSocketAutoResponseTimestamp: (ws: WebSocketPort) => Date | null;
	readonly blockConcurrencyWhile: <T>(callback: () => Promise<T>) => Promise<T>;
}

interface R2Range {
	readonly offset?: number;
	readonly length?: number;
	readonly suffix?: number;
}

interface R2ObjectMeta {
	readonly key: string;
	readonly size: number;
	readonly etag: string;
	readonly httpEtag: string;
	readonly customMetadata?: Readonly<Record<string, string>>;
}

interface R2ObjectBody extends R2ObjectMeta {
	readonly body: ReadableStream<Uint8Array>;
	readonly arrayBuffer: () => Promise<ArrayBuffer>;
}

interface R2UploadedPart {
	readonly partNumber: number;
	readonly etag: string;
}

interface R2MultipartUploadPort {
	readonly key: string;
	readonly uploadId: string;
	readonly uploadPart: (
		partNumber: number,
		value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer,
	) => Promise<R2UploadedPart>;
	readonly abort: () => Promise<void>;
	readonly complete: (uploadedParts: readonly R2UploadedPart[]) => Promise<R2ObjectMeta>;
}

export interface R2BucketPort {
	readonly head: (key: string) => Promise<R2ObjectMeta | null>;
	readonly get: (
		key: string,
		options?: { readonly range?: R2Range },
	) => Promise<R2ObjectBody | null>;
	readonly put: (
		key: string,
		value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | string,
		options?: { readonly customMetadata?: Readonly<Record<string, string>> },
	) => Promise<R2ObjectMeta>;
	readonly delete: (key: string | readonly string[]) => Promise<void>;
	readonly createMultipartUpload: (
		key: string,
		options?: { readonly customMetadata?: Readonly<Record<string, string>> },
	) => Promise<R2MultipartUploadPort>;
	readonly resumeMultipartUpload: (key: string, uploadId: string) => R2MultipartUploadPort;
}

export const HUB_SCHEMA_TABLES = [
	"membership_entries",
	"principals",
	"passkeys",
	"passkey_replays",
	"dpop_nonces",
	"pairings",
	"device_codes",
	"key_wraps",
	"directory_shells",
	"directory_tombstones",
	"directory_meta",
	"mail_items",
	"mail_receipts",
	"placements",
	"blob_grants",
	"kept_blobs",
	"event_hooks",
	"event_deliveries",
	"event_queue",
	"shard_state",
	"email_routes",
	"push_subscriptions",
	"push_jobs",
	"push_receipts",
	"sealed_registry",
	"keeper_state",
	"keeper_jobs",
	"generation_ledger",
	"timers",
	"account_meta",
] as const;

const HUB_SCHEMA_STATEMENTS: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS account_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS membership_entries (
		seq INTEGER PRIMARY KEY,
		hash TEXT NOT NULL UNIQUE,
		prev_hash TEXT,
		op TEXT NOT NULL,
		signer_id TEXT NOT NULL,
		signer_type TEXT NOT NULL,
		entry_json TEXT NOT NULL,
		observed_at INTEGER NOT NULL
	) STRICT`,

	`CREATE TABLE IF NOT EXISTS principals (
		principal_id TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		role TEXT NOT NULL,
		host_id TEXT,
		sig_jwk TEXT NOT NULL,
		sig_jkt TEXT NOT NULL,
		prev_sig_jkt TEXT,
		prev_sig_until INTEGER,
		kx_jwk TEXT NOT NULL,
		nx_pub TEXT NOT NULL,
		not_after INTEGER,
		revoked_at INTEGER,
		revoked_seq INTEGER,
		added_seq INTEGER NOT NULL,
		epoch INTEGER NOT NULL DEFAULT 1,
		pending_resume_epoch INTEGER,
		delegated_by TEXT,
		custody_kind TEXT,
		standing_boot_key TEXT,
		keeper_generation INTEGER
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_principals_sig_jkt ON principals(sig_jkt)`,
	`CREATE INDEX IF NOT EXISTS idx_principals_host_id ON principals(host_id)`,

	`CREATE TABLE IF NOT EXISTS passkeys (
		cred_id TEXT PRIMARY KEY,
		kid TEXT NOT NULL UNIQUE,
		rp_id TEXT NOT NULL,
		public_key_jwk TEXT NOT NULL,
		cose_public_key BLOB,
		sign_count INTEGER NOT NULL DEFAULT 0,
		transports_json TEXT NOT NULL,
		revoked_at INTEGER,
		added_seq INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS passkey_replays (
		challenge TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		consumed INTEGER NOT NULL DEFAULT 0
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_passkey_replays_exp ON passkey_replays(expires_at)`,

	`CREATE TABLE IF NOT EXISTS dpop_nonces (
		key TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		thumbprint TEXT NOT NULL,
		method TEXT NOT NULL,
		uri TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		consumed INTEGER NOT NULL DEFAULT 0
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_dpop_nonces_exp ON dpop_nonces(expires_at)`,

	`CREATE TABLE IF NOT EXISTS pairings (
		pairing_id TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		state TEXT NOT NULL,
		creator_principal TEXT NOT NULL,
		creator_jkt TEXT NOT NULL,
		creator_nonce TEXT NOT NULL,
		receipt_token TEXT NOT NULL,
		guest_commitment TEXT,
		guest_mac TEXT,
		guest_sig_jwk TEXT,
		guest_kx_jwk TEXT,
		guest_nx TEXT,
		guest_platform TEXT,
		guest_principal TEXT,
		guest_host_id TEXT,
		guest_network TEXT,
		mismatch_count INTEGER NOT NULL DEFAULT 0,
		confirmed_request_id TEXT,
		admitted_seq INTEGER,
		sealed_welcome TEXT,
		delegated_result_json TEXT,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_pairings_exp ON pairings(expires_at)`,

	`CREATE TABLE IF NOT EXISTS device_codes (
		attempt_id TEXT PRIMARY KEY,
		user_code TEXT NOT NULL,
		candidate_jkt TEXT NOT NULL,
		candidate_sig_jwk TEXT NOT NULL,
		candidate_kx_jwk TEXT NOT NULL,
		candidate_nx TEXT NOT NULL,
		nonce TEXT NOT NULL,
		admission_json TEXT NOT NULL,
		observed_address TEXT,
		status TEXT NOT NULL,
		confirmed_by_jkt TEXT,
		confirmed_by_principal TEXT,
		miss_count INTEGER NOT NULL DEFAULT 0,
		approved_seq INTEGER,
		approved_hash TEXT,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_device_codes_exp ON device_codes(expires_at)`,

	`CREATE TABLE IF NOT EXISTS key_wraps (
		wrap_id TEXT PRIMARY KEY,
		epoch INTEGER NOT NULL,
		recipient_id TEXT NOT NULL,
		recipient_kind TEXT NOT NULL,
		wrapped_blob BLOB NOT NULL,
		aad_digest TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_key_wraps_epoch_recipient ON key_wraps(epoch, recipient_id)`,

	`CREATE TABLE IF NOT EXISTS directory_shells (
		thread_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		rev INTEGER NOT NULL,
		epoch INTEGER NOT NULL,
		shell_class INTEGER NOT NULL,
		sort_minute INTEGER NOT NULL,
		key_epoch INTEGER NOT NULL,
		tkid INTEGER NOT NULL,
		key_wrap BLOB NOT NULL,
		sealed BLOB NOT NULL,
		dir_rev INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_directory_shells_host_sort ON directory_shells(host_id, sort_minute DESC, thread_id DESC)`,
	`CREATE INDEX IF NOT EXISTS idx_directory_shells_dir_rev ON directory_shells(dir_rev)`,

	`CREATE TABLE IF NOT EXISTS directory_tombstones (
		thread_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		rev INTEGER NOT NULL,
		epoch INTEGER NOT NULL,
		shell_class INTEGER NOT NULL,
		sort_minute INTEGER NOT NULL,
		key_epoch INTEGER NOT NULL,
		tkid INTEGER NOT NULL,
		key_wrap BLOB NOT NULL,
		moved_to TEXT NOT NULL,
		dir_rev INTEGER NOT NULL,
		tombstoned_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_directory_tombstones_dir_rev ON directory_tombstones(dir_rev)`,
	`CREATE INDEX IF NOT EXISTS idx_directory_tombstones_age ON directory_tombstones(tombstoned_at)`,

	`CREATE TABLE IF NOT EXISTS directory_meta (
		key TEXT PRIMARY KEY,
		value INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS mail_items (
		mail_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		sender_principal TEXT NOT NULL,
		audience TEXT NOT NULL,
		thread_id TEXT,
		placement_epoch INTEGER,
		digest TEXT NOT NULL,
		sealed BLOB,
		state TEXT NOT NULL,
		offered_conn TEXT,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_items_host_req ON mail_items(host_id, request_id)`,
	`CREATE INDEX IF NOT EXISTS idx_mail_items_host_state ON mail_items(host_id, state, created_at)`,

	`CREATE TABLE IF NOT EXISTS mail_receipts (
		host_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		digest TEXT NOT NULL,
		status TEXT NOT NULL,
		code INTEGER NOT NULL,
		detail_json TEXT,
		settled_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		PRIMARY KEY (host_id, request_id)
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS placements (
		thread_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		epoch INTEGER NOT NULL,
		state TEXT NOT NULL,
		row_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_placements_host ON placements(host_id)`,

	`CREATE TABLE IF NOT EXISTS blob_grants (
		blob_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		r2_key TEXT NOT NULL,
		generation TEXT NOT NULL,
		lease_id TEXT NOT NULL,
		expected_bytes INTEGER NOT NULL,
		expected_parts INTEGER NOT NULL,
		upload_id TEXT,
		parts_json TEXT NOT NULL,
		complete INTEGER NOT NULL DEFAULT 0,
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS kept_blobs (
		kept_id TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		thread_id TEXT,
		placement_epoch INTEGER NOT NULL,
		r2_key TEXT NOT NULL,
		byte_length INTEGER NOT NULL,
		sha256 TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		expires_at INTEGER
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_kept_blobs_host_thread ON kept_blobs(host_id, thread_id)`,

	`CREATE TABLE IF NOT EXISTS event_hooks (
		hook_id TEXT PRIMARY KEY,
		source_id TEXT NOT NULL,
		target_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		provider TEXT NOT NULL,
		source_kind TEXT NOT NULL,
		verification_mode TEXT NOT NULL,
		source_revision INTEGER NOT NULL,
		token_digest TEXT NOT NULL,
		config_json TEXT NOT NULL,
		max_body_bytes INTEGER NOT NULL,
		active INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_event_hooks_source ON event_hooks(source_id)`,

	`CREATE TABLE IF NOT EXISTS event_deliveries (
		hook_id TEXT NOT NULL,
		delivery_id TEXT NOT NULL,
		receipt_id TEXT NOT NULL,
		source_revision INTEGER NOT NULL,
		status TEXT NOT NULL,
		received_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		PRIMARY KEY (hook_id, delivery_id)
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_event_deliveries_exp ON event_deliveries(expires_at)`,

	`CREATE TABLE IF NOT EXISTS event_queue (
		event_id TEXT PRIMARY KEY,
		hook_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		target_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		thread_id TEXT,
		placement_epoch INTEGER,
		group_id TEXT NOT NULL,
		urgency TEXT NOT NULL,
		payload_kind TEXT NOT NULL,
		payload_blob BLOB,
		r2_key TEXT,
		byte_length INTEGER NOT NULL,
		sha256 TEXT NOT NULL,
		state TEXT NOT NULL,
		offered_conn TEXT,
		next_attempt_at INTEGER NOT NULL DEFAULT 0,
		attempt_count INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS event_verified_offers(event_id TEXT PRIMARY KEY REFERENCES event_queue(event_id) ON DELETE CASCADE,digest TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS idx_event_queue_host_state ON event_queue(host_id, state, next_attempt_at, created_at)`,

	`CREATE TABLE IF NOT EXISTS pending_r2_deletes (
		r2_key TEXT PRIMARY KEY,
		attempts INTEGER NOT NULL DEFAULT 0,
		next_attempt_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_pending_r2_deletes_due ON pending_r2_deletes(next_attempt_at)`,

	`CREATE TABLE IF NOT EXISTS shard_state (
		shard_id TEXT PRIMARY KEY,
		hook_id TEXT NOT NULL,
		source_revision INTEGER NOT NULL,
		pending_count INTEGER NOT NULL DEFAULT 0,
		packet_seq INTEGER NOT NULL DEFAULT 0,
		cutoff_epoch INTEGER NOT NULL DEFAULT 0,
		accumulator_json TEXT NOT NULL,
		last_flush_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS email_routes (
		slug TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		jurisdiction TEXT NOT NULL DEFAULT 'default',
		hook_id TEXT NOT NULL,
		token_digest TEXT NOT NULL,
		max_body_bytes INTEGER NOT NULL,
		active INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS push_subscriptions (
		sub_id TEXT PRIMARY KEY,
		principal_id TEXT NOT NULL,
		transport TEXT NOT NULL,
		endpoint TEXT NOT NULL,
		keys_json TEXT NOT NULL,
		disabled INTEGER NOT NULL DEFAULT 0,
		disabled_reason TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_push_subs_principal ON push_subscriptions(principal_id)`,

	`CREATE TABLE IF NOT EXISTS push_jobs (
		job_id TEXT PRIMARY KEY,
		notification_id TEXT NOT NULL UNIQUE,
		host_id TEXT,
		thread_id TEXT,
		kind TEXT NOT NULL,
		urgency TEXT NOT NULL,
		collapse_tag TEXT,
		badge INTEGER NOT NULL DEFAULT 0,
		title TEXT NOT NULL,
		body TEXT NOT NULL,
		sealed_blob BLOB,
		wraps_json TEXT,
		state TEXT NOT NULL,
		fold_count INTEGER NOT NULL DEFAULT 1,
		deliver_after INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_push_jobs_state ON push_jobs(state, deliver_after)`,

	`CREATE TABLE IF NOT EXISTS push_preferences (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		timezone TEXT NOT NULL,
		quiet_start TEXT,
		quiet_end TEXT,
		focus_threads_json TEXT,
		focus_until INTEGER,
		revision INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,

	`CREATE TABLE IF NOT EXISTS push_receipts (
		job_id TEXT NOT NULL,
		sub_id TEXT NOT NULL,
		status TEXT NOT NULL,
		provider_status INTEGER,
		attempt INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (job_id, sub_id)
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS sealed_registry (
		domain TEXT NOT NULL,
		selector TEXT NOT NULL,
		actor_id TEXT NOT NULL,
		key_epoch INTEGER NOT NULL DEFAULT 1,
		ciphertext BLOB NOT NULL,
		aad_json TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		expires_at INTEGER,
		PRIMARY KEY (domain, selector)
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_sealed_registry_exp ON sealed_registry(expires_at)`,

	`CREATE TABLE IF NOT EXISTS keeper_state (
		keeper_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		sandbox_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		provider TEXT NOT NULL,
		epoch INTEGER NOT NULL,
		generation INTEGER NOT NULL,
		state_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS keeper_jobs (
		job_id TEXT PRIMARY KEY,
		keeper_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		effect_key TEXT NOT NULL UNIQUE,
		source_epoch INTEGER NOT NULL,
		target_epoch INTEGER NOT NULL,
		status TEXT NOT NULL,
		attempt INTEGER NOT NULL DEFAULT 0,
		payload_json TEXT NOT NULL,
		result_json TEXT,
		next_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_keeper_jobs_keeper ON keeper_jobs(keeper_id, status)`,

	`CREATE TABLE IF NOT EXISTS generation_ledger (
		sandbox_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		epoch INTEGER NOT NULL,
		boot_key TEXT NOT NULL,
		certificate_json TEXT NOT NULL,
		restore_source TEXT,
		checkpoint_id TEXT,
		turnover_state TEXT NOT NULL,
		evidence_json TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (sandbox_id, generation)
	) STRICT, WITHOUT ROWID`,

	`CREATE TABLE IF NOT EXISTS timers (
		due_at INTEGER NOT NULL,
		kind TEXT NOT NULL,
		ref TEXT NOT NULL,
		PRIMARY KEY (due_at, kind, ref)
	) STRICT, WITHOUT ROWID`,
];

export function initializeHubSchema(sql: DurableSqlPort): void {
	for (const statement of HUB_SCHEMA_STATEMENTS) {
		sql.exec(statement);
	}
	sql.exec(
		"CREATE TABLE IF NOT EXISTS hub_schema_migrations(name TEXT PRIMARY KEY) STRICT, WITHOUT ROWID",
	);
	if (queryOne(sql, "SELECT 1 FROM hub_schema_migrations WHERE name='verified_offers'")) return;
	let after = "";
	for (;;) {
		const row = queryOne<{
			event_id: string;
			source_id: string;
			target_id: string;
			provider: string;
			created_at: number;
			sha256: string;
			payload_blob: ArrayBuffer;
		}>(
			sql,
			`SELECT q.event_id,q.source_id,q.target_id,h.provider,q.created_at,q.sha256,q.payload_blob FROM event_queue q
			JOIN event_hooks h ON h.hook_id=q.hook_id AND h.source_id=q.source_id AND h.target_id=q.target_id AND h.verification_mode='gateway' AND h.source_kind='webhook' AND h.provider NOT IN ('token','otlp','email')
			WHERE q.event_id>? AND q.payload_blob IS NOT NULL AND NOT EXISTS(SELECT 1 FROM event_verified_offers v WHERE v.event_id=q.event_id)
			AND EXISTS(SELECT 1 FROM event_deliveries d WHERE d.hook_id=q.hook_id AND d.received_at=q.created_at AND d.status='accepted' AND d.source_revision=h.source_revision)
			ORDER BY q.event_id LIMIT 1`,
			after,
		);
		if (!row) break;
		after = row.event_id;
		const bytes = fromSqlBlob(row.payload_blob);
		if (sha256Hex(bytes) !== row.sha256) continue;
		let draft: ReturnType<typeof decodeEventDraft>;
		try {
			draft = decodeEventDraft(bytes);
		} catch {
			continue;
		}
		if (
			draft.provenance.value === "signed" &&
			draft.sourceKind.value === "webhook" &&
			draft.eventId === row.event_id &&
			draft.sourceId === row.source_id &&
			draft.targetId === row.target_id &&
			draft.provider === row.provider &&
			draft.receivedAt === row.created_at
		)
			sql.exec("INSERT OR IGNORE INTO event_verified_offers VALUES(?,?)", row.event_id, row.sha256);
	}
	sql.exec("INSERT OR IGNORE INTO hub_schema_migrations VALUES('verified_offers')");
}

export function toSqlBlob(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

export function fromSqlBlob(value: unknown): Uint8Array<ArrayBuffer> {
	if (value instanceof Uint8Array) {
		const copy = new Uint8Array(value.byteLength);
		copy.set(value);
		return copy;
	}
	if (value instanceof ArrayBuffer) {
		const copy = new Uint8Array(value.byteLength);
		copy.set(new Uint8Array(value));
		return copy;
	}
	throw hubError("storage_error", 500, "Expected binary SQL column value");
}

export function queryOne<Row extends Record<string, unknown>>(
	sql: DurableSqlPort,
	statement: string,
	...bindings: readonly DurableSqlBinding[]
): Row | undefined {
	for (const row of sql.exec<Row>(statement, ...bindings)) {
		return row;
	}
	return undefined;
}

export function queryAll<Row extends Record<string, unknown>>(
	sql: DurableSqlPort,
	statement: string,
	...bindings: readonly DurableSqlBinding[]
): Row[] {
	return sql.exec<Row>(statement, ...bindings).toArray();
}

export function execRun(
	sql: DurableSqlPort,
	statement: string,
	...bindings: readonly DurableSqlBinding[]
): number {
	return sql.exec(statement, ...bindings).rowsWritten;
}

export function runTx<T>(storage: DurableStoragePort, fn: () => T): Effect.Effect<T, HubError> {
	return Effect.try({
		try: () => storage.transactionSync(fn),
		catch: (error) => {
			if (error instanceof Error && error.name === "HubError") {
				return error as HubError;
			}
			return hubError("storage_error", 500, error instanceof Error ? error.message : String(error));
		},
	});
}

async function readStreamToBytes(
	value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | string,
): Promise<Uint8Array<ArrayBuffer>> {
	if (typeof value === "string") {
		const encoded = new TextEncoder().encode(value);
		const out = new Uint8Array(encoded.byteLength);
		out.set(encoded);
		return out;
	}
	if (value instanceof Uint8Array) {
		const out = new Uint8Array(value.byteLength);
		out.set(value);
		return out;
	}
	if (value instanceof ArrayBuffer) {
		const out = new Uint8Array(value.byteLength);
		out.set(new Uint8Array(value));
		return out;
	}
	const reader = value.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		chunks.push(next.value);
		total += next.value.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function bytesToStream(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

export function makeMemoryR2Bucket(): R2BucketPort {
	const objects = new Map<
		string,
		{
			readonly bytes: Uint8Array<ArrayBuffer>;
			readonly etag: string;
			readonly customMetadata?: Readonly<Record<string, string>>;
		}
	>();
	const uploads = new Map<
		string,
		{
			readonly key: string;
			readonly customMetadata?: Readonly<Record<string, string>>;
			readonly parts: Map<
				number,
				{ readonly bytes: Uint8Array<ArrayBuffer>; readonly etag: string }
			>;
		}
	>();
	let uploadSeq = 0;
	let etagSeq = 0;

	const nextEtag = () => `etag-${++etagSeq}`;

	const toMeta = (
		key: string,
		entry: {
			readonly bytes: Uint8Array<ArrayBuffer>;
			readonly etag: string;
			readonly customMetadata?: Readonly<Record<string, string>>;
		},
	): R2ObjectMeta => ({
		key,
		size: entry.bytes.byteLength,
		etag: entry.etag,
		httpEtag: `"${entry.etag}"`,
		...(entry.customMetadata !== undefined ? { customMetadata: entry.customMetadata } : {}),
	});

	const makeUploadHandle = (key: string, uploadId: string): R2MultipartUploadPort => ({
		key,
		uploadId,
		async uploadPart(partNumber, value) {
			const state = uploads.get(uploadId);
			if (!state || state.key !== key) {
				throw new Error(`Multipart upload ${uploadId} not found`);
			}
			const bytes = await readStreamToBytes(value);
			const etag = nextEtag();
			state.parts.set(partNumber, { bytes, etag });
			return { partNumber, etag };
		},
		async abort() {
			uploads.delete(uploadId);
		},
		async complete(uploadedParts) {
			const state = uploads.get(uploadId);
			if (!state || state.key !== key) {
				throw new Error(`Multipart upload ${uploadId} not found`);
			}
			const ordered = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
			let total = 0;
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			for (const part of ordered) {
				const storedPart = state.parts.get(part.partNumber);
				if (!storedPart || storedPart.etag !== part.etag) {
					throw new Error(`Missing or mismatched multipart part ${part.partNumber}`);
				}
				chunks.push(storedPart.bytes);
				total += storedPart.bytes.byteLength;
			}
			const combined = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				combined.set(chunk, offset);
				offset += chunk.byteLength;
			}
			const entry = {
				bytes: combined,
				etag: nextEtag(),
				...(state.customMetadata !== undefined ? { customMetadata: state.customMetadata } : {}),
			};
			objects.set(key, entry);
			uploads.delete(uploadId);
			return toMeta(key, entry);
		},
	});

	return {
		async head(key) {
			const entry = objects.get(key);
			return entry ? toMeta(key, entry) : null;
		},
		async get(key, options) {
			const entry = objects.get(key);
			if (!entry) return null;
			let slice = entry.bytes;
			if (options?.range) {
				const total = entry.bytes.byteLength;
				const start =
					options.range.suffix !== undefined
						? Math.max(0, total - options.range.suffix)
						: (options.range.offset ?? 0);
				const end =
					options.range.length !== undefined
						? Math.min(total, start + options.range.length)
						: total;
				const copy = new Uint8Array(Math.max(0, end - start));
				copy.set(entry.bytes.subarray(start, end));
				slice = copy;
			}
			return {
				...toMeta(key, entry),
				body: bytesToStream(slice),
				async arrayBuffer() {
					const copy = new Uint8Array(slice.byteLength);
					copy.set(slice);
					return copy.buffer;
				},
			};
		},
		async put(key, value, options) {
			const bytes = await readStreamToBytes(value);
			const entry = {
				bytes,
				etag: nextEtag(),
				...(options?.customMetadata !== undefined
					? { customMetadata: options.customMetadata }
					: {}),
			};
			objects.set(key, entry);
			return toMeta(key, entry);
		},
		async delete(key) {
			if (typeof key === "string") {
				objects.delete(key);
			} else {
				for (const item of key) {
					objects.delete(item);
				}
			}
		},
		async createMultipartUpload(key, options) {
			const uploadId = `mpu-${++uploadSeq}`;
			uploads.set(uploadId, {
				key,
				...(options?.customMetadata !== undefined
					? { customMetadata: options.customMetadata }
					: {}),
				parts: new Map(),
			});
			return makeUploadHandle(key, uploadId);
		},
		resumeMultipartUpload(key, uploadId) {
			return makeUploadHandle(key, uploadId);
		},
	};
}
