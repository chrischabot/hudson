import type { Database } from "bun:sqlite";
import {
	FutureSchemaVersionError,
	type PlacementState,
	StoreError,
	UnsupportedCapabilityError,
} from "./errors.ts";

const THREAD_SCHEMA_COMPONENT = "hudson.thread";
export const SUPPORTED_THREAD_SCHEMA_VERSION = 2;
export const THREAD_APPLICATION_ID = 1398036292;
export const SEARCH_TEXT_MAX_UTF8_BYTES = 8_192;

export const SUPPORTED_THREAD_CAPABILITIES: Readonly<Record<string, number>> = Object.freeze({
	"hudson.thread.v1": 1,
	"hudson.journal.v1": 1,
	"hudson.memory.v1": 1,
	"hudson.interactions.v1": 1,
});

export type ThreadKind = "direct" | "project" | "chief" | "errand" | "helper";
export type ThreadLifecycle = "active" | "parked" | "archived" | "erasing" | "erased";
export type ThreadTitleSource = "owner" | "auto" | "project";

export interface ThreadInitMeta {
	readonly threadId: string;
	readonly accountId?: string | null;
	readonly kind: ThreadKind;
	readonly lifecycle?: ThreadLifecycle;
	readonly title?: string | null;
	readonly titleSource?: ThreadTitleSource | null;
	readonly projectId?: string | null;
	readonly staffId?: string | null;
	readonly role: string;
	readonly inferenceProfileId?: string | null;
	readonly compactionProfile: string;
	readonly workKind?: string | null;
	readonly accessJson: string;
	readonly pinned?: boolean;
	readonly pinOrderKey?: string | null;
	readonly hostId: string;
	readonly placementEpoch?: number;
	readonly placementState?: PlacementState;
	readonly migrationId?: string | null;
	readonly peerHostId?: string | null;
	readonly createdMs: number;
	readonly updatedMs?: number;
	readonly forkJson?: string | null;
	readonly capabilities?: readonly { readonly name: string; readonly minVersion: number }[];
}

export interface SchemaComponentRow {
	readonly component: string;
	readonly version: number;
	readonly min_reader_version: number;
}

export interface SchemaCapabilityRow {
	readonly name: string;
	readonly min_version: number;
}

export interface VerifiedSchemaInfo {
	readonly schemaVersion: number;
	readonly minReaderVersion: number;
	readonly components: readonly SchemaComponentRow[];
	readonly capabilities: readonly SchemaCapabilityRow[];
}

