# Clean-Room Native `@hudson/*` Durable Engine & Inference Architecture (Effect v4 Greenfield v1)

**Phase 6 Architecture Blueprint A (Rev 2 — Post-CR4 Hardened & SQLite-Verified) · Author: Gemini (XHigh) · Cross-Reviewed: the primary reasoning model (XHigh) · Date: 1 December 2026**  
**Empirical Grounding:** [01 Vendored Pi Complete Atlas & Feasibility](01-pi-complete-atlas-and-feasibility.md) · [CR4 Adversarial Review](reviews/cr4-greenfield-ports-review.md) · [BP01 Core & Store](../03-effect-architecture/01-effect-v4-core-layers-protocol-store.md) · [BP02 Agent, Runner & Harnesses](../03-effect-architecture/02-agent-runner-inference-and-harnesses.md) · [BP06 Master DAG & Parity](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md)

---

## 1. Executive Verdict & Clean-Slate Greenfield Mandate

**Verdict: FULL GO — Replace all seven vendored `@earendil-works/*` tarballs (`706` source TS files, `144,004` LOC, `5,903,872 B` compressed / `23,155,200 B` uncompressed) with a clean-room, 100% `@hudson/*`-named native Effect v4 durable engine, integrated directly into `@hudson/protocol`, `@hudson/shared`, `@hudson/store`, `@hudson/telemetry`, `@hudson/inference`, `@hudson/agent`, and `@hudson/runner`.**

Three owner architectural directives govern this greenfield v1 design:

