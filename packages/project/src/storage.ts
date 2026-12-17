import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	derivedKey,
	hexEncode,
	sha256,
} from "@hudson/protocol/crypto";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { SqlValue } from "@hudson/shared/sql";
import { atomicPublishSync, ensurePrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import {
	openSqliteDatabase,
	type SqliteConnection,
	type SqliteReadSyncTx,
	type SqliteSyncTx,
} from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { watchDdl } from "./domain-watches.ts";
import { directDdl, principalDdl, reviewDdl } from "./executive-grants.ts";
import { executiveMemoryDdl } from "./executive-memory.ts";
import { investigatorDdl } from "./investigator.ts";
import { lectureDdl } from "./lecture-reservations.ts";
import { forgottenSpans } from "./memory-origins.ts";
import { observationDdl } from "./mission-observations.ts";
import { type ProjectRefusalReceipt, RefusalSignal } from "./refusals.ts";
import { HOME_REVIEW_DDL } from "./review-tables.ts";
import { signalDdl } from "./signals.ts";

const PROJECT_SCHEMA_VERSION = 2;
export const PROJECT_BACKUP_MODE = 0o600;

export class ProjectStorageError extends Schema.TaggedError<ProjectStorageError>()(
	"ProjectStorageError",
	{
		code: Schema.Literals([
			"open_failed",
			"schema_init_failed",
			"savepoint_failed",
			"backup_failed",
			"restore_failed",
			"integrity_failed",
			"journal_failed",
		]),
		message: Schema.String,
		path: Schema.optionalKey(Schema.String),
	},
) {}
const PROJECT_SCHEMA_V1_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS schema_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS project_meta (
		singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
		id TEXT NOT NULL UNIQUE,
		account_id TEXT NOT NULL,
		name TEXT NOT NULL,
		goal TEXT NOT NULL,
		status TEXT NOT NULL,
		home_host_id TEXT NOT NULL,
		home_epoch INTEGER NOT NULL,
		op_seq INTEGER NOT NULL,
		version INTEGER NOT NULL,
		settings_json TEXT NOT NULL,
		charter_json TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		archived_at INTEGER,
		deleted_at INTEGER,
		recovery_until INTEGER
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS receipts (
		idempotency_key TEXT PRIMARY KEY,
		request_id TEXT NOT NULL,
		caller_digest TEXT NOT NULL,
		call_digest TEXT NOT NULL,
		op TEXT NOT NULL,
		status TEXT NOT NULL,
		response_json TEXT NOT NULL,
		op_seq INTEGER NOT NULL,
		interaction_id TEXT,
		interaction_closed INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_receipts_interaction ON receipts(interaction_id) WHERE interaction_id IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS receipt_cutover (
		home_id TEXT PRIMARY KEY,
		cutover_seq INTEGER NOT NULL,
		cutover_at INTEGER NOT NULL,
		producer_generations_json TEXT NOT NULL,
		legacy_closed INTEGER NOT NULL DEFAULT 0
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS event_log (
		seq INTEGER PRIMARY KEY,
		op TEXT NOT NULL,
		actor_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		changes_json TEXT NOT NULL,
		event_bytes BLOB NOT NULL,
		audience_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS outbox (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		target TEXT NOT NULL,
		payload TEXT NOT NULL,
		op_seq INTEGER NOT NULL,
		state TEXT NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0,
		observations INTEGER NOT NULL DEFAULT 0,
		lease_until INTEGER NOT NULL DEFAULT 0,
		next_attempt_at INTEGER NOT NULL,
		version INTEGER NOT NULL DEFAULT 1,
		owner_instruction INTEGER NOT NULL DEFAULT 0,
		receipt TEXT,
		mail_frame BLOB,
		source_id TEXT,
		payload_kind TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_selection ON outbox(state, next_attempt_at, lease_until, op_seq, id)`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_target_fifo ON outbox(target, state, op_seq, source_id, payload_kind, id)`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_kind_state ON outbox(kind, state, op_seq, id)`,
	`CREATE TABLE IF NOT EXISTS pending_agent_calls (
		call_key TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		state TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		receipt_json TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_pending_agent_calls_fifo ON pending_agent_calls(thread_id, state, seq)`,
	`CREATE TABLE IF NOT EXISTS board_threads (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		author_id TEXT NOT NULL,
		status TEXT NOT NULL,
		audience_json TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS board_posts (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		author_id TEXT NOT NULL,
		body TEXT NOT NULL,
		attribution_json TEXT NOT NULL,
		audience_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_board_posts_thread ON board_posts(thread_id, created_at, id)`,
	`CREATE TABLE IF NOT EXISTS board_subscriptions (
		thread_id TEXT NOT NULL,
		seat_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (thread_id, seat_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS bus_messages (
		id TEXT PRIMARY KEY,
		cause_key TEXT NOT NULL,
		slot TEXT NOT NULL,
		sender_id TEXT NOT NULL,
		sender_authority TEXT NOT NULL,
		recipient_id TEXT NOT NULL,
		run_id TEXT,
		task_id TEXT,
		delivery_mode TEXT NOT NULL,
		state TEXT NOT NULL,
		body TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_bus_messages_recipient ON bus_messages(recipient_id, state, created_at)`,
	`CREATE TABLE IF NOT EXISTS bus_commands (
		id TEXT PRIMARY KEY,
		target_id TEXT NOT NULL,
		sender_id TEXT NOT NULL,
		command_kind TEXT NOT NULL,
		state TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_bus_commands_target ON bus_commands(target_id, state, created_at)`,
	`CREATE TABLE IF NOT EXISTS role_templates (
		id TEXT PRIMARY KEY,
		revision INTEGER NOT NULL,
		digest TEXT NOT NULL,
		definition_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS role_instances (
		id TEXT PRIMARY KEY,
		template_id TEXT NOT NULL,
		template_revision INTEGER NOT NULL,
		seat_id TEXT NOT NULL,
		digest TEXT NOT NULL,
		prompt_bytes_digest TEXT NOT NULL,
		definition_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS staff_seats (
		id TEXT PRIMARY KEY,
		role_id TEXT NOT NULL,
		title TEXT NOT NULL,
		state TEXT NOT NULL,
		generation INTEGER NOT NULL,
		thread_id TEXT,
		host_id TEXT,
		pause_owner_id TEXT,
		offline_misses INTEGER NOT NULL DEFAULT 0,
		offline_since INTEGER,
		retired_at INTEGER,
		reinstate_until INTEGER,
		proposal_json TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_staff_seats_state ON staff_seats(state, id)`,
	`CREATE TABLE IF NOT EXISTS area_claims (
		area TEXT PRIMARY KEY,
		seat_id TEXT NOT NULL,
		status TEXT NOT NULL,
		version INTEGER NOT NULL,
		claimed_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS handovers (
		id TEXT PRIMARY KEY,
		seat_id TEXT NOT NULL,
		from_generation INTEGER NOT NULL,
		to_generation INTEGER NOT NULL,
		state TEXT NOT NULL,
		artifact_ref TEXT,
		summary TEXT,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS work_items (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		brief TEXT NOT NULL,
		status TEXT NOT NULL,
		tier INTEGER NOT NULL,
		priority INTEGER NOT NULL,
		backlog_order INTEGER NOT NULL,
		assignee_seat_id TEXT,
		run_id TEXT,
		host_id TEXT,
		revision INTEGER NOT NULL,
		depends_on_json TEXT NOT NULL,
		wait_reason TEXT,
		manager_closed_revision INTEGER,
		owner_accepted_revision INTEGER,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_work_dispatch ON work_items(status, tier, priority, backlog_order, created_at, id)`,
	`CREATE TABLE IF NOT EXISTS work_usage (
		id TEXT PRIMARY KEY,
		work_item_id TEXT NOT NULL,
		actor_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		work_revision INTEGER NOT NULL,
		run_id TEXT NOT NULL,
		tokens_in INTEGER NOT NULL,
		tokens_out INTEGER NOT NULL,
		currency TEXT NOT NULL,
		spend_minor INTEGER NOT NULL,
		recorded_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS project_run_usage (
		host_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		run_id TEXT NOT NULL,
		trigger TEXT NOT NULL,
		model TEXT NOT NULL,
		work_item_id TEXT,
		requests INTEGER NOT NULL,
		failed_requests INTEGER NOT NULL,
		input_tokens INTEGER NOT NULL,
		cached_input_tokens INTEGER NOT NULL,
		output_tokens INTEGER NOT NULL,
		credits REAL,
		phase TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (host_id, thread_id, run_id, trigger, model)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS work_evidence (
		id TEXT PRIMARY KEY,
		work_item_id TEXT NOT NULL,
		work_revision INTEGER NOT NULL,
		producer_thread_id TEXT NOT NULL,
		producer_entry_id TEXT NOT NULL,
		producer_role TEXT NOT NULL,
		verified INTEGER NOT NULL,
		audience_json TEXT NOT NULL,
		description TEXT NOT NULL,
		locator TEXT NOT NULL,
		media_type TEXT,
		digest TEXT,
		size_bytes INTEGER,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS work_reviews (
		id TEXT PRIMARY KEY,
		work_item_id TEXT NOT NULL,
		work_revision INTEGER NOT NULL,
		reviewer_seat_id TEXT NOT NULL,
		disposition TEXT NOT NULL,
		findings_json TEXT NOT NULL,
		caveats_json TEXT NOT NULL,
		dispute_json TEXT,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS work_reports (
		id TEXT PRIMARY KEY,
		work_item_id TEXT,
		work_revision INTEGER,
		author_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		headline TEXT NOT NULL,
		body TEXT NOT NULL,
		attachments_json TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		scorecard_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS decisions (
		id TEXT PRIMARY KEY,
		fold_key TEXT NOT NULL,
		asker_id TEXT NOT NULL,
		authority TEXT NOT NULL,
		state TEXT NOT NULL,
		question TEXT NOT NULL,
		options_json TEXT NOT NULL,
		recommendation TEXT,
		reversible_default TEXT,
		default_at INTEGER,
		answered_option TEXT,
		answered_by TEXT,
		answered_at INTEGER,
		note TEXT,
		consultation_round INTEGER NOT NULL DEFAULT 0,
		consultation_state TEXT NOT NULL DEFAULT 'none',
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_decisions_fold ON decisions(fold_key, state)`,
	`CREATE TABLE IF NOT EXISTS decision_consultations (
		decision_id TEXT NOT NULL,
		round INTEGER NOT NULL,
		seat_id TEXT NOT NULL,
		position TEXT,
		rationale TEXT,
		posted_at INTEGER,
		PRIMARY KEY (decision_id, round, seat_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS decision_waiters (
		decision_id TEXT NOT NULL,
		waiter_id TEXT NOT NULL,
		parked_at INTEGER NOT NULL,
		PRIMARY KEY (decision_id, waiter_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS duties (
		id TEXT PRIMARY KEY,
		seat_id TEXT NOT NULL,
		what TEXT NOT NULL,
		timezone TEXT NOT NULL,
		working_days_after_period INTEGER NOT NULL,
		evidence_kind TEXT NOT NULL,
		evidence_prefix TEXT NOT NULL,
		state TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS duty_runs (
		id TEXT PRIMARY KEY,
		duty_id TEXT NOT NULL,
		period_id TEXT NOT NULL,
		deadline_at INTEGER NOT NULL,
		rung INTEGER NOT NULL,
		state TEXT NOT NULL,
		deferred_until INTEGER,
		evidence_id TEXT,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_duty_runs_period ON duty_runs(duty_id, period_id)`,
	`CREATE TABLE IF NOT EXISTS spaces (
		id TEXT PRIMARY KEY,
		slug TEXT NOT NULL UNIQUE,
		kind TEXT NOT NULL,
		name TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS living_documents (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		media_type TEXT NOT NULL,
		source TEXT NOT NULL,
		audience_json TEXT NOT NULL,
		version INTEGER NOT NULL,
		digest TEXT NOT NULL,
		size_bytes INTEGER NOT NULL,
		content BLOB NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS living_document_versions (
		document_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		digest TEXT NOT NULL,
		size_bytes INTEGER NOT NULL,
		changelog TEXT NOT NULL,
		content BLOB NOT NULL,
		request_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (document_id, version)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS event_sources (
		source_id TEXT PRIMARY KEY,
		provider TEXT NOT NULL,
		hub_hook_id TEXT,
		storm_until INTEGER NOT NULL DEFAULT 0,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		config_json TEXT NOT NULL DEFAULT '{}',
		state TEXT NOT NULL DEFAULT 'active',
		created_by TEXT NOT NULL DEFAULT 'system',
		renewal_json TEXT,
		hook_json TEXT
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS event_rules (
		rule_id TEXT PRIMARY KEY,
		revision INTEGER NOT NULL,
		kind TEXT NOT NULL,
		config_json TEXT NOT NULL,
		cooldown_ms INTEGER NOT NULL DEFAULT 0,
		max_active INTEGER NOT NULL DEFAULT 4,
		tombstoned INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS event_policy (
		singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
		set_json TEXT NOT NULL,
		bounds_json TEXT,
		revision INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS event_groups (
		group_id TEXT PRIMARY KEY,
		target_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		generation INTEGER NOT NULL,
		state TEXT NOT NULL,
		severity INTEGER NOT NULL,
		urgency TEXT NOT NULL,
		overflow INTEGER NOT NULL DEFAULT 0,
		event_count INTEGER NOT NULL DEFAULT 0,
		unseen_count INTEGER NOT NULL DEFAULT 0,
		latest_event_id TEXT,
		latest_seq INTEGER NOT NULL DEFAULT 0,
		last_activity_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		snooze_until INTEGER,
		snooze_wake_if TEXT
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_event_groups_active ON event_groups(target_id, state, overflow, last_activity_at)`,
	`CREATE INDEX IF NOT EXISTS idx_event_groups_source ON event_groups(source_id, state, created_at)`,
	`CREATE TABLE IF NOT EXISTS ingested_events (
		event_id TEXT PRIMARY KEY,
		seq INTEGER NOT NULL UNIQUE,
		target_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		external_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		severity INTEGER NOT NULL,
		urgency TEXT NOT NULL,
		subject TEXT NOT NULL,
		excerpt TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		received_at INTEGER NOT NULL
	) STRICT`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_ingested_events_dedup ON ingested_events(source_id, external_id)`,
	`CREATE INDEX IF NOT EXISTS idx_ingested_events_group ON ingested_events(group_id, seq)`,
	`CREATE TABLE IF NOT EXISTS wake_batches (
		batch_id TEXT PRIMARY KEY,
		target_id TEXT NOT NULL,
		wake_class TEXT NOT NULL,
		min_seq INTEGER NOT NULL,
		max_seq INTEGER NOT NULL,
		state TEXT NOT NULL,
		delivery_count INTEGER NOT NULL DEFAULT 0,
		item_count INTEGER NOT NULL,
		event_count INTEGER NOT NULL,
		render_text TEXT NOT NULL,
		render_hash TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_wake_batches_open ON wake_batches(target_id, wake_class, state)`,
	`CREATE TABLE IF NOT EXISTS wake_items (
		seq INTEGER PRIMARY KEY,
		target_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		urgency TEXT NOT NULL,
		state TEXT NOT NULL,
		batch_id TEXT,
		payload_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_wake_items_held ON wake_items(target_id, state, seq)`,
	`CREATE TABLE IF NOT EXISTS wake_ledger (
		id TEXT PRIMARY KEY,
		target_id TEXT NOT NULL,
		state TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_wake_ledger_pending ON wake_ledger(target_id, state)`,
	`CREATE TABLE IF NOT EXISTS thread_affiliations (
		thread_id TEXT PRIMARY KEY,
		project_id TEXT,
		work_item_id TEXT,
		kind TEXT NOT NULL,
		binding_revision INTEGER NOT NULL,
		placement_epoch INTEGER NOT NULL,
		tombstoned INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS coordinator_incidents (
		incident_key TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		run_id TEXT,
		reason TEXT NOT NULL,
		source_revision INTEGER NOT NULL,
		state TEXT NOT NULL,
		detail TEXT NOT NULL,
		count INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS sor_bindings (
		binding_id TEXT PRIMARY KEY,
		mode TEXT NOT NULL,
		provider TEXT NOT NULL,
		collection TEXT NOT NULL,
		revision INTEGER NOT NULL,
		active INTEGER NOT NULL DEFAULT 1,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS sor_sync_state (
		local_id TEXT PRIMARY KEY,
		binding_id TEXT NOT NULL,
		remote_id TEXT,
		remote_url TEXT,
		remote_revision TEXT,
		local_version INTEGER NOT NULL,
		last_sync_at INTEGER,
		conflict_json TEXT,
		origin_nonce TEXT
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS move_migrations (
		migration_id TEXT PRIMARY KEY,
		source_host_id TEXT NOT NULL,
		source_epoch INTEGER NOT NULL,
		source_seq INTEGER NOT NULL,
		destination_host_id TEXT NOT NULL,
		adopted_epoch INTEGER,
		state TEXT NOT NULL,
		snapshot_digest TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_scope_meta (
		scope TEXT PRIMARY KEY,
		scope_version INTEGER NOT NULL DEFAULT 0,
		page_version INTEGER NOT NULL DEFAULT 0,
		cutover_at INTEGER,
		revoked INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_entry (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		category TEXT NOT NULL,
		legacy_category TEXT,
		subject TEXT NOT NULL,
		text TEXT NOT NULL,
		why TEXT,
		tags TEXT NOT NULL,
		slug TEXT,
		page_id TEXT,
		privacy TEXT NOT NULL,
		authority TEXT NOT NULL,
		status TEXT NOT NULL,
		pinned INTEGER NOT NULL DEFAULT 0,
		revision INTEGER NOT NULL DEFAULT 1,
		use_count INTEGER NOT NULL DEFAULT 0,
		cite_count INTEGER NOT NULL DEFAULT 0,
		last_used_at INTEGER,
		valid_until INTEGER,
		conflict_note TEXT,
		source_ref TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_mem_entry_scope_status ON mem_entry(scope, status, privacy, pinned, updated_at)`,
	`CREATE INDEX IF NOT EXISTS idx_mem_entry_subject ON mem_entry(scope, subject, status)`,
	`CREATE TABLE IF NOT EXISTS mem_lineage (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		entry_id TEXT NOT NULL,
		source_thread_id TEXT,
		source_entry_id TEXT,
		source_task_id TEXT,
		origin TEXT NOT NULL,
		quote TEXT,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_page (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		slug TEXT NOT NULL,
		title TEXT NOT NULL,
		summary TEXT NOT NULL,
		tags TEXT NOT NULL,
		privacy TEXT NOT NULL,
		conflict_note TEXT,
		compiled TEXT NOT NULL,
		backlinks_json TEXT NOT NULL,
		version INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_page_slug ON mem_page(scope, slug, privacy)`,
	`CREATE TABLE IF NOT EXISTS mem_undo_delta (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		scope TEXT NOT NULL,
		pass_id TEXT,
		entry_id TEXT NOT NULL,
		op TEXT NOT NULL,
		before_json TEXT,
		after_json TEXT,
		forgotten INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_mem_undo_scope ON mem_undo_delta(scope, seq DESC)`,
	`CREATE TABLE IF NOT EXISTS mem_exclusion (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		entry_id TEXT,
		subject_hash TEXT NOT NULL,
		text_hash TEXT NOT NULL,
		source_ref TEXT,
		forgotten_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_mem_exclusion_scope ON mem_exclusion(scope, subject_hash, text_hash)`,
	`CREATE TABLE IF NOT EXISTS mem_read_receipts (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		request_id TEXT NOT NULL,
		entry_id TEXT NOT NULL,
		reader_seat TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_cite_receipts (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		run_id TEXT NOT NULL,
		entry_id TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_private_audit (
		id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		seat TEXT NOT NULL,
		action TEXT NOT NULL,
		entry_id TEXT,
		request_id TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_working_notes (
		binding_id TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		content TEXT NOT NULL,
		digest TEXT NOT NULL,
		request_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS mem_mirror_state (
		rel_path TEXT PRIMARY KEY,
		scope TEXT NOT NULL,
		generated_digest TEXT NOT NULL,
		last_stat_mtime_ms INTEGER NOT NULL,
		last_stat_size INTEGER NOT NULL,
		version INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS mem_entry_fts USING fts5(
		entry_id UNINDEXED,
		scope UNINDEXED,
		subject,
		text,
		tags,
		tokenize = 'unicode61'
	)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS mem_entry_fts_trigram USING fts5(
		entry_id UNINDEXED,
		scope UNINDEXED,
		subject,
		text,
		tokenize = 'trigram'
	)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS mem_page_fts USING fts5(
		page_id UNINDEXED,
		scope UNINDEXED,
		slug,
		title,
		summary,
		compiled,
		tokenize = 'unicode61'
	)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS mem_page_fts_trigram USING fts5(
		page_id UNINDEXED,
		scope UNINDEXED,
		title,
		summary,
		compiled,
		tokenize = 'trigram'
	)`,
];

const ACCOUNT_SCHEMA_V1_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS schema_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS account_meta (
		account_id TEXT PRIMARY KEY,
		chief_thread_id TEXT NOT NULL,
		chief_host_id TEXT NOT NULL,
		owner_name TEXT NOT NULL,
		timezone TEXT NOT NULL,
		version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS account_receipts (
		idempotency_key TEXT PRIMARY KEY,
		request_id TEXT NOT NULL,
		caller_digest TEXT NOT NULL,
		call_digest TEXT NOT NULL,
		op TEXT NOT NULL,
		status TEXT NOT NULL,
		response_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS account_directory (
		project_id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		goal TEXT NOT NULL,
		status TEXT NOT NULL,
		home_host_id TEXT NOT NULL,
		home_epoch INTEGER NOT NULL,
		source_seq INTEGER NOT NULL,
		shell_revision INTEGER NOT NULL,
		rich_revision INTEGER NOT NULL,
		shell_json TEXT NOT NULL,
		rich_json TEXT NOT NULL,
		dir_put_pending INTEGER NOT NULL DEFAULT 0,
		dir_put_json TEXT,
		dir_acked_seq INTEGER NOT NULL DEFAULT 0,
		deleted_at INTEGER,
		recovery_until INTEGER,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS chief_errands (
		errand_id TEXT PRIMARY KEY,
		objective TEXT NOT NULL,
		result_schema_json TEXT NOT NULL,
		deadline_at INTEGER NOT NULL,
		provenance_json TEXT NOT NULL,
		state TEXT NOT NULL,
		completion_receipt_json TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS chief_briefings (
		occurrence_key TEXT PRIMARY KEY,
		local_date TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		body TEXT NOT NULL,
		digest TEXT NOT NULL,
		delivered INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	) STRICT`,
	...PROJECT_SCHEMA_V1_DDL.filter((ddl) => ddl.includes("mem_") || ddl.includes("receipt_cutover")),
];

const ACCOUNT_MOVE_DDL = [
	"ALTER TABLE account_meta ADD COLUMN home_epoch INTEGER NOT NULL DEFAULT 1 CHECK(home_epoch>0)",
	"ALTER TABLE account_meta ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','migrating','moved'))",
	...PROJECT_SCHEMA_V1_DDL.filter((ddl) =>
		ddl.includes("CREATE TABLE IF NOT EXISTS move_migrations"),
	),
];

const MISSION_DDL = [
	`CREATE TRIGGER home_version_fence BEFORE INSERT ON schema_meta
	WHEN NEW.key='schema_version' AND CAST(NEW.value AS INTEGER)<2
	BEGIN SELECT RAISE(ABORT,'Home writer requires schema version 2'); END`,
	`CREATE TABLE missions (
  id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),
  current INTEGER NOT NULL CHECK(current IN (0,1)),
  ops_thread_id TEXT NOT NULL, mission_thread_id TEXT NOT NULL,
  cause_key TEXT NOT NULL, request_digest TEXT NOT NULL,
  principal_binding TEXT NOT NULL, brief_json TEXT NOT NULL CHECK(json_valid(brief_json)),
  audience TEXT NOT NULL CHECK(json_type(audience)='array'),
  state TEXT NOT NULL CHECK(state IN ('reserved','running','waiting','settled','cancelled','superseded')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, settlement_draft TEXT,
  PRIMARY KEY(id,generation), UNIQUE(cause_key,generation)
) STRICT`,
	`CREATE UNIQUE INDEX missions_current ON missions(id) WHERE current=1`,
	`CREATE TABLE barriers (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, generation INTEGER NOT NULL,
  parent_thread_id TEXT NOT NULL, parent_task_id INTEGER NOT NULL CHECK(parent_task_id>0),
  mode TEXT NOT NULL CHECK(mode IN ('all','any','n','sleep')),
  required_count INTEGER NOT NULL DEFAULT 1 CHECK(required_count>=0),
  deadline_ms INTEGER NOT NULL CHECK(deadline_ms>=0),
  state TEXT NOT NULL CHECK(state IN ('building','waiting','satisfied','timed_out','cancelled')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  FOREIGN KEY(mission_id,generation) REFERENCES missions(id,generation)
) STRICT`,
	`CREATE INDEX barriers_due ON barriers(deadline_ms,id) WHERE state='waiting'`,
	`CREATE TABLE barrier_members (
  barrier_id TEXT NOT NULL REFERENCES barriers(id),
  child_thread_id TEXT NOT NULL, child_run_id TEXT NOT NULL,
  expected_epoch INTEGER NOT NULL CHECK(expected_epoch>=0),
  parent_thread_id TEXT NOT NULL, target_host_id TEXT NOT NULL, remaining_depth INTEGER NOT NULL CHECK(remaining_depth BETWEEN 0 AND 1),
  contract_json TEXT NOT NULL CHECK(json_valid(contract_json)),
  reservation_key TEXT NOT NULL UNIQUE, contract_digest TEXT NOT NULL,
  terminal_state TEXT CHECK(terminal_state IN ('succeeded','failed','cancelled','timed_out')),
  receipt_digest TEXT, deadline_ms INTEGER, wait_id TEXT REFERENCES barriers(id),
  collected INTEGER NOT NULL DEFAULT 0, result_json TEXT,
  PRIMARY KEY(barrier_id,child_thread_id,child_run_id),
  CHECK((terminal_state IS NULL)=(receipt_digest IS NULL))
) STRICT`,
	`CREATE INDEX barrier_members_pending ON barrier_members(barrier_id) WHERE terminal_state IS NULL`,
	`CREATE TABLE mission_questions(mission_id TEXT NOT NULL,generation INTEGER NOT NULL,child_thread_id TEXT NOT NULL,child_run_id TEXT NOT NULL,task_id INTEGER NOT NULL,answered INTEGER NOT NULL DEFAULT 0,consumed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(mission_id,generation,child_thread_id,child_run_id)) STRICT`,
	`CREATE TABLE mission_placements(thread_id TEXT PRIMARY KEY,host_id TEXT NOT NULL,epoch INTEGER NOT NULL CHECK(epoch>0)) STRICT`,
	`CREATE TABLE mission_outbox (
  event_key TEXT PRIMARY KEY, mission_id TEXT NOT NULL, generation INTEGER NOT NULL,
  kind TEXT NOT NULL, target_thread_id TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('ready','leased','acked','obsolete')),
  lease_until_ms INTEGER NOT NULL DEFAULT 0, lease_id TEXT,due_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(mission_id,generation) REFERENCES missions(id,generation)
) STRICT`,
	`CREATE UNIQUE INDEX mission_settlement ON mission_outbox(mission_id,generation) WHERE kind='settlement'`,
	`CREATE INDEX mission_outbox_due ON mission_outbox(state,due_ms,lease_until_ms)`,
];

const QUESTION_WINDOW_DDL = ["INSERT", "UPDATE OF state,authority"].flatMap((event, i) => [
	`DROP TRIGGER IF EXISTS start_question_window_${i}`,
	`CREATE TRIGGER start_question_window_${i} AFTER ${event} ON decisions WHEN NEW.authority='owner' AND NEW.state='open' AND NOT EXISTS(SELECT 1 FROM executive_question_window q,executive_room_settings s WHERE s.id=1 AND q.started_ms+s.question_ms>NEW.updated_at) BEGIN INSERT INTO executive_question_window VALUES(1,NEW.updated_at) ON CONFLICT(id) DO UPDATE SET started_ms=excluded.started_ms; END`,
]);

function executiveHomeDdl(kind: "project" | "account") {
	return [
		...MISSION_DDL,
		...executiveMemoryDdl,
		...principalDdl,
		...directDdl,
		...(kind === "project" ? reviewDdl : ACCOUNT_MOVE_DDL),
		...(kind === "account"
			? [
					"ALTER TABLE account_meta ADD COLUMN op_seq INTEGER NOT NULL DEFAULT 0",
					"ALTER TABLE account_receipts ADD COLUMN op_seq INTEGER NOT NULL DEFAULT 0",
					"UPDATE account_receipts SET op_seq=rowid",
					"UPDATE account_meta SET op_seq=max(version,(SELECT coalesce(max(op_seq),0) FROM account_receipts))",
					"CREATE TRIGGER account_receipt_seq AFTER INSERT ON account_receipts WHEN NEW.op_seq=0 BEGIN UPDATE account_meta SET op_seq=op_seq+1; UPDATE account_receipts SET op_seq=coalesce((SELECT op_seq FROM account_meta),NEW.rowid) WHERE rowid=NEW.rowid; END",
				]
			: []),
		"CREATE TABLE dream_contexts(scope TEXT NOT NULL,thread TEXT NOT NULL,generation INTEGER NOT NULL,instance TEXT NOT NULL,task INTEGER NOT NULL,token TEXT NOT NULL,ready INTEGER NOT NULL,PRIMARY KEY(scope,thread)) STRICT",
		"CREATE TABLE prompt_publications(scope TEXT NOT NULL, host TEXT NOT NULL, thread TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL, token TEXT NOT NULL, PRIMARY KEY(scope,host,thread,instance,token)) STRICT",
		"CREATE TABLE seat_changes(scope TEXT NOT NULL,seat TEXT NOT NULL,thread TEXT NOT NULL,request_id TEXT NOT NULL,command TEXT NOT NULL,generation INTEGER NOT NULL,ready INTEGER NOT NULL DEFAULT 0,source_args TEXT NOT NULL,fence_plan TEXT NOT NULL,operation TEXT NOT NULL CHECK(operation IN ('executive_principal_set','executive_principal_revoke')),PRIMARY KEY(scope,seat),UNIQUE(scope,thread)) STRICT",
		"CREATE UNIQUE INDEX seat_change_request ON seat_changes(scope,request_id)",
		...(kind === "account"
			? PROJECT_SCHEMA_V1_DDL.filter((ddl) =>
					/CREATE TABLE IF NOT EXISTS (decisions|decision_waiters|decision_consultations|event_sources|event_rules|event_policy|event_groups|ingested_events|wake_batches|wake_items|wake_ledger|coordinator_incidents) \(|CREATE (?:UNIQUE )?INDEX IF NOT EXISTS idx_(?:decisions|event_groups|ingested_events|wake_batches|wake_items|wake_ledger)_/u.test(
						ddl,
					),
				).map((ddl) =>
					ddl.replace(
						"CREATE TABLE IF NOT EXISTS decisions (",
						"CREATE TABLE IF NOT EXISTS decisions (effect_approval TEXT,",
					),
				)
			: []),
		"CREATE TABLE IF NOT EXISTS executive_briefings(seq INTEGER PRIMARY KEY,event_key TEXT UNIQUE NOT NULL,packet TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_member_terminals(barrier_id TEXT NOT NULL,child_thread_id TEXT NOT NULL,child_run_id TEXT NOT NULL,settled_ms INTEGER NOT NULL,PRIMARY KEY(barrier_id,child_thread_id,child_run_id)) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_signal_receipts(id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_mission_holds(mission_id TEXT NOT NULL,generation INTEGER NOT NULL,cause TEXT NOT NULL,evidence TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(mission_id,generation,cause,evidence)) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_sweep_clock(id INTEGER PRIMARY KEY CHECK(id=1),next_ms INTEGER NOT NULL DEFAULT 0) STRICT",
		"INSERT OR IGNORE INTO executive_sweep_clock(id) VALUES(1)",
		"CREATE TABLE IF NOT EXISTS executive_presence(surface TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL, started_ms INTEGER NOT NULL DEFAULT 0) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_alert_sources(id TEXT PRIMARY KEY, public_key TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_room_notices(id TEXT PRIMARY KEY, class TEXT NOT NULL, body TEXT NOT NULL, audience TEXT NOT NULL, created_ms INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_room_settings(id INTEGER PRIMARY KEY CHECK(id=1), typing_ms INTEGER NOT NULL DEFAULT 75000 CHECK(typing_ms BETWEEN 60000 AND 90000), question_ms INTEGER NOT NULL DEFAULT 900000 CHECK(question_ms BETWEEN 0 AND 900000), idle_ms INTEGER NOT NULL DEFAULT 2700000 CHECK(idle_ms BETWEEN 1800000 AND 3600000)) STRICT",
		"INSERT OR IGNORE INTO executive_room_settings(id) VALUES(1)",
		"CREATE TABLE IF NOT EXISTS executive_pending_briefings(seq INTEGER PRIMARY KEY,event_key TEXT NOT NULL UNIQUE) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_member_refusals(barrier TEXT NOT NULL,run TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(barrier,run)) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_offer_routes(event_id TEXT PRIMARY KEY,thread TEXT NOT NULL,generation INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_offer_deliveries(batch TEXT NOT NULL,thread TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(batch,thread,generation)) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_source_revocations(source TEXT NOT NULL,public_key TEXT NOT NULL,PRIMARY KEY(source,public_key)) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_settlements(event_key TEXT PRIMARY KEY,payload_json TEXT NOT NULL,digest TEXT NOT NULL) STRICT",
		...(kind === "project"
			? [
					"CREATE TABLE IF NOT EXISTS work_artifact_contents(evidence TEXT PRIMARY KEY REFERENCES work_evidence(id),bytes TEXT NOT NULL) STRICT",
				]
			: []),
		"CREATE TABLE IF NOT EXISTS decision_approval_history(decision_id TEXT NOT NULL,version INTEGER NOT NULL,answer TEXT NOT NULL,PRIMARY KEY(decision_id,version)) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_worker_progress(mission_id TEXT NOT NULL,generation INTEGER NOT NULL,thread_id TEXT NOT NULL,run_id TEXT NOT NULL,completed_ms INTEGER NOT NULL, PRIMARY KEY(mission_id,generation,thread_id,run_id),FOREIGN KEY(mission_id,generation) REFERENCES missions(id,generation)) STRICT",
		...investigatorDdl,
		"UPDATE mem_entry SET use_count=use_count+(SELECT count(*) FROM mem_read_receipts r WHERE r.scope=mem_entry.scope AND r.entry_id=mem_entry.id),last_used_at=max(coalesce(last_used_at,0),(SELECT max(created_at) FROM mem_read_receipts r WHERE r.scope=mem_entry.scope AND r.entry_id=mem_entry.id)) WHERE status<>'forgotten' AND EXISTS(SELECT 1 FROM mem_read_receipts r WHERE r.scope=mem_entry.scope AND r.entry_id=mem_entry.id)",
		...signalDdl,
		...watchDdl,
		...lectureDdl,
		observationDdl,
		"CREATE TABLE IF NOT EXISTS connector_effect_routes(scope TEXT NOT NULL,effect_key TEXT NOT NULL,domain TEXT NOT NULL,policy_key TEXT,PRIMARY KEY(scope,effect_key),FOREIGN KEY(scope,effect_key) REFERENCES executive_effects(scope,effect_key)) STRICT",
		"CREATE TABLE IF NOT EXISTS investigator_context_assignments(scope TEXT NOT NULL,token TEXT NOT NULL,pass TEXT NOT NULL,cursor INTEGER NOT NULL,PRIMARY KEY(scope,token)) STRICT",
		"CREATE TABLE IF NOT EXISTS investigator_blocks(pass TEXT PRIMARY KEY REFERENCES investigator_passes(id),attempts INTEGER NOT NULL,reason TEXT NOT NULL,retry_ms INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS domain_watch_pages(source TEXT PRIMARY KEY REFERENCES domain_watches(source),cursor TEXT,pending TEXT,profile TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS connector_call_receipts(run TEXT NOT NULL REFERENCES executive_direct_runs(id),id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT,PRIMARY KEY(run,id)) STRICT",
		"CREATE TABLE IF NOT EXISTS lecture_consent_history(source TEXT NOT NULL,epoch INTEGER NOT NULL,submission TEXT NOT NULL,spec TEXT NOT NULL,revoked INTEGER NOT NULL,PRIMARY KEY(source,epoch,submission)) STRICT",
		"CREATE TRIGGER IF NOT EXISTS archive_lecture_consent BEFORE UPDATE OF submission ON lecture_consents WHEN OLD.submission<>NEW.submission BEGIN INSERT OR IGNORE INTO lecture_consent_history VALUES(OLD.source,OLD.epoch,OLD.submission,OLD.spec,OLD.revoked); END",
		"CREATE TABLE IF NOT EXISTS held_connector_approvals(scope TEXT NOT NULL,effect_key TEXT NOT NULL,action TEXT NOT NULL,decision TEXT REFERENCES decisions(id),retry_ms INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,effect_key),FOREIGN KEY(scope,effect_key) REFERENCES executive_effects(scope,effect_key)) STRICT",
		"CREATE TABLE IF NOT EXISTS guest_responses(source TEXT NOT NULL,guest TEXT NOT NULL,status TEXT NOT NULL,occurrence TEXT NOT NULL REFERENCES signal_occurrences(id),observed_ms INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source,guest)) STRICT",
		"UPDATE mem_entry SET use_count=max(use_count,cite_count+(SELECT count(*) FROM mem_read_receipts r WHERE r.scope=mem_entry.scope AND r.entry_id=mem_entry.id)) WHERE status<>'forgotten'",
		"CREATE TABLE IF NOT EXISTS webhook_attestations(id TEXT PRIMARY KEY REFERENCES signal_occurrences(id),host TEXT NOT NULL,envelope TEXT NOT NULL,signature TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS connector_executors(scope TEXT NOT NULL,effect_key TEXT NOT NULL,thread TEXT NOT NULL,PRIMARY KEY(scope,effect_key),FOREIGN KEY(scope,effect_key) REFERENCES connector_effect_routes(scope,effect_key)) STRICT",
		"CREATE TABLE IF NOT EXISTS watch_item_context(source TEXT NOT NULL,item TEXT NOT NULL,revision TEXT NOT NULL,context_digest TEXT NOT NULL,PRIMARY KEY(source,item,revision),FOREIGN KEY(source,item,revision) REFERENCES domain_watch_hits(source,item,revision)) STRICT",
		"CREATE INDEX IF NOT EXISTS idx_watch_notice ON signal_occurrences(notice) WHERE notice IS NOT NULL AND json_type(body,'$.presentation') IS NOT NULL",
		"CREATE TABLE IF NOT EXISTS connector_payment_origins(scope TEXT NOT NULL,effect_key TEXT NOT NULL,host TEXT NOT NULL,PRIMARY KEY(scope,effect_key),FOREIGN KEY(scope,effect_key) REFERENCES connector_effect_routes(scope,effect_key)) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_answer_requests(id TEXT PRIMARY KEY,binding TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_setups(id TEXT PRIMARY KEY,seat TEXT NOT NULL,card TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('preview','confirmed','active')),created_ms INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_fact_candidates(mission TEXT NOT NULL,generation INTEGER NOT NULL,candidate TEXT NOT NULL REFERENCES strategic_fact_candidates(id) ON DELETE CASCADE,PRIMARY KEY(mission,generation,candidate),FOREIGN KEY(mission,generation) REFERENCES missions(id,generation)) STRICT",
		"CREATE TABLE IF NOT EXISTS home_restore_receipts(request TEXT PRIMARY KEY,backup TEXT NOT NULL,sequence INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS home_move_exports(id TEXT PRIMARY KEY,destination TEXT NOT NULL,epoch INTEGER NOT NULL,sequence INTEGER NOT NULL,previous TEXT NOT NULL,snapshot TEXT) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_artifacts(mission TEXT NOT NULL,generation INTEGER NOT NULL,run TEXT NOT NULL,digest TEXT NOT NULL,name TEXT NOT NULL,bytes TEXT NOT NULL,PRIMARY KEY(mission,generation,run,digest),FOREIGN KEY(mission,generation) REFERENCES missions(id,generation)) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_artifact_parts(mission TEXT NOT NULL,generation INTEGER NOT NULL,run TEXT NOT NULL,digest TEXT NOT NULL,idx INTEGER NOT NULL,bytes TEXT NOT NULL,PRIMARY KEY(mission,generation,run,digest,idx),FOREIGN KEY(mission,generation) REFERENCES missions(id,generation)) STRICT",
		"CREATE INDEX IF NOT EXISTS mission_member_contract_due ON barrier_members(deadline_ms) WHERE terminal_state IS NULL",
		"CREATE INDEX IF NOT EXISTS mission_member_wait ON barrier_members(wait_id)",
		"CREATE TABLE IF NOT EXISTS memory_mirror_config(scope TEXT NOT NULL,path TEXT NOT NULL,PRIMARY KEY(scope,path)) STRICT",
		"CREATE TABLE IF NOT EXISTS mission_work_items(work TEXT PRIMARY KEY,mission TEXT NOT NULL,generation INTEGER NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS executive_tool_receipts(id TEXT PRIMARY KEY,binding TEXT NOT NULL,result TEXT NOT NULL) STRICT",
		"CREATE TABLE IF NOT EXISTS prepared_commits(run TEXT NOT NULL,terms TEXT NOT NULL,cause TEXT NOT NULL,PRIMARY KEY(run,terms)) STRICT",
		"CREATE TABLE IF NOT EXISTS approved_commit_runs(scope TEXT NOT NULL,effect_key TEXT NOT NULL,run TEXT NOT NULL,PRIMARY KEY(scope,effect_key)) STRICT",
		...(kind === "account"
			? PROJECT_SCHEMA_V1_DDL.filter((ddl) =>
					/CREATE TABLE IF NOT EXISTS (?:living_documents|living_document_versions|staff_seats|area_claims) /u.test(
						ddl,
					),
				)
			: []),
		"UPDATE event_groups SET state='open',unseen_count=(SELECT count(*) FROM wake_items w JOIN ingested_events e USING(seq) WHERE w.state='held' AND e.group_id=event_groups.group_id) WHERE state='resolved' AND EXISTS(SELECT 1 FROM wake_items w JOIN ingested_events e USING(seq) WHERE w.state='held' AND e.group_id=event_groups.group_id)",
		"CREATE TABLE IF NOT EXISTS executive_question_window(id INTEGER PRIMARY KEY CHECK(id=1),started_ms INTEGER NOT NULL) STRICT",
		"INSERT OR IGNORE INTO executive_question_window SELECT 1,min(created_at) FROM decisions WHERE state='open' AND authority='owner' HAVING count(*)>0",
		...QUESTION_WINDOW_DDL,
		...HOME_REVIEW_DDL,
		...["DELETE", "UPDATE OF state,authority"].map(
			(event, i) =>
				`CREATE TRIGGER IF NOT EXISTS close_question_window_${i} AFTER ${event} ON decisions WHEN OLD.authority='owner' AND OLD.state='open' AND NOT EXISTS(SELECT 1 FROM decisions WHERE authority='owner' AND state='open') BEGIN DELETE FROM executive_question_window; END`,
		),
		"CREATE TABLE IF NOT EXISTS executive_suspensions(start_ms INTEGER PRIMARY KEY,end_ms INTEGER) STRICT",
		...(kind === "project"
			? [
					"CREATE TRIGGER IF NOT EXISTS executive_pause AFTER UPDATE OF status ON project_meta WHEN NEW.status IN ('paused','archived') AND OLD.status NOT IN ('paused','archived') BEGIN INSERT INTO executive_suspensions VALUES(NEW.updated_at,NULL) ON CONFLICT(start_ms) DO UPDATE SET end_ms=NULL; END",
					"CREATE TRIGGER IF NOT EXISTS executive_resume AFTER UPDATE OF status ON project_meta WHEN NEW.status='active' BEGIN UPDATE executive_suspensions SET end_ms=NEW.updated_at WHERE end_ms IS NULL; END",
					"INSERT OR IGNORE INTO executive_suspensions SELECT updated_at,NULL FROM project_meta WHERE status IN ('paused','archived')",
				]
			: []),
		"CREATE TABLE IF NOT EXISTS executive_escalations(id TEXT PRIMARY KEY,mission TEXT NOT NULL,generation INTEGER NOT NULL,reason TEXT NOT NULL,body TEXT NOT NULL,audience TEXT NOT NULL,thread TEXT,seat_generation INTEGER,published INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL) STRICT",
		"ALTER TABLE mem_undo_delta ADD COLUMN reverted_at_revision INTEGER",
		"CREATE TABLE IF NOT EXISTS calendar_windows(start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('busy','focus','oof','tentative')),titles_json TEXT NOT NULL,PRIMARY KEY(start_ms,end_ms,kind)) STRICT",
		...(kind === "account"
			? [
					"CREATE TABLE IF NOT EXISTS declared_routes(project_id TEXT PRIMARY KEY,hook_id TEXT NOT NULL,host_id TEXT NOT NULL,revision INTEGER NOT NULL,rules_json TEXT NOT NULL,updated_at INTEGER NOT NULL) STRICT",
				]
			: []),
	];
}

function migrateHome(
	tx: SqliteSyncTx,
	kind: "project" | "account",
	from: number,
	conn?: SqliteConnection,
) {
	if (from === PROJECT_SCHEMA_VERSION) {
		for (const ddl of HOME_REVIEW_DDL) tx.exec(ddl);
		if (!tx.get("SELECT 1 FROM pragma_table_info('executive_presence') WHERE name='started_ms'")) {
			tx.exec("ALTER TABLE executive_presence ADD COLUMN started_ms INTEGER NOT NULL DEFAULT 0");
			for (const ddl of QUESTION_WINDOW_DDL) tx.exec(ddl);
		}
		return;
	}
	for (const ddl of executiveHomeDdl(kind)) tx.exec(ddl);
	const meta = kind === "account" ? "account_meta" : "project_meta";
	if (
		conn &&
		tx.get(`SELECT 1 FROM ${meta} WHERE status NOT IN ('moved','released','deleted') LIMIT 1`)
	) {
		if (kind === "project" && conn.path !== ":memory:") migrateRegisteredSpaces(conn);
		persistDeletionWatermark(conn, true);
	}
	if (
		tx.run(
			"UPDATE schema_meta SET value=? WHERE key='schema_version' AND value='1'",
			String(PROJECT_SCHEMA_VERSION),
		).changes !== 1
	)
		throw new Error("Home schema changed during migration");
}
export function migrateStagedHome(stagedDb: Database) {
	const version = Number(
		stagedDb
			.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='schema_version'")
			.get()?.value,
	);
	if (!Number.isInteger(version) || version < 1 || version > PROJECT_SCHEMA_VERSION)
		throw new Error("Unsupported backup schema");
	const kind = homeIdentity(stagedDb).kind;
	migrateHome(
		{
			exec: (sql) => stagedDb.exec(sql),
			run: (sql, ...args) => stagedDb.query(sql).run(...args),
			get: <T extends object>(sql: string, ...args: SqlValue[]) =>
				stagedDb.query<T, SqlValue[]>(sql).get(...args) ?? undefined,
			all: <T extends object>(sql: string, ...args: SqlValue[]) =>
				stagedDb.query<T, SqlValue[]>(sql).all(...args),
		},
		kind,
		version,
	);
	return kind;
}
function openHomeDatabase(
	dbPath: string,
	kind: "project" | "account",
): Effect.Effect<SqliteConnection, ProjectStorageError, Scope.Scope> {
	const failure = (code: "open_failed" | "schema_init_failed") => (error: unknown) =>
		new ProjectStorageError({
			code,
			message: error instanceof Error ? error.message : String(error),
			path: dbPath,
		});
	return Effect.gen(function* () {
		yield* Effect.try({
			try: () => ensurePrivateDirectorySync(dirname(dbPath), { recursive: true }),
			catch: failure("open_failed"),
		});
		yield* recoverPendingRestoreJournal(dbPath);
		const conn = yield* openSqliteDatabase(dbPath, "service", { create: true }).pipe(
			Effect.mapError(failure("open_failed")),
		);
		yield* conn
			.writeImmediate((tx) => {
				for (const ddl of kind === "project" ? PROJECT_SCHEMA_V1_DDL : ACCOUNT_SCHEMA_V1_DDL)
					tx.exec(ddl);
				tx.run(
					"INSERT INTO schema_meta(key, value) VALUES('schema_kind', ?) ON CONFLICT(key) DO NOTHING",
					kind,
				);
				tx.run(
					"INSERT INTO schema_meta(key, value) SELECT 'schema_version', '1' WHERE NOT EXISTS(SELECT 1 FROM schema_meta WHERE key='schema_version')",
				);
				const storedKind = tx.get<{ value: string }>(
					"SELECT value FROM schema_meta WHERE key='schema_kind'",
				)?.value;
				const storedVersion = tx.get<{ value: string }>(
					"SELECT value FROM schema_meta WHERE key='schema_version'",
				)?.value;
				const current = Number(storedVersion);
				if (
					storedKind !== kind ||
					String(current) !== storedVersion ||
					!Number.isInteger(current) ||
					current < 1 ||
					current > PROJECT_SCHEMA_VERSION
				)
					throw new Error(`Unsupported Home schema ${storedKind} v${storedVersion}`);
				migrateHome(tx, kind, current, conn);
			})
			.pipe(Effect.mapError(failure("schema_init_failed")));
		return conn;
	});
}
export function openProjectDatabase(
	dbPath: string,
): Effect.Effect<SqliteConnection, ProjectStorageError, Scope.Scope> {
	return openHomeDatabase(dbPath, "project");
}

export function openAccountDatabase(
	dbPath: string,
): Effect.Effect<SqliteConnection, ProjectStorageError, Scope.Scope> {
	return openHomeDatabase(dbPath, "account");
}

function inSavepoint<A, B = never>(
	conn: SqliteConnection,
	name: string,
	fn: (tx: SqliteSyncTx) => A,
	refused?: (receipt: ProjectRefusalReceipt) => B,
): Effect.Effect<A | B, ProjectStorageError> {
	const savepoint = `sp_${name.replace(/[^a-zA-Z0-9_]/gu, "_")}`;
	return conn
		.writeImmediate((tx): A | B => {
			// invariant(ADR-E11): single synchronous savepoint executes atomically with rollback on any error.
			tx.exec(`SAVEPOINT ${savepoint}`);
			try {
				const result = fn(tx);
				tx.exec(`RELEASE SAVEPOINT ${savepoint}`);
				return result;
			} catch (err) {
				try {
					tx.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
					tx.exec(`RELEASE SAVEPOINT ${savepoint}`);
				} catch {
					// invariant(ADR-E11): preserve original savepoint failure if rollback also fails.
				}
				if (refused && err instanceof RefusalSignal) return refused(err.receipt);
				throw err;
			}
		})
		.pipe(
			Effect.mapError(
				(error) =>
					new ProjectStorageError({
						code: "savepoint_failed",
						message: error.message,
						path: conn.path,
					}),
			),
		);
}

export function runSyncSavepoint<A>(
	conn: SqliteConnection,
	name: string,
	fn: (tx: SqliteSyncTx) => A,
): Effect.Effect<A, ProjectStorageError> {
	return inSavepoint(conn, name, fn);
}

type SavepointOutcome<A> =
	| { readonly ok: true; readonly value: A }
	| { readonly ok: false; readonly refusal: ProjectRefusalReceipt };

export function runSyncSavepointOutcome<A>(
	conn: SqliteConnection,
	name: string,
	fn: (tx: SqliteSyncTx) => A,
): Effect.Effect<SavepointOutcome<A>, ProjectStorageError> {
	return inSavepoint(
		conn,
		name,
		(tx): SavepointOutcome<A> => {
			if (
				!name.startsWith("move_") &&
				tx.get("SELECT 1 FROM schema_meta WHERE key='schema_kind' AND value='account'") &&
				tx.get("SELECT 1 FROM account_meta WHERE status!='active'")
			)
				throw new RefusalSignal("wrong_home");
			return { ok: true, value: fn(tx) };
		},
		(refusal): SavepointOutcome<A> => ({ ok: false, refusal }),
	);
}

interface BackupResult {
	readonly backupPath: string;
	readonly digest: string;
	readonly mode: number;
}

const SPACE_DB_FILENAME_RE = /^space_[a-z0-9]{16,128}\.sqlite$/u;

function withPrivateStage<A>(parent: string, prefix: string, use: (stage: string) => A) {
	// invariant(AD-26/Backup): stage VACUUM INTO inside a private 0700 directory so backup bytes are never world-readable.
	const stage = join(parent, `${prefix}.${process.pid}.${mintUuidv7Sync()}`);
	mkdirSync(stage, { mode: 0o700, recursive: true });
	chmodSync(stage, 0o700);
	try {
		return use(stage);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
function vacuumInto(source: string | Database, target: string) {
	const db = typeof source === "string" ? new Database(source, { readonly: true }) : source;
	try {
		db.query("VACUUM INTO ?").run(target);
	} finally {
		if (db !== source) db.close();
	}
	chmodSync(target, PROJECT_BACKUP_MODE);
	return target;
}

export function spaceFileName(project: string, space: string) {
	return `space_${derivedKey("hudson/project/space-db/v2", project, space.trim())}.sqlite`;
}
function legacySpaceFileName(space: string) {
	return `space_${derivedKey("hudson/project/space-db/v1", space.trim())}.sqlite`;
}
function migrateRegisteredSpaces(conn: SqliteConnection) {
	const dir = join(dirname(conn.path), "spaces");
	if (!existsSync(dir)) return;
	const project = homeIdentity(conn.rawDatabase);
	const ids = registeredSpaceIds(conn.rawDatabase);
	const owned = new Set(
		ids.flatMap((id) => [legacySpaceFileName(id), spaceFileName(project.id, id)]),
	);
	const adjacent = new Set<string>();
	for (const name of readdirSync(dirname(conn.path))) {
		if (!/^proj_[a-z0-9]+\.sqlite$/iu.test(name) || name === basename(conn.path)) continue;
		const db = new Database(join(dirname(conn.path), name), { readonly: true });
		try {
			const other = db.query<{ id: string }, []>("SELECT id FROM project_meta LIMIT 1").get();
			if (!other) continue;
			for (const id of registeredSpaceIds(db)) {
				adjacent.add(legacySpaceFileName(id));
				owned.add(legacySpaceFileName(id));
				owned.add(spaceFileName(other.id, id));
			}
		} finally {
			db.close();
		}
	}
	const unresolved = readdirSync(dir).filter(
		(name) => SPACE_DB_FILENAME_RE.test(name) && !owned.has(name),
	);
	if (unresolved.length) throw new Error(`Unresolved Project Spaces: ${unresolved.join(", ")}`);
	for (const id of ids) {
		const legacy = join(dir, legacySpaceFileName(id)),
			target = join(dir, spaceFileName(project.id, id));
		if (!existsSync(legacy) || existsSync(target)) continue;
		if (!lstatSync(legacy).isFile()) throw new Error("Invalid registered Space database");
		if (adjacent.has(legacySpaceFileName(id)))
			throw new Error(`Legacy Space has conflicting Project registrations: ${id}`);
		withPrivateStage(dir, ".space-upgrade", (stage) =>
			atomicPublishSync(target, readFileSync(vacuumInto(legacy, join(stage, "snapshot")))),
		);
	}
}
function registeredSpaceIds(db: Database) {
	const identity = homeIdentity(db);
	if (identity.kind === "account") return [];
	return db
		.query<{ id: string }, []>("SELECT id FROM spaces ORDER BY id")
		.all()
		.map((row) => row.id);
}
function registeredSpacesAt(path: string) {
	const db = new Database(path, { readonly: true });
	try {
		return { ...homeIdentity(db), spaceIds: registeredSpaceIds(db) };
	} finally {
		db.close();
	}
}
export function captureSpacesSnapshotsSync(homeDbPath: string): Readonly<Record<string, string>> {
	if (homeDbPath === ":memory:") return {};
	const home = registeredSpacesAt(homeDbPath);
	if (home.kind === "account") return {};
	const spacesDir = join(dirname(homeDbPath), "spaces");
	if (!existsSync(spacesDir)) return {};
	const st = lstatSync(spacesDir);
	if (st.isSymbolicLink() || !st.isDirectory()) return {};
	const present = home.spaceIds
		.map((id) => spaceFileName(home.id, id))
		.filter((name) => {
			const path = join(spacesDir, name);
			return existsSync(path) && lstatSync(path).isFile();
		});
	if (present.length === 0) return {};
	return withPrivateStage(spacesDir, ".spaces-snap", (stage) =>
		Object.fromEntries(
			present.map((name) => [
				name,
				base64UrlEncode(
					new Uint8Array(readFileSync(vacuumInto(join(spacesDir, name), join(stage, name)))),
				),
			]),
		),
	);
}

export function restoreSpacesSnapshotsSync(
	homeDbPath: string,
	snapshots: Readonly<Record<string, string>> | undefined,
	priorSpaces: readonly string[] = [],
): void {
	if (homeDbPath === ":memory:" || !snapshots) return;
	const home = registeredSpacesAt(homeDbPath);
	if (home.kind === "account") return;
	const entries = Object.entries(snapshots);
	const expectedNames = new Set(entries.map(([name]) => name));
	const owned = new Set(home.spaceIds.map((id) => spaceFileName(home.id, id)));
	for (const name of expectedNames) {
		if (!SPACE_DB_FILENAME_RE.test(name) || !owned.has(name)) {
			throw new Error(`Invalid space snapshot filename '${name}'.`);
		}
	}
	const spacesDir = join(dirname(homeDbPath), "spaces");
	const dirExists = existsSync(spacesDir);
	if (!dirExists && entries.length === 0) return;
	if (!dirExists) {
		ensurePrivateDirectorySync(spacesDir, { recursive: true });
	}
	// invariant(AD-26/Restore): remove post-backup space DBs absent from the restored snapshot so restored state never retains later spaces.
	for (const id of priorSpaces) {
		const existing = spaceFileName(home.id, id);
		if (SPACE_DB_FILENAME_RE.test(existing) && !expectedNames.has(existing)) {
			const stalePath = join(spacesDir, existing);
			unlinkWalSidecarsSync(stalePath);
			if (existsSync(stalePath)) unlinkSync(stalePath);
		}
	}
	for (const [name, b64] of entries) {
		const targetFile = join(spacesDir, name);
		unlinkWalSidecarsSync(targetFile);
		const bytes = base64UrlDecode(b64);
		atomicPublishSync(targetFile, bytes);
		chmodSync(targetFile, PROJECT_BACKUP_MODE);
	}
	syncDirectorySync(spacesDir);
}

export function backupDatabase(
	conn: SqliteConnection,
	backupPath: string,
): Effect.Effect<BackupResult, ProjectStorageError> {
	return Effect.try({
		try: () => {
			const memory = conn.path === ":memory:";
			if (!memory) verifiedDeletionState(conn.path, homeIdentity(conn.rawDatabase).id);
			const parentDir = dirname(backupPath);
			ensurePrivateDirectorySync(parentDir, { recursive: true });
			const digest = withPrivateStage(parentDir, `.${basename(backupPath)}.stage`, (stage) => {
				const tempPath = vacuumInto(
					memory ? conn.rawDatabase : conn.path,
					join(stage, `${basename(backupPath)}.tmp`),
				);
				const fd = openSync(tempPath, constants.O_RDONLY);
				try {
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				const digest = sha256Hex(readFileSync(tempPath));
				renameSync(tempPath, backupPath);
				return digest;
			});
			chmodSync(backupPath, PROJECT_BACKUP_MODE);
			const spaces = captureSpacesSnapshotsSync(conn.path);
			const sidecar = `${backupPath}.spaces.json`;
			if (Object.keys(spaces).length > 0) {
				atomicPublishSync(sidecar, canonicalJson({ schemaVersion: 2, spaces }));
				chmodSync(sidecar, PROJECT_BACKUP_MODE);
			} else rmSync(sidecar, { force: true });
			syncDirectorySync(parentDir);
			return { backupPath, digest, mode: PROJECT_BACKUP_MODE };
		},
		catch: (error) =>
			new ProjectStorageError({
				code: "backup_failed",
				message: error instanceof Error ? error.message : String(error),
				path: backupPath,
			}),
	});
}

function hashCanonicalExclusion(value: string): string {
	const normalized = value
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
	return hexEncode(sha256(new TextEncoder().encode(normalized)));
}

function hashTrimmedExclusion(value: string): string {
	return hexEncode(sha256(new TextEncoder().encode(value.trim().toLowerCase())));
}

export function assertProjectHomeWritableSync(tx: SqliteReadSyncTx): void {
	let meta:
		| {
				readonly status: string;
				readonly home_host_id: string;
				readonly home_epoch: number;
		  }
		| undefined;
	try {
		meta = tx.get<{
			readonly status: string;
			readonly home_host_id: string;
			readonly home_epoch: number;
		}>("SELECT status, home_host_id, home_epoch FROM project_meta LIMIT 1");
	} catch {
		return;
	}
	if (
		meta &&
		(meta.status === "migrating" || meta.status === "moved" || meta.status === "released")
	) {
		throw new RefusalSignal("wrong_home", {
			detail: `Project home is '${meta.status}' and no longer accepts writes.`,
			current: {
				homeHostId: meta.home_host_id,
				homeEpoch: meta.home_epoch,
				status: meta.status,
			},
		});
	}
}

export function rebuildMemoryFtsSync(execFn: (sql: string) => void): void {
	execFn("INSERT INTO mem_entry_fts(mem_entry_fts) VALUES('rebuild')");
	execFn("INSERT INTO mem_entry_fts_trigram(mem_entry_fts_trigram) VALUES('rebuild')");
	execFn("INSERT INTO mem_page_fts(mem_page_fts) VALUES('rebuild')");
	execFn("INSERT INTO mem_page_fts_trigram(mem_page_fts_trigram) VALUES('rebuild')");
}

export function scrubSqliteDeletedBytesSync(db: Database): void {
	// invariant(AD-29/Forget): run PRAGMA secure_delete = ON and VACUUM outside any transaction so freed pages retain zero forgotten bytes on disk.
	db.exec("PRAGMA secure_delete = ON");
	db.exec("VACUUM");
}

export interface CompiledWikiPageEntryInput {
	readonly subject: string;
	readonly text: string;
	readonly why: string | null;
	readonly tags: string;
}

interface CompiledWikiPageContent {
	readonly title: string;
	readonly summary: string;
	readonly tags: readonly string[];
	readonly compiled: string;
	readonly backlinks: readonly string[];
}

function slugifyWikiLinkTarget(raw: string): string {
	const trimmed = raw.trim();
	const cleaned = trimmed
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 80);
	if (cleaned.length > 0) return cleaned;
	if (trimmed.length === 0) return "note";
	return `note-${hexEncode(sha256(new TextEncoder().encode(trimmed.toLowerCase()))).slice(0, 8)}`;
}

export function compileWikiPageContent(
	entries: readonly CompiledWikiPageEntryInput[],
): CompiledWikiPageContent {
	const latest = entries.at(-1);
	if (!latest) {
		throw new Error("compileWikiPageContent requires at least one entry.");
	}
	const tagSet = new Set<string>();
	const backlinkSet = new Set<string>();
	const sections: string[] = [];

	for (const entry of entries) {
		sections.push(`${entry.text}${entry.why ? `\nWhy: ${entry.why}` : ""}`);
		try {
			const parsedTags = JSON.parse(entry.tags) as unknown;
			if (Array.isArray(parsedTags)) {
				for (const t of parsedTags) {
					if (typeof t === "string" && t.length > 0) tagSet.add(t);
				}
			}
		} catch {
			// invariant(AD-29/Wiki): ignore malformed legacy tag JSON during wiki recompilation.
		}
		for (const match of entry.text.matchAll(/\[\[([^\]]{1,96})\]\]/gu)) {
			const raw = match[1]?.split("|")[0]?.trim();
			if (raw) backlinkSet.add(slugifyWikiLinkTarget(raw));
		}
	}

	const compiled = sections.join("\n\n");
	return {
		title: latest.subject,
		summary: compiled.slice(0, 120),
		tags: [...tagSet].sort().slice(0, 16),
		compiled,
		backlinks: [...backlinkSet].sort(),
	};
}

function validateRestoreJournalPaths(targetPath: string, journal: RestoreJournalRecord): void {
	const homeDir = resolve(dirname(targetPath));
	const expectedTarget = resolve(targetPath);
	if (resolve(journal.targetPath) !== expectedTarget)
		throw new Error(
			`Restore journal targetPath '${journal.targetPath}' does not match expected '${targetPath}'.`,
		);
	const sibling = (path: string, suffix: string) => {
		const name = relative(homeDir, resolve(path));
		if (
			name.includes(sep) ||
			!name.startsWith(".restore-staged-") ||
			name.length <= ".restore-staged-".length ||
			!name.endsWith(suffix) ||
			resolve(path) === expectedTarget
		)
			throw new Error(`Restore journal path '${path}' must match '${homeDir}/.restore-staged-*'.`);
	};
	sibling(journal.stagedPath, "");
	if (journal.stagedSpacesPath !== undefined) sibling(journal.stagedSpacesPath, ".spaces.json");
	for (const path of [journal.targetPath, journal.stagedPath, journal.stagedSpacesPath])
		if (path && existsSync(path) && lstatSync(path).isSymbolicLink())
			throw new Error(`Restore path '${path}' cannot be a symbolic link.`);
}

interface RestoreJournalRecord {
	readonly schemaVersion: number;
	readonly targetPath: string;
	readonly stagedPath: string;
	readonly stagedSpacesPath?: string;
	readonly stagedDigest?: string;
	readonly spacesDigest?: string;
	readonly mergedOpSeq: number;
	readonly mergedHomeHostId: string;
	readonly mergedHomeEpoch: number;
	readonly tombstoneCount: number;
	readonly deletionHead: string;
	readonly scopeId?: string;
	readonly priorSpaces?: readonly string[];
	readonly createdAt: number;
}

export function restoreJournalPath(targetPath: string): string {
	return `${targetPath}.restore-journal.json`;
}

interface RestoreTombstoneRecord {
	readonly id: string;
	readonly scope: string;
	readonly entryId: string | null;
	readonly subjectHash: string;
	readonly textHash: string;
	readonly sourceRef: string | null;
	readonly forgottenAt: number;
}

interface RestoreDatabaseOptions {
	readonly receipt?: { readonly request: string; readonly backup: string };
	readonly expectedProjectId?: string;
	readonly currentHomeHostId: string;
	readonly currentHomeEpoch: number;
	readonly currentOpSeq: number;
	readonly extraTombstones?: readonly RestoreTombstoneRecord[];
	readonly nowMs: number;
	readonly interruptBeforeSwap?: boolean;
	readonly interruptAfterRenameBeforeCleanup?: boolean;
}

interface RestoreResult {
	readonly targetPath: string;
	readonly stagedPath: string;
	readonly mergedOpSeq: number;
	readonly completed: boolean;
	readonly purgedEntries: number;
}

type ForgottenSourceRow = {
	source_home: string;
	thread_id: string;
	entry_id: number;
	entry_digest: string;
	start_byte: number;
	end_byte: number;
	forget_key: string;
	forgotten_ms: number;
};
function homeIdentity(db: Database): {
	kind: "project" | "account";
	id: string;
	seq: number;
	epoch: number;
} {
	const kind = db
		.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='schema_kind'")
		.get()?.value;
	if (kind !== "account" && kind !== "project") throw new Error("Unknown Home identity");
	const accountSeq =
		kind === "account" &&
		db.query("SELECT 1 FROM pragma_table_info('account_meta') WHERE name='op_seq'").get()
			? "op_seq"
			: "version";
	const accountEpoch =
		kind === "account" &&
		!db.query("SELECT 1 FROM pragma_table_info('account_meta') WHERE name='home_epoch'").get()
			? "1"
			: "home_epoch";
	const row = db
		.query<{ id: string; seq: number; epoch: number }, []>(
			kind === "account"
				? `SELECT account_id AS id,${accountSeq} AS seq,${accountEpoch} AS epoch FROM account_meta LIMIT 1`
				: "SELECT id,op_seq AS seq,home_epoch AS epoch FROM project_meta LIMIT 1",
		)
		.get();
	if (!row) throw new Error("Uninitialized Home identity");
	return { kind, ...row };
}

function deletionState(db: Database) {
	const exclusions = db
		.query<RestoreTombstoneRecord, []>(
			"SELECT id,scope,entry_id AS entryId,subject_hash AS subjectHash,text_hash AS textHash,source_ref AS sourceRef,forgotten_at AS forgottenAt FROM mem_exclusion ORDER BY id",
		)
		.all();
	const sources = db
		.query<ForgottenSourceRow, []>(
			"SELECT * FROM mem_source_tombstones ORDER BY source_home,thread_id,entry_id,entry_digest,start_byte,end_byte",
		)
		.all();
	const optional = <T>(table: string, sql: string) =>
		db.query("SELECT 1 FROM sqlite_schema WHERE name=?").get(table)
			? db.query<T, []>(sql).all()
			: undefined;
	const revoked =
		optional<{ source: string; public_key: string }>(
			"executive_source_revocations",
			"SELECT * FROM executive_source_revocations ORDER BY source,public_key",
		) ?? [];
	const enrolled = optional<{ id: string; public_key: string }>(
		"executive_alert_sources",
		"SELECT id,public_key FROM executive_alert_sources ORDER BY id",
	);
	return {
		exclusions,
		sources,
		...(enrolled ? { enrolled } : {}),
		...(revoked.length ? { revoked } : {}),
	};
}

function withDeletionAuthority<A>(homePath: string, create: boolean, use: (db: Database) => A) {
	const file = resolve(dirname(homePath), ".home-authority", `${basename(homePath)}.sqlite`);
	if (!create && !existsSync(file))
		throw new Error("Restore requires the verified current Home deletion watermark");
	if (create) {
		ensurePrivateDirectorySync(dirname(file), { recursive: true });
		closeSync(openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
	}
	const db = new Database(file, { readwrite: true });
	try {
		db.exec("PRAGMA synchronous=FULL");
		if (create)
			db.exec(
				"CREATE TABLE IF NOT EXISTS checkpoint_records(id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(id,record)) STRICT;CREATE TABLE IF NOT EXISTS checkpoints(id TEXT PRIMARY KEY,generation INTEGER NOT NULL,digest TEXT NOT NULL,key BLOB NOT NULL,pending INTEGER NOT NULL) STRICT",
			);
		return db.transaction(() => use(db)).immediate();
	} finally {
		db.close();
	}
}
function checkpointHead(id: string, generation: number, digest: string, key: Uint8Array) {
	return canonicalJson({
		id,
		generation,
		digest,
		signature: createHmac("sha256", key)
			.update(canonicalJson([id, generation, digest]))
			.digest("hex"),
	});
}
function verifiedDeletionState(targetPath: string, id: string) {
	return withDeletionAuthority(targetPath, false, (db) => readCheckpoint(targetPath, id, db));
}
function readCheckpoint(targetPath: string, id: string, authority: Database) {
	const path = `${targetPath}.deletions.sqlite`;
	if (!existsSync(path) || !existsSync(`${targetPath}.deletions.head`))
		throw new Error("Restore requires the verified current Home deletion watermark");

	const row = authority
		.query<{ generation: number; digest: string; key: Uint8Array }, [string]>(
			"SELECT * FROM checkpoints WHERE id=? AND pending=0",
		)
		.get(id);
	if (!row) throw new Error("Restore requires the verified current Home deletion watermark");
	const db = new Database(path, { readonly: true });
	try {
		const ledger = deletionState(db);
		const digest = sha256Hex(canonicalJson(ledger));
		const head = checkpointHead(id, row.generation, digest, row.key);
		if (digest !== row.digest || readFileSync(`${targetPath}.deletions.head`, "utf8") !== head)
			throw new Error("Current Home deletion watermark cannot be verified");
		return { ...ledger, head, generation: row.generation, digest };
	} finally {
		db.close();
	}
}
export function exportDeletionCheckpoint(conn: SqliteConnection) {
	const id = homeIdentity(conn.rawDatabase).id;
	const { generation, digest } = verifiedDeletionState(conn.path, id);
	return {
		scope: id,
		generation,
		digest,
		ledger: gzipSync(readFileSync(`${conn.path}.deletions.sqlite`)).toString("base64"),
	};
}
export function installDeletionCheckpoint(
	path: string,
	checkpoint: ReturnType<typeof exportDeletionCheckpoint>,
) {
	const { generation, digest, scope } = checkpoint;
	const bytes = gunzipSync(Buffer.from(checkpoint.ledger, "base64"), {
		maxOutputLength: 128 * 1024 * 1024,
	});
	const rows = Database.deserialize(bytes, true);
	try {
		const state = deletionState(rows);
		if (sha256Hex(canonicalJson(state)) !== digest)
			throw new Error("Recovery checkpoint digest mismatch.");
		withDeletionAuthority(path, true, (authority) => {
			const prior = authority
				.query<{ generation: number; digest: string; key: Uint8Array }, [string]>(
					"SELECT * FROM checkpoints WHERE id=?",
				)
				.get(scope);
			if (
				prior &&
				(prior.generation > generation ||
					(prior.generation === generation && prior.digest !== digest))
			)
				throw new Error("Stale recovery checkpoint.");
			const key = prior?.key ?? randomBytes(32);
			authority
				.query("INSERT OR REPLACE INTO checkpoints VALUES(?,?,?,?,0)")
				.run(scope, generation, digest, key);
			for (const record of [...state.exclusions, ...state.sources, ...(state.revoked ?? [])])
				authority
					.query("INSERT OR IGNORE INTO checkpoint_records VALUES(?,?)")
					.run(scope, sha256Hex(canonicalJson(record)));
			atomicPublishSync(`${path}.deletions.sqlite`, bytes);
			atomicPublishSync(`${path}.deletions.head`, checkpointHead(scope, generation, digest, key));
		});
	} finally {
		rows.close();
	}
}
export function invalidateDeletionWatermark(conn: SqliteConnection) {
	if (conn.path === ":memory:") return;
	const head = `${conn.path}.deletions.head`;
	if (readFileSync(head, "utf8") !== "pending")
		verifiedDeletionState(conn.path, homeIdentity(conn.rawDatabase).id);
	withDeletionAuthority(conn.path, false, (db) =>
		db.query("UPDATE checkpoints SET pending=1 WHERE id=?").run(homeIdentity(conn.rawDatabase).id),
	);
	atomicPublishSync(head, "pending");
}

export function persistDeletionWatermark(conn: SqliteConnection, reconcileAlertSources = false) {
	if (conn.path === ":memory:") return;
	const path = `${conn.path}.deletions.sqlite`;
	const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
	closeSync(fd);
	const watermark = new Database(path);
	try {
		watermark.exec("PRAGMA synchronous=FULL");
		watermark.exec("BEGIN IMMEDIATE");
		for (const table of [
			"mem_source_tombstones",
			"mem_exclusion",
			"executive_source_revocations",
			...(reconcileAlertSources ? ["executive_alert_sources"] : []),
		]) {
			const ddl = conn.rawDatabase
				.query<{ sql: string }, [string]>(
					"SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
				)
				.get(table);
			if (!ddl && table.startsWith("executive_")) continue;
			if (!ddl) throw new Error("Missing Home deletion records");
			watermark.exec(
				ddl.sql.replace(/^CREATE TABLE (?:IF NOT EXISTS )?/i, "CREATE TABLE IF NOT EXISTS "),
			);
			if (table === "executive_alert_sources")
				watermark.exec("DELETE FROM executive_alert_sources");
			const rows = conn.rawDatabase.query(`SELECT * FROM ${table}`).values();
			for (const row of rows)
				watermark
					.prepare(`INSERT OR IGNORE INTO ${table} VALUES(${row.map(() => "?").join(",")})`)
					.run(...row);
		}
		const { id } = homeIdentity(conn.rawDatabase);
		const ledger = deletionState(watermark);
		const digest = sha256Hex(canonicalJson(ledger));
		watermark.exec("COMMIT");
		withDeletionAuthority(conn.path, true, (authority) => {
			const row = authority
				.query<{ generation: number; digest: string; key: Uint8Array }, [string]>(
					"SELECT * FROM checkpoints WHERE id=?",
				)
				.get(id);
			const records = new Set(
				[...ledger.exclusions, ...ledger.sources, ...(ledger.revoked ?? [])].map((value) =>
					sha256Hex(canonicalJson(value)),
				),
			);
			for (const prior of authority
				.query<{ record: string }, [string]>("SELECT record FROM checkpoint_records WHERE id=?")
				.all(id))
				if (!records.has(prior.record))
					throw new Error("Deletion checkpoint would discard an existing tombstone");
			for (const record of records)
				authority.query("INSERT OR IGNORE INTO checkpoint_records VALUES(?,?)").run(id, record);
			const key = row?.key ?? randomBytes(32),
				generation = (row?.generation ?? 0) + Number(!row || row.digest !== digest);
			authority
				.query(
					"INSERT INTO checkpoints VALUES(?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,digest=excluded.digest,pending=0",
				)
				.run(id, generation, digest, key);
			atomicPublishSync(`${conn.path}.deletions.head`, checkpointHead(id, generation, digest, key));
		});
	} finally {
		watermark.close();
	}
	syncDirectorySync(dirname(path));
}
function purgeForgottenMemoryInStagedDb(stagedDb: Database, nowMs: number): number {
	const exclusions = stagedDb
		.query(
			"SELECT id, scope, entry_id, subject_hash, text_hash, source_ref, forgotten_at FROM mem_exclusion",
		)
		.all() as readonly {
		readonly id: string;
		readonly scope: string;
		readonly entry_id: string | null;
		readonly subject_hash: string;
		readonly text_hash: string;
		readonly source_ref: string | null;
		readonly forgotten_at: number;
	}[];

	const entries = stagedDb
		.query(
			"SELECT id, scope, subject, text, slug, page_id, source_ref, status,EXISTS(SELECT 1 FROM mem_revision_sources r WHERE r.entry_id=mem_entry.id AND json_array_length(r.source_spans)>0) AS precise FROM mem_entry",
		)
		.all() as readonly {
		readonly id: string;
		readonly scope: string;
		readonly subject: string;
		readonly text: string;
		readonly slug: string | null;
		readonly page_id: string | null;
		readonly source_ref: string | null;
		readonly status: string;
		readonly precise: number;
	}[];

	const idsToDelete = new Set(
		stagedDb
			.query<{ id: string }, []>(
				`SELECT DISTINCT entry_id AS id FROM mem_revision_sources WHERE ${forgottenSpans("source_spans")}`,
			)
			.all()
			.map((row) => row.id),
	);
	stagedDb.exec(
		`UPDATE strategic_fact_candidates SET quote='',disposition='forgotten' WHERE ${forgottenSpans("source_spans")}`,
	);
	const pageIdsToCheck = new Set<string>();
	const scopeSlugsToCheck: Array<{ readonly scope: string; readonly slug: string }> = [];

	for (const tomb of exclusions) {
		if (tomb.entry_id) idsToDelete.add(tomb.entry_id);
	}

	for (const entry of entries) {
		const recordPageRefs = (): void => {
			if (entry.page_id) pageIdsToCheck.add(entry.page_id);
			if (entry.slug) scopeSlugsToCheck.push({ scope: entry.scope, slug: entry.slug });
		};
		if (entry.status === "forgotten" || idsToDelete.has(entry.id)) {
			idsToDelete.add(entry.id);
			recordPageRefs();
			continue;
		}
		const entryCanonText = hashCanonicalExclusion(entry.text);
		const entryTrimText = hashTrimmedExclusion(entry.text);
		const entryCanonSubj = hashCanonicalExclusion(entry.subject);
		const entryTrimSubj = hashTrimmedExclusion(entry.subject);

		for (const tomb of exclusions) {
			if (tomb.scope !== entry.scope) continue;
			const matchesId = tomb.entry_id !== null && tomb.entry_id === entry.id;
			const matchesSource =
				!entry.precise &&
				tomb.source_ref !== null &&
				entry.source_ref !== null &&
				tomb.source_ref === entry.source_ref;
			const matchesText = tomb.text_hash === entryCanonText || tomb.text_hash === entryTrimText;
			const matchesSubjectAndText =
				(tomb.subject_hash === entryCanonSubj || tomb.subject_hash === entryTrimSubj) &&
				matchesText;
			if (matchesId || matchesSource || matchesText || matchesSubjectAndText) {
				idsToDelete.add(entry.id);
				recordPageRefs();
				break;
			}
		}
	}

	for (const { scope, slug } of scopeSlugsToCheck) {
		const matchingPages = stagedDb
			.query("SELECT id FROM mem_page WHERE scope = ? AND slug = ?")
			.all(scope, slug) as readonly { readonly id: string }[];
		for (const p of matchingPages) {
			pageIdsToCheck.add(p.id);
		}
	}

	for (const entryId of idsToDelete) {
		stagedDb
			.prepare(
				"UPDATE strategic_fact_candidates SET entry_id=NULL,quote='',disposition='forgotten' WHERE entry_id=?",
			)
			.run(entryId);
		for (const table of [
			"mem_revision_sources",
			"mem_entry_fts",
			"mem_entry_fts_trigram",
			"mem_undo_delta",
			"mem_lineage",
			"mem_read_receipts",
			"mem_cite_receipts",
		])
			stagedDb.prepare(`DELETE FROM ${table} WHERE entry_id=?`).run(entryId);
		stagedDb.prepare("DELETE FROM mem_entry WHERE id = ?").run(entryId);
	}

	// invariant(AD-29/Restore): recompile every affected wiki page strictly from surviving non-forgotten entries, or delete it if none remain.
	for (const pageId of pageIdsToCheck) {
		const page = stagedDb
			.query("SELECT id, scope, slug, privacy FROM mem_page WHERE id = ?")
			.get(pageId) as
			| {
					readonly id: string;
					readonly scope: string;
					readonly slug: string;
					readonly privacy: "normal" | "owner_private";
			  }
			| null
			| undefined;
		stagedDb.prepare("DELETE FROM mem_page_fts WHERE page_id = ?").run(pageId);
		stagedDb.prepare("DELETE FROM mem_page_fts_trigram WHERE page_id = ?").run(pageId);
		if (!page) continue;
		const surviving = stagedDb
			.query(
				`SELECT subject, text, why, tags FROM mem_entry
				 WHERE page_id = ? AND status = 'active' AND privacy = ?
				 ORDER BY created_at ASC, id ASC`,
			)
			.all(pageId, page.privacy) as readonly CompiledWikiPageEntryInput[];
		if (surviving.length === 0) stagedDb.prepare("DELETE FROM mem_page WHERE id = ?").run(pageId);
		else {
			const recompiled = compileWikiPageContent(surviving);
			stagedDb
				.prepare(
					`UPDATE mem_page
					 SET title = ?, summary = ?, tags = ?, compiled = ?, backlinks_json = ?, version = version + 1, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					recompiled.title,
					recompiled.summary,
					canonicalJson(recompiled.tags),
					recompiled.compiled,
					canonicalJson(recompiled.backlinks),
					nowMs,
					pageId,
				);
			stagedDb
				.prepare(
					"INSERT INTO mem_page_fts(page_id, scope, slug, title, summary, compiled) VALUES(?, ?, ?, ?, ?, ?)",
				)
				.run(
					pageId,
					page.scope,
					page.slug,
					recompiled.title,
					recompiled.summary,
					recompiled.compiled,
				);
			stagedDb
				.prepare(
					"INSERT INTO mem_page_fts_trigram(page_id, scope, title, summary, compiled) VALUES(?, ?, ?, ?, ?)",
				)
				.run(pageId, page.scope, recompiled.title, recompiled.summary, recompiled.compiled);
		}
	}

	if (idsToDelete.size > 0 || pageIdsToCheck.size > 0) {
		rebuildMemoryFtsSync((sql) => stagedDb.exec(sql));
	}

	return idsToDelete.size;
}

function withRestoreLock<A>(targetPath: string, work: () => A) {
	ensurePrivateDirectorySync(dirname(targetPath), { recursive: true });
	const file = `${targetPath}.restore-lock.sqlite`;
	closeSync(openSync(file, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600));
	const db = new Database(file);
	try {
		return db.transaction(work).immediate();
	} finally {
		db.close();
	}
}
export function restoreDatabaseWithJournal(
	targetPath: string,
	backupPath: string,
	options: RestoreDatabaseOptions,
): Effect.Effect<RestoreResult, ProjectStorageError> {
	return Effect.try({
		try: () =>
			withRestoreLock(targetPath, () => {
				if (existsSync(restoreJournalPath(targetPath)))
					throw new Error("A Home restore is already pending");
				return stageHomeRestore(targetPath, backupPath, options);
			}),
		catch: (error) =>
			new ProjectStorageError({
				code: "restore_failed",
				message: error instanceof Error ? error.message : String(error),
				path: targetPath,
			}),
	});
}
function stageHomeRestore(
	targetPath: string,
	backupPath: string,
	options: RestoreDatabaseOptions,
): RestoreResult {
	const stagedPath = join(
		dirname(targetPath),
		`.restore-staged-${basename(targetPath)}-${mintUuidv7Sync()}`,
	);
	let recorded = false;
	try {
		const currentHome = existsSync(targetPath)
			? (() => {
					const db = new Database(targetPath, { readwrite: true });
					try {
						if (
							db
								.query(
									"SELECT 1 FROM prompt_publications UNION ALL SELECT 1 FROM seat_changes LIMIT 1",
								)
								.get()
						)
							throw new Error("Home authority is settling a publication or seat change");
						const meta = options.expectedProjectId?.startsWith("acct_")
							? "account_meta"
							: "project_meta";
						if (options.expectedProjectId && !db.query(`SELECT 1 FROM ${meta} LIMIT 1`).get())
							return undefined;
						return {
							...homeIdentity(db),
							...deletionState(db),
							spaces: registeredSpaceIds(db),
							receipts: db
								.query("SELECT request,backup,sequence FROM home_restore_receipts")
								.values(),
							taints: db.query("SELECT * FROM dream_reads").values(),
							mirrors: db.query("SELECT * FROM mirror_redactions").values(),
						};
					} finally {
						db.close();
					}
				})()
			: undefined;
		const expectedProjectId = options.expectedProjectId ?? currentHome?.id;
		if (currentHome && currentHome.id !== expectedProjectId)
			throw new Error("Cross-project restore refused: current Home identity mismatch");
		const candidate = new Database(backupPath, { readonly: true });
		let bytes: Uint8Array;
		let backup: ReturnType<typeof homeIdentity>;
		try {
			const check = candidate
				.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
				.get();
			if (check?.integrity_check !== "ok")
				throw new Error(`Backup integrity check failed: ${String(check?.integrity_check)}`);
			backup = homeIdentity(candidate);
			bytes = candidate.serialize();
		} finally {
			candidate.close();
		}
		const candidateProjectId = backup.id;
		if (expectedProjectId !== undefined && candidateProjectId !== expectedProjectId)
			throw new Error(
				`Cross-project restore refused: backup project_id '${candidateProjectId}' does not match target '${expectedProjectId}'.`,
			);

		const watermark = verifiedDeletionState(targetPath, candidateProjectId);

		atomicPublishSync(stagedPath, bytes);
		chmodSync(stagedPath, PROJECT_BACKUP_MODE);

		const allTombstones = [
			...(currentHome?.exclusions ?? []),
			...watermark.exclusions,
			...(options.extraTombstones ?? []),
		];
		let mergedOpSeq = Math.max(options.currentOpSeq, backup.seq, currentHome?.seq ?? 0) + 1;
		const mergedHomeEpoch = Math.max(
			options.currentHomeEpoch,
			backup.epoch + 1,
			(currentHome?.epoch ?? 0) + 1,
		);
		let purgedEntries = 0;
		const stagedDb = new Database(stagedPath);
		try {
			// invariant(AD-29/Restore): enable secure_delete and purge all excluded entries, FTS5 rows, wiki pages, and undo deltas before swap.
			stagedDb.exec("PRAGMA journal_mode=DELETE");
			stagedDb.exec("PRAGMA secure_delete = ON");
			stagedDb.exec("BEGIN IMMEDIATE");
			const kind = migrateStagedHome(stagedDb);
			stagedDb.exec(
				"DELETE FROM prompt_publications;DELETE FROM seat_changes;DELETE FROM dream_contexts;DELETE FROM investigator_context_assignments",
			);
			for (const args of currentHome?.taints ?? [])
				stagedDb.query("INSERT OR IGNORE INTO dream_reads VALUES(?,?,?,?)").run(...args);
			for (const args of currentHome?.mirrors ?? [])
				stagedDb.query("INSERT OR REPLACE INTO mirror_redactions VALUES(?,?,?,?,?)").run(...args);
			stagedDb.exec("DELETE FROM executive_alert_sources");
			for (const key of watermark.enrolled ?? [])
				stagedDb
					.query("INSERT INTO executive_alert_sources VALUES(?,?)")
					.run(key.id, key.public_key);
			for (const revoked of watermark.revoked ?? []) {
				stagedDb
					.query("INSERT OR IGNORE INTO executive_source_revocations VALUES(?,?)")
					.run(revoked.source, revoked.public_key);
				stagedDb
					.query("DELETE FROM executive_alert_sources WHERE id=? AND public_key=?")
					.run(revoked.source, revoked.public_key);
			}
			for (const row of [...(currentHome?.sources ?? []), ...watermark.sources])
				stagedDb
					.prepare("INSERT OR IGNORE INTO mem_source_tombstones VALUES(?,?,?,?,?,?,?,?)")
					.run(...Object.values(row));
			if (kind === "account")
				mergedOpSeq = Math.max(
					mergedOpSeq,
					homeIdentity(stagedDb).seq + 1,
					(stagedDb
						.query<{ seq: number }, []>(
							"SELECT coalesce(max(max(op_seq,rowid)),0) AS seq FROM account_receipts",
						)
						.get()?.seq ?? 0) + 1,
				);
			stagedDb
				.prepare(
					kind === "account"
						? "UPDATE account_meta SET chief_host_id=?,home_epoch=?,op_seq=?,updated_at=?"
						: "UPDATE project_meta SET home_host_id=?,home_epoch=?,op_seq=?,updated_at=?",
				)
				.run(options.currentHomeHostId, mergedHomeEpoch, mergedOpSeq, options.nowMs);
			for (const tomb of allTombstones)
				stagedDb
					.prepare("INSERT OR IGNORE INTO mem_exclusion VALUES(?,?,?,?,?,?,?)")
					.run(
						tomb.id,
						tomb.scope,
						tomb.entryId,
						tomb.subjectHash,
						tomb.textHash,
						tomb.sourceRef,
						tomb.forgottenAt,
					);
			for (const row of currentHome?.receipts ?? [])
				stagedDb.query("INSERT OR REPLACE INTO home_restore_receipts VALUES(?,?,?)").run(...row);
			if (options.receipt)
				stagedDb
					.query("INSERT INTO home_restore_receipts VALUES(?,?,?)")
					.run(options.receipt.request, options.receipt.backup, mergedOpSeq);
			purgedEntries = purgeForgottenMemoryInStagedDb(stagedDb, options.nowMs);
			stagedDb.exec("COMMIT");
			if (purgedEntries > 0) {
				scrubSqliteDeletedBytesSync(stagedDb);
			}
			try {
				stagedDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {
				// invariant(AD-26/Restore): rollback-journal backups do not have a WAL to checkpoint.
			}
		} finally {
			stagedDb.close();
		}
		unlinkWalSidecarsSync(stagedPath);

		const backupSpacesSidecar = `${backupPath}.spaces.json`;
		let stagedSpacesPath: string | undefined;
		if (!candidateProjectId.startsWith("acct_") && existsSync(backupSpacesSidecar)) {
			stagedSpacesPath = `${stagedPath}.spaces.json`;
			const envelope = Schema.decodeUnknownSync(
				Schema.Struct({
					schemaVersion: Schema.Literals([1, 2]),
					spaces: Schema.Record(Schema.String, Schema.String),
				}),
			)(JSON.parse(readFileSync(backupSpacesSidecar, "utf8")));
			const owned = registeredSpacesAt(stagedPath);
			const archived = (id: string) =>
				envelope.schemaVersion === 1 ? legacySpaceFileName(id) : spaceFileName(owned.id, id);
			const spaces: Record<string, string> = {};
			for (const id of owned.spaceIds) {
				const data = envelope.spaces[archived(id)];
				if (data !== undefined) {
					base64UrlDecode(data);
					spaces[spaceFileName(owned.id, id)] = data;
				}
			}
			const expected = new Set(owned.spaceIds.map(archived));
			const unresolved = Object.keys(envelope.spaces).filter((name) => !expected.has(name));
			if (unresolved.length) throw new Error(`Unresolved backup Spaces: ${unresolved.join(", ")}`);
			atomicPublishSync(stagedSpacesPath, canonicalJson({ schemaVersion: 2, spaces }));
			chmodSync(stagedSpacesPath, PROJECT_BACKUP_MODE);
		}

		const journal: RestoreJournalRecord = {
			schemaVersion: 2,
			stagedDigest: sha256Hex(readFileSync(stagedPath)),
			...(stagedSpacesPath
				? { stagedSpacesPath, spacesDigest: sha256Hex(readFileSync(stagedSpacesPath)) }
				: {}),
			targetPath,
			stagedPath,
			mergedOpSeq,
			mergedHomeHostId: options.currentHomeHostId,
			mergedHomeEpoch,
			tombstoneCount: allTombstones.length,
			deletionHead: watermark.head,
			scopeId: candidateProjectId,
			priorSpaces: currentHome?.spaces ?? [],
			createdAt: options.nowMs,
		};
		validateRestoreJournalPaths(targetPath, journal);
		const journalFile = restoreJournalPath(targetPath);
		atomicPublishSync(journalFile, JSON.stringify(journal));
		recorded = true;
		syncDirectorySync(dirname(targetPath));

		const completed =
			!options.interruptBeforeSwap &&
			finishRestoreSwapSync(
				targetPath,
				journal,
				journalFile,
				options.interruptAfterRenameBeforeCleanup === true,
			);
		return { targetPath, stagedPath, mergedOpSeq, completed, purgedEntries };
	} finally {
		if (!recorded)
			for (const suffix of ["", "-wal", "-shm", "-journal", ".spaces.json"])
				rmSync(stagedPath + suffix, { force: true });
	}
}

function unlinkWalSidecarsSync(dbPath: string): void {
	for (const suffix of ["-wal", "-shm", "-journal"]) {
		const companion = `${dbPath}${suffix}`;
		if (lstatSync(companion, { throwIfNoEntry: false }) !== undefined) {
			unlinkSync(companion);
		}
	}
}

function finishRestoreSwapSync(
	expectedTargetPath: string,
	journal: RestoreJournalRecord,
	journalFile: string,
	interruptAfterRenameBeforeCleanup = false,
): boolean {
	validateRestoreJournalPaths(expectedTargetPath, journal);
	const id = journal.scopeId;
	if (!id || !journal.deletionHead)
		throw new Error("Restore requires the verified current Home deletion watermark");
	return withDeletionAuthority(expectedTargetPath, false, (source) => {
		const watermark = readCheckpoint(expectedTargetPath, id, source);
		if (watermark.head !== journal.deletionHead)
			throw new Error("Restore deletion watermark changed before publication");
		const parentDir = dirname(journal.targetPath);
		const candidate = existsSync(journal.stagedPath) ? journal.stagedPath : journal.targetPath;
		if (!journal.stagedDigest || sha256Hex(readFileSync(candidate)) !== journal.stagedDigest)
			throw new Error("Scrubbed Home restore digest mismatch");
		if (
			journal.stagedSpacesPath &&
			existsSync(journal.stagedSpacesPath) &&
			sha256Hex(readFileSync(journal.stagedSpacesPath)) !== journal.spacesDigest
		)
			throw new Error("Space restore digest mismatch");

		// invariant(AD-26/Restore): remove stale WAL/SHM sidecars BEFORE atomic rename AND unconditionally after swap/recovery so pre-restore WAL frames can never replay.
		unlinkWalSidecarsSync(journal.stagedPath);
		if (existsSync(journal.stagedPath)) {
			unlinkWalSidecarsSync(journal.targetPath);
			syncDirectorySync(parentDir);
			renameSync(journal.stagedPath, journal.targetPath);
			chmodSync(journal.targetPath, PROJECT_BACKUP_MODE);
			syncDirectorySync(parentDir);
			if (interruptAfterRenameBeforeCleanup) {
				return false;
			}
		}
		unlinkWalSidecarsSync(journal.targetPath);
		if (!id.startsWith("acct_") && journal.stagedSpacesPath !== undefined) {
			if (existsSync(journal.stagedSpacesPath)) {
				const parsedSpaces = JSON.parse(readFileSync(journal.stagedSpacesPath, "utf8")) as {
					readonly spaces?: Readonly<Record<string, string>>;
				};
				restoreSpacesSnapshotsSync(
					journal.targetPath,
					parsedSpaces.spaces ?? {},
					journal.priorSpaces,
				);
				unlinkSync(journal.stagedSpacesPath);
			}
		} else if (!id.startsWith("acct_")) {
			restoreSpacesSnapshotsSync(journal.targetPath, {}, journal.priorSpaces);
		}

		syncDirectorySync(parentDir);
		if (existsSync(journalFile)) {
			unlinkSync(journalFile);
			syncDirectorySync(parentDir);
		}
		return true;
	});
}

export function recoverPendingRestoreJournal(
	targetPath: string,
): Effect.Effect<boolean, ProjectStorageError> {
	return Effect.try({
		try: () => {
			const journalFile = restoreJournalPath(targetPath);
			if (!existsSync(journalFile)) return false;
			return withRestoreLock(targetPath, () => {
				if (!existsSync(journalFile)) return false;
				const journal = JSON.parse(readFileSync(journalFile, "utf8")) as RestoreJournalRecord;
				finishRestoreSwapSync(targetPath, journal, journalFile);
				return true;
			});
		},
		catch: (error) =>
			new ProjectStorageError({
				code: "journal_failed",
				message: error instanceof Error ? error.message : String(error),
				path: targetPath,
			}),
	});
}

export interface QueryPlanRow {
	readonly id: number;
	readonly parent: number;
	readonly notused: number;
	readonly detail: string;
}

export function explainQueryPlan(
	conn: SqliteConnection,
	sql: string,
	bindings: readonly SqlValue[] = [],
): Effect.Effect<readonly QueryPlanRow[], ProjectStorageError> {
	return conn
		.readQueryOnly((tx) => tx.all<QueryPlanRow>(`EXPLAIN QUERY PLAN ${sql}`, ...bindings))
		.pipe(
			Effect.mapError(
				(error) =>
					new ProjectStorageError({
						code: "savepoint_failed",
						message: error.message,
						path: conn.path,
					}),
			),
		);
}