const THREAD_SCHEMA_V1_STATEMENTS: readonly string[] = Object.freeze([
	`CREATE TABLE hudson_schema (
  component TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version >= 1),
  min_reader_version INTEGER NOT NULL DEFAULT 1 CHECK (min_reader_version >= 1)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE thread_capabilities (
  name TEXT PRIMARY KEY,
  min_version INTEGER NOT NULL CHECK (min_version >= 1)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE thread_conversations (
  id INTEGER PRIMARY KEY,
  parent_conversation_id INTEGER REFERENCES thread_conversations(id),
  parent_entry_id INTEGER,
  owner_conversation_id INTEGER REFERENCES thread_conversations(id),
  owner_task_id INTEGER,
  created_ms INTEGER NOT NULL,
  CHECK ((owner_conversation_id IS NULL) = (owner_task_id IS NULL))
) STRICT`,

	`CREATE TABLE thread_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  thread_id TEXT NOT NULL,
  account_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'project', 'chief', 'errand', 'helper')),
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'parked', 'archived', 'erasing', 'erased')),
  title TEXT,
  title_source TEXT CHECK (title_source IS NULL OR title_source IN ('owner', 'auto', 'project')),
  active_conversation_id INTEGER NOT NULL DEFAULT 1 REFERENCES thread_conversations(id),
  project_id TEXT,
  staff_id TEXT,
  role TEXT NOT NULL,
  inference_profile_id TEXT,
  compaction_profile TEXT NOT NULL,
  work_kind TEXT,
  access_json TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  pin_order_key TEXT,
  next_record_id INTEGER NOT NULL DEFAULT 2 CHECK (next_record_id >= 2),
  next_commit_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_commit_seq >= 1),
  writer_epoch INTEGER NOT NULL DEFAULT 0 CHECK (writer_epoch >= 0),
  placement_epoch INTEGER NOT NULL DEFAULT 0 CHECK (placement_epoch >= 0),
  host_id TEXT NOT NULL,
  placement_state TEXT NOT NULL CHECK (placement_state IN ('active', 'quiescing', 'migrating', 'released', 'forked')),
  migration_id TEXT,
  peer_host_id TEXT,
  clean_close INTEGER NOT NULL DEFAULT 1 CHECK (clean_close IN (0, 1)),
  open_count INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  archived_ms INTEGER,
  last_visited_ms INTEGER,
  fork_json TEXT
) STRICT`,

	`CREATE TABLE thread_tasks (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  owner_task_id INTEGER REFERENCES thread_tasks(id),
  kind TEXT NOT NULL,
  definition_version INTEGER NOT NULL DEFAULT 1 CHECK (definition_version >= 1),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'sleeping', 'parked', 'completed', 'failed', 'aborted')),
  phase TEXT NOT NULL,
  background INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1)),
  abort_requested INTEGER NOT NULL DEFAULT 0 CHECK (abort_requested IN (0, 1)),
  wake_at_ms INTEGER,
  wake_key TEXT,
  restart_count INTEGER NOT NULL DEFAULT 0 CHECK (restart_count >= 0),
  trace_json TEXT,
  input_json TEXT NOT NULL,
  checkpoint_json TEXT NOT NULL,
  memo_json TEXT,
  result_json TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT`,
	`CREATE INDEX idx_tasks_active ON thread_tasks(status, wake_at_ms, id) WHERE status IN ('queued', 'running', 'sleeping', 'parked')`,
	`CREATE INDEX idx_tasks_conv ON thread_tasks(conversation_id, id)`,
	`CREATE INDEX idx_tasks_owner ON thread_tasks(owner_task_id, id) WHERE owner_task_id IS NOT NULL`,
	`CREATE INDEX idx_tasks_wake_key ON thread_tasks(wake_key) WHERE wake_key IS NOT NULL`,

	`CREATE TABLE thread_entries (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  commit_seq INTEGER NOT NULL CHECK (commit_seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('system', 'user', 'assistant', 'tool_result', 'compaction', 'reset', 'external', 'notice')),
  head_entry_id INTEGER REFERENCES thread_entries(id),
  turn_id INTEGER,
  by_task_id INTEGER REFERENCES thread_tasks(id),
  created_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  search_text TEXT NOT NULL DEFAULT ''
) STRICT`,
	`CREATE INDEX idx_entries_conv ON thread_entries(conversation_id, id DESC)`,
	`CREATE INDEX idx_entries_heads ON thread_entries(conversation_id, id DESC) WHERE head_entry_id IS NOT NULL`,

	`CREATE VIRTUAL TABLE thread_fts USING fts5(
  search_text,
  content='thread_entries',
  content_rowid='id',
  tokenize='unicode61'
)`,

	`CREATE TABLE thread_submissions (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('input', 'steer', 'follow_up', 'passive_write', 'continue', 'wake')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'settled', 'rejected', 'aborted')),
  placed_entry_id INTEGER REFERENCES thread_entries(id),
  settled_answer_entry_id INTEGER REFERENCES thread_entries(id),
  notify_task_id INTEGER REFERENCES thread_tasks(id),
  notify_key TEXT,
  notified_ms INTEGER,
  trace_json TEXT,
  created_ms INTEGER NOT NULL,
  settled_ms INTEGER,
  payload_json TEXT NOT NULL,
  outcome_json TEXT
) STRICT`,
	`CREATE UNIQUE INDEX idx_submissions_req ON thread_submissions(conversation_id, request_id)`,
	`CREATE INDEX idx_submissions_open ON thread_submissions(conversation_id, status, id) WHERE status IN ('queued', 'placed')`,

	`CREATE TABLE thread_documents (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  definition_version INTEGER NOT NULL CHECK (definition_version >= 1),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('thread', 'conversation', 'task')),
  owner_id INTEGER NOT NULL CHECK ((scope_kind = 'thread' AND owner_id = 0) OR (scope_kind != 'thread' AND owner_id > 0)),
  is_family INTEGER NOT NULL CHECK (is_family IN (0, 1)),
  family_key TEXT NOT NULL DEFAULT '',
  history_mode TEXT NOT NULL CHECK (history_mode IN ('latest', 'rewindable')),
  fork_mode TEXT NOT NULL CHECK (fork_mode IN ('initial', 'current', 'as_of')),
  created_seq INTEGER NOT NULL CHECK (created_seq >= 1),
  retired_seq INTEGER CHECK (retired_seq IS NULL OR retired_seq > created_seq),
  CHECK (is_family = 1 OR family_key = '')
) STRICT`,
	`CREATE UNIQUE INDEX idx_docs_open ON thread_documents(kind, scope_kind, owner_id, is_family, family_key) WHERE retired_seq IS NULL`,
	`CREATE INDEX idx_docs_history ON thread_documents(kind, scope_kind, owner_id, is_family, family_key, created_seq DESC)`,

	`CREATE TABLE thread_doc_revisions (
  document_id INTEGER NOT NULL REFERENCES thread_documents(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  definition_version INTEGER NOT NULL CHECK (definition_version >= 1),
  rev_kind TEXT NOT NULL CHECK (rev_kind IN ('base', 'delta')),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (document_id, seq)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE thread_workspaces (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  kind TEXT NOT NULL,
  host_path TEXT,
  repo_url TEXT,
  repo_commit TEXT,
  repo_branch TEXT,
  workspace_ref TEXT,
  updated_ms INTEGER NOT NULL
) STRICT`,

	`CREATE TABLE thread_branches (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  parent_conversation_id INTEGER REFERENCES thread_conversations(id),
  parent_entry_id INTEGER REFERENCES thread_entries(id),
  label TEXT,
  shadow_commit_sha TEXT,
  created_ms INTEGER NOT NULL
) STRICT`,

	`CREATE TABLE thread_blobs (
  sha256 TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  media_type TEXT NOT NULL,
  name TEXT,
  origin TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE thread_blob_refs (
  entry_id INTEGER NOT NULL REFERENCES thread_entries(id),
  sha256 TEXT NOT NULL REFERENCES thread_blobs(sha256),
  role TEXT NOT NULL,
  PRIMARY KEY (entry_id, sha256, role)
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_blob_refs_sha ON thread_blob_refs(sha256)`,

	`CREATE TABLE thread_commands (
  cmd_id TEXT PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  task_id INTEGER NOT NULL REFERENCES thread_tasks(id),
  call_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  background INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1)),
  host_id TEXT NOT NULL,
  boot_id TEXT,
  started_ms INTEGER NOT NULL,
  deadline_ms INTEGER,
  state TEXT NOT NULL CHECK (state IN ('admitted', 'running', 'exited', 'interrupted', 'unknown')),
  exit_code INTEGER,
  ended_ms INTEGER,
  out_bytes INTEGER NOT NULL DEFAULT 0,
  out_sha256 TEXT
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_commands_call ON thread_commands(call_id)`,
	`CREATE INDEX idx_commands_state ON thread_commands(state)`,

	`CREATE TABLE thread_interactions (
  id TEXT PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  kind TEXT NOT NULL,
  audience TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'expired', 'cancelled')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  task_id INTEGER NOT NULL REFERENCES thread_tasks(id),
  tool_call_id TEXT NOT NULL,
  wait INTEGER NOT NULL DEFAULT 1 CHECK (wait IN (0, 1)),
  urgency TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  question_digest TEXT NOT NULL,
  default_value TEXT,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER,
  remind_ms INTEGER,
  resolution_json TEXT,
  resolved_by TEXT,
  resolved_via TEXT,
  resolved_ms INTEGER,
  answer_id TEXT,
  delivered_ms INTEGER,
  membership_event INTEGER
) STRICT, WITHOUT ROWID`,
	`CREATE UNIQUE INDEX idx_interactions_answer ON thread_interactions(id, answer_id) WHERE answer_id IS NOT NULL`,
	`CREATE INDEX idx_interactions_open ON thread_interactions(status, expires_ms) WHERE status = 'open'`,
	`CREATE INDEX idx_interactions_conv ON thread_interactions(conversation_id, created_ms)`,

	`CREATE TABLE thread_context (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  prefix_epoch INTEGER NOT NULL DEFAULT 1,
  last_request_ms INTEGER,
  last_input_tokens INTEGER,
  last_cached_tokens INTEGER,
  est_ratio REAL,
  compactions INTEGER NOT NULL DEFAULT 0,
  last_compaction_ms INTEGER,
  last_compaction_method TEXT
) STRICT`,

	`CREATE TABLE thread_usage_attempts (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  task_id INTEGER NOT NULL REFERENCES thread_tasks(id),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  settlement_key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'incomplete', 'failed', 'interrupted')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  reasoning_tokens INTEGER,
  created_ms INTEGER NOT NULL
) STRICT`,
	`CREATE UNIQUE INDEX idx_usage_settlement ON thread_usage_attempts(settlement_key)`,

	`CREATE TABLE thread_carry (
  seq INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  migration_id TEXT NOT NULL,
  applied_ms INTEGER
) STRICT`,

	`CREATE TABLE thread_events (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  host_id TEXT NOT NULL,
  placement_epoch INTEGER NOT NULL,
  writer_epoch INTEGER NOT NULL,
  commit_seq INTEGER NOT NULL,
  detail_json TEXT NOT NULL
) STRICT`,
	`CREATE INDEX idx_events_kind ON thread_events(kind, id)`,

	`CREATE TABLE thread_requests (
  request_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'refused')),
  result_json TEXT,
  created_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_meta (
  scope TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  standing_bytes INTEGER NOT NULL DEFAULT 0,
  last_consolidated_at INTEGER,
  consolidation_state TEXT,
  consolidation_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_entry (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL,
  subject TEXT NOT NULL,
  slug TEXT,
  text TEXT NOT NULL,
  why TEXT,
  how_to_apply TEXT,
  applies_when TEXT,
  avoid TEXT,
  area TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  valid_from INTEGER,
  valid_until INTEGER,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'forgotten')),
  retired_reason TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  privacy TEXT NOT NULL,
  authority TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  derived_from TEXT,
  page_id TEXT,
  conflict_note TEXT,
  history_json TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE UNIQUE INDEX idx_mem_subject ON mem_entry(scope, subject) WHERE status = 'active'`,
	`CREATE INDEX idx_mem_slug ON mem_entry(scope, slug) WHERE slug IS NOT NULL`,
	`CREATE INDEX idx_mem_lineage ON mem_entry(derived_from) WHERE derived_from IS NOT NULL`,
	`CREATE INDEX idx_mem_active_retention_rank ON mem_entry(scope, (CASE WHEN pinned THEN 99 WHEN category = 'recent' THEN 0 WHEN category = 'references' THEN 1 WHEN category = 'operations' THEN 2 WHEN category = 'lessons' THEN 3 WHEN category = 'people' THEN 4 ELSE 90 END) DESC, coalesce(last_used_at, 0) DESC, id DESC) WHERE status = 'active'`,

	`CREATE TABLE mem_source (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  entry_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  surface TEXT,
  quote TEXT CHECK (quote IS NULL OR length(quote) <= 400),
  at INTEGER NOT NULL,
  authority TEXT NOT NULL,
  origin TEXT NOT NULL,
  writer_origin TEXT CHECK (writer_origin IS NULL OR json_valid(writer_origin)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT`,
	`CREATE INDEX idx_mem_source_ref ON mem_source(ref, entry_id)`,

	`CREATE TABLE mem_op (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  entry_id TEXT,
  writer TEXT NOT NULL,
  reason TEXT NOT NULL,
  preimage TEXT,
  postimage TEXT,
  at INTEGER NOT NULL
) STRICT`,
	`CREATE INDEX idx_mem_op_entry ON mem_op(entry_id, seq)`,

	`CREATE TABLE mem_exclusion (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  scope TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  subject TEXT,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  job_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT`,
	`CREATE UNIQUE INDEX idx_mem_exclusion_key ON mem_exclusion(scope, source_ref, subject)`,
	`CREATE INDEX idx_mem_exclusion_job ON mem_exclusion(job_id, scope) WHERE job_id IS NOT NULL`,

	`CREATE TABLE mem_forget (
  job_id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  source_hashes TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete')),
  at INTEGER NOT NULL,
  completed_at INTEGER,
  retry_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_mem_forget_due ON mem_forget(retry_at, at, job_id) WHERE state = 'pending'`,

	`CREATE TABLE mem_forget_target (
  job_id TEXT NOT NULL REFERENCES mem_forget(job_id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  PRIMARY KEY (job_id, target)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_forget_ack (
  job_id TEXT NOT NULL REFERENCES mem_forget(job_id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  acked_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, target)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_salience (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  span_ref TEXT NOT NULL,
  score REAL NOT NULL,
  intent TEXT NOT NULL,
  target_scope TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('normal', 'owner_private')),
  memory_type TEXT NOT NULL,
  may_contradict INTEGER NOT NULL DEFAULT 0 CHECK (may_contradict IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'processed', 'skipped')),
  excerpt TEXT NOT NULL DEFAULT '',
  owner_verified INTEGER NOT NULL DEFAULT 0 CHECK (owner_verified IN (0, 1)),
  owner_input_text TEXT NOT NULL DEFAULT '',
  harness TEXT,
  created_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_mem_salience_pending ON mem_salience(scope, state, created_at)`,

	`CREATE TABLE mem_page (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  scope TEXT NOT NULL,
  slug TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'vendor', 'product', 'topic', 'verbatim')),
  summary TEXT NOT NULL DEFAULT '',
  compiled TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  privacy TEXT NOT NULL DEFAULT 'normal' CHECK (privacy IN ('normal', 'owner_private')),
  conflict_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE UNIQUE INDEX idx_mem_page_slug ON mem_page(scope, slug) WHERE slug IS NOT NULL`,

	`CREATE TABLE mem_page_line (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  page_id TEXT NOT NULL REFERENCES mem_page(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  line_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT`,
	`CREATE UNIQUE INDEX idx_mem_page_line_key ON mem_page_line(line_key) WHERE line_key IS NOT NULL`,

	`CREATE TABLE mem_page_link (
  scope TEXT NOT NULL,
  from_page_id TEXT NOT NULL REFERENCES mem_page(id) ON DELETE CASCADE,
  to_slug TEXT NOT NULL,
  PRIMARY KEY (scope, from_page_id, to_slug)
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_mem_page_link_backlink ON mem_page_link(scope, to_slug)`,

	`CREATE TABLE mem_dream_briefing (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  pass_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  summary TEXT NOT NULL,
  privacy TEXT NOT NULL DEFAULT 'normal' CHECK (privacy IN ('normal', 'owner_private')),
  undo_after_sequence INTEGER,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX idx_mem_dream_briefing_scope ON mem_dream_briefing(scope, created_at DESC)`,
	`CREATE INDEX idx_mem_dream_briefing_undelivered ON mem_dream_briefing(scope, created_at) WHERE delivered_at IS NULL`,

	`CREATE TABLE mem_mirror_state (
  scope TEXT PRIMARY KEY,
  root_path TEXT NOT NULL,
  synced_version INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  file_digests TEXT NOT NULL
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_private_read (
  request_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  reader TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (request_id, entry_id)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_watermark (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  at INTEGER NOT NULL,
  authority TEXT NOT NULL,
  PRIMARY KEY (scope, subject)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_coverage (
  scope TEXT NOT NULL,
  stream TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  through TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, stream)
) STRICT, WITHOUT ROWID`,

	`CREATE TABLE mem_activity (
  scope TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('retrieval', 'citation')),
  cause TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (scope, entry_id, kind, cause)
) STRICT, WITHOUT ROWID`,

	`CREATE VIRTUAL TABLE mem_fts USING fts5(
  entry_id UNINDEXED,
  scope UNINDEXED,
  subject,
  text,
  why,
  extra,
  tokenize='porter unicode61'
)`,

	`CREATE VIRTUAL TABLE mem_page_fts USING fts5(
  page_id UNINDEXED,
  scope UNINDEXED,
  slug,
  title,
  summary,
  compiled,
  tags,
  lines,
  tokenize='porter unicode61'
)`,
]);

