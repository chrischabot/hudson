import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { BindingRecord, CarrierOperation, CarrierResult } from "./algebra.ts";
import type { OverlayMap } from "./overlay-map.ts";
import { ChannelError, type ChannelPlatform, type ChannelProfile } from "./profiles.ts";
import {
	type AmbientEventOutboxRecord,
	type AuthoritativeInteractionRecord,
	applyBoundedRetentionCap,
	type BurstRecord,
	type BusyMode,
	beginChannelTransaction,
	type CardCopyResolutionRecord,
	type CardStatus,
	CHANNEL_AMBIENT_OUTBOX_CAP,
	CHANNEL_AUTO_PRUNE_INTERVAL_MS,
	CHANNEL_INTAKE_RECEIPTS_CAP,
	type ChannelMapField,
	type ChannelSetField,
	type ChannelStateSnapshot,
	type ChannelStorageService,
	type ConversationRecord,
	createEmptyChannelState,
	type FallbackRawRecord,
	type FallbackReservationRecord,
	type HomeReceiptRecord,
	type InboxPartRecord,
	type IntakeReplyRecord,
	type LinkFailureRecord,
	type ListenerQueuedFrameRecord,
	type ListenerSendReceiptRecord,
	type MoveRecord,
	type NoticeChoiceRecord,
	type NoticeRecord,
	type OutboxLedgerRecord,
	type OutboxLedgerState,
	type OverlaySet,
	type PrincipalKind,
	pruneState,
	type RouteMatchKind,
	type RouteRecord,
	type StreamRecord,
	stripSecretCredentials,
	type TrackedChannelTransaction,
} from "./storage.ts";

const CHANNEL_SQLITE_SCHEMA_VERSION = 2 as const;

const pathMutexes = new Map<string, Semaphore.Semaphore>();

function canonicalDbMutexKey(dbPath: string): string {
	const abs = resolve(dbPath);
	try {
		return realpathSync(abs);
	} catch {
		const parent = dirname(abs);
		const file = basename(abs);
		try {
			return join(realpathSync(parent), file);
		} catch {
			return abs;
		}
	}
}

function mutexForDbPath(dbPath: string): Semaphore.Semaphore {
	if (dbPath === ":memory:" || dbPath.startsWith("file:")) {
		return Semaphore.makeUnsafe(1);
	}
	const canonical = canonicalDbMutexKey(dbPath);
	let existing = pathMutexes.get(canonical);
	if (!existing) {
		existing = Semaphore.makeUnsafe(1);
		pathMutexes.set(canonical, existing);
	}
	return existing;
}