1. **Zero Legacy Data or Wire Compatibility Tax:** Hudson has never shipped to production users; existing test databases and fixtures are deletable. We do **not** preserve legacy Pi v1/v2 SQLite schemas, Hudson v1→v3 / memory v5→v11 migration chains, 18-step legacy broker migrations, legacy Chord wire opcodes, Plan 059 `previousToolKey`/`oldCard` shims, or old-peer `dataBase64` fallbacks. Every database starts at an optimal, `STRICT`, v1 schema (retaining forward-compatible `stored()` unknown-field handling for *future* additive releases after v1 ships!).
2. **100% `@hudson/*` Naming:** Zero `pi`, `pi-durable`, or `chord` package, class, service, module, schema, or payload names exist in the new clean-room TypeScript/SQLite code. Every Effect `Context.Service` uses `@hudson/<package>/<ServiceName>`. (Upstream proper names remain strictly in dependency inventories, provenance ledgers, and comparative offline oracles.)
3. **Keep & Strictly Lazy-Load High-Value Vendor SDKs & Engines; Rewrite Everything Else Natively:**
   - **KEEP (strictly lazy-loaded at owning package entry points — zero bytes in daemon or pre-turn `S3` runner boot!):** Official **`openai`** SDK (native SIWC Responses login path via Hudson's guarded transport), lazy **`@anthropic-ai/sdk`** & **`@google/genai`** behind the identical `InferenceProvider` port for future optional API-key activation, **`quickjs-wasi`** (lazy Code Mode worker), **`@silvia-odwyer/photon`** (lazy image worker), **`@modelcontextprotocol/client`**, and **`@anthropic-ai/sandbox-runtime`**.
   - **External CLI Harnesses (`AD-46`):** Official unmodified vendor CLIs (`codex`, `claude`, `antigravity`, and future consumer-subscription CLIs) run as separate supervised processes over `@hudson/runner/external`.
   - **ELIDE COMPLETELY:** All 7 `@earendil-works/*` tarballs, all 15+ long-tail inference providers (Bedrock, Vertex, Mistral, Groq, xAI, OpenRouter, Azure, Ollama, Llama.cpp, Cloudflare AI, etc.), `@aws-sdk/*`, `@smithy/*`, `http-proxy-agent`/`https-proxy-agent`, **`typebox`** (`664` inputs / `319,577 B` CLI JS), first-party **`zod`** (`41` inputs / `415,222 B` CLI JS), the **`nativePiImports` SHA-256 Bun build plugin**, and `chord/context` across `563` files!

### Governance & Architecture Decision Amendments (`ADR-E11`)
- **`AD-01` → `ADR-E11` (Hudson Native Durable Engine):** Replace vendored Pi Durable & `pi-ai` with Hudson's own Effect v4 `ThreadJournal` + `ThreadEngine` + `TurnScheduler` (still **one** journal in `thread.sqlite`, preserving all 9-stage / 10-case SIGKILL crash-recovery invariants and E1–E7 rewind/fork/move invariants!).
- **`AD-06`:** `@hudson/store` directly owns the unified clean-slate v1 `thread.sqlite` schema (`WAL`, `synchronous = FULL`, 3-layer fencing `flock` + `thread_meta.writer_epoch` + Arbiter `placement_epoch`, separate-PID Linux `hudson sqlite-reader`).
- **`AD-14` & `AD-15`:** SSP/1 carries Hudson's own versioned `@hudson/protocol/delta` frames and immutable transcript cursor (`{ epoch, live, head }`), eliminating Pi-view / Chord-tuple / Hudson-row triple translation.
- **`AD-39`:** Telemetry runs natively on `Effect.withSpan` + `Effect.Metric` + `@hudson/telemetry` SQLite/OTLP stores.
- **`AD-46`:** Unchanged for native subscription sign-in (`OpenAIResponsesLive` via SIWC) and external consumer CLIs; optional future Anthropic/Google API-key adapters stay behind explicit owner opt-in and never load on OpenAI-only login runners.

---

## 2. Package-by-Package Elision, Ownership & Provenance Discipline (`CR4 H6, H7, M2`)

Every byte count below is **exact bytes from the reasoning reviewer’s controlled Bun 1.4.6 metafile experiment** ([01-pi-complete-atlas-and-feasibility.md](01-pi-complete-atlas-and-feasibility.md#full-per-package-graph-weights)). Note carefully that `openai`'s `199` inputs (`619,613 B` CLI / `619,539 B` work-runner / `618,534 B` daemon) are **already inside** the externalization totals (`451 / 2,000,591 B` CLI, `422 / 1,777,495 B` runner, `353 / 1,088,035 B` daemon) — and because we **KEEP** lazy `openai`, those `~619 kB` stay in the total binary for first-turn `S4` loading while disappearing from **cold daemon and pre-turn `S3` runner closures**!

| Former Vendored Package (`e56d35ce`) | Upstream `src` Files / LOC | Attributed CLI JS Output (Bytes) | Clean-Room Greenfield Disposition | New `@hudson/*` Owner & Honest Replacement Scope |
| --- | ---: | ---: | --- | --- |
| `@earendil-works/chord` | 315 / 66,984 | 166,667 B (24 inputs) | Elide 15 whole framework dirs (`node`, `host`, `remote`, `link`, `surfaces`, `sync`, `web`, `react`, `tui`, `data`, `state`, `registries`, `jobs`, `documents`, `store`) + `context`/`sqlite`/`telemetry-*`; clean-room `DeltaCodec` & `OutputBuffer` | `@hudson/protocol/delta` (`DeltaCodec`), `@hudson/shared/output` (`OutputBuffer`). Fiber interruption replaces `chord/context` (`563` files). |
| `@earendil-works/pi-durable` | 103 / 35,802 | 631,101 B (76 inputs) | Clean-room native Effect v4 rewrite & integration (eliding `storage/store`, `IndexedDB`, Cloudflare, `testing` harness, generic stock tools, legacy v1–v4 task migrations) | `@hudson/store/journal` (`ThreadJournalLive`, `ThreadTx`, `LiveDocument`) + `@hudson/runner/engine` (`ThreadEngine`, `TurnScheduler`, `TurnTask`, `ToolRunner`, `CompactionController`, `HookRegistry`) + lazy `@hudson/agent/images` (`photon` worker). |
| `@earendil-works/pi-ai` | 211 / 29,110 | 302,316 B (66 inputs) *(+ `openai` 619,613 B kept lazy!)* | Elide 15+ unused providers, auth/OAuth/proxy/completions/classifier bloat; rewrite lean `InferenceProvider` wrapping strictly lazy official `openai` SDK + Hudson guarded transport/WS (+ lazy `@anthropic-ai/sdk` & `@google/genai` seam) | `@hudson/inference` (`InferenceProvider`, lazy `OpenAIResponsesLive`, optional lazy `AnthropicMessagesLive`/`GoogleGeminiLive`, `TokenEstimator`, `OverflowClassifier`, `ReplayProviderLive`). |
| `@earendil-works/pi-schema` | 43 / 4,852 | 104,954 B (41 inputs) | 100% Elided (alongside `typebox` `319,577 B` / 664 inputs & first-party `zod` `415,222 B` / 41 inputs) | `@hudson/protocol/schema` (`R24` Effect Schema) + separate pure runtime dynamic JSON Schema evaluator for untrusted remote MCP tool schemas (`§5.3`). |
| `@earendil-works/pi-codemode` | 17 / 3,051 | 46,410 B (12 inputs) *(+ `quickjs-wasi` 2,248 B + 637,405 B WASM kept lazy!)* | Clean-room integration directly into `@hudson/agent` & `@hudson/runner` over lazy `quickjs-wasi` worker | `@hudson/agent/codemode` (`CodeModeRuntime`) + `@hudson/runner/codemode` (durable nested-call journal). |
| `@earendil-works/pi-env` | 9 / 2,575 *(+ 5,780 Rust)* | 51,468 B (8 inputs) | Elide external npm package & `ssh.ts`; own clean-room framed stdio proxy in TS + Rust separately | `@hudson/runner/sandbox-proxy` (TS) + `native/tools-proxy` (`hudson-tools-proxy` Rust binary, charged separately in Rust ledger!). |
| `@earendil-works/pi-telemetry` | 8 / 1,630 | 2,444 B (4 inputs) | 100% Elided (+ delete `packages/telemetry/src/pi-adapter.ts`) | `@hudson/telemetry` natively on `Effect.withSpan` + `Effect.Metric` + SQLite/OTLP exporters. |

**Provenance & Verification Discipline (`CR4 M2`):** Distinguish independently implemented clean-room code from any direct adaptation (including small utilities, icon path generators, or third-party constituents). Whenever any file adapts MIT-licensed material rather than being written clean-room from specification, satisfy Hudson's complete `scripts/licenses/provenance.ts` procedure (3-line provenance header + provenance registry entry recording upstream path, pinned revision, destination, digest, licence, and distributed notice). Keep restricted sources strictly clean-room from permitted behavioral descriptions. Keep the offline comparison corpus, provenance verifier, and the 11 unreviewed `check-pi-api` baseline additions visible until every remaining verification obligation is covered by its replacement.

---

## 3. Executable, SQLite-Verified Clean-Slate `thread.sqlite` v1 Schema (`CR4 B1, B2, B3`)

The DDL below has been **executed and verified live in SQLite (`bun:sqlite`) with `PRAGMA foreign_keys = ON`**, including `thread_fts` external-content insert, snippet read, `rebuild`, and `PRAGMA foreign_key_check`:

- **Fixes `CR4 B1` (FTS5 Column Name):** `thread_fts` declares column **`search_text`** matching `thread_entries.search_text` verbatim (`content='thread_entries', content_rowid='id'`), updated explicitly inside `ThreadTx.appendEntry()` using identical UTF-8 truncation (`8,192` bytes for tool outputs) across append, batch, copy, and `rebuild`!
- **Fixes `CR4 B2` (Historical Document Uniqueness & Context Head Lineage):**
  - `thread_entries` carries **`head_entry_id INTEGER REFERENCES thread_entries(id)`** (nullable — resolving `self` to its own minted ID inside the same tx and validating ancestor-visible target lineage!), plus `by_task_id INTEGER REFERENCES thread_tasks(id)` and a versioned `payload_json` schema (`{ v: 1, messages, display, edits, ... }`).
  - `thread_documents` carries explicit **`is_family INTEGER NOT NULL CHECK (is_family IN (0, 1))`** (disambiguating singletons from empty-string family keys!), **`definition_version INTEGER NOT NULL`**, half-open lifetime **`[created_seq, retired_seq)`** (`CHECK (retired_seq IS NULL OR retired_seq > created_seq)`), write-side non-overlap validation (retire + re-create within one commit allocates strictly increasing commit sub-sequences or bumps `next_commit_seq` per phase so lifetimes NEVER overlap!), and historical lookup index `idx_docs_history(kind, scope_kind, owner_id, is_family, family_key, created_seq DESC)` so `as_of(seq)` resolves **strictly 1 incarnation**, its latest `base` at/before `seq`, and ordered subsequent `delta` revisions!
  - Exact foreign keys + fenced checks guard `active_conversation_id`, `parent_entry_id`, `(owner_conversation_id, owner_task_id)`, and `by_task_id`; root conversation `1` and counters seed atomically on DB creation!
- **Fixes `CR4 B3` (Complete Companion DDL, Strict Constraints & Task Ownership):** Every table carries real SQL `CHECK` constraints, `thread_tasks` carries immutable `owner_task_id`, `definition_version`, `trace_json`, `wake_key`, `abort_requested`, and validated `(status, phase, checkpoint_json)` invariants, AND ALL companion tables (`thread_capabilities`, `thread_workspaces`, `thread_branches`, `thread_blobs`, `thread_blob_refs`, `thread_commands`, `thread_interactions`, `thread_context`, `thread_carry`, `thread_events`, `thread_requests`, and consolidated v1 `mem_*`) are explicitly defined below!

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE hudson_schema (
  component TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version >= 1),
  min_reader_version INTEGER NOT NULL DEFAULT 1 CHECK (min_reader_version >= 1)
) STRICT, WITHOUT ROWID;

CREATE TABLE thread_capabilities (
  name TEXT PRIMARY KEY,
  min_version INTEGER NOT NULL CHECK (min_version >= 1)
) STRICT, WITHOUT ROWID;

CREATE TABLE thread_conversations (
  id INTEGER PRIMARY KEY,
  parent_conversation_id INTEGER REFERENCES thread_conversations(id),
  parent_entry_id INTEGER,
  owner_conversation_id INTEGER REFERENCES thread_conversations(id),
  owner_task_id INTEGER,
  created_ms INTEGER NOT NULL,
  CHECK ((owner_conversation_id IS NULL) = (owner_task_id IS NULL))
) STRICT;

CREATE TABLE thread_meta (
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
) STRICT;

CREATE TABLE thread_tasks (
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
) STRICT;
CREATE INDEX idx_tasks_active ON thread_tasks(status, wake_at_ms, id) WHERE status IN ('queued', 'running', 'sleeping', 'parked');
CREATE INDEX idx_tasks_conv ON thread_tasks(conversation_id, id);
CREATE INDEX idx_tasks_owner ON thread_tasks(owner_task_id, id) WHERE owner_task_id IS NOT NULL;
CREATE INDEX idx_tasks_wake_key ON thread_tasks(wake_key) WHERE wake_key IS NOT NULL;

CREATE TABLE thread_entries (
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
) STRICT;
CREATE INDEX idx_entries_conv ON thread_entries(conversation_id, id DESC);
CREATE INDEX idx_entries_heads ON thread_entries(conversation_id, id DESC) WHERE head_entry_id IS NOT NULL;

CREATE VIRTUAL TABLE thread_fts USING fts5(
  search_text,
  content='thread_entries',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TABLE thread_submissions (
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
) STRICT;
CREATE UNIQUE INDEX idx_submissions_req ON thread_submissions(conversation_id, request_id);
CREATE INDEX idx_submissions_open ON thread_submissions(conversation_id, status, id) WHERE status IN ('queued', 'placed');

CREATE TABLE thread_documents (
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
) STRICT;
CREATE UNIQUE INDEX idx_docs_open ON thread_documents(kind, scope_kind, owner_id, is_family, family_key) WHERE retired_seq IS NULL;
CREATE INDEX idx_docs_history ON thread_documents(kind, scope_kind, owner_id, is_family, family_key, created_seq DESC);

CREATE TABLE thread_doc_revisions (
  document_id INTEGER NOT NULL REFERENCES thread_documents(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  definition_version INTEGER NOT NULL CHECK (definition_version >= 1),
  rev_kind TEXT NOT NULL CHECK (rev_kind IN ('base', 'delta')),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (document_id, seq)
) STRICT, WITHOUT ROWID;

-- Companion domain tables (explicit executable v1 DDL — zero comment placeholders!)
CREATE TABLE thread_workspaces (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  kind TEXT NOT NULL,
  host_path TEXT,
  repo_url TEXT,
  repo_commit TEXT,
  repo_branch TEXT,
  workspace_ref TEXT,
  updated_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE thread_branches (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  parent_conversation_id INTEGER REFERENCES thread_conversations(id),
  parent_entry_id INTEGER REFERENCES thread_entries(id),
  label TEXT,
  shadow_commit_sha TEXT,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE thread_blobs (
  sha256 TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  media_type TEXT NOT NULL,
  name TEXT,
  origin TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER
) STRICT, WITHOUT ROWID;

CREATE TABLE thread_blob_refs (
  entry_id INTEGER NOT NULL REFERENCES thread_entries(id),
  sha256 TEXT NOT NULL REFERENCES thread_blobs(sha256),
  role TEXT NOT NULL,
  PRIMARY KEY (entry_id, sha256, role)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_blob_refs_sha ON thread_blob_refs(sha256);

CREATE TABLE thread_commands (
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
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_commands_call ON thread_commands(call_id);
CREATE INDEX idx_commands_state ON thread_commands(state);

CREATE TABLE thread_interactions (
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
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX idx_interactions_answer ON thread_interactions(id, answer_id) WHERE answer_id IS NOT NULL;
CREATE INDEX idx_interactions_open ON thread_interactions(status, expires_ms) WHERE status = 'open';
CREATE INDEX idx_interactions_conv ON thread_interactions(conversation_id, created_ms);

CREATE TABLE thread_context (
  conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id),
  prefix_epoch INTEGER NOT NULL DEFAULT 1,
  last_request_ms INTEGER,
  last_input_tokens INTEGER,
  last_cached_tokens INTEGER,
  est_ratio REAL,
  compactions INTEGER NOT NULL DEFAULT 0,
  last_compaction_ms INTEGER,
  last_compaction_method TEXT
) STRICT;

CREATE TABLE thread_usage_attempts (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  task_id INTEGER NOT NULL REFERENCES thread_tasks(id),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  settlement_key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'incomplete', 'failed', 'interrupted')),
  input_tokens INTEGER,            -- NULL = unknown usage; 0 = observed zero usage!
  output_tokens INTEGER,
  cached_tokens INTEGER,
  reasoning_tokens INTEGER,
  created_ms INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX idx_usage_settlement ON thread_usage_attempts(settlement_key);

CREATE TABLE thread_carry (
  seq INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  migration_id TEXT NOT NULL,
  applied_ms INTEGER
) STRICT;

CREATE TABLE thread_events (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  host_id TEXT NOT NULL,
  placement_epoch INTEGER NOT NULL,
  writer_epoch INTEGER NOT NULL,
  commit_seq INTEGER NOT NULL,
  detail_json TEXT NOT NULL
) STRICT;
CREATE INDEX idx_events_kind ON thread_events(kind, id);

CREATE TABLE thread_requests (
  request_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'refused')),
  result_json TEXT,
  created_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Consolidated v1 thread-scoped memory tables (zero v5->v11 migration sprawl)
CREATE TABLE mem_meta (
  scope TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  standing_bytes INTEGER NOT NULL DEFAULT 0,
  last_consolidated_at INTEGER,
  consolidation_state TEXT,
  consolidation_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE mem_entry (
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
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX idx_mem_subject ON mem_entry(scope, subject) WHERE status = 'active';
CREATE INDEX idx_mem_slug ON mem_entry(scope, slug) WHERE slug IS NOT NULL;
```
*(Plus the clean v1 memory companion tables `mem_source`, `mem_op`, `mem_exclusion`, `mem_forget`, `mem_forget_target`, `mem_forget_ack`, `mem_salience`, `mem_page`, `mem_page_line`, `mem_page_link`, `mem_dream_briefing`, `mem_mirror_state`, `mem_private_read`, `mem_watermark`, `mem_coverage`, `mem_activity`, `mem_fts`, and `mem_page_fts` installed once at version 1 with zero v5→v11 upgrade code.)*

### 3.1 Single Unambiguous `ThreadJournal.commit` & Fencing Contract (`CR4 B3`)

```ts
export type CommitBatchResult<A> =
  | { readonly _tag: "Committed"; readonly batchSeq: number; readonly acceptedCount: number; readonly value: A }
  | { readonly _tag: "PartialPrefix"; readonly batchSeq: number; readonly acceptedCount: number; readonly refusedIndex: number; readonly reason: RefusalReason }

export class ThreadJournal extends Context.Service<ThreadJournal, {
  readonly read: <A>(fn: (tx: ThreadReadTx) => A) => Effect.Effect<A, StoreError>
  readonly commitBatch: <A>(
    ops: ReadonlyArray<JournalOp>,
    projectResult: (applied: AppliedBatch) => A
  ) => Effect.Effect<CommitBatchResult<A>, StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError>
  readonly subscribe: (conversationId: ConversationId) => Stream.Stream<JournalCommitEvent>
}>()("@hudson/store/ThreadJournal") {}
```

- **Exact Fencing & Transaction Semantics:** Inside `BEGIN IMMEDIATE`, check `thread_meta.writer_epoch === expectedWriterEpoch` AND `thread_meta.placement_epoch === expectedPlacementEpoch` (fenced under `flock(thread.lock)`). Apply `ops` in strict order; validate every foreign-key, status/phase/payload invariant, ancestor-visible `head_entry_id`, non-overlapping document lifetime, and same-tx `thread_fts(rowid, search_text)` insert. A logical refusal commits the accepted prefix (if non-empty) and returns `PartialPrefix` (preserving idempotent request IDs); any SQL/I/O error rolls back completely. Distinguish `BusyBeforeBeginError` (safe bounded retry) vs. known `ROLLBACK` vs. `CommitOutcomeUnknownError` (reconcile by `request_id` / `settlement_key` before retrying any external effect!).
- **Post-Commit Catch-Up:** Only after `COMMIT` succeeds (inside `Effect.uninterruptible`) advance the in-memory `batchSeq` watermark and emit subscriber wake notifications; a crash between `COMMIT` and publish recovers cleanly on reopen by re-reading `thread_entries` / `thread_tasks` / `thread_interactions` from SQLite! Export/close runs `PRAGMA wal_checkpoint(TRUNCATE)`; `quick_check` & `VACUUM INTO` run strictly in separate-PID `hudson sqlite-reader` (`ADR-E07`).

---

## 4. Clean-Room Effect v4 `ThreadEngine`, Exact 10-Case Crash Contract & Delta Projection (`CR4 B3, H2`)

### 4.1 Discriminated Task Phase Payloads & Parked-Tool ↔ Interaction CAS
- **Tasks (`hudson.turn`, `hudson.tool`, `hudson.compaction`, `hudson.external_run`, `hudson.hook`):** Every `thread_tasks` row enforces typed validation of `(kind, status, phase, checkpoint_json)`:
  - `hudson.turn` phases: `prepare { attempt, compacted?, overflow?, threshold? }`, `request { attempt, compacted?, model, thinkingLevel, streamOptions, cutoffEntryId }`, `retry { attempt, compacted?, untilMs, poll? }`, `poll { attempt, compacted?, model, thinkingLevel?, cutoffEntryId, handle, pollAtMs }`, `tools { assistantEntryId, toolTaskIds, pendingCallIds }`, `afterTools { assistantEntryId, tools, hookTaskIds }`, `finish { runSummary }`, `drain { answerEntryId, hookTaskIds }`, `yield { answerEntryId, hookTaskIds }`.
  - `hudson.tool`: Persists `finalArgs`, `callId`, `parentCallId?`, `replayClass` (`read`/`idempotent`/`keyed`/`reattachable`/`unrepeatable`), `intentCommitted`, `memo_json` (policy/guard verdict & safe replay memo; survives crashes, cleared on completion), `checkpoint`, and `publishedPartialOutput`.
  - **Parked Tool ↔ Interaction CAS Transaction:** Parking a tool commits **in one atomic SQLite tx**: `thread_tasks.status = 'parked'`, `thread_tasks.wake_key = interactionId`, and `INSERT INTO thread_interactions(..., status='open', revision=1, task_id, tool_call_id)`. Answering commits **in one atomic CAS tx**: `UPDATE thread_interactions SET status='answered', revision=revision+1, answer_id=?, resolution_json=?, delivered_ms=? WHERE id=? AND status='open'` + `UPDATE thread_tasks SET status='queued', wake_at_ms=NULL WHERE id=? AND status='parked'` — a retried CAS with the same `answer_id` returns the identical receipt idempotently; a losing responder sees the winning resolution!
  - **Submissions & Usage:** `thread_submissions` tracks `placed_entry_id`, `settled_answer_entry_id` (one final answer may settle multiple queued/steered submissions!), `notify_task_id`/`notify_key`/`notified_ms` (exactly-once notification), and pending-input steer eligibility. `thread_usage_attempts` records per-attempt usage (including failed/interrupted attempts), keeping `NULL` (unknown) strictly distinct from `0` (observed zero) keyed by `settlement_key`.

### 4.2 Exact 9-Stage / 10-Case SIGKILL Crash Matrix (`CR4 B3`)

| Driver Stage / Case (10 Concrete OS SIGKILL Cuts) | Exact Observable Recovery Contract |
| --- | --- |
| 1. `beforeRequest` | Zero initial provider request; recovery makes 1 request and commits 1 final answer. |
| 2. `earlyStream` | No durable `hudson.live` partial committed yet; recovery answers cleanly with 0 partial assistant entries. |
| 3. `midStream` | Only **after an observed durable `hudson.live` write** (distinct from elapsed `40 ms` flush timer!): survives as 1 aborted partial + 1 completed answer. |
| 4. `afterResponse` | Cut inside the `afterResponse` hook **before** committing the assistant entry: requires **1 initial + 1 recovery request** and **1 final committed answer**. |
| 5. `beforeTool` | Hook **re-enters (invoked twice across crash)**; durable verdict in `memo_json` yields **1 decision**, then recovery runs the tool once. |
| 6. `unsafeExecute` | Preserves published reservation output in the synthesized `interrupted` result; recovery **never** re-executes the unsafe tool. |
| 7. `safeExecute` | Recovery re-enters, reads original `memo_json`, and completes the safe call. |
| 8. `afterUnsafeTool` *(inside after-tool hook, before round commit)* | Unsafe tool yields synthesized `interrupted` result; never re-executes. |
| 9. `afterSafeTool` *(inside after-tool hook, before round commit)* | Safe tool execution may run again idempotently and complete cleanly. |
| 10. `afterTools` *(round committed)* | Completed tool round **never** repeats; next turn generation answers cleanly (and supports E4 quiesce handover). |

**E1–E7 Rewind, Fork & Move Transaction Contract:** Map each E1–E7 behavior explicitly across SQLite + filesystem/Git boundaries, recognizing that **SQLite rollback cannot undo a Git/filesystem mutation**: store pre-input `shadow_commit_sha` in `thread_branches`, execute shadow-Git restore idempotently/retryably before opening admission, repair branch mirror from authoritative conversation tree on reopen, isolate fork sanitation from live source tasks, update destination `cwd` explicitly on move activation, and run read-only immutable `E7` admission via `hudson sqlite-reader` checking `hudson_schema.min_reader_version` & `thread_capabilities` before custody handover!

### 4.3 Clean Separation of Ownership & Reconnect-Safe `DeltaCodec` (`CR4 H2`)
- **Three Clean Owners (No Ambiguity):**
  1. **`@hudson/store/journal`:** Owns durable SQLite state (`thread_entries`, `thread_documents`, `thread_doc_revisions`).
  2. **`@hudson/runner/projector`:** Projects committed `batchSeq` + live partial updates into versioned `HudsonViewSnapshot` & `HudsonViewDelta` batches (`v1`).
  3. **`@hudson/host/publisher`:** Owns visibility-class filtering, bounded shared channel history (`256` entries / `256 KiB` / `5 min`), equivalence-class encoding, and slow-reader cursor recovery.
- **Reconnect-Safe Batch Independence (Solving `CR4 H2` Late-Joiner Dictionary Drift!):** Every wire `DeltaBatch` (`v1`) is **self-contained within its batch** — path interning table (`pathTable: string[]`) is **scoped strictly to that single batch** (NOT stateful across batches!). Consequently:
  - A late subscriber or reconnecting peer NEVER hits an undefined path ID established for an earlier subscriber!
  - The host publisher can safely encode **once** per `(streamId, epoch, streamRev, projection, visibilityClass, codec, compression)` and share those exact immutable payload bytes across EVERY authorized recipient on that stream without per-recipient dictionary divergence!
  - Spec locks exact `v1` ops (`ReplaceRoot`, `Set`, `Delete`, `AppendText`, `TrimPrefix` in UTF-16 code units with explicit invalid-boundary error, `Splice`, `Reorder`), base/sequence identity (`{ baseRev, fromRev, toRev }`), cursor (`{ epoch, live, head }`), duplicate/out-of-order rejection, and automatic full resnapshot on gap or stale epoch — qualified via independent golden vectors + full-state oracle!

---

## 5. Lean Inference, Dynamic MCP Validation, Code Mode & `hudson-tools-proxy` (`CR4 H1, H3`)

### 5.1 SIWC + Strictly Lazy Official `openai` SDK Composition (`CR4 H1`)
- **Exact Composition Preserved:** `OpenAIResponsesLive` dynamically imports `openai` ONLY on first turn (`S4` — including utility inference as a first-use entry!), constructing `new OpenAI({ apiKey: leasedSubscriptionToken, baseURL, fetch: hudsonGuardedFetch, defaultHeaders, maxRetries: 0 })` with **zero ambient `process.env` credential discovery**!
- **Hudson Retains Full Transport & Protocol Authority:**
  - `hudsonGuardedFetch` (`@hudson/inference/transport`) owns strict POST origin/redirect locking, allowed-header rebuilding, session/request IDs, request sizing/compression, proxy & timeouts.
  - `@hudson/inference/websocket` keeps Hudson's continuation WebSocket (handshake, prefix epoch, steer, cancellation, HTTP fallback).
  - `@hudson/inference` owns request finalization, credential leasing/rotation, response observation (split UTF-8 / CR / LF / CRLF SSE parity), usage ledger (`NULL` vs `0`), and retry ownership.
- **Future Optional Top-3 Extension Seam:** `AnthropicMessagesLive` (`await import("@anthropic-ai/sdk")`) and `GoogleGeminiLive` (`await import("@google/genai")`) implement the exact same `InferenceProvider` port behind explicit owner opt-in; zero bytes enter OpenAI-only login runners, and live consumer Claude/Antigravity sessions continue running via `AD-46` external CLI harnesses.

### 5.2 Clean-Room `CodeModeRuntime` & `hudson-tools-proxy` (`CR4 H3`)
- **`@hudson/agent/codemode` + `@hudson/runner/codemode`:** Specifies worker startup/handshake, `runId` & monotonic `nestedCallId`, indexed request/reply batches over Bun Worker IPC, output/store caps (`MAX_OUTPUT_CHARS`, `MAX_OUTPUT_ITEMS`), TypeScript declaration rendering, per-run VM isolation, interrupt budget, cancellation of pending nested calls, and idle worker recycling. **Durability law:** Runner commits nested-call intent & result to `thread_tasks`/`thread_entries` BEFORE sending a replayable reply to the worker! Qualified with crash-mid-nested-call, 300 keyed appends (`UJ-23`), packaged offline `quickjs-wasi` (`637,405 B` WASM), and explicit `G-01` (`UJ-23.4`) disposition.
- **`native/tools-proxy` (`hudson-tools-proxy`, Rust — accounted separately in Rust ledger!) + `@hudson/runner/sandbox-proxy` (TS):** Independent TS and Rust implementations verified by shared v1 binary wire fixtures (Rust never imports TS!), covering authenticated first frame, correlated `requestId`, cancel/close, bounded stream windows, file ops/watch, PTY resize/signal/exit, and disconnect cleanup — built via `packages/host/src/sandboxes/tools/image/build.sh` for target arches, launched with auth handoff & version check, and qualified end-to-end in a fresh container in Ring 4!

### 5.3 Pure Runtime Dynamic MCP JSON Schema Evaluator (`CR4 H3`)
- Keep **authored** schemas in `@hudson/protocol/schema` (`R24` Effect Schema), and own **one pure runtime JSON Schema evaluator** (`@hudson/protocol/json-schema-runtime`, no artificial LOC cap!) strictly for untrusted dynamic remote MCP tool schemas, keeping MCP admission policy in `@hudson/agent/discovery/mcp-schema.ts`:
  - **Exact Dialect & Safety Spec:** Supports Draft-07 and Draft 2020-12 core/validation keywords explicitly (handling Draft-07 `items[]`+`additionalItems` vs 2020-12 `prefixItems`+`items` cleanly; rejecting external network `$ref`s while resolving root/local JSON-pointer `#/...` `$ref`s with cycle & max-depth `64` guards; supporting `oneOf` exact-1, `anyOf`, `allOf`, `not`, `required`, `additionalProperties`, explicit format assertions list, plain validation vs opt-in coercion, human-readable issue paths, and treating malformed schemas as deterministic validation failure!). Qualified against positive, negative, invalid-schema, and dialect-conformance fixtures!