export function truncateSearchTextUtf8(
	text: string,
	maxBytes: number = SEARCH_TEXT_MAX_UTF8_BYTES,
): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let byteCount = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index);
		if (codePoint === undefined) break;
		const codeUnits = codePoint > 0xffff ? 2 : 1;
		// invariant(03-hudson-durable-engine-effect-v4-architecture §3): compute exact UTF-8 byte width per Unicode scalar so truncation never splits multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
		const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
		if (byteCount + charBytes > maxBytes) {
			break;
		}
		byteCount += charBytes;
		index += codeUnits;
	}
	return text.slice(0, index);
}

export function initializeThreadDatabaseV1(db: Database, init: ThreadInitMeta): void {
	const existing = db
		.query<{ name: string }, []>("SELECT name FROM main.sqlite_schema LIMIT 1")
		.get();
	if (existing) {
		throw new StoreError({
			code: "database_not_empty",
			message: `Cannot initialize non-empty thread database (found schema object: ${existing.name})`,
		});
	}

	const updatedMs = init.updatedMs ?? init.createdMs;
	const lifecycle = init.lifecycle ?? "active";
	const placementEpoch = init.placementEpoch ?? 0;
	const placementState = init.placementState ?? "active";

	db.exec("BEGIN IMMEDIATE");
	try {
		for (const ddl of THREAD_SCHEMA_V1_STATEMENTS) {
			db.exec(ddl);
		}
		db.query(
			"INSERT INTO hudson_schema(component, version, min_reader_version) VALUES (?, ?, ?)",
		).run(THREAD_SCHEMA_COMPONENT, 1, 1);

		if (init.capabilities) {
			const insertCap = db.query(
				"INSERT INTO thread_capabilities(name, min_version) VALUES (?, ?)",
			);
			for (const capability of init.capabilities) {
				insertCap.run(capability.name, capability.minVersion);
			}
		}

		db.query("INSERT INTO thread_conversations(id, created_ms) VALUES (1, ?)").run(init.createdMs);

		db.query(
			`INSERT INTO thread_meta(
				singleton,
				thread_id,
				account_id,
				kind,
				lifecycle,
				title,
				title_source,
				active_conversation_id,
				project_id,
				staff_id,
				role,
				inference_profile_id,
				compaction_profile,
				work_kind,
				access_json,
				pinned,
				pin_order_key,
				next_record_id,
				next_commit_seq,
				writer_epoch,
				placement_epoch,
				host_id,
				placement_state,
				migration_id,
				peer_host_id,
				clean_close,
				open_count,
				created_ms,
				updated_ms,
				fork_json
			) VALUES (1, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1, 0, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
		).run(
			init.threadId,
			init.accountId ?? null,
			init.kind,
			lifecycle,
			init.title ?? null,
			init.titleSource ?? null,
			init.projectId ?? null,
			init.staffId ?? null,
			init.role,
			init.inferenceProfileId ?? null,
			init.compactionProfile,
			init.workKind ?? null,
			init.accessJson,
			init.pinned ? 1 : 0,
			init.pinOrderKey ?? null,
			placementEpoch,
			init.hostId,
			placementState,
			init.migrationId ?? null,
			init.peerHostId ?? null,
			init.createdMs,
			updatedMs,
			init.forkJson ?? null,
		);

		db.query("INSERT INTO thread_context(conversation_id, prefix_epoch) VALUES (1, 1)").run();

		db.exec("COMMIT");
	} catch (error) {
		if (db.inTransaction) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// invariant(03-hudson-durable-engine-effect-v4-architecture §3): preserve initialization failure when rollback also fails.
			}
		}
		if (error instanceof StoreError) throw error;
		throw new StoreError({
			code: "schema_init_failed",
			message: `Failed to initialize thread database v1: ${error instanceof Error ? error.message : String(error)}`,
			cause: error,
		});
	}
}

const REQUIRED_THREAD_V1_TABLES: readonly string[] = Object.freeze([
	"hudson_schema",
	"thread_capabilities",
	"thread_conversations",
	"thread_meta",
	"thread_tasks",
	"thread_entries",
	"thread_fts",
	"thread_submissions",
	"thread_documents",
	"thread_doc_revisions",
	"thread_workspaces",
	"thread_branches",
	"thread_blobs",
	"thread_blob_refs",
	"thread_commands",
	"thread_interactions",
	"thread_context",
	"thread_usage_attempts",
	"thread_carry",
	"thread_events",
	"thread_requests",
]);

export function verifySchemaReadable(
	db: Database,
	options?: {
		readonly supportedVersion?: number;
		readonly supportedCapabilities?: Readonly<Record<string, number>>;
		readonly allowedViews?: ReadonlySet<string>;
	},
): VerifiedSchemaInfo {
	const supportedVersion = options?.supportedVersion ?? SUPPORTED_THREAD_SCHEMA_VERSION;
	const supportedCapabilities = options?.supportedCapabilities ?? SUPPORTED_THREAD_CAPABILITIES;
	const allowedViews = options?.allowedViews ?? new Set<string>();

	try {
		const trustedSchema = db.query("PRAGMA trusted_schema").values()[0]?.[0];
		if (trustedSchema !== 0) {
			throw new StoreError({
				code: "unsafe_trusted_schema",
				message: `Schema verification requires PRAGMA trusted_schema = 0, observed ${String(trustedSchema)}`,
			});
		}

		const objects = db
			.query<{ type: string; name: string; tbl_name: string }, []>(
				"SELECT type, name, tbl_name FROM main.sqlite_schema WHERE type IN ('trigger', 'view')",
			)
			.all();
		for (const obj of objects) {
			if (obj.type === "trigger") {
				throw new StoreError({
					code: "unexpected_trigger",
					message: `Thread database contains unexpected trigger "${obj.name}" on "${obj.tbl_name}"`,
				});
			}
			if (obj.type === "view" && !allowedViews.has(obj.name)) {
				throw new StoreError({
					code: "unexpected_view",
					message: `Thread database contains unexpected view "${obj.name}"`,
				});
			}
		}

		const existingTables = new Set(
			db
				.query<{ name: string }, []>("SELECT name FROM main.sqlite_schema WHERE type = 'table'")
				.all()
				.map((row) => row.name),
		);

		if (!existingTables.has("hudson_schema")) {
			throw new StoreError({
				code: "missing_hudson_schema",
				message: "Thread database is missing hudson_schema metadata table",
			});
		}

		const components = db
			.query<SchemaComponentRow, []>(
				"SELECT component, version, min_reader_version FROM hudson_schema ORDER BY component ASC",
			)
			.all();

		const threadRow = components.find((row) => row.component === THREAD_SCHEMA_COMPONENT);
		if (!threadRow) {
			throw new StoreError({
				code: "missing_thread_schema_component",
				message: `Thread database hudson_schema is missing component "${THREAD_SCHEMA_COMPONENT}"`,
			});
		}

		for (const row of components) {
			if (row.min_reader_version > supportedVersion) {
				throw new FutureSchemaVersionError({
					message: `Schema component "${row.component}" requires reader version ${row.min_reader_version}, but this build supports up to ${supportedVersion}`,
					component: row.component,
					minReaderVersion: row.min_reader_version,
					supportedVersion,
				});
			}
		}

		for (const requiredTable of [
			...REQUIRED_THREAD_V1_TABLES,
			...(threadRow.version === 2 ? ["thread_prefix_epochs", "thread_compaction_checkpoints"] : []),
		]) {
			if (!existingTables.has(requiredTable)) {
				throw new StoreError({
					code: "missing_required_table",
					message: `Thread database is missing required v1 table "${requiredTable}"`,
				});
			}
		}

		const capabilities = db
			.query<SchemaCapabilityRow, []>(
				"SELECT name, min_version FROM thread_capabilities ORDER BY name ASC",
			)
			.all();

		for (const cap of capabilities) {
			const supported = Object.hasOwn(supportedCapabilities, cap.name)
				? supportedCapabilities[cap.name]
				: undefined;
			if (supported === undefined || supported < cap.min_version) {
				throw new UnsupportedCapabilityError({
					message:
						supported === undefined
							? `Thread database requires unsupported capability "${cap.name}" (min version ${cap.min_version})`
							: `Thread database requires capability "${cap.name}" version ${cap.min_version}, but only version ${supported} is supported`,
					capability: cap.name,
					minVersion: cap.min_version,
					...(supported !== undefined ? { supportedVersion: supported } : {}),
				});
			}
		}

		return {
			schemaVersion: threadRow.version,
			minReaderVersion: threadRow.min_reader_version,
			components,
			capabilities,
		};
	} catch (error) {
		if (
			error instanceof StoreError ||
			error instanceof FutureSchemaVersionError ||
			error instanceof UnsupportedCapabilityError
		) {
			throw error;
		}
		throw new StoreError({
			code: "schema_verification_failed",
			message: `Schema verification failed: ${error instanceof Error ? error.message : String(error)}`,
			cause: error,
		});
	}
}