const SCHEMA_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS channel_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_bindings (
		binding_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		platform TEXT NOT NULL,
		runtime TEXT NOT NULL,
		status TEXT NOT NULL,
		generation INTEGER NOT NULL,
		stranger_policy TEXT NOT NULL,
		profile_json TEXT NOT NULL,
		credentials_sealed BLOB NOT NULL,
		credentials_json TEXT NOT NULL,
		link_address TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_private_keys (
		key_name TEXT PRIMARY KEY,
		sealed BLOB NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_identities (
		id_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		platform_user_id TEXT NOT NULL,
		principal_kind TEXT NOT NULL,
		principal_id TEXT NOT NULL,
		display TEXT,
		aliases_json TEXT NOT NULL,
		linked_at INTEGER NOT NULL,
		linked_by TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_identity_aliases (
		alias_key TEXT PRIMARY KEY,
		canonical_user_id TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_link_codes (
		code_hash TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		request_id TEXT,
		minted_by TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		used_at INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_link_failures (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		binding_id TEXT NOT NULL,
		user_id TEXT NOT NULL,
		at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_strangers (
		stranger_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		platform_user_id TEXT NOT NULL,
		first_seen INTEGER NOT NULL,
		last_seen INTEGER NOT NULL,
		count INTEGER NOT NULL,
		pairing_code_hash TEXT,
		pairing_expires_at INTEGER,
		replied_at INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_routes (
		route_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		match_kind TEXT NOT NULL,
		match_value TEXT NOT NULL,
		target_kind TEXT NOT NULL,
		target_id TEXT,
		busy_mode TEXT NOT NULL,
		observe_ambient INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_conversations (
		conversation_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		first_contact_at INTEGER,
		last_inbound_at INTEGER,
		last_outbound_at INTEGER,
		pinned_target_kind TEXT,
		pinned_target_id TEXT,
		pinned_until INTEGER,
		is_direct INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_contact_paths (
		path_key TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		PRIMARY KEY (path_key, conversation_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_bursts (
		burst_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		platform TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		epoch INTEGER NOT NULL,
		target_kind TEXT NOT NULL,
		target_id TEXT,
		busy_mode TEXT NOT NULL,
		profile_json TEXT NOT NULL,
		opened_at INTEGER NOT NULL,
		due_at INTEGER NOT NULL,
		parts INTEGER NOT NULL,
		sender_id TEXT,
		state TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_inbox_parts (
		inbox_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		platform_message_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		burst_id TEXT NOT NULL,
		target_kind TEXT NOT NULL,
		target_id TEXT,
		host_id TEXT NOT NULL,
		body BLOB,
		state TEXT NOT NULL,
		received_at INTEGER NOT NULL,
		delivered_at INTEGER,
		consumed_at INTEGER,
		part_order INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_intake_receipts (
		event_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		ref TEXT,
		at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_intake_replies (
		outbound_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		markdown TEXT NOT NULL,
		receipt_key TEXT NOT NULL,
		state TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		sent_at INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_home_receipts (
		burst_id TEXT PRIMARY KEY,
		state TEXT NOT NULL,
		submission_id TEXT,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_hosts (
		host_id TEXT PRIMARY KEY,
		connected INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_moves (
		target_key TEXT PRIMARY KEY,
		host_id TEXT NOT NULL,
		epoch INTEGER NOT NULL,
		state TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_event_sources (
		binding_id TEXT PRIMARY KEY,
		source_id TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_ambient_outbox (
		event_key TEXT PRIMARY KEY,
		target_id TEXT NOT NULL,
		draft_bytes BLOB NOT NULL,
		state TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_cards (
		outbound_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		interaction_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		home_scope TEXT,
		revision INTEGER NOT NULL,
		kind TEXT NOT NULL,
		short_id TEXT NOT NULL,
		digest TEXT NOT NULL,
		status TEXT NOT NULL,
		platform_message_id TEXT,
		spec_sealed BLOB,
		expires_at INTEGER,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_card_routes (
		route_key TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		digest TEXT NOT NULL,
		recipients_json TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_confirmation_groups (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		binding_id TEXT NOT NULL,
		room TEXT NOT NULL,
		platform TEXT NOT NULL,
		due_at INTEGER NOT NULL,
		revision INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_confirmation_parts (
		outbound_id TEXT PRIMARY KEY,
		group_id TEXT NOT NULL,
		digest TEXT NOT NULL,
		seq INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_card_outcomes (
		outcome_key TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		interaction_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		body_sealed BLOB NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_card_edits (
		id TEXT PRIMARY KEY,
		outbound_id TEXT NOT NULL,
		body_sealed BLOB NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_card_answers (
		answer_id TEXT PRIMARY KEY,
		interaction_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		binding_id TEXT NOT NULL,
		body_sealed BLOB NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_card_copy_resolutions (
		resolution_key TEXT PRIMARY KEY,
		outbound_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		interaction_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		binding_id TEXT NOT NULL,
		room TEXT NOT NULL,
		platform TEXT NOT NULL,
		short_id TEXT NOT NULL,
		group_id TEXT,
		label TEXT NOT NULL,
		status TEXT NOT NULL,
		last_error TEXT,
		attempts INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_interactions (
		interaction_key TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		interaction_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		status TEXT NOT NULL,
		call_digest TEXT,
		winner_answer_id TEXT,
		outcome TEXT,
		answered_by TEXT,
		answered_via TEXT,
		answered_at INTEGER,
		granted_always_rule INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_granted_always_rules (
		rule_key TEXT PRIMARY KEY
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_outbox_ledger (
		outbound_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		from_thread_id TEXT,
		recipient TEXT,
		payload_digest TEXT,
		body_sealed BLOB,
		state TEXT NOT NULL,
		attempts INTEGER NOT NULL,
		attempt_at INTEGER,
		next_attempt_at INTEGER,
		sent_at INTEGER,
		last_error TEXT,
		platform_message_ids_json TEXT,
		wa_mode TEXT,
		wa_number TEXT,
		delivered_binding_id TEXT,
		delivered_conversation_id TEXT,
		sending_lease_owner TEXT,
		sending_lease_expires_at INTEGER,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_sent_platform_ids (
		sent_key TEXT PRIMARY KEY,
		outbound_id TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_delivery_errors (
		outbound_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		from_thread_id TEXT,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_listener_send_receipts (
		receipt_key TEXT PRIMARY KEY,
		outbound_id TEXT NOT NULL,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		outcome TEXT NOT NULL,
		platform_id TEXT,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_wa_usage (
		usage_key TEXT PRIMARY KEY,
		count INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_streams (
		outbound_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		from_thread_id TEXT,
		kind TEXT NOT NULL,
		received_revision INTEGER NOT NULL,
		applied_revision INTEGER NOT NULL,
		closed INTEGER NOT NULL,
		open_digest TEXT NOT NULL,
		close_digest TEXT,
		body_sealed BLOB,
		split_ids_json TEXT NOT NULL,
		sent_ids_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_suggested_reply_kv (
		kv_key TEXT PRIMARY KEY,
		value TEXT NOT NULL,
		expires_at INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_notify_prefs (
		id INTEGER PRIMARY KEY CHECK(id = 1),
		rev INTEGER NOT NULL,
		timezone TEXT NOT NULL,
		quiet_start TEXT,
		quiet_end TEXT,
		order_json TEXT NOT NULL,
		important_per_hour INTEGER,
		urgent_per_day INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_notices (
		notice_id TEXT PRIMARY KEY,
		seq INTEGER NOT NULL,
		at INTEGER NOT NULL,
		urgency TEXT NOT NULL,
		effective_urgency TEXT NOT NULL,
		markdown TEXT NOT NULL,
		fold_key TEXT,
		link TEXT,
		from_thread_id TEXT NOT NULL,
		disposition TEXT NOT NULL,
		group_id TEXT,
		binding_id TEXT,
		received_at INTEGER NOT NULL,
		payload_digest TEXT NOT NULL,
		limit_counted INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_notice_groups (
		group_id TEXT PRIMARY KEY,
		fold_key TEXT,
		fold_until INTEGER NOT NULL,
		held INTEGER NOT NULL,
		due_at INTEGER,
		wanted INTEGER NOT NULL,
		sent INTEGER NOT NULL,
		choices_json TEXT NOT NULL,
		choice_index INTEGER NOT NULL,
		first_body TEXT,
		first_count INTEGER,
		outbound_id TEXT,
		platform_ids_json TEXT NOT NULL,
		attempt INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_notify_spend (
		spend_key TEXT PRIMARY KEY,
		count INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_briefing_occurrences (
		occurrence_key TEXT PRIMARY KEY,
		outbound_id TEXT NOT NULL,
		dispatched_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_listener_sessions (
		binding_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		live INTEGER NOT NULL,
		cursor TEXT,
		active_contact_snapshot TEXT,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_listener_queue (
		seq INTEGER PRIMARY KEY,
		binding_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		event_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_contact_snapshots (
		snap_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		snapshot TEXT NOT NULL,
		digest TEXT NOT NULL,
		since INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_fallback_raw (
		receipt TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		platform TEXT NOT NULL,
		sealed_request BLOB NOT NULL,
		received_at INTEGER NOT NULL,
		forwarded_at INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_fallback_reservations (
		res_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		cause TEXT NOT NULL,
		operation_json TEXT NOT NULL,
		state TEXT NOT NULL,
		result_json TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS channel_meta_handshakes (
		challenge_id TEXT PRIMARY KEY
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS local_telegram_offsets (
		binding_id TEXT PRIMARY KEY,
		generation INTEGER NOT NULL,
		next_id INTEGER NOT NULL,
		committed_at INTEGER NOT NULL
	) STRICT`,
];

function bytesOrNull(value: Uint8Array | null): Uint8Array<ArrayBuffer> | null {
	return value === null ? null : toOwnedBytes(value);
}

function valuesEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a instanceof Uint8Array && b instanceof Uint8Array) {
		if (a.byteLength !== b.byteLength) return false;
		for (let i = 0; i < a.byteLength; i++) {
			if (a[i] !== b[i]) return false;
		}
		return true;
	}
	if (a instanceof Set && b instanceof Set) {
		if (a.size !== b.size) return false;
		for (const item of a) {
			if (!b.has(item)) return false;
		}
		return true;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!valuesEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (a && b && typeof a === "object" && typeof b === "object") {
		const recA = a as Record<string, unknown>;
		const recB = b as Record<string, unknown>;
		const keysA = Object.keys(recA);
		const keysB = Object.keys(recB);
		if (keysA.length !== keysB.length) return false;
		for (const key of keysA) {
			if (!Object.hasOwn(recB, key) || !valuesEqual(recA[key], recB[key])) return false;
		}
		return true;
	}
	return false;
}

function diffMap<V>(
	prev: ReadonlyMap<string, V>,
	next: ReadonlyMap<string, V>,
	onUpsert: (key: string, value: V) => void,
	onDelete: (key: string) => void,
): void {
	for (const key of prev.keys()) {
		if (!next.has(key)) onDelete(key);
	}
	for (const [key, value] of next) {
		const prior = prev.get(key);
		if (prior === undefined || !valuesEqual(prior, value)) {
			onUpsert(key, value);
		}
	}
}

function enforcePrivateDbPermissions(dbPath: string): void {
	if (dbPath === ":memory:" || dbPath.startsWith("file:")) return;
	// invariant(AD-32): SQLite channel store and its parent directory use private 0600/0700 permissions
	const parent = dirname(dbPath);
	if (parent && parent !== "." && !existsSync(parent)) {
		mkdirSync(parent, { recursive: true, mode: 0o700 });
		chmodSync(parent, 0o700);
	}
	if (!existsSync(dbPath)) {
		const fd = openSync(dbPath, constants.O_CREAT | constants.O_RDWR, 0o600);
		closeSync(fd);
	}
	chmodSync(dbPath, 0o600);
}

function tightenWalSidecarPermissions(dbPath: string): void {
	if (dbPath === ":memory:" || dbPath.startsWith("file:")) return;
	for (const suffix of ["", "-wal", "-shm"]) {
		const target = `${dbPath}${suffix}`;
		if (existsSync(target)) {
			try {
				chmodSync(target, 0o600);
			} catch {}
		}
	}
}

function verifyAndInitializeSchema(db: Database): void {
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA synchronous = FULL;");
	db.exec("PRAGMA busy_timeout = 5000;");
	db.exec("PRAGMA foreign_keys = ON;");

	const userVersionRow = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
	const userVersion = userVersionRow?.user_version ?? 0;
	// invariant(AD-32): refuse future schema versions with typed ChannelError rather than silently wiping state
	if (userVersion > CHANNEL_SQLITE_SCHEMA_VERSION) {
		throw new ChannelError({
			code: "storage_failed",
			message: `Unsupported future channel SQLite user_version ${userVersion} (max supported ${CHANNEL_SQLITE_SCHEMA_VERSION})`,
		});
	}

	const metaExists = db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'channel_meta'",
		)
		.get();
	if (metaExists) {
		const verRow = db
			.query<{ value: string }, []>("SELECT value FROM channel_meta WHERE key = 'schema_version'")
			.get();
		if (verRow) {
			const parsed = Number(verRow.value);
			if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > CHANNEL_SQLITE_SCHEMA_VERSION) {
				throw new ChannelError({
					code: "storage_failed",
					message: `Unsupported channel SQLite schema_version ${verRow.value} (supported: ${CHANNEL_SQLITE_SCHEMA_VERSION})`,
				});
			}
		}
	}

	db.exec("BEGIN IMMEDIATE");
	try {
		for (const ddl of SCHEMA_DDL) {
			db.exec(ddl);
		}
		const existingVer = db
			.query<{ value: string }, []>("SELECT value FROM channel_meta WHERE key = 'schema_version'")
			.get();
		if (existingVer) {
			const parsed = Number(existingVer.value);
			if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > CHANNEL_SQLITE_SCHEMA_VERSION) {
				throw new ChannelError({
					code: "storage_failed",
					message: `Unsupported channel SQLite schema_version ${existingVer.value} (supported: ${CHANNEL_SQLITE_SCHEMA_VERSION})`,
				});
			}
			if (parsed === 1) {
				if (
					!db
						.query("SELECT 1 FROM pragma_table_info('channel_cards') WHERE name='home_scope'")
						.get()
				)
					db.exec("ALTER TABLE channel_cards ADD COLUMN home_scope TEXT");
				db.query("UPDATE channel_meta SET value=? WHERE key='schema_version'").run(
					String(CHANNEL_SQLITE_SCHEMA_VERSION),
				);
			}
		} else {
			db.query("INSERT INTO channel_meta(key, value) VALUES('schema_version', ?)").run(
				String(CHANNEL_SQLITE_SCHEMA_VERSION),
			);
		}
		db.query("INSERT OR IGNORE INTO channel_meta(key, value) VALUES('commit_seq', '0')").run();
		if (userVersion < CHANNEL_SQLITE_SCHEMA_VERSION) {
			db.exec(`PRAGMA user_version = ${CHANNEL_SQLITE_SCHEMA_VERSION}`);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}

function loadStateFromDb(db: Database): ChannelStateSnapshot {
	const state = createEmptyChannelState();

	const metaRows = db
		.query<{ key: string; value: string }, []>("SELECT key, value FROM channel_meta")
		.all();
	for (const row of metaRows) {
		if (row.key === "confirmation_part_seq") state.confirmationPartSeq = Number(row.value) || 0;
		else if (row.key === "notice_seq") state.noticeSeq = Number(row.value) || 0;
		else if (row.key === "listener_queue_seq") state.listenerQueueSeq = Number(row.value) || 0;
	}

	for (const r of db
		.query<
			{
				binding_id: string;
				account_id: string;
				platform: string;
				runtime: string;
				status: string;
				generation: number;
				stranger_policy: string;
				profile_json: string;
				credentials_sealed: Uint8Array;
				credentials_json: string;
				link_address: string | null;
				created_at: number;
				updated_at: number;
			},
			[]
		>("SELECT * FROM channel_bindings")
		.all()) {
		state.bindings.set(r.binding_id, {
			bindingId: r.binding_id,
			accountId: r.account_id,
			platform: r.platform as ChannelPlatform,
			runtime: r.runtime as BindingRecord["runtime"],
			status: r.status as BindingRecord["status"],
			generation: r.generation,
			strangerPolicy: r.stranger_policy as BindingRecord["strangerPolicy"],
			profile: JSON.parse(r.profile_json) as ChannelProfile,
			credentialsSealed: toOwnedBytes(r.credentials_sealed),
			credentials: JSON.parse(r.credentials_json) as Readonly<Record<string, string>>,
			linkAddress: r.link_address,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ key_name: string; sealed: Uint8Array }, []>("SELECT * FROM channel_private_keys")
		.all()) {
		state.privateKeys.set(r.key_name, toOwnedBytes(r.sealed));
	}

	for (const r of db
		.query<
			{
				id_key: string;
				binding_id: string;
				platform_user_id: string;
				principal_kind: string;
				principal_id: string;
				display: string | null;
				aliases_json: string;
				linked_at: number;
				linked_by: string;
			},
			[]
		>("SELECT * FROM channel_identities")
		.all()) {
		state.identities.set(r.id_key, {
			bindingId: r.binding_id,
			platformUserId: r.platform_user_id,
			principalKind: r.principal_kind as PrincipalKind,
			principalId: r.principal_id,
			display: r.display,
			aliases: JSON.parse(r.aliases_json) as readonly string[],
			linkedAt: r.linked_at,
			linkedBy: r.linked_by,
		});
	}

	for (const r of db
		.query<{ alias_key: string; canonical_user_id: string }, []>(
			"SELECT * FROM channel_identity_aliases",
		)
		.all()) {
		state.identityAliases.set(r.alias_key, r.canonical_user_id);
	}

	for (const r of db
		.query<
			{
				code_hash: string;
				binding_id: string;
				request_id: string | null;
				minted_by: string;
				expires_at: number;
				used_at: number | null;
			},
			[]
		>("SELECT * FROM channel_link_codes")
		.all()) {
		state.linkCodes.set(r.code_hash, {
			codeHash: r.code_hash,
			bindingId: r.binding_id,
			requestId: r.request_id,
			mintedBy: r.minted_by,
			expiresAt: r.expires_at,
			usedAt: r.used_at,
		});
	}

	state.linkFailures = db
		.query<{ binding_id: string; user_id: string; at: number }, []>(
			"SELECT binding_id, user_id, at FROM channel_link_failures ORDER BY id ASC",
		)
		.all()
		.map(
			(r): LinkFailureRecord => ({
				bindingId: r.binding_id,
				userId: r.user_id,
				at: r.at,
			}),
		);

	for (const r of db
		.query<
			{
				stranger_key: string;
				binding_id: string;
				platform_user_id: string;
				first_seen: number;
				last_seen: number;
				count: number;
				pairing_code_hash: string | null;
				pairing_expires_at: number | null;
				replied_at: number | null;
			},
			[]
		>("SELECT * FROM channel_strangers")
		.all()) {
		state.strangers.set(r.stranger_key, {
			bindingId: r.binding_id,
			platformUserId: r.platform_user_id,
			firstSeen: r.first_seen,
			lastSeen: r.last_seen,
			count: r.count,
			pairingCodeHash: r.pairing_code_hash,
			pairingExpiresAt: r.pairing_expires_at,
			repliedAt: r.replied_at,
		});
	}

	for (const r of db
		.query<
			{
				route_key: string;
				binding_id: string;
				match_kind: string;
				match_value: string;
				target_kind: string;
				target_id: string | null;
				busy_mode: string;
				observe_ambient: number;
			},
			[]
		>("SELECT * FROM channel_routes")
		.all()) {
		state.routes.set(r.route_key, {
			bindingId: r.binding_id,
			matchKind: r.match_kind as RouteMatchKind,
			matchValue: r.match_value,
			targetKind: r.target_kind as RouteRecord["targetKind"],
			targetId: r.target_id,
			busyMode: r.busy_mode as BusyMode,
			observeAmbient: r.observe_ambient === 1,
		});
	}

	for (const r of db
		.query<
			{
				conversation_id: string;
				binding_id: string;
				first_contact_at: number | null;
				last_inbound_at: number | null;
				last_outbound_at: number | null;
				pinned_target_kind: string | null;
				pinned_target_id: string | null;
				pinned_until: number | null;
				is_direct: number;
			},
			[]
		>("SELECT * FROM channel_conversations")
		.all()) {
		state.conversations.set(r.conversation_id, {
			conversationId: r.conversation_id,
			bindingId: r.binding_id,
			firstContactAt: r.first_contact_at,
			lastInboundAt: r.last_inbound_at,
			lastOutboundAt: r.last_outbound_at,
			pinnedTargetKind: r.pinned_target_kind as ConversationRecord["pinnedTargetKind"],
			pinnedTargetId: r.pinned_target_id,
			pinnedUntil: r.pinned_until,
			isDirect: r.is_direct === 1,
		});
	}

	for (const r of db
		.query<{ path_key: string; conversation_id: string }, []>(
			"SELECT path_key, conversation_id FROM channel_contact_paths",
		)
		.all()) {
		const set = state.contactPaths.get(r.path_key) ?? new Set<string>();
		set.add(r.conversation_id);
		state.contactPaths.set(r.path_key, set);
	}

	for (const r of db
		.query<
			{
				burst_id: string;
				binding_id: string;
				platform: string;
				conversation_id: string;
				host_id: string;
				epoch: number;
				target_kind: string;
				target_id: string | null;
				busy_mode: string;
				profile_json: string;
				opened_at: number;
				due_at: number;
				parts: number;
				sender_id: string | null;
				state: string;
			},
			[]
		>("SELECT * FROM channel_bursts")
		.all()) {
		state.bursts.set(r.burst_id, {
			burstId: r.burst_id,
			bindingId: r.binding_id,
			platform: r.platform,
			conversationId: r.conversation_id,
			hostId: r.host_id,
			epoch: r.epoch,
			targetKind: r.target_kind as BurstRecord["targetKind"],
			targetId: r.target_id,
			busyMode: r.busy_mode as BusyMode,
			profileJson: r.profile_json,
			openedAt: r.opened_at,
			dueAt: r.due_at,
			parts: r.parts,
			senderId: r.sender_id,
			state: r.state as BurstRecord["state"],
		});
	}

	for (const r of db
		.query<
			{
				inbox_id: string;
				binding_id: string;
				platform_message_id: string;
				conversation_id: string;
				burst_id: string;
				target_kind: string;
				target_id: string | null;
				host_id: string;
				body: Uint8Array | null;
				state: string;
				received_at: number;
				delivered_at: number | null;
				consumed_at: number | null;
				part_order: number;
			},
			[]
		>("SELECT * FROM channel_inbox_parts")
		.all()) {
		state.inboxParts.set(r.inbox_id, {
			inboxId: r.inbox_id,
			bindingId: r.binding_id,
			platformMessageId: r.platform_message_id,
			conversationId: r.conversation_id,
			burstId: r.burst_id,
			targetKind: r.target_kind as InboxPartRecord["targetKind"],
			targetId: r.target_id,
			hostId: r.host_id,
			body: bytesOrNull(r.body),
			state: r.state as InboxPartRecord["state"],
			receivedAt: r.received_at,
			deliveredAt: r.delivered_at,
			consumedAt: r.consumed_at,
			partOrder: r.part_order,
		});
	}

	for (const r of db
		.query<
			{ event_key: string; binding_id: string; kind: string; ref: string | null; at: number },
			[]
		>("SELECT * FROM channel_intake_receipts")
		.all()) {
		state.intakeReceipts.set(r.event_key, {
			bindingId: r.binding_id,
			eventKey: r.event_key,
			kind: r.kind,
			ref: r.ref,
			at: r.at,
		});
	}

	for (const r of db
		.query<
			{
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				markdown: string;
				receipt_key: string;
				state: string;
				created_at: number;
				sent_at: number | null;
			},
			[]
		>("SELECT * FROM channel_intake_replies")
		.all()) {
		state.intakeReplies.set(r.outbound_id, {
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			markdown: r.markdown,
			receiptKey: r.receipt_key,
			state: r.state as IntakeReplyRecord["state"],
			createdAt: r.created_at,
			sentAt: r.sent_at,
		});
	}

	for (const r of db
		.query<
			{ burst_id: string; state: string; submission_id: string | null; updated_at: number },
			[]
		>("SELECT * FROM channel_home_receipts")
		.all()) {
		state.homeReceipts.set(r.burst_id, {
			burstId: r.burst_id,
			state: r.state as HomeReceiptRecord["state"],
			submissionId: r.submission_id,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ host_id: string; connected: number; updated_at: number }, []>(
			"SELECT * FROM channel_hosts",
		)
		.all()) {
		state.hosts.set(r.host_id, {
			hostId: r.host_id,
			connected: r.connected === 1,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ target_key: string; host_id: string; epoch: number; state: string }, []>(
			"SELECT * FROM channel_moves",
		)
		.all()) {
		state.moves.set(r.target_key, {
			targetKey: r.target_key,
			hostId: r.host_id,
			epoch: r.epoch,
			state: r.state as MoveRecord["state"],
		});
	}

	for (const r of db
		.query<{ binding_id: string; source_id: string }, []>("SELECT * FROM channel_event_sources")
		.all()) {
		state.eventSources.set(r.binding_id, r.source_id);
	}

	for (const r of db
		.query<
			{
				event_key: string;
				target_id: string;
				draft_bytes: Uint8Array;
				state: string;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_ambient_outbox")
		.all()) {
		state.ambientOutbox.set(r.event_key, {
			eventKey: r.event_key,
			targetId: r.target_id,
			draftBytes: toOwnedBytes(r.draft_bytes),
			state: r.state as AmbientEventOutboxRecord["state"],
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<
			{
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				interaction_id: string;
				thread_id: string;
				revision: number;
				kind: string;
				short_id: string;
				home_scope: string | null;
				digest: string;
				status: string;
				platform_message_id: string | null;
				spec_sealed: Uint8Array | null;
				expires_at: number | null;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_cards")
		.all()) {
		state.cards.set(r.outbound_id, {
			...(r.home_scope ? { homeScope: r.home_scope } : {}),
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			interactionId: r.interaction_id,
			threadId: r.thread_id,
			revision: r.revision,
			kind: r.kind,
			shortId: r.short_id,
			digest: r.digest,
			status: r.status as CardStatus,
			platformMessageId: r.platform_message_id,
			specSealed: bytesOrNull(r.spec_sealed),
			expiresAt: r.expires_at,
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<
			{
				route_key: string;
				thread_id: string;
				request_id: string;
				digest: string;
				recipients_json: string;
			},
			[]
		>("SELECT * FROM channel_card_routes")
		.all()) {
		state.cardRoutes.set(r.route_key, {
			threadId: r.thread_id,
			requestId: r.request_id,
			digest: r.digest,
			recipientsJson: r.recipients_json,
		});
	}

	for (const r of db
		.query<
			{
				id: string;
				thread_id: string;
				binding_id: string;
				room: string;
				platform: string;
				due_at: number;
				revision: number;
			},
			[]
		>("SELECT * FROM channel_confirmation_groups")
		.all()) {
		state.confirmationGroups.set(r.id, {
			id: r.id,
			threadId: r.thread_id,
			bindingId: r.binding_id,
			room: r.room,
			platform: r.platform,
			dueAt: r.due_at,
			revision: r.revision,
		});
	}

	for (const r of db
		.query<{ outbound_id: string; group_id: string; digest: string; seq: number }, []>(
			"SELECT * FROM channel_confirmation_parts",
		)
		.all()) {
		state.confirmationParts.set(r.outbound_id, {
			outboundId: r.outbound_id,
			groupId: r.group_id,
			digest: r.digest,
			seq: r.seq,
		});
	}

	for (const r of db
		.query<
			{
				outcome_key: string;
				thread_id: string;
				interaction_id: string;
				revision: number;
				body_sealed: Uint8Array;
			},
			[]
		>("SELECT * FROM channel_card_outcomes")
		.all()) {
		state.cardOutcomes.set(r.outcome_key, {
			threadId: r.thread_id,
			interactionId: r.interaction_id,
			revision: r.revision,
			bodySealed: toOwnedBytes(r.body_sealed),
		});
	}

	for (const r of db
		.query<{ id: string; outbound_id: string; body_sealed: Uint8Array; created_at: number }, []>(
			"SELECT * FROM channel_card_edits",
		)
		.all()) {
		state.cardEdits.set(r.id, {
			id: r.id,
			outboundId: r.outbound_id,
			bodySealed: toOwnedBytes(r.body_sealed),
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<
			{
				answer_id: string;
				interaction_id: string;
				thread_id: string;
				revision: number;
				binding_id: string;
				body_sealed: Uint8Array;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_card_answers")
		.all()) {
		state.cardAnswers.set(r.answer_id, {
			answerId: r.answer_id,
			interactionId: r.interaction_id,
			threadId: r.thread_id,
			revision: r.revision,
			bindingId: r.binding_id,
			bodySealed: toOwnedBytes(r.body_sealed),
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<
			{
				resolution_key: string;
				outbound_id: string;
				thread_id: string;
				interaction_id: string;
				revision: number;
				binding_id: string;
				room: string;
				platform: string;
				short_id: string;
				group_id: string | null;
				label: string;
				status: string;
				last_error: string | null;
				attempts: number;
				updated_at: number;
			},
			[]
		>("SELECT * FROM channel_card_copy_resolutions")
		.all()) {
		state.cardCopyResolutions.set(r.resolution_key, {
			key: r.resolution_key,
			outboundId: r.outbound_id,
			threadId: r.thread_id,
			interactionId: r.interaction_id,
			revision: r.revision,
			bindingId: r.binding_id,
			room: r.room,
			platform: r.platform,
			shortId: r.short_id,
			groupId: r.group_id,
			label: r.label,
			status: r.status as CardCopyResolutionRecord["status"],
			lastError: r.last_error,
			attempts: r.attempts,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<
			{
				interaction_key: string;
				thread_id: string;
				interaction_id: string;
				revision: number;
				status: string;
				call_digest: string | null;
				winner_answer_id: string | null;
				outcome: string | null;
				answered_by: string | null;
				answered_via: string | null;
				answered_at: number | null;
				granted_always_rule: number;
			},
			[]
		>("SELECT * FROM channel_interactions")
		.all()) {
		state.interactions.set(r.interaction_key, {
			threadId: r.thread_id,
			interactionId: r.interaction_id,
			revision: r.revision,
			status: r.status as AuthoritativeInteractionRecord["status"],
			callDigest: r.call_digest,
			winnerAnswerId: r.winner_answer_id,
			outcome: r.outcome,
			answeredBy: r.answered_by,
			answeredVia: r.answered_via,
			answeredAt: r.answered_at,
			grantedAlwaysRule: r.granted_always_rule === 1,
		});
	}

	for (const r of db
		.query<{ rule_key: string }, []>("SELECT rule_key FROM channel_granted_always_rules")
		.all()) {
		state.grantedAlwaysRules.add(r.rule_key);
	}

	for (const r of db
		.query<
			{
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				kind: string;
				from_thread_id: string | null;
				recipient: string | null;
				payload_digest: string | null;
				body_sealed: Uint8Array | null;
				state: string;
				attempts: number;
				attempt_at: number | null;
				next_attempt_at: number | null;
				sent_at: number | null;
				last_error: string | null;
				platform_message_ids_json: string | null;
				wa_mode: string | null;
				wa_number: string | null;
				delivered_binding_id: string | null;
				delivered_conversation_id: string | null;
				sending_lease_owner: string | null;
				sending_lease_expires_at: number | null;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_outbox_ledger")
		.all()) {
		state.outboxLedger.set(r.outbound_id, {
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			kind: r.kind as OutboxLedgerRecord["kind"],
			fromThreadId: r.from_thread_id,
			recipient: r.recipient,
			payloadDigest: r.payload_digest,
			bodySealed: bytesOrNull(r.body_sealed),
			state: r.state as OutboxLedgerState,
			attempts: r.attempts,
			attemptAt: r.attempt_at,
			nextAttemptAt: r.next_attempt_at,
			sentAt: r.sent_at,
			lastError: r.last_error,
			platformMessageIds:
				r.platform_message_ids_json !== null
					? (JSON.parse(r.platform_message_ids_json) as readonly string[])
					: null,
			waMode: r.wa_mode,
			waNumber: r.wa_number,
			deliveredBindingId: r.delivered_binding_id,
			deliveredConversationId: r.delivered_conversation_id,
			sendingLeaseOwner: r.sending_lease_owner,
			sendingLeaseExpiresAt: r.sending_lease_expires_at,
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<{ sent_key: string; outbound_id: string }, []>("SELECT * FROM channel_sent_platform_ids")
		.all()) {
		state.sentPlatformIds.set(r.sent_key, r.outbound_id);
	}

	for (const r of db
		.query<
			{
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				from_thread_id: string | null;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_delivery_errors")
		.all()) {
		state.deliveryErrors.set(r.outbound_id, {
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			fromThreadId: r.from_thread_id,
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<
			{
				receipt_key: string;
				outbound_id: string;
				binding_id: string;
				conversation_id: string;
				outcome: string;
				platform_id: string | null;
				updated_at: number;
			},
			[]
		>("SELECT * FROM channel_listener_send_receipts")
		.all()) {
		state.listenerSendReceipts.set(r.receipt_key, {
			outboundId: r.outbound_id,
			bindingId: r.binding_id,
			conversationId: r.conversation_id,
			outcome: r.outcome as ListenerSendReceiptRecord["outcome"],
			platformId: r.platform_id,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ usage_key: string; count: number }, []>("SELECT * FROM channel_wa_usage")
		.all()) {
		state.waUsage.set(r.usage_key, r.count);
	}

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
			},
			[]
		>("SELECT * FROM channel_streams")
		.all()) {
		state.streams.set(r.outbound_id, {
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
			bodySealed: bytesOrNull(r.body_sealed),
			splitIds: JSON.parse(r.split_ids_json) as readonly string[],
			sentIds: JSON.parse(r.sent_ids_json) as readonly string[],
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ kv_key: string; value: string; expires_at: number | null }, []>(
			"SELECT * FROM channel_suggested_reply_kv",
		)
		.all()) {
		state.suggestedReplyKv.set(r.kv_key, {
			key: r.kv_key,
			value: r.value,
			expiresAt: r.expires_at,
		});
	}

	const prefsRow = db
		.query<
			{
				rev: number;
				timezone: string;
				quiet_start: string | null;
				quiet_end: string | null;
				order_json: string;
				important_per_hour: number | null;
				urgent_per_day: number | null;
			},
			[]
		>("SELECT * FROM channel_notify_prefs WHERE id = 1")
		.get();
	if (prefsRow) {
		state.notifyPrefs = {
			rev: prefsRow.rev,
			timezone: prefsRow.timezone,
			quietHours:
				prefsRow.quiet_start !== null && prefsRow.quiet_end !== null
					? { start: prefsRow.quiet_start, end: prefsRow.quiet_end }
					: null,
			order: JSON.parse(prefsRow.order_json) as readonly string[],
			...(prefsRow.important_per_hour !== null
				? { importantPerHour: prefsRow.important_per_hour }
				: {}),
			...(prefsRow.urgent_per_day !== null ? { urgentPerDay: prefsRow.urgent_per_day } : {}),
		};
	}

	for (const r of db
		.query<
			{
				notice_id: string;
				seq: number;
				at: number;
				urgency: string;
				effective_urgency: string;
				markdown: string;
				fold_key: string | null;
				link: string | null;
				from_thread_id: string;
				disposition: string;
				group_id: string | null;
				binding_id: string | null;
				received_at: number;
				payload_digest: string;
				limit_counted: number;
			},
			[]
		>("SELECT * FROM channel_notices")
		.all()) {
		state.notices.set(r.notice_id, {
			noticeId: r.notice_id,
			seq: r.seq,
			at: r.at,
			urgency: r.urgency as NoticeRecord["urgency"],
			effectiveUrgency: r.effective_urgency as NoticeRecord["effectiveUrgency"],
			markdown: r.markdown,
			foldKey: r.fold_key,
			link: r.link,
			fromThreadId: r.from_thread_id,
			disposition: r.disposition as NoticeRecord["disposition"],
			groupId: r.group_id,
			bindingId: r.binding_id,
			receivedAt: r.received_at,
			payloadDigest: r.payload_digest,
			limitCounted: r.limit_counted === 1,
		});
	}

	for (const r of db
		.query<
			{
				group_id: string;
				fold_key: string | null;
				fold_until: number;
				held: number;
				due_at: number | null;
				wanted: number;
				sent: number;
				choices_json: string;
				choice_index: number;
				first_body: string | null;
				first_count: number | null;
				outbound_id: string | null;
				platform_ids_json: string;
				attempt: number;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_notice_groups")
		.all()) {
		state.noticeGroups.set(r.group_id, {
			groupId: r.group_id,
			foldKey: r.fold_key,
			foldUntil: r.fold_until,
			held: r.held === 1,
			dueAt: r.due_at,
			wanted: r.wanted,
			sent: r.sent,
			choices: JSON.parse(r.choices_json) as readonly NoticeChoiceRecord[],
			choiceIndex: r.choice_index,
			firstBody: r.first_body,
			firstCount: r.first_count,
			outboundId: r.outbound_id,
			platformIds: JSON.parse(r.platform_ids_json) as readonly string[],
			attempt: r.attempt,
			createdAt: r.created_at,
		});
	}

	for (const r of db
		.query<{ spend_key: string; count: number }, []>("SELECT * FROM channel_notify_spend")
		.all()) {
		state.notifySpend.set(r.spend_key, r.count);
	}

	for (const r of db
		.query<{ occurrence_key: string; outbound_id: string; dispatched_at: number }, []>(
			"SELECT * FROM channel_briefing_occurrences",
		)
		.all()) {
		state.briefingOccurrences.set(r.occurrence_key, {
			outboundId: r.outbound_id,
			dispatchedAt: r.dispatched_at,
		});
	}

	for (const r of db
		.query<
			{
				binding_id: string;
				account_id: string;
				host_id: string;
				generation: number;
				live: number;
				cursor: string | null;
				active_contact_snapshot: string | null;
				updated_at: number;
			},
			[]
		>("SELECT * FROM channel_listener_sessions")
		.all()) {
		state.listenerSessions.set(r.binding_id, {
			bindingId: r.binding_id,
			accountId: r.account_id,
			hostId: r.host_id,
			generation: r.generation,
			live: r.live === 1,
			cursor: r.cursor,
			activeContactSnapshot: r.active_contact_snapshot,
			updatedAt: r.updated_at,
		});
	}

	state.listenerQueue = db
		.query<
			{
				seq: number;
				binding_id: string;
				generation: number;
				event_id: string;
				kind: string;
				payload_json: string;
				created_at: number;
			},
			[]
		>("SELECT * FROM channel_listener_queue ORDER BY seq ASC")
		.all()
		.map(
			(r): ListenerQueuedFrameRecord => ({
				seq: r.seq,
				bindingId: r.binding_id,
				generation: r.generation,
				eventId: r.event_id,
				kind: r.kind as ListenerQueuedFrameRecord["kind"],
				payloadJson: r.payload_json,
				createdAt: r.created_at,
			}),
		);

	for (const r of db
		.query<
			{
				snap_key: string;
				binding_id: string;
				snapshot: string;
				digest: string;
				since: number | null;
			},
			[]
		>("SELECT * FROM channel_contact_snapshots")
		.all()) {
		state.contactSnapshots.set(r.snap_key, {
			bindingId: r.binding_id,
			snapshot: r.snapshot,
			digest: r.digest,
			since: r.since,
		});
	}

	for (const r of db
		.query<
			{
				receipt: string;
				binding_id: string;
				generation: number;
				platform: string;
				sealed_request: Uint8Array;
				received_at: number;
				forwarded_at: number | null;
			},
			[]
		>("SELECT * FROM channel_fallback_raw")
		.all()) {
		state.fallbackRaw.set(r.receipt, {
			receipt: r.receipt,
			bindingId: r.binding_id,
			generation: r.generation,
			platform: r.platform as FallbackRawRecord["platform"],
			sealedRequest: toOwnedBytes(r.sealed_request),
			receivedAt: r.received_at,
			forwardedAt: r.forwarded_at,
		});
	}

	for (const r of db
		.query<
			{
				res_key: string;
				binding_id: string;
				generation: number;
				cause: string;
				operation_json: string;
				state: string;
				result_json: string | null;
				created_at: number;
				updated_at: number;
			},
			[]
		>("SELECT * FROM channel_fallback_reservations")
		.all()) {
		state.fallbackReservations.set(r.res_key, {
			key: r.res_key,
			bindingId: r.binding_id,
			generation: r.generation,
			cause: r.cause,
			operation: JSON.parse(r.operation_json) as CarrierOperation,
			state: r.state as FallbackReservationRecord["state"],
			result: r.result_json !== null ? (JSON.parse(r.result_json) as CarrierResult) : null,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		});
	}

	for (const r of db
		.query<{ challenge_id: string }, []>("SELECT challenge_id FROM channel_meta_handshakes")
		.all()) {
		state.metaHandshakes.add(r.challenge_id);
	}

	return state;
}

function readCommitSeq(db: Database): number {
	const row = db
		.query<{ value: string }, []>("SELECT value FROM channel_meta WHERE key = 'commit_seq'")
		.get();
	return row ? Number(row.value) || 0 : 0;
}

function syncTrackedMap<K extends ChannelMapField>(
	db: Database,
	tx: TrackedChannelTransaction,
	base: Readonly<ChannelStateSnapshot>,
	field: K,
	tableName: string,
	onUpsert: (
		key: string,
		value: ChannelStateSnapshot[K] extends Map<string, infer V> ? V : never,
	) => void,
	onDelete: (key: string) => void,
): void {
	type V = ChannelStateSnapshot[K] extends Map<string, infer Val> ? Val : never;
	const replaced = tx.replacedMaps.get(field) as Map<string, V> | undefined;
	if (replaced) {
		diffMap(base[field] as unknown as ReadonlyMap<string, V>, replaced, onUpsert, onDelete);
		return;
	}
	const overlay = tx.mapOverlays.get(field) as OverlayMap<string, V> | undefined;
	if (!overlay?.dirty) return;
	if (overlay.cleared) {
		db.exec(`DELETE FROM ${tableName}`);
	} else {
		for (const key of overlay.deletes) {
			onDelete(key);
		}
	}
	for (const [key, value] of overlay.puts) {
		onUpsert(key, value);
	}
}

function syncTrackedSet(
	db: Database,
	tx: TrackedChannelTransaction,
	base: Readonly<ChannelStateSnapshot>,
	field: ChannelSetField,
	tableName: string,
	onInsert: (value: string) => void,
	onDelete: (value: string) => void,
): void {
	const replaced = tx.replacedSets.get(field);
	if (replaced) {
		const prev = base[field];
		for (const item of prev) {
			if (!replaced.has(item)) onDelete(item);
		}
		for (const item of replaced) {
			if (!prev.has(item)) onInsert(item);
		}
		return;
	}
	const overlay = tx.setOverlays.get(field) as OverlaySet<string> | undefined;
	if (!overlay?.dirty) return;
	if (overlay.cleared) {
		db.exec(`DELETE FROM ${tableName}`);
	} else {
		for (const item of overlay.deletes) {
			onDelete(item);
		}
	}
	for (const item of overlay.adds) {
		onInsert(item);
	}
}

function commitTrackedTxToDb(
	db: Database,
	prev: Readonly<ChannelStateSnapshot>,
	tx: TrackedChannelTransaction,
): void {
	const upsertMeta = db.query(
		"INSERT INTO channel_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	);
	if (tx.dirtyScalars.has("confirmationPartSeq")) {
		const nextVal = tx.dirtyScalars.get("confirmationPartSeq") as number;
		if (prev.confirmationPartSeq !== nextVal) {
			upsertMeta.run("confirmation_part_seq", String(nextVal));
		}
	}
	if (tx.dirtyScalars.has("noticeSeq")) {
		const nextVal = tx.dirtyScalars.get("noticeSeq") as number;
		if (prev.noticeSeq !== nextVal) {
			upsertMeta.run("notice_seq", String(nextVal));
		}
	}
	if (tx.dirtyScalars.has("listenerQueueSeq")) {
		const nextVal = tx.dirtyScalars.get("listenerQueueSeq") as number;
		if (prev.listenerQueueSeq !== nextVal) {
			upsertMeta.run("listener_queue_seq", String(nextVal));
		}
	}

	syncTrackedMap(
		db,
		tx,
		prev,
		"bindings",
		"channel_bindings",
		(_k, v) => {
			// invariant(AD-32): never persist plaintext secret tokens alongside sealedCredentials in SQLite or WAL
			const persistedCredentials =
				v.credentialsSealed.byteLength > 0 ? stripSecretCredentials(v.credentials) : v.credentials;
			db.query(
				`INSERT OR REPLACE INTO channel_bindings(
					binding_id, account_id, platform, runtime, status, generation, stranger_policy,
					profile_json, credentials_sealed, credentials_json, link_address, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.bindingId,
				v.accountId,
				v.platform,
				v.runtime,
				v.status,
				v.generation,
				v.strangerPolicy,
				JSON.stringify(v.profile),
				v.credentialsSealed,
				JSON.stringify(persistedCredentials),
				v.linkAddress,
				v.createdAt,
				v.updatedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_bindings WHERE binding_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"privateKeys",
		"channel_private_keys",
		(k, v) => {
			db.query("INSERT OR REPLACE INTO channel_private_keys(key_name, sealed) VALUES(?, ?)").run(
				k,
				v,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_private_keys WHERE key_name = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"identities",
		"channel_identities",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_identities(
					id_key, binding_id, platform_user_id, principal_kind, principal_id,
					display, aliases_json, linked_at, linked_by
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.bindingId,
				v.platformUserId,
				v.principalKind,
				v.principalId,
				v.display,
				JSON.stringify(v.aliases),
				v.linkedAt,
				v.linkedBy,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_identities WHERE id_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"identityAliases",
		"channel_identity_aliases",
		(k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_identity_aliases(alias_key, canonical_user_id) VALUES(?, ?)",
			).run(k, v);
		},
		(k) => {
			db.query("DELETE FROM channel_identity_aliases WHERE alias_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"linkCodes",
		"channel_link_codes",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_link_codes(
					code_hash, binding_id, request_id, minted_by, expires_at, used_at
				) VALUES(?, ?, ?, ?, ?, ?)`,
			).run(v.codeHash, v.bindingId, v.requestId, v.mintedBy, v.expiresAt, v.usedAt);
		},
		(k) => {
			db.query("DELETE FROM channel_link_codes WHERE code_hash = ?").run(k);
		},
	);

	if (tx.dirtyArrays.has("linkFailures")) {
		const nextFailures = tx.dirtyArrays.get("linkFailures") as readonly LinkFailureRecord[];
		if (!valuesEqual(prev.linkFailures, nextFailures)) {
			db.exec("DELETE FROM channel_link_failures");
			const ins = db.query(
				"INSERT INTO channel_link_failures(binding_id, user_id, at) VALUES(?, ?, ?)",
			);
			for (const item of nextFailures) {
				ins.run(item.bindingId, item.userId, item.at);
			}
		}
	}

	syncTrackedMap(
		db,
		tx,
		prev,
		"strangers",
		"channel_strangers",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_strangers(
					stranger_key, binding_id, platform_user_id, first_seen, last_seen,
					count, pairing_code_hash, pairing_expires_at, replied_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.bindingId,
				v.platformUserId,
				v.firstSeen,
				v.lastSeen,
				v.count,
				v.pairingCodeHash,
				v.pairingExpiresAt,
				v.repliedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_strangers WHERE stranger_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"routes",
		"channel_routes",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_routes(
					route_key, binding_id, match_kind, match_value, target_kind,
					target_id, busy_mode, observe_ambient
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.bindingId,
				v.matchKind,
				v.matchValue,
				v.targetKind,
				v.targetId,
				v.busyMode,
				v.observeAmbient ? 1 : 0,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_routes WHERE route_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"conversations",
		"channel_conversations",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_conversations(
					conversation_id, binding_id, first_contact_at, last_inbound_at, last_outbound_at,
					pinned_target_kind, pinned_target_id, pinned_until, is_direct
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.conversationId,
				v.bindingId,
				v.firstContactAt,
				v.lastInboundAt,
				v.lastOutboundAt,
				v.pinnedTargetKind,
				v.pinnedTargetId,
				v.pinnedUntil,
				v.isDirect ? 1 : 0,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_conversations WHERE conversation_id = ?").run(k);
		},
	);

	const replacedContactPaths = tx.replacedMaps.get("contactPaths") as
		| Map<string, Set<string>>
		| undefined;
	if (replacedContactPaths) {
		for (const [pathKey, prevSet] of prev.contactPaths) {
			const nextSet = replacedContactPaths.get(pathKey);
			if (!nextSet) {
				db.query("DELETE FROM channel_contact_paths WHERE path_key = ?").run(pathKey);
			} else {
				for (const cid of prevSet) {
					if (!nextSet.has(cid)) {
						db.query(
							"DELETE FROM channel_contact_paths WHERE path_key = ? AND conversation_id = ?",
						).run(pathKey, cid);
					}
				}
			}
		}
		for (const [pathKey, nextSet] of replacedContactPaths) {
			const prevSet = prev.contactPaths.get(pathKey);
			for (const cid of nextSet) {
				if (!prevSet?.has(cid)) {
					db.query(
						"INSERT OR IGNORE INTO channel_contact_paths(path_key, conversation_id) VALUES(?, ?)",
					).run(pathKey, cid);
				}
			}
		}
	} else {
		const cpOverlay = tx.mapOverlays.get("contactPaths") as
			| OverlayMap<string, Set<string>>
			| undefined;
		if (cpOverlay?.dirty) {
			if (cpOverlay.cleared) {
				db.exec("DELETE FROM channel_contact_paths");
			} else {
				for (const pathKey of cpOverlay.deletes) {
					db.query("DELETE FROM channel_contact_paths WHERE path_key = ?").run(pathKey);
				}
			}
			for (const [pathKey, nextSet] of cpOverlay.puts) {
				const prevSet = cpOverlay.cleared ? undefined : prev.contactPaths.get(pathKey);
				if (prevSet) {
					for (const cid of prevSet) {
						if (!nextSet.has(cid)) {
							db.query(
								"DELETE FROM channel_contact_paths WHERE path_key = ? AND conversation_id = ?",
							).run(pathKey, cid);
						}
					}
				}
				for (const cid of nextSet) {
					if (!prevSet?.has(cid)) {
						db.query(
							"INSERT OR IGNORE INTO channel_contact_paths(path_key, conversation_id) VALUES(?, ?)",
						).run(pathKey, cid);
					}
				}
			}
		}
	}

	syncTrackedMap(
		db,
		tx,
		prev,
		"bursts",
		"channel_bursts",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_bursts(
					burst_id, binding_id, platform, conversation_id, host_id, epoch, target_kind,
					target_id, busy_mode, profile_json, opened_at, due_at, parts, sender_id, state
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.burstId,
				v.bindingId,
				v.platform,
				v.conversationId,
				v.hostId,
				v.epoch,
				v.targetKind,
				v.targetId,
				v.busyMode,
				v.profileJson,
				v.openedAt,
				v.dueAt,
				v.parts,
				v.senderId,
				v.state,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_bursts WHERE burst_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"inboxParts",
		"channel_inbox_parts",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_inbox_parts(
					inbox_id, binding_id, platform_message_id, conversation_id, burst_id,
					target_kind, target_id, host_id, body, state, received_at,
					delivered_at, consumed_at, part_order
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.inboxId,
				v.bindingId,
				v.platformMessageId,
				v.conversationId,
				v.burstId,
				v.targetKind,
				v.targetId,
				v.hostId,
				v.body,
				v.state,
				v.receivedAt,
				v.deliveredAt,
				v.consumedAt,
				v.partOrder,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_inbox_parts WHERE inbox_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"intakeReceipts",
		"channel_intake_receipts",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_intake_receipts(
					event_key, binding_id, kind, ref, at
				) VALUES(?, ?, ?, ?, ?)`,
			).run(v.eventKey, v.bindingId, v.kind, v.ref, v.at);
		},
		(k) => {
			db.query("DELETE FROM channel_intake_receipts WHERE event_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"intakeReplies",
		"channel_intake_replies",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_intake_replies(
					outbound_id, binding_id, conversation_id, markdown, receipt_key, state, created_at, sent_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.outboundId,
				v.bindingId,
				v.conversationId,
				v.markdown,
				v.receiptKey,
				v.state,
				v.createdAt,
				v.sentAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_intake_replies WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"homeReceipts",
		"channel_home_receipts",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_home_receipts(
					burst_id, state, submission_id, updated_at
				) VALUES(?, ?, ?, ?)`,
			).run(v.burstId, v.state, v.submissionId, v.updatedAt);
		},
		(k) => {
			db.query("DELETE FROM channel_home_receipts WHERE burst_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"hosts",
		"channel_hosts",
		(_k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_hosts(host_id, connected, updated_at) VALUES(?, ?, ?)",
			).run(v.hostId, v.connected ? 1 : 0, v.updatedAt);
		},
		(k) => {
			db.query("DELETE FROM channel_hosts WHERE host_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"moves",
		"channel_moves",
		(_k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_moves(target_key, host_id, epoch, state) VALUES(?, ?, ?, ?)",
			).run(v.targetKey, v.hostId, v.epoch, v.state);
		},
		(k) => {
			db.query("DELETE FROM channel_moves WHERE target_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"eventSources",
		"channel_event_sources",
		(k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_event_sources(binding_id, source_id) VALUES(?, ?)",
			).run(k, v);
		},
		(k) => {
			db.query("DELETE FROM channel_event_sources WHERE binding_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"ambientOutbox",
		"channel_ambient_outbox",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_ambient_outbox(
					event_key, target_id, draft_bytes, state, created_at
				) VALUES(?, ?, ?, ?, ?)`,
			).run(v.eventKey, v.targetId, v.draftBytes, v.state, v.createdAt);
		},
		(k) => {
			db.query("DELETE FROM channel_ambient_outbox WHERE event_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cards",
		"channel_cards",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_cards(
					outbound_id, binding_id, conversation_id, interaction_id, thread_id, revision,
					kind, short_id, digest, status, platform_message_id, spec_sealed, expires_at, created_at, home_scope
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.outboundId,
				v.bindingId,
				v.conversationId,
				v.interactionId,
				v.threadId,
				v.revision,
				v.kind,
				v.shortId,
				v.digest,
				v.status,
				v.platformMessageId,
				v.specSealed,
				v.expiresAt,
				v.createdAt,
				v.homeScope ?? null,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_cards WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cardRoutes",
		"channel_card_routes",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_card_routes(
					route_key, thread_id, request_id, digest, recipients_json
				) VALUES(?, ?, ?, ?, ?)`,
			).run(k, v.threadId, v.requestId, v.digest, v.recipientsJson);
		},
		(k) => {
			db.query("DELETE FROM channel_card_routes WHERE route_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"confirmationGroups",
		"channel_confirmation_groups",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_confirmation_groups(
					id, thread_id, binding_id, room, platform, due_at, revision
				) VALUES(?, ?, ?, ?, ?, ?, ?)`,
			).run(v.id, v.threadId, v.bindingId, v.room, v.platform, v.dueAt, v.revision);
		},
		(k) => {
			db.query("DELETE FROM channel_confirmation_groups WHERE id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"confirmationParts",
		"channel_confirmation_parts",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_confirmation_parts(
					outbound_id, group_id, digest, seq
				) VALUES(?, ?, ?, ?)`,
			).run(v.outboundId, v.groupId, v.digest, v.seq);
		},
		(k) => {
			db.query("DELETE FROM channel_confirmation_parts WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cardOutcomes",
		"channel_card_outcomes",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_card_outcomes(
					outcome_key, thread_id, interaction_id, revision, body_sealed
				) VALUES(?, ?, ?, ?, ?)`,
			).run(k, v.threadId, v.interactionId, v.revision, v.bodySealed);
		},
		(k) => {
			db.query("DELETE FROM channel_card_outcomes WHERE outcome_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cardEdits",
		"channel_card_edits",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_card_edits(
					id, outbound_id, body_sealed, created_at
				) VALUES(?, ?, ?, ?)`,
			).run(v.id, v.outboundId, v.bodySealed, v.createdAt);
		},
		(k) => {
			db.query("DELETE FROM channel_card_edits WHERE id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cardAnswers",
		"channel_card_answers",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_card_answers(
					answer_id, interaction_id, thread_id, revision, binding_id, body_sealed, created_at
				) VALUES(?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.answerId,
				v.interactionId,
				v.threadId,
				v.revision,
				v.bindingId,
				v.bodySealed,
				v.createdAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_card_answers WHERE answer_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"cardCopyResolutions",
		"channel_card_copy_resolutions",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_card_copy_resolutions(
					resolution_key, outbound_id, thread_id, interaction_id, revision, binding_id,
					room, platform, short_id, group_id, label, status, last_error, attempts, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.outboundId,
				v.threadId,
				v.interactionId,
				v.revision,
				v.bindingId,
				v.room,
				v.platform,
				v.shortId,
				v.groupId,
				v.label,
				v.status,
				v.lastError,
				v.attempts,
				v.updatedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_card_copy_resolutions WHERE resolution_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"interactions",
		"channel_interactions",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_interactions(
					interaction_key, thread_id, interaction_id, revision, status, call_digest,
					winner_answer_id, outcome, answered_by, answered_via, answered_at, granted_always_rule
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.threadId,
				v.interactionId,
				v.revision,
				v.status,
				v.callDigest,
				v.winnerAnswerId,
				v.outcome,
				v.answeredBy,
				v.answeredVia,
				v.answeredAt,
				v.grantedAlwaysRule ? 1 : 0,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_interactions WHERE interaction_key = ?").run(k);
		},
	);

	syncTrackedSet(
		db,
		tx,
		prev,
		"grantedAlwaysRules",
		"channel_granted_always_rules",
		(rule) => {
			db.query("INSERT OR IGNORE INTO channel_granted_always_rules(rule_key) VALUES(?)").run(rule);
		},
		(rule) => {
			db.query("DELETE FROM channel_granted_always_rules WHERE rule_key = ?").run(rule);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"outboxLedger",
		"channel_outbox_ledger",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_outbox_ledger(
					outbound_id, binding_id, conversation_id, kind, from_thread_id, recipient,
					payload_digest, body_sealed, state, attempts, attempt_at, next_attempt_at,
					sent_at, last_error, platform_message_ids_json, wa_mode, wa_number,
					delivered_binding_id, delivered_conversation_id, sending_lease_owner,
					sending_lease_expires_at, created_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.outboundId,
				v.bindingId,
				v.conversationId,
				v.kind,
				v.fromThreadId,
				v.recipient,
				v.payloadDigest,
				v.bodySealed,
				v.state,
				v.attempts,
				v.attemptAt,
				v.nextAttemptAt,
				v.sentAt,
				v.lastError,
				v.platformMessageIds !== null ? JSON.stringify(v.platformMessageIds) : null,
				v.waMode,
				v.waNumber,
				v.deliveredBindingId,
				v.deliveredConversationId,
				v.sendingLeaseOwner,
				v.sendingLeaseExpiresAt,
				v.createdAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_outbox_ledger WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"sentPlatformIds",
		"channel_sent_platform_ids",
		(k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_sent_platform_ids(sent_key, outbound_id) VALUES(?, ?)",
			).run(k, v);
		},
		(k) => {
			db.query("DELETE FROM channel_sent_platform_ids WHERE sent_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"deliveryErrors",
		"channel_delivery_errors",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_delivery_errors(
					outbound_id, binding_id, conversation_id, from_thread_id, created_at
				) VALUES(?, ?, ?, ?, ?)`,
			).run(v.outboundId, v.bindingId, v.conversationId, v.fromThreadId, v.createdAt);
		},
		(k) => {
			db.query("DELETE FROM channel_delivery_errors WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"listenerSendReceipts",
		"channel_listener_send_receipts",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_listener_send_receipts(
					receipt_key, outbound_id, binding_id, conversation_id, outcome, platform_id, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?)`,
			).run(k, v.outboundId, v.bindingId, v.conversationId, v.outcome, v.platformId, v.updatedAt);
		},
		(k) => {
			db.query("DELETE FROM channel_listener_send_receipts WHERE receipt_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"waUsage",
		"channel_wa_usage",
		(k, v) => {
			db.query("INSERT OR REPLACE INTO channel_wa_usage(usage_key, count) VALUES(?, ?)").run(k, v);
		},
		(k) => {
			db.query("DELETE FROM channel_wa_usage WHERE usage_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"streams",
		"channel_streams",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_streams(
					outbound_id, binding_id, conversation_id, from_thread_id, kind,
					received_revision, applied_revision, closed, open_digest, close_digest,
					body_sealed, split_ids_json, sent_ids_json, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
			);
		},
		(k) => {
			db.query("DELETE FROM channel_streams WHERE outbound_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"suggestedReplyKv",
		"channel_suggested_reply_kv",
		(_k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_suggested_reply_kv(kv_key, value, expires_at) VALUES(?, ?, ?)",
			).run(v.key, v.value, v.expiresAt);
		},
		(k) => {
			db.query("DELETE FROM channel_suggested_reply_kv WHERE kv_key = ?").run(k);
		},
	);

	if (tx.dirtyScalars.has("notifyPrefs")) {
		const p = tx.dirtyScalars.get("notifyPrefs") as ChannelStateSnapshot["notifyPrefs"];
		if (!valuesEqual(prev.notifyPrefs, p)) {
			db.query(
				`INSERT OR REPLACE INTO channel_notify_prefs(
					id, rev, timezone, quiet_start, quiet_end, order_json, important_per_hour, urgent_per_day
				) VALUES(1, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				p.rev,
				p.timezone,
				p.quietHours?.start ?? null,
				p.quietHours?.end ?? null,
				JSON.stringify(p.order),
				p.importantPerHour ?? null,
				p.urgentPerDay ?? null,
			);
		}
	}

	syncTrackedMap(
		db,
		tx,
		prev,
		"notices",
		"channel_notices",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_notices(
					notice_id, seq, at, urgency, effective_urgency, markdown, fold_key, link,
					from_thread_id, disposition, group_id, binding_id, received_at, payload_digest, limit_counted
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.noticeId,
				v.seq,
				v.at,
				v.urgency,
				v.effectiveUrgency,
				v.markdown,
				v.foldKey,
				v.link,
				v.fromThreadId,
				v.disposition,
				v.groupId,
				v.bindingId,
				v.receivedAt,
				v.payloadDigest,
				v.limitCounted ? 1 : 0,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_notices WHERE notice_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"noticeGroups",
		"channel_notice_groups",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_notice_groups(
					group_id, fold_key, fold_until, held, due_at, wanted, sent, choices_json,
					choice_index, first_body, first_count, outbound_id, platform_ids_json, attempt, created_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.groupId,
				v.foldKey,
				v.foldUntil,
				v.held ? 1 : 0,
				v.dueAt,
				v.wanted,
				v.sent,
				JSON.stringify(v.choices),
				v.choiceIndex,
				v.firstBody,
				v.firstCount,
				v.outboundId,
				JSON.stringify(v.platformIds),
				v.attempt,
				v.createdAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_notice_groups WHERE group_id = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"notifySpend",
		"channel_notify_spend",
		(k, v) => {
			db.query("INSERT OR REPLACE INTO channel_notify_spend(spend_key, count) VALUES(?, ?)").run(
				k,
				v,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_notify_spend WHERE spend_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"briefingOccurrences",
		"channel_briefing_occurrences",
		(k, v) => {
			db.query(
				"INSERT OR REPLACE INTO channel_briefing_occurrences(occurrence_key, outbound_id, dispatched_at) VALUES(?, ?, ?)",
			).run(k, v.outboundId, v.dispatchedAt);
		},
		(k) => {
			db.query("DELETE FROM channel_briefing_occurrences WHERE occurrence_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"listenerSessions",
		"channel_listener_sessions",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_listener_sessions(
					binding_id, account_id, host_id, generation, live, cursor, active_contact_snapshot, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.bindingId,
				v.accountId,
				v.hostId,
				v.generation,
				v.live ? 1 : 0,
				v.cursor,
				v.activeContactSnapshot,
				v.updatedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_listener_sessions WHERE binding_id = ?").run(k);
		},
	);

	if (tx.dirtyArrays.has("listenerQueue")) {
		const nextQueue = tx.dirtyArrays.get("listenerQueue") as readonly ListenerQueuedFrameRecord[];
		if (!valuesEqual(prev.listenerQueue, nextQueue)) {
			const prevBySeq = new Map(prev.listenerQueue.map((item) => [item.seq, item]));
			const nextBySeq = new Map(nextQueue.map((item) => [item.seq, item]));
			for (const seq of prevBySeq.keys()) {
				if (!nextBySeq.has(seq)) {
					db.query("DELETE FROM channel_listener_queue WHERE seq = ?").run(seq);
				}
			}
			for (const [seq, item] of nextBySeq) {
				const prior = prevBySeq.get(seq);
				if (!prior || !valuesEqual(prior, item)) {
					db.query(
						`INSERT OR REPLACE INTO channel_listener_queue(
							seq, binding_id, generation, event_id, kind, payload_json, created_at
						) VALUES(?, ?, ?, ?, ?, ?, ?)`,
					).run(
						item.seq,
						item.bindingId,
						item.generation,
						item.eventId,
						item.kind,
						item.payloadJson,
						item.createdAt,
					);
				}
			}
		}
	}

	syncTrackedMap(
		db,
		tx,
		prev,
		"contactSnapshots",
		"channel_contact_snapshots",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_contact_snapshots(
					snap_key, binding_id, snapshot, digest, since
				) VALUES(?, ?, ?, ?, ?)`,
			).run(k, v.bindingId, v.snapshot, v.digest, v.since);
		},
		(k) => {
			db.query("DELETE FROM channel_contact_snapshots WHERE snap_key = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"fallbackRaw",
		"channel_fallback_raw",
		(_k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_fallback_raw(
					receipt, binding_id, generation, platform, sealed_request, received_at, forwarded_at
				) VALUES(?, ?, ?, ?, ?, ?, ?)`,
			).run(
				v.receipt,
				v.bindingId,
				v.generation,
				v.platform,
				v.sealedRequest,
				v.receivedAt,
				v.forwardedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_fallback_raw WHERE receipt = ?").run(k);
		},
	);

	syncTrackedMap(
		db,
		tx,
		prev,
		"fallbackReservations",
		"channel_fallback_reservations",
		(k, v) => {
			db.query(
				`INSERT OR REPLACE INTO channel_fallback_reservations(
					res_key, binding_id, generation, cause, operation_json, state, result_json, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				k,
				v.bindingId,
				v.generation,
				v.cause,
				JSON.stringify(v.operation),
				v.state,
				v.result !== null ? JSON.stringify(v.result) : null,
				v.createdAt,
				v.updatedAt,
			);
		},
		(k) => {
			db.query("DELETE FROM channel_fallback_reservations WHERE res_key = ?").run(k);
		},
	);

	syncTrackedSet(
		db,
		tx,
		prev,
		"metaHandshakes",
		"channel_meta_handshakes",
		(challenge) => {
			db.query("INSERT OR IGNORE INTO channel_meta_handshakes(challenge_id) VALUES(?)").run(
				challenge,
			);
		},
		(challenge) => {
			db.query("DELETE FROM channel_meta_handshakes WHERE challenge_id = ?").run(challenge);
		},
	);
}

export function acquireSqliteChannelStorage(
	dbPath: string,
): Effect.Effect<ChannelStorageService, ChannelError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				enforcePrivateDbPermissions(dbPath);
				const db = new Database(dbPath, { create: true });
				try {
					verifyAndInitializeSchema(db);
					tightenWalSidecarPermissions(dbPath);
					return db;
				} catch (initError) {
					try {
						db.close();
					} catch {}
					throw initError;
				}
			},
			catch: (error) =>
				error instanceof ChannelError
					? error
					: new ChannelError({
							code: "storage_failed",
							message:
								error instanceof Error ? error.message : "Failed opening channel SQLite store",
						}),
		}),
		(db) =>
			Effect.sync(() => {
				try {
					db.close();
				} catch {}
			}),
	).pipe(
		Effect.map((db): ChannelStorageService => {
			const mutex = mutexForDbPath(dbPath);
			let cachedState: ChannelStateSnapshot | null = null;
			let cachedCommitSeq = -1;
			let lastAutoPruneAt: number | null = null;

			const transact: ChannelStorageService["transact"] = <A, E, R>(
				fn: (state: ChannelStateSnapshot) => Effect.Effect<A, E, R>,
			) =>
				// invariant(AD-32): serialize in-process with canonical Semaphore(1) and cross-connection with BEGIN IMMEDIATE + commit_seq cache validation
				mutex.withPermits(1)(
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis;
						if (lastAutoPruneAt === null) {
							lastAutoPruneAt = nowMs;
						}
						let inTx = false;
						const prepared = yield* Effect.try({
							try: () => {
								db.exec("BEGIN IMMEDIATE");
								inTx = true;
								const dbCommitSeq = readCommitSeq(db);
								if (cachedState === null || dbCommitSeq !== cachedCommitSeq) {
									cachedState = loadStateFromDb(db);
									cachedCommitSeq = dbCommitSeq;
								}
								const tx = beginChannelTransaction(cachedState);
								return { base: cachedState, tx, dbCommitSeq };
							},
							catch: (error) => {
								if (inTx) {
									try {
										db.exec("ROLLBACK");
									} catch {}
									inTx = false;
								}
								return new ChannelError({
									code: "storage_failed",
									message:
										error instanceof Error
											? error.message
											: "Failed beginning channel SQLite transaction",
								});
							},
						});

						return yield* fn(prepared.tx.working).pipe(
							Effect.flatMap((result) =>
								Effect.try({
									try: () => {
										if (prepared.tx.hasChanges()) {
											let didAutoPrune = false;
											if (
												lastAutoPruneAt !== null &&
												nowMs - lastAutoPruneAt >= CHANNEL_AUTO_PRUNE_INTERVAL_MS
											) {
												pruneState(prepared.tx.working, nowMs);
												didAutoPrune = true;
											} else if (
												prepared.tx.workingMapSize("intakeReceipts") >
													CHANNEL_INTAKE_RECEIPTS_CAP ||
												prepared.tx.workingMapSize("ambientOutbox") > CHANNEL_AMBIENT_OUTBOX_CAP
											) {
												applyBoundedRetentionCap(prepared.tx.working);
											}
											commitTrackedTxToDb(db, prepared.base, prepared.tx);
											const nextCommitSeq = prepared.dbCommitSeq + 1;
											db.query(
												"INSERT INTO channel_meta(key, value) VALUES('commit_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
											).run(String(nextCommitSeq));
											db.exec("COMMIT");
											inTx = false;
											prepared.tx.commitToBase();
											cachedCommitSeq = nextCommitSeq;
											if (didAutoPrune) {
												lastAutoPruneAt = nowMs;
											}
											tightenWalSidecarPermissions(dbPath);
										} else {
											db.exec("COMMIT");
											inTx = false;
										}
										return result;
									},
									catch: (error) => {
										if (inTx) {
											try {
												db.exec("ROLLBACK");
											} catch {}
											inTx = false;
										}
										return new ChannelError({
											code: "storage_failed",
											message:
												error instanceof Error
													? error.message
													: "Failed committing channel SQLite transaction",
										});
									},
								}),
							),
							Effect.onExit((exit) =>
								Effect.sync(() => {
									if (Exit.isFailure(exit) && inTx) {
										try {
											db.exec("ROLLBACK");
										} catch {}
										inTx = false;
									}
								}),
							),
						);
					}),
				);

			const read: ChannelStorageService["read"] = <A, E, R>(
				fn: (state: Readonly<ChannelStateSnapshot>) => Effect.Effect<A, E, R>,
			) =>
				// invariant(AD-32): execute SQLite snapshot checks and reloads inside BEGIN DEFERRED so readers never see partial cross-process commits
				mutex
					.withPermits(1)(
						Effect.try({
							try: () => {
								db.exec("BEGIN DEFERRED");
								try {
									const dbCommitSeq = readCommitSeq(db);
									if (cachedState === null || dbCommitSeq !== cachedCommitSeq) {
										cachedState = loadStateFromDb(db);
										cachedCommitSeq = dbCommitSeq;
									}
									db.exec("COMMIT");
									return cachedState;
								} catch (inner) {
									try {
										db.exec("ROLLBACK");
									} catch {}
									throw inner;
								}
							},
							catch: (error) =>
								new ChannelError({
									code: "storage_failed",
									message:
										error instanceof Error ? error.message : "Failed reading channel SQLite store",
								}),
						}),
					)
					.pipe(Effect.flatMap((snapshot) => fn(snapshot)));

			const prune: NonNullable<ChannelStorageService["prune"]> = (limits) =>
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const report = yield* transact((state) =>
						Effect.sync(() => pruneState(state, nowMs, limits)),
					);
					lastAutoPruneAt = nowMs;
					return report;
				});

			return { transact, read, prune };
		}),
	);
}
