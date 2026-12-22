# 06 — Tool Surface, OS Sandboxing, Process Lifecycle, Hardened Git/PRs & Simulators Spec

**Series:** River Pilot Design Specification for Hudson-Hawk  
**Companion Specs:** [05 — Prompts, KV Cache, Inference & Compaction](./05-prompts-kv-cache-inference-and-compaction-spec.md) · [07 — Durable Runtime, Networking, Upgrades & Verification](./07-durable-runtime-networking-upgrades-and-verification-spec.md) · [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)  
**Target Runtime:** Clean-Room Effect v4 (`effect@4.1.7`) + 100% Effect UI (`@effect/ui`, `@effect/ui-kit`, `@effect/ui-opentui`)

---

## 1. Overview & Architectural Synthesis

This specification defines the complete execution, isolation, source-control, artifact-sharing, and mobile-simulator control plane derived from a code-level analysis of River Pilot (`riverai-org/river-pilot`) and a direct audit of Hudson-Hawk's current implementation.

River Pilot and Hudson-Hawk made complementary architectural bets across these four subsystems:

- **Where River Pilot leads:** Relentless cross-provider and OS-boundary rigor — Draft 2020-12 null-stripped single-object JSON Schemas; cancel-safe atomic multi-file edits (`outlive` + session edit lock + `fence()`); zero-disk secret-safe piped execution (`piped.rs`); full Anthropic + OpenAI hosted web search with PUA citation stripping and `pause_turn` recovery; kernel-anchored OS isolation (Linux transient systemd sub-slices, `PR_SET_CHILD_SUBREAPER` keeper, Landlock ABI v6 + seccomp-BPF `prlimit64`, macOS `waitid(WNOWAIT)` + `p_uniqueid`/kqueue PGID teardown, Windows `CREATE_SUSPENDED` Job Objects + SDDL audits); dynamic `GIT_CONFIG_COUNT` Git helper neutralization and rollback-safe merged-worktree cleanup; 6-PR batched GraphQL polling with progressive quota throttling; 4-phase kernel-FD-confined artifact sharing; and an embedded zero-external-driver iOS Simulator + Android Emulator engine.
- **Where Hudson-Hawk leads:** Token-efficient deferred tool mounting (16 resident / 77 deferred tools capped at `<= 20` tools and `< 6,500` tokens), QuickJS-WASI Code Mode (`exec`) batching, semantic `unbash` AST shell inspection + `GuardJudge` + spend caps/cascading halts, streaming multi-encoding Aho-Corasick secret redaction with memory zeroization, direct multi-forge HTTP/GraphQL GitHub + GitLab integration with inbound signed webhooks, declarative Schema-validated `ui_render` specs, E2E encrypted `shared_reviews` with EXIF/XMP stripping, and out-of-process Electron `WebContentsView` partitions.

The design target in this specification preserves every Hudson-Hawk advantage while closing every audited P0/P1 production defect and adopting River Pilot's kernel-grade mechanics in pure Effect v4 (`Context.Service`, `Layer`, `Scope`, `Semaphore`, `Schema`, `FiberSet`).

```mermaid
flowchart TD
    Model["Model SSE Stream (OpenAI / Anthropic / Gemini)"] --> Norm["Wire Schema & Media Normalizer"]
    Norm --> Dispatch["Tool Dispatcher (Resident / Deferred / Code Mode)"]
    Dispatch --> Policy["Semantic AST Policy + 12-Class Path Guard + Bounded BFS Symlink Scan"]
    Policy --> Approval["Approval Gate (Server-Rebuilt Payloads / ConsentWatcher)"]
    Approval --> Fence["WorkspaceEditLock & fence() Barrier"]
    Fence --> FS["Confined File Engine (openat O_NOFOLLOW + F_GETPATH / proc-fd)"]
    Fence --> Proc["OS Isolation & Process Supervisor (systemd sub-slice / keeper / Landlock v6 / Seatbelt / Job Object)"]
    Fence --> Git["Unified Hardened Git & Worktree Engine (SAFE_INSPECT_ARGS + GIT_CONFIG_COUNT + 2-Step Checkout)"]
    Fence --> PR["Host PrPoller (6-PR Batched GraphQL + Quota Throttle + Webhook Ingress)"]
    Fence --> Share["Artifact Sharing (E2E Shared Reviews + 4-Phase Confined External Publisher)"]
    Fence --> Sim["Native SimulatorEngine (macOS CoreSimulator/XPC + Android gRPC/ADB/DEX)"]
    Proc --> Redact["Redact-Before-Disk Stream + Two-Tier Low-Disk Floor (30 GiB / 5 GiB)"]
```

---

## 2. Tool Surface, Cross-Provider Schema Hygiene, Search & Multimodal Media

### 2.1 Two-Tier Tool Surface (62 Built-In Tools + `ExtensionModule`)

River Pilot splits its agent tool plane across a low-level harness layer (`river-pilot/crates/harness/src/tools.rs`, 8 built-ins) and a high-level host layer (`river-pilot/crates/core/src/tools.rs`, 54 built-ins: 1 compile-time conditional `chatgpt` in `SIGN_IN_DEFINITIONS` + 53 in `DEFINITIONS`), plus dynamic `ExtensionModule` `ToolPlugin` instances (`river-pilot/crates/core/src/modules.rs`).

| Layer / Category | Count | Tools | Default `Class` / Gating |
| --- | ---: | --- | --- |
| **Harness Built-Ins** | 8 | `bash`, `search`, `read_file`, `edit_file`, `write_file`, `view_image`, `compact`, `skill_use` | `READ_ONLY_BUILTINS` = `search`, `read_file`, `view_image`, `compact`, `skill_use`; `EXTERNAL_TEAM_ALLOWED_TOOLS` = `read_thread`, `read_brief`, `read_file`, `view_image`, `edit_file`, `write_file` |
| **Account & Scheduling** | 4 | `chatgpt` (compile-time), `sleep_thread`, `wake_thread`, `persist` | `Ui`; `chatgpt(action="wait")` owns `timeout_seconds` (def `300s`, max `600s`) |
| **Human Attention & Q&A** | 5 | `board`, `notify_user`, `resolve_need`, `ask_question`, `answer_question` | `Read`; `notify_user` runs `markdown_images::capture` + `strip_markers` |
| **Thread State & Records** | 4 | `read_thread`, `set_thread_instructions`, `scratchpad` (16 KiB cap), `read_activity` | `Read`/`Record`; `set_thread_instructions(file=...)` upgrades to `SensitiveRead` outside workspace |
| **Plans, Briefs & Milestones** | 7 | `create_plan`, `update_plan`, `delegate`, `create_brief`, `update_brief`, `read_brief`, `record_milestone` | `Record`/`Read`/`Result`; titles capped at `40` chars (`validate_title`) |
| **Git, Worktrees & PRs** | 10 | `attach_pr`, `detach_pr`, `pr_status`, `watch_pr` (def `30m`, max `360m`), `pr_check_log`, `merge_pr`, `commit`, `switch_workspace`, `create_worktree`, `worktrees` | `Read`/`Result`/`Ui`/`External`; `switch_workspace` dynamically upgrades to `RestrictedEdit` or `External` |
| **Multi-Agent Warps & Watch** | 3 | `warp` (`list`/`create`/`dissolve`/`assign`/`spawn`/`finish`/`acknowledge`/`act`/`report`/`send`/`wait`), `state` (`delegate == true` only), `watch` | `Record`/`Read`; `warp(op="spawn", host=...)` upgrades to `RemoteSpawn` |
| **Memory & Dream Agent** | 13 | Ordinary (3): `recall`, `remember`, `forget`; Memory-agent-only (10): `memory_tree`, `memory_read`, `file_memory`, `propose_memory`, `accept_memory`, `revise_memory`, `memory_usage`, `memory_transcript`, `dream_findings`, `dream_report` | `Read`/`Record`; `accept_memory`/`revise_memory` gated on `autonomous == true` |
| **Daily, Simulator, Search, Sharing & UI** | 8 | `simulator`, `daily`, `style_warp`, `style_thread`, `web_search`, `share_artifact`, `team_share`, `ui` | Feature/SDK-gated; `share_artifact(op="publish")` is always `Class::Share`; `team_share` widening invokes `HUMAN_ONLY_APPROVAL_PREFIX` |
| **Extension Modules** | Dynamic | `modules::tool_specs()` and `SessionProfile::extra_tools` | `ToolPlugin::allow_workflow()` defaults `false` so agent-only plugins are never implicitly callable over local `Request::Workflow` sockets |

**End-to-End Execution Pipeline Invariants:**
1. **Truncated Call Fast-Fail:** Before JSON decoding, check `cut_off.contains(&call.call_id)` (model hit `max_output_tokens` mid-arguments). Return an actionable per-call tool error instructing the model to split the call rather than failing the entire turn or passing broken JSON to the decoder; guard loops with `MAX_STALLED_TRUNCATIONS`.
2. **Strict Decoding & Dual-Shape `edit_file`:** All harness built-in argument structs enforce `#[serde(deny_unknown_fields)]` (and Hudson-Hawk must enforce closed schemas across *all* host tools uniformly, fixing River Pilot's inconsistency on older core tools like `warp` and `share_artifact`). `edit_file` advertises `{"edits": [...]}` while accepting legacy single-edit objects or both together, running the top-level edit first.
3. **Triple TOCTOU Availability Gate:** Check `tool_unavailable_async(&name)` (a) pre-approval, (b) post-approval, and (c) inside `execute_checked` *after* acquiring the edit fence/lock.
4. **Panic Isolation & Secondary Bounding:** Wrap tool execution in unwind/defect isolation (`Effect.catchDefect`), then uniformly bound every tool's output to `DEFAULT_MAX_OUTPUT` (`20,000` chars in River Pilot; token-calibrated round budgets in Hudson-Hawk), spilling overflow to disk captures only when disk free space is above the low-disk floor.

### 2.2 Cross-Provider JSON Schema Hygiene

To eliminate schema rejections and token waste across OpenAI Responses, Anthropic Messages, and Gemini Interactions:

1. **Draft 2020-12 Inline Generation:** Generate schemas with `inline_subschemas = true` (zero `$ref`, `$defs`, or `definitions` on the wire) and strip top-level `"$schema"`, `"title"`, and `"description"` so root docstrings never duplicate the tool description. OpenAI Responses sets `"strict": false` so optional fields omit cleanly without forced null-union bloat.
2. **Surgical `drop_null` Pass (`river-pilot/crates/harness/src/tools.rs`):** Recursively walk 9 single-subschema keywords (`items`, `additionalProperties`, `unevaluatedProperties`, `contains`, `propertyNames`, `not`, `if`, `then`, `else`) and 6 map/array subschema keywords (`anyOf`, `oneOf`, `allOf`, `prefixItems`, `properties`, `patternProperties`). For any property **not** in `required` whose `default` is absent or `null`:
   - Strip `"null"` from `type` arrays (collapsing single-element arrays to a scalar string),
   - Strip `null` from `enum` arrays,
   - Delete `"default": null`,
   - Unwrap `anyOf: [T, {"type": "null"}]` into `T` while copying outer `ANNOTATIONS` (`description`, `title`, `default`, `examples`, `deprecated`, `format`) when no conflicting constraints exist.
   - **Invariant:** Retain nullability on properties carrying a **non-null** default (where omitting vs passing `null` have distinct semantics).
3. **Tagged-Enum `oneOf` Flattening (`river-pilot/crates/core/src/tools.rs::schema<T>`):** Anthropic Messages rejects top-level `oneOf` in `input_schema` and requires `"type": "object"`. When a root schema contains `"oneOf"`, extract every variant's `"const"` discriminator (`op` or `action`), collect literals into `"enum"`, merge all variant properties into one flat `"properties"` map with the discriminator first, set `"required": [tag]`, and assert in tests that any field name shared across variants carries identical `"description"` text.
4. **Free-Form Map Translation (Hudson-Hawk Requirement):** Never emit `patternProperties: { "^.*$": {} }` to Gemini or Anthropic. Keep Hudson's internal closed-object runtime validator strict, and translate free-form maps at the wire normalizer boundary (`additionalProperties: true` for non-strict OpenAI/Anthropic; omitted `patternProperties` for Gemini).

### 2.3 Cancel-Safe Atomic Multi-File Edits, Streaming `read_file`, Bounded `search` & Zero-Disk `piped.rs`

#### Cancel-Safe Atomic Multi-File Edits (`edit_file` / `write_file`)
- **Serialization & Outlive:** Acquire a per-thread/workspace `edits` mutex shared across sequential sessions (`LocalExecutor::sharing_edits`). Once staging succeeds, run `commit` inside a detached task (`outlive`) — or in Effect v4, `Effect.uninterruptibleMask` — so mid-call cancellation never tears a multi-file commit; the lock and `settled(call_id)` stay held until commit or rollback finishes.
- **Cross-Tool Fence (`executor.fence().await`):** Every `read_file`, `search`, `bash`, and `Host` call awaits the edit fence before starting so no concurrent tool observes half-applied edits.
- **Alias Deduplication & Reverse Rollback:** When editing multiple paths, key staged buffers by kernel file identity (`dev:ino` on Unix; `dwVolumeSerialNumber:nFileIndex` via `GetFileInformationByHandle` on Windows) so hard-linked or symlink-aliased targets mutate one shared buffer. On write failure at index `i`, restore `staged[..=i]` in **reverse order** (freeing disk space from later files first on `ENOSPC`) and explicitly report any path whose restore failed.
- **Per-File Crash Durability Upgrade:** River Pilot's `LocalFiles::write` truncates in place; Hudson-Hawk must combine River Pilot's reverse rollback with temp-file + `fsync` + atomic `rename` (skipping hard-linked files `nlink > 1` on confined workspaces) so power loss or `SIGKILL` cannot corrupt individual files.

#### Streaming Bounded `read_file` & `byte_offset` Cursors
- **Budget Headroom:** Hardcode `read_file`'s internal cap to `DEFAULT_MAX_OUTPUT - 512` (`19,488` chars) so continuation notes fit inside the coordinator's `20,000`-char ceiling without triggering a redundant disk capture of a workspace file already on disk.
- **Bounded Streaming:** Never call unbounded `read_line()` or load a 32 MiB file whole into heap. Stream via `BufReader` reading at most `text_limit * 4 + 2` bytes per line; if truncated mid-line, slice at `valid_up_to()` UTF-8 boundary, advance `position` by displayed byte length, and emit explicit continuation cursors (`offset {n}` or 0-based `byte_offset {position}`).
- **Capture Readback Isolation:** Read-only threads may read `.txt` captures in `executor.captures` (never raw `.out`/`.err`), verified via canonical parent + `symlink_metadata().is_file()`. Confined external-team sessions may read only captures recorded in their own `session_captures` set.

#### Bounded Ripgrep `search`
- Invoke `rg --no-config --no-require-git --json --color never --sort path --hidden --glob !.git --context <N> [--fixed-strings] [--ignore-case] [--glob=...] --regexp=<query> -- <paths|.>`.
- Enforce `timeout_secs` (default `10`, clamp `1..=60`), `max_results` (default `100`, clamp `1..=1000`), `max_output_chars` (default `20,000`, clamp `1024..=200,000`), `context` (default `2`, max `10`), `1.6 MB` (`MAX_OUTPUT * 8`) per-JSON-line cap, `16,000`-byte stderr cap, 1-based UTF-16 columns, non-UTF-8 fail-loudly, and immediate `child.start_kill()` upon hitting any bound. Do **not** pre-validate Rust `rg` regexes with JavaScript `new RegExp`.

#### Zero-Disk Secret-Safe Piped Execution (`river-pilot/crates/harness/src/piped.rs`)
Used for secret-bearing host/CLI execution (`HostRun`), never writing capture files, transcripts, or raw stdout/stderr logs:
- `Stdio::piped()` for `stdin`, `stdout`, and `stderr`; `RUN_INPUT_MAX = 1 MiB`, `RUN_OUTPUT_MAX = 1 MiB`, `64 KiB` streaming chunks.
- Exceeding `max_output` immediately triggers process-group `SIGKILL` (`GroupSignal::send(SIGKILL)`) and returns `"the command wrote more than 1 MiB to {name}; write it to a file instead"`.
- Post-exit pipe drain ceiling `DRAIN = 2s` prevents detached grandchildren holding pipe FDs from hanging the caller.
- Runs under `tool_parent` + `GroupChild::adopt(..., Leftovers::Kill)`; linked-host execution is deny-by-default (`host-access.toml`), logging only redacted command + exit status + byte count + duration.

### 2.4 Provider-Hosted Web Search & Serper Fallback

River Pilot configures search via two sidecar files (`web-search-mode.toml` for `mode: hosted|serper|none`, `serperFallback`, and `[hosted]` settings; `web-search.toml` for Serper quotas and base URL) so older builds with `deny_unknown_fields` ignore newer files. A session can offer both `HostedSearch` and the Serper `web_search` function tool; wire clients strip `"web_search"` (`without_replaced`) only when the active dialect actually attaches native hosted search.

| Provider / Backend | Wire Shape & Controls | Replay, Hygiene & Failure Guards |
| --- | --- | --- |
| **Anthropic Messages** | `{"type": "<version>", "name": "web_search", "max_uses": n, "allowed_domains"\|"blocked_domains": [...]}` (flat domain keys; `max_uses >= 1`, default `5`; max `100` bare domains) | Version selection: explicit `web_search_20260318` (Dynamic) vs `web_search_20250305` (Direct) -> ZDR prefix match `anthropic_direct_models` (`["claude-opus-5-5"]`) forces Direct -> Vertex (`aiplatform.googleapis.com`) / Foundry (`azure.com`) forces Direct -> `claude-<family>-<major>[-<minor>] >= (4, 6)` selects Dynamic. Stamp `(model, baseUrl)` on every `anthropic_block`; mismatched origins downgrade to assistant text after recursively stripping all `"encrypted_*"` keys. On `stop_reason == "pause_turn"`, persist `anthropic_pause`, resume without synthetic `NO_INPUT_TURN` user message, and enforce `MAX_PAUSED_CONTINUATIONS`. Billing: `usage.server_tool_use.web_search_requests`. |
| **OpenAI Responses** | `{"type": "web_search", "search_context_size": "low"\|"medium"\|"high", "filters": {"allowed_domains"\|"blocked_domains": [...]}}` + `"web_search_call.action.sources"` in `include` | Replay `web_search_call` only to OpenAI when `web_search` is active. Strip unresolved Private Use Area citation markers `U+E200 <kind> U+E202 <ref<=512B> U+E201` via streaming-safe `without_markers(text, streaming)` (holding incomplete trailing markers during streaming so raw PUA never flickers; preserving unrelated PUA glyphs). Append deduplicated `http(s)` `Sources:` links from `annotations` + turn `opened_pages`. Billing: `response.tool_usage.web_search.num_requests`. |
| **Serper Fallback (`web_search`)** | `POST <baseUrl>/{search\|news\|scholar}` with sensitive `X-API-KEY` header from mode-`0600` `<data_root>/web-search-key` (never synced to linked hosts) | Quotas (`dailyLimit = 10,000`, `threadDailyLimit = 50`, reset at local midnight) enforced *before* HTTP POST. SSRF guard: `https://` or loopback-only `http://`, no URL creds, `Policy::none()` redirects, `retry::never()`, `15s` timeout, `4 MiB` `read_capped`. Recursively redact API key across all JSON keys/values *before* field clipping (`title` 300, `url` 2048, `snippet` 600, `answerBox` 1000). Always inject untrusted-content notice. |

### 2.5 Multimodal Media: Image Fitting, Native Video & Media Snapshotting

1. **Image Ingestion & Provider Wire Fitting:**
   - `view_image` reads `<= 20 MiB` (+1 byte sentinel), sniffs magic bytes (`image/png`, `image/jpeg`, `image/gif`, `image/webp`; **explicitly rejects SVG** for model vision), and appends a synthetic `InputImage` user part.
   - **Anthropic Messages Fitting (`river-pilot/crates/harness/src/messages.rs`):** Triggered when `width > 2,000 || height > 2,000 || bytes > 5,000,000`. Applies EXIF orientation, inspects pixel alpha (`!has_alpha() || all alpha == 255` -> JPEG Q85, else PNG), scales to `2000×2000` (`FilterType::Triangle`), and iteratively halves dimensions until `<= 5 MB`. Decode errors substitute a text note rather than poisoning the thread.
   - **OpenAI 32px-Patch Fitting (`river-pilot/crates/harness/src/images.rs`):** Enforces `width.div_ceil(32) * height.div_ceil(32) <= 30_000` on `spawn_blocking` across Responses (`input_image`) and Chat Completions (`image_url`).
   - **Image Timeout Fallback:** Tracks `LeftOut { through, fingerprint }` so image-induced timeouts drop older `InputImage` blocks (`without_images`) while keeping newer attachments intact.
2. **Strict Video Sniffing & Native Gemini Inline Video (`river-pilot/crates/harness/src/video.rs`):**
   - `MAX_VIDEO_BYTES = 20 MiB`. Sniffs ISO-BMFF `ftyp` (`qt  ` -> `video/quicktime`; 29 MP4 major/compatible brands -> `video/mp4`; **explicitly excludes 8 still-image brands** `heic`, `heix`, `hevc`, `hevx`, `mif1`, `msf1`, `avif`, `avis`) and Matroska/EBML (`0x1A45DFA3` + DocType element `0x4282` starting with `webm` -> `video/webm`, excluding `.mkv`).
   - User video attachments carry a verified `attached_video` path/blob field on `Content::InputText` (never parsed from untrusted prompt text) for native Gemini inline video (`{"type": "video", "mime_type", "data"}`).
3. **Markdown & Shell Media Snapshotting (`river-pilot/crates/core/src/markdown_images.rs`, `river-pilot/crates/core/src/made_images.rs`):**
   - **Shell capture (`made_images.rs`):** Captures only newly written videos (`.mp4`, `.mov`, `.webm`, `MAX_KEPT = 4`, `MAX_BYTES = 16 MiB`, `modified + 2s >= call_started`) when a shell command exits with `exit_code.is_some()`.
   - **Markdown capture (`markdown_images.rs`):** Walks CommonMark AST via `pulldown_cmark` (skipping code blocks, cap `32` per call, expanding `$TMPDIR`, restoring single-backslash Windows paths), denies `.git` and protected dirs, stores content-addressed `md-<sha256[..16]>.<ext>` (`<= 20 MiB`) in `<root>/captures/<thread_id>/` + SQLite `image_captures`. For `update_brief(edits=...)`, captures only refs overlapping written edit byte spans. Serves via anchored `O_NOFOLLOW` opens and re-checks `current_flag_enable_seq()` *after* disk I/O to close concurrent privacy-flag TOCTOU races.
   - **SVG Preview-vs-Open Split & `RLIMIT_NOFILE`:** `image_type` sniffs `<svg>` within `16 KiB` for sandboxed inline previews, while external `open_image` refuses `.svg` so browsers never run embedded SVG scripts. At daemon startup, raise soft `RLIMIT_NOFILE` to `min(16_384, hard, kern.maxfilesperproc)`.

---

## 3. OS Sandboxing, Process Lifecycle, Path Policy & Credential Hygiene

River Pilot treats subprocess isolation, orphan prevention, path authorization, and secret hygiene as a coordinated defense-in-depth stack across Linux, macOS, and Windows.

```mermaid
flowchart LR
    Daemon["Daemon / Runner"] --> |"Linux: systemd-run --user --scope"| SubSlice["Transient Sub-Slice (tools-key-id.slice)"]
    SubSlice --> |"WATCH setsid + oom_score_adj +100"| TP["tool_parent (setsid, argv via env, subreaper)"]
    TP --> |"Gate-Pipe PID Handshake"| Keeper["keeper (PR_SET_CHILD_SUBREAPER=1, own pgrp, SignalFd, optional DUMPABLE=0)"]
    Keeper --> |"Pre-Exec External: NO_NEW_PRIVS + Landlock v6 + seccomp prlimit64"| Shell["Child Shell / Tool"]
    Daemon --> |"macOS: waitid(WNOWAIT) + Seatbelt"| MacProc["p_uniqueid + proc_listpgrppids + kqueue NOTE_EXIT"]
    Daemon --> |"Windows: CREATE_SUSPENDED"| WinJob["Job Object (KILL_ON_JOB_CLOSE, no BREAKAWAY_OK) + SDDL Audit"]
```

### 3.1 Linux Per-Command Transient Sub-Slices (`river-pilot/crates/harness/src/isolation.rs`)

- **Capability-Gated Manager (`Manager(())` & `ToolIsolation`):** Production code can only obtain a `Manager` via `ToolIsolation::for_the_daemon()` (failing closed under test env vars unless `systemctl`/`systemd-run` canonicalize inside `TEST_HOME` with `DBUS_SESSION_BUS_ADDRESS` unset); `ToolIsolation::none()` is strictly `#[cfg(any(test, feature = "testing"))]`.
- **Two-Level Slice Hierarchy Defeating the ~20 ms OOM Race:**
  - Parent slice `river-pilot-tools.slice` enforces `MemoryHigh=80%` and `MemoryMax=90%` across all concurrent tool commands.
  - Each command runs in `river-pilot-tool-<uuid>.scope` (`TimeoutStopSec=3s`, `BindsTo=<owner>`, `After=<owner>`, `--expand-environment=no` when supported) nested inside a **dedicated transient sub-slice** `river-pilot-tools-<key><id>.slice`.
  - **Why sub-slices are required:** Systemd destroys a scope's cgroup immediately when its last process exits, whereas kernel OOM notifications can lag up to ~20 ms — causing systemd to mark an OOM-killed scope `Result=success`. Nesting the scope in a per-command sub-slice keeps the sub-slice's `memory.events` (`oom_kill`) intact until `oom_killed()` inspects it and runs `systemctl --user stop --no-block`.
- **`WATCH` POSIX Wrapper:** Detaches a `setsid` watcher (synchronized via fd 3 pipe before `exec`), avoids `$$`/`${` (reads PID via `/proc/self/stat`), polls daemon liveness (`kill -0 $owner`) and `cgroup.procs` every `0.5s`, atomically writes `$XDG_RUNTIME_DIR/<unit>.oom` on `oom_kill > 0`, and raises the command's `/proc/self/oom_score_adj` by `+100` (capped at `1000`) so the OOM killer targets the command before the watcher or daemon.
- **4-Source OOM Attribution & Startup Sweep:** `oom_killed()` checks `Result == "oom-kill"`, scope `memory.events`, sub-slice `memory.events`, and `.oom` sidecar (polling up to `5s` at `50ms` intervals). `ScopeGuard` releases leaked scopes on future drop. A runtime drop-in `50-river-pilot-tool-scopes.conf` (`ExecStartPre`) stops leftover `river-pilot-tool-*` scopes on daemon startup, logging a warning rather than wedging restarts if an elevated `sudo` survivor returns `EPERM`.

### 3.2 `tool_parent`, Linux Subreaper `keeper.rs`, External Confinement & `posix_spawn`

- **Orphan-Reparenting Defense (`river-pilot/crates/harness/src/tool_parent.rs`, `river-pilot/crates/harness/src/tool_parent/keeper.rs`):**
  - Without a subreaper, orphaned tool descendants reparent to `systemd --user`, letting `kill $(ps -o ppid= -p $pid)` destroy the user's entire systemd session.
  - Hierarchy: `daemon` -> `tool_parent` (`setsid`, `PR_SET_CHILD_SUBREAPER=1`, `pgrp=tool_parent`, passes argv via `RIVER_PILOT_TOOL_PARENT_ARG0..N` so `pgrep -f` never matches the supervisor, forwards 6 signals while suppressing double-signaling when sender is kernel/daemon/`systemd`/`launchd`) -> `keeper` (`PR_SET_CHILD_SUBREAPER=1`, own `pgrp` via `setpgid(0,0)`, `SignalFd`, `PR_SET_DUMPABLE=0` when `RIVER_PILOT_EXTERNAL_TURN` is set, releases stdio/`cwd` immediately) -> `shell` (`pgrp=tool_parent`).
  - **Gate-Pipe Handshake:** `keeper` forks `shell`, `shell` blocks on 1-byte `gate` pipe, `keeper` sets `setpgid(shell, group)`, sends `shell`'s PID to `tool_parent`, then writes `1u8` to `gate`. Even if `shell` immediately `SIGKILL`s `keeper`, `tool_parent` already knows `shell`'s PID and is itself a subreaper. `keeper` uses `waitid(WEXITED | WNOHANG | WNOWAIT)` to relay exit status before reaping, and emits `PIPE_BUF`-atomic signal audit lines over a shared non-blocking pipe.
- **Linux External-Team Pre-Exec Confinement (`river-pilot/crates/harness/src/external_isolation.rs`):**
  1. `prctl(PR_SET_NO_NEW_PRIVS, 1)`.
  2. Landlock ABI v6+ (kernel `>= 6.12`): `scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1<<0) | LANDLOCK_SCOPE_SIGNAL (1<<1)`, blocking signals to `keeper`/daemon and abstract Unix socket dials.
  3. **Hand-Assembled Seccomp-BPF `prlimit64` Filter:** Because same-UID Linux processes can bypass Landlock signal scoping by lowering `keeper`'s `RLIMIT_CPU` via cross-process `prlimit64`, installs a 12-instruction (aarch64) or 16-instruction (x86_64/x32/i386) BPF program returning `SECCOMP_RET_EPERM` whenever `SYS_prlimit64` has `pid != 0 && new_limit != NULL`, while allowing self-limits (`pid == 0`) and queries (`new_limit == NULL`).
  4. **`hidepid` Fail-Closed Check:** Parses `/proc/self/mountinfo` and refuses external runs if `hidepid` is non-zero (since `hidepid=4` hides the `PR_SET_DUMPABLE=0` keeper from `/proc` dead-session checks).
- **Defeating the 100× `posix_spawn` Fork Cliff on Linux:** On a 1 GiB process, `fork`+`execvp` takes ~52–75 ms vs ~0.5 ms for `posix_spawn`. Three coordinated mechanisms preserve `posix_spawn`:
  1. `program::find` (`river-pilot/crates/process/src/program.rs`) pre-resolves bare commands along child `PATH`, validates ELF/Mach-O/`#!` headers (`256 B` Linux / `512 B` macOS) and interpreter executability, and passes absolute paths to `Command`.
  2. `own_group` probes `/dev/tty` (`O_NOCTTY | O_NONBLOCK`); without a controlling terminal it uses `command.process_group(0)` instead of `pre_exec(setsid)`.
  3. Shared-workspace Landlock ABI >= 2 no-exec confinement (`LANDLOCK_ACCESS_FS_EXECUTE | REFER` on the complement of shared workspaces, O(1) fd usage) runs via self-re-exec trampoline `--river-pilot-no-exec-sandbox` (`NO_EXEC_FLAG`) rather than `pre_exec`.

### 3.3 macOS, Windows, Stop-Signal Auth & Control-Socket Peer Gates

- **Zombie-Held PGID Teardown & macOS XNU Workarounds (`river-pilot/crates/process/src/unix.rs`, `river-pilot/crates/process/src/members.rs`):**
  - `Leftovers::Kill` observes leader exit via `waitid(P_PID, WEXITED | WNOWAIT)` while the zombie pins its PGID, kills the process group until empty, and only *then* reaps the leader under per-group `Turn` locks outside the global `LIVE` mutex (zero PGID-reuse races, zero cross-group blocking).
  - On macOS, `waitid(WEXITED)` spuriously reports `CLD_STOPPED`; non-exit returns delegate to kqueue `EVFILT_PROC | NOTE_EXIT`. Because XNU `killpg` can race concurrent `fork` and returns `EPERM` when only zombies remain, `kill_group_until_empty` loops: enumerates `proc_listpgrppids`, brackets `PROC_PIDT_SHORTBSDINFO` with boot-unique `PROC_PIDUNIQIDENTIFIERINFO` (`p_uniqueid`, flavor 17), ignores `SZOMB`/`PROC_FLAG_INEXIT`, arms kqueue `EV_ONESHOT` `NOTE_EXIT` watchers on alive PIDs, sends `killpg(SIGKILL)` ignoring `ESRCH`/`EPERM`, and exits only when a fresh scan shows zero alive or newly appeared PIDs.
  - **macOS 27 Descendant Extermination (`mark_tool`):** Because macOS restricts `KERN_PROCARGS2` environment visibility, `pre_exec` opens `<captures>/river-pilot-tools-<thread_id>` without `O_CLOEXEC`; `kill_thread_processes` scans open vnode FDs via `proc_pidfdinfo(PROC_PIDFDVNODEPATHINFO)` to `SIGKILL` descendants that called `setsid()`.
  - **macOS Seatbelt Profiles:** Emit irrevocable `(version 1) (allow default)` deny rules for **both raw and canonicalized** paths (handling `/tmp` -> `/private/tmp` and `/var/folders` -> `/private/var/folders`) covering control-socket `network-outbound` and shared-workspace `process-exec*`.
- **Windows Job Objects & SDDL DACL Audits (`river-pilot/crates/process/src/windows.rs`, `river-pilot/crates/harness/src/stop_signal_windows.rs`, `river-pilot/crates/harness/src/tmpdir.rs`):**
  - Spawn `Keep`/`Kill` children with `CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`, attach to a Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, omitting `BREAKAWAY_OK`), fail closed if `AssignProcessToJobObject` fails, and resume threads via `CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD)`. Teardown calls `TerminateJobObject` + `QueryInformationJobObject(JobObjectBasicProcessIdList)` drain (`5s`, `2s` on drop).
  - Pre-created Named Events (`ERROR_ALREADY_EXISTS`) and `TMPDIR` roots are audited via `GetSecurityInfo` + `GetAce` verifying owner SID and every ACE allows only current user + `LOCAL_SYSTEM` (`S-1-5-18`), rejecting null DACLs and reparse points (`FILE_FLAG_OPEN_REPARSE_POINT`, non-`FILE_SHARE_DELETE`).
- **Stop-Signal Origin Auth & Control-Socket Peer Gate:**
  - `stop_signal.rs` installs `SA_SIGINFO` handlers for `SIGTERM`/`SIGINT`, sends `[signal, encoded_sender]` over a non-blocking pipe (round-robin `OVERFLOW` slots prevent flooding starvation), detects XNU's single-sender-slot overwrite (`si_code` in `CLD_EXITED | CLD_KILLED | CLD_DUMPED` -> `Origin::Unidentified`, refusing shutdown), and classifies sender origin via cgroup `river-pilot-tool-*.scope`, `tool_parent::is_tool_session`, `/proc/<pid>/environ`, and a 4096-hop ancestry walk.
  - `check_control_peer` runs on every local control socket connection outside the registry lock, checking peer UID (`getpeereid`/`SO_PEERCRED`), PID start time, Linux cgroup/environ, session/pgrp, or Windows `IsProcessInJob`, failing closed whenever any external session is active or ancestry exceeds 128 hops.

### 3.4 12-Class Path Policy, Bounded BFS Symlinks, Redaction & Low-Disk Floor

| `Class` | `Auto/Auto` | `Ask/Auto` | `Auto/Ask` | `Ask/Ask` | Assignment Rules |
| --- | --- | --- | --- | --- | --- |
| `Read`, `Scratch`, `Record`, `Result`, `Ui` | Auto | Auto | Auto | Auto | `Scratch` requires verified per-thread private `TMPDIR` (`/tmp/river-pilot-<8hex>/<tid[..13]>`, ~42B preserving macOS 104B `sun_path`) |
| `Edit` | Auto | Ask | Auto | Ask | Ordinary in-workspace `edit_file`/`write_file` |
| `Shell`, `RemoteSpawn` | Auto | Auto | Ask | Ask | `bash`; `warp(op="spawn", host=...)` |
| `External`, `SensitiveRead` | Auto | Ask | Ask | Ask | Out-of-workspace reads/writes, protected dir overlaps (`~/.ssh`, `~/.aws`, `~/.gnupg`, app state), `merge_pr`, `commit`, `create_worktree` |
| `RestrictedEdit`, `Share` | **Ask** | **Ask** | **Ask** | **Ask** | Always prompts (never bypassed by grants): `.git/`, worktree metadata, credential/app state writes, unresolvable/incomplete-scan writes, `share_artifact(op="publish")` |

- **Bounded BFS Symlink Discovery (`river-pilot/crates/harness/src/policy.rs`):** `ProtectedDirs::from_env_for_write()` runs a bounded BFS (`MAX_SYMLINK_EXPANSIONS = 40`, depth `16`, `16,384` dirs, `262,144` entries, skipping 24 bulk app dirs and 4 bulk Git dirs `objects`/`logs`/`lfs`/`rr-cache`). Any limit hit or non-`NotFound` error sets `scan_incomplete = true`, failing closed to `RestrictedEdit` on out-of-workspace writes and blocking confined external sessions. `resolve_write_path` distinguishes caller-supplied `..` (`WalkStep::from_caller`) from symlink-target `..`. External-team `confined_git_write_denied` blocks `.git`, `.gitmodules`, `.lfsconfig`, bare-repo `HEAD` planting, nested repos, resolved `gitdir:`/`commondir` targets, and NTFS ADS (`:`), trailing `.`/` `, reserved devices (`CON`..`LPT9`), and `git~<n>` 8.3 names.
- **13-Pattern JSON Redaction & Config-Driven Git/SSH/GH Withholding:**
  - `river-pilot/crates/core/src/redact.rs` runs a `RegexSet` of 13 patterns (PEM private keys including truncated blocks, JWT, GitHub/AWS/Slack/Notion/Google/Stripe/API keys, Bearer/Authorization headers, URL credentials, assigned secrets) plus 7 sensitive JSON key-name fallbacks.
  - `river-pilot/crates/core/src/credentials.rs` proactively inspects `git config -z --get-regexp`, expanded `git remote -v` (catching `insteadOf` credential assembly), `.git/remotes/`, env trace vars (`GIT_TRACE*`, `GIT_CURL_VERBOSE`, `GH_DEBUG`, `GCM_TRACE`), and lazy two-pass SSH checks (`ssh -v -G` catching `Match exec` + `ssh -G` catching `LogLevel=DEBUG*`, `ProxyCommand`, `LocalCommand`, and up to 8 `ProxyJump` hops). Whenever config/env could print a secret, stderr is withheld with generic non-leaking reasons; otherwise `Before::scrub` scrubs raw + JSON-escaped env secrets (`SECRET_NAME_PARTS` / `SECRET_NAME_ENDS`, len `>= 8`), backed by fallible-allocation `try_scrub_into` (safe inside OOM panic hooks).
- **Two-Tier Low-Disk Protection (`river-pilot/crates/harness/src/disk.rs`, `river-pilot/crates/core/src/low_disk.rs`):**
  - **Low (`min(30 GiB, total / 10)`):** Posts a `"Disk almost full"` Needs-you card on 60s `statvfs`/`GetDiskFreeSpaceExW` polls.
  - **Floor (`min(5 GiB, total / 100)`):** Refuses bulk writes (tool/shell output captures, attachments, thread archives), switching shell output seamlessly to bounded in-memory `Kept` head+tail ring buffers, while **never** refusing core SQLite turn commits so active turns settle cleanly.

---

## 4. Hardened Git, Worktrees, Batched PR Lifecycle, Interactive Previews & Artifact Sharing

### 4.1 Hardened Git Execution, 2-Step Worktrees, Diffs & Merged-Worktree Cleanup

- **Static + Dynamic Git Neutralization (`river-pilot/crates/core/src/git.rs`):**
  - Prepend `SAFE_INSPECT_ARGS` (13 `-c` overrides: `core.fsmonitor=false`, `core.hooksPath=/dev/null|NUL`, `log.showSignature=false`, `merge.verifySignatures=false`, `gpg.{program,openpgp.program,ssh.program,x509.program}=false`, `gpg.ssh.defaultKeyCommand=`, `core.alternateRefsCommand=: #`, `gc.auto=0`, `maintenance.auto=false`, `gc.recentObjectsHook=`) and `SANDBOXED_GIT_ENVS` (13 env vars including `GIT_CONFIG_PARAMETERS=""`, `GIT_EXTERNAL_DIFF=""`, `GIT_PAGER="cat"`, `GIT_ATTR_NOSYSTEM="1"`, `GIT_NO_LAZY_FETCH="1"`, `GIT_PROTOCOL_FROM_USER="0"`, `GIT_ALLOW_PROTOCOL=""`, `GIT_SSH_COMMAND="false"`, `GIT_TERMINAL_PROMPT="0"`).
  - Run `git config --list --null` to enumerate and dynamically disable every `filter.*.{clean,smudge,process}` (+ `filter.*.required=false`, keeping Git LFS repos inspectable!), `diff.*.{textconv,command}`, `credential.*.helper`, `gpg.*`, `remote.*.{uploadpack,receivepack,proxy,vcs}`, `merge.*.driver`, and `protocol.*.allow`.
  - **`GIT_CONFIG_COUNT` Workaround:** Because `git -c` splits on the first `=`, promote any key containing `=` (and all credential helpers when any helper key contains `=` to preserve evaluation order) into `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<idx>` / `GIT_CONFIG_VALUE_<idx>`.
  - Chase `include.path` and `includeIf.*.path` up to **4 hops** (including `config.worktree`), rejecting `$`/`%(prefix)`/`~user` interpolations and shared-workspace escapes.
- **2-Step Worktree Creation (`river-pilot/crates/core/src/workflow.rs`):**
  - Serialize per destination via `DESTINATIONS` mutex; persist `worktree-<thread_id>.json` intent before launching background setup (`worktree.toml` startup-only `timeoutSecs` default `600s`).
  - Under sandboxed mode, run `git worktree add --no-checkout` first, inspect/neutralize the new worktree's effective `config.worktree` and branch-conditional `includeIf "onbranch:<branch>"` filters, then execute `git reset --hard HEAD` — rolling back via `git worktree remove --force` + `git branch -D` on any failure. Verify checkout completeness via `Path::new(path).join(git rev-parse --git-path index).is_file()`.
- **Bounded Thread Diffs (`river-pilot/crates/core/src/thread_diff.rs`):** Cap at `MAX_FILES = 300`, `FILE_BYTES = 256 KiB`, `FILE_LINES = 2,000`, `TOTAL_BYTES = 2 MiB` (+ `256 KiB` patch slack). Pre-filter oversized tracked blobs via `git ls-tree -r -l -z <base>` *before* requesting patch text so minified bundles cannot starve later files; kill `git diff` early on cap and drop incomplete trailing hunks; discard stderr if `> 256 KiB` so split credentials cannot leak.
- **Rollback-Safe Automatic Merged-Worktree Cleanup (`river-pilot/crates/core/src/worktree_cleanup.rs`):**
  - Opt-in hourly sweeper (`worktree-cleanup.toml`: `merged = false`, `afterHours = 24`, `keep = UncommittedChanges | AnyLocalFiles`).
  - 7 eligibility gates: (1) linked worktree only, (2) checked out on merged PR's branch, (3) zero busy threads/runs/queued messages/pending questions, (4) `now >= max(merged_at, last_turn) + after_hours`, (5) not locked, (6) `in_pull_request()` (`HEAD == pr.head` or `merge-base --is-ancestor` for squash merges), (7) zero dirty files, zero gitlinks when sandboxed, and zero `hidden_edits` (`git ls-files -v -z` lowercase `assume-unchanged` or present-on-disk `'S'` `skip-worktree`).
  - Two-phase fenced removal: raises `REMOVING` fence, writes recreation `worktree-<id>.json` intent *before* setting `deleting = true` (so rolling back to an older build never strands a parked thread), re-checks Git state under `at_destination`, runs `git worktree remove -- <path>` (never `--force`), and recovers interrupted removals cleanly on startup (`Folder::{Whole, Recreated, Deferred, Partial, Gone}`).

### 4.2 6-PR Batched GraphQL `pr_poller` & Merge-Queue State Machine

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Coalescing : Due PRs (gather = base / 4)
    Coalescing --> BatchGraphQL : Up to 6 PRs (p0..p5)
    BatchGraphQL --> HeadMismatch : headRefOid changed across pages
    HeadMismatch --> Coalescing : Abort and re-read atomically
    BatchGraphQL --> QuotaCheck : Update rateLimit
    QuotaCheck --> Throttled2x : remaining < 50%
    QuotaCheck --> Throttled4x : remaining < 33%
    QuotaCheck --> Paused : remaining < 20% (until reset + 1s)
    QuotaCheck --> EvaluateEvents : remaining >= 50%
    Throttled2x --> EvaluateEvents
    Throttled4x --> EvaluateEvents
    Paused --> Idle : republish_quota (serve cached + throttle note)
    EvaluateEvents --> WakeWatchers : Conflict / Armed Auto-Merge Review / Ejected / Until Match
    WakeWatchers --> Idle
```

- **Batched GraphQL & Pagination (`river-pilot/crates/core/src/pr.rs`, `river-pilot/crates/core/src/pr_poller.rs`):**
  - Coalesce due PRs per `cwd` (`base = 20s`, `gather = base / 4 = 5s`, `idle_max = 160s`, `error_max = 300s`, `CACHE_CAP = 512`, `CALLER_STATE_CAP = 1024`) into aliased GraphQL queries of **`BATCH = 6`** PRs.
  - Cap `reviewThreads(first:10)` (avoiding `100×100` nested GraphQL cost bombs), paginate `reviewThreads`, `comments`, and `statusCheckRollup.contexts` independently with cursor cycle detection, and abort the snapshot if `headRefOid` changes mid-pagination (`same_head`).
  - Fetch `required_checks` from both REST branch rulesets and classic branch protection (`REQUIRED_CHECKS_TTL = 300s`).
  - **Merge-Queue State Machine:** Track `MergeQueue::Queued { position, entry_state, enqueued_at }` from `mergeQueueEntry` and `MergeQueue::Ejected { reason, at }` from `RemovedFromMergeQueueEvent` **only when `state == "OPEN"` and `!reason.eq_ignore_ascii_case("merged")`** (defeating GitHub's race where `RemovedFromMergeQueueEvent(MERGED)` arrives before `state` flips to `MERGED`).
  - **Unmissable Wakes:** Always inject `Event::Conflict` when a PR turns conflicting even if `until` omitted it, and immediately wake `watch_pr` with `Event::ReviewChanged` whenever `auto_merge` is armed, `review_decision` is `REVIEW_REQUIRED` or `CHANGES_REQUESTED`, and an unacknowledged blocking review exists on `headRefOid`.
  - **Progressive Quota Throttling:** `< 50%` -> `2×` delay, `< 33%` -> `4×` delay, `< 20%` -> hard pause until `reset + 1s`, immediately waking waiting subscribers with cached state and a throttle note.
  - **Prose PR Mentions & Status Prefetch:** `pr_report.rs` (`MAX_PRS = 5`, `4s` prefetch) and `pr_mentions.rs` (`pr_preview_cache`, `OPEN=60s` / `CLOSED=10m` / `MERGED=24h` TTLs, 2-pass anti-obfuscation privacy scanner decoding HTML comments, `%HH`, numeric entities, backslash escapes, and zero-width chars) share exact `pulldown-cmark` link parsing with the frontend.

### 4.3 Interactive HTML Previews & Persistent `localStorage`

- Serve HTML bytes **verbatim without regex rewriting** inside an opaque-origin sandbox (`<iframe sandbox="allow-scripts">`, never `allow-same-origin`, never `allow-forms`), one-shot document tickets, and strict CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src data: blob: <origin>/__state__; form-action 'none'; base-uri 'none'; frame-src 'none'`).
- Back `window.localStorage` in `<app_data_dir>/page-storage.sqlite` (`64 KiB` JSON cap per `SHA-256(host, thread_id, target)`), hydrated via a synchronous `DocumentStart` shim against exact-path `/__state__`, clearing live session slots *before* deleting SQLite rows on thread deletion.
- Run gesture/link/selection/find observation strictly in an **isolated script world** (WebKit `WKContentWorld` / WebKitGTK world in River Pilot; Electron `webFrame.executeJavaScriptInIsolatedWorld` + out-of-process `WebContentsView` partition in Hudson-Hawk) paired with `GestureGate` (1:1 trusted gesture pairing within `1,500ms`, monotonic `reset(now)` barrier), `PageRateLimiter` (`5/min`), and `PageGrantStore` (`Always`/`Never` per `(thread, artifact)`, LRU 500).

### 4.4 4-Phase Kernel-FD-Confined Artifact Sharing (`river-pilot/crates/core/src/artifact_shares.rs`)

Every publish, update, and live-sync passes through one 4-phase choke point (`preflight_share_blocking`):
1. **Short Reader Lock:** Snapshot `PrivacyWatermark { deletion_seq, flag_enable_seq }`, verify owning thread/artifact is not private/restricted/deleted, collect `WithheldSnapshot` (withheld thread IDs, `>= 4`-char titles, PR URLs), drop lock.
2. **Off-Lock Kernel-Confined Open:** Reject `ProtectedDirs` and any symlink/reparse point; open via anchored `O_NOFOLLOW`; call `verify_opened_handle_confinement` querying the kernel for the open FD's real path (`fcntl(F_GETPATH)` on macOS, `readlink(/proc/self/fd/<fd>)` on Linux, `GetFinalPathNameByHandleW` on Windows); read `<= 50 MB + 1` bytes and verify `FileStabilityStamp` matches before and after read.
3. **Off-Lock Text & Privacy Scan:** Reject binary/archive/PDF/raster files, transcode BOM UTF-16 to UTF-8, reject NUL/control bytes, scan UTF-8/UTF-16/obfuscation-decoded content against `WithheldSnapshot`, compute SHA-256.
4. **Short Reader Lock Re-Check:** Verify `privacy_watermark_moved_since` is false before releasing bytes for upload.

**Crash-Safe Ledger & 120s Uncertain-Upload Grace:**
- Persist `pending_publish`, `upload_in_flight = 1`, and `upload_uncertain = 1` in SQLite *before* network I/O; raise rollback fence (`PRAGMA user_version = 5`) while any share is active/pending/in-flight.
- On revoke of an uncertain upload, execute revoke once immediately, arm a monotonic **`120s` uncertain-upload grace window** (re-armed in full on daemon restart), and issue a mandatory second revoke pass before transitioning to `revoked` (exponential backoff `[250ms, 1s, 2s, 5s, 15s, 30s, 60s]`).
- **Backends:**
  - `github-gist` (`river-pilot/crates/core/src/share_github.rs`): pins `GH_TOKEN` per operation (`GhSession`), stamps `[rp-share:<16hex>]` description tags for crash-recovery orphan sweeps, verifies `DELETE` `404` against `user_id == recorded_owner_id` *plus* a follow-up `GET` `404` (catching missing `gist` scope), and diffs live filenames before `PATCH`ing `null`.
  - BYO HTTPS (`river-pilot/crates/core/src/share_byo.rs`): mode-`0600` `share-providers.toml`, destination-bound `Zeroizing` secret envelopes `{"dest","secret"}`, `Policy::none()` redirects, `256 KiB` response cap, 14 banned framing headers, and `OutstandingSharesError` provider mutation fencing.
  - **Approval Card Anti-Spoofing (`enrich_approval_arguments`):** Rebuilds the approval JSON from scratch server-side with resolved `providerLabel`, `audienceLabel`, `sizeBytes`, `canonicalPath`, `updatesExisting`, and `audienceWidens`.

---

## 5. Built-In Zero-External-Driver iOS Simulator & Android Emulator Automation

River Pilot embeds a unified, zero-external-driver local mobile simulator engine (`river-pilot/crates/core/src/simulator/`) serving both the multiplexed `simulator` agent tool (16 actions: `list`, `boot`, `shutdown`, `install`, `launch`, `open_url`, `screenshot`, `inspect`, `release_a11y`, `tap`, `swipe`, `type`, `key`, `button`, `rotate`, `fold`) and the Desktop Simulator Pane (up to 2 side-by-side live JPEG streams).

```mermaid
flowchart TD
    Agent["Agent simulator Tool (16 Actions)"] --> Auth["Daemon Authority (ConsentWatcher 50ms + DeviceGate + Lifecycle Leases)"]
    Pane["Desktop Simulator Pane (Primary / Secondary Slots)"] --> |"Link RPC + /tmp Split-UUID LocalProbe"| Auth
    Pane --> |"Direct Live Frames + Input"| Engine["Unified Simulator Engine"]
    Auth --> Engine
    Engine --> iOS["macOS iOS Backend (dlopen CoreSimulator/SimulatorKit + guarded objc_msgSend + libxpc *_4sim -> dtuhidd)"]
    Engine --> Android["Android Backend (Headless AVD + gRPC/ES256-JWK + Raw Loopback ADB -> embedded a11y.dex)"]
    Android --> Tree["a11y_tree (4-Pass @eN Refs + RecyclerView row_context + contentHash / 4dp interactionHash)"]
```

### 5.1 macOS iOS Simulator Backend (`river-pilot/crates/core/src/simulator/macos/`)

- **Zero Build-Time Private Linking:** Dynamically `dlopen(..., RTLD_NOW | RTLD_GLOBAL)` `CoreSimulator`, `SimulatorKit` (checking Xcode 27+ `../SharedFrameworks/SimulatorKit.framework` before `PrivateFrameworks`), `CoreImage`, `CoreGraphics`, `ImageIO`, and `IOKit`.
- **Guarded Raw `objc_msgSend`:** Cast `objc_msgSend` to exact `unsafe extern "C-unwind" fn(...)` signatures inside `objc2::exception::catch` (required because CoreSimulator returns `ROCKRemoteProxy` forwarding proxies rejected by checked `msg_send!`). Read `mainScreenScale` specifically as **32-bit `f32`** (reading 64-bit `CGFloat` returns `0` on ARM64).
- **Lazy Framebuffer Streaming & Foldable Displays:** Register `SimScreen` callbacks (`registerScreenCallbacksWithUUID:...`, falling back to legacy `ioSurfacesChangeCallback`). Encode lazily only when `watched == true` (zero continuous JPEG CPU cost for agent-only snapshot sessions) via `CIImage` -> EXIF orientation (`exif_orientation_for` rotating portrait surfaces only when `raw_width < raw_height`) -> sRGB JPEG -> single-slot drop-oldest per-subscriber fanout. On iPhone Duo foldables, switch Cover vs Inner display at `COVER_MAX_ANGLE = 36.0` degrees (matching SpringBoard's `0.20 * 180°`) and send hinge angles via `IndigoVendorDefinedEvent` (`usagePage: 0xFF61`, `usage: 0x5B`) carrying `IOCFSerialize(..., kIOCFSerializeToBinary)` binary plist payloads.
- **`libxpc *_4sim` HID Transport (`river-pilot/crates/core/src/simulator/macos/xpc.rs`):** Resolve `xpc_endpoint_create_mach_port_4sim`, `xpc_connection_create_from_endpoint`, and `xpc_connection_enable_sim2host_4sim` via `dlsym` targeting guest `com.apple.coredevice.feature.remote.hid.digitizer` (`dtuhidd`; port `0` gracefully degrades desktop pane to view-only on Xcode < 27). Probe liveness via barrier `IndigoKeyboardButtonEvent` (`isBarrier: true, usageCode: 0, state: 2`, 5 attempts × 4s backoff matching `dtuhidd`'s 10s launchd respawn throttle), maintain `Connected | Interrupted | Invalid` health transitions, bracket every send with `xpc_connection_send_barrier` (`2s` timeout), and un-rotate touch coordinates via `raw_touch_ratios` inverse of EXIF orientation.
- **Native Resource Leaks in River Pilot That Hudson-Hawk MUST Fix:**
  1. `river-pilot/crates/core/src/simulator/macos/xpc.rs` creates `dispatch_queue_create("river-pilot.simulator.hid", null)` per connection without storing or calling `dispatch_release` on drop.
  2. `river-pilot/crates/core/src/simulator/macos/screen.rs` allocates an owned `CGColorSpaceRef` via `CGColorSpaceCreateWithName(kCGColorSpaceSRGB)` in `Encoder::new` without calling `CGColorSpaceRelease` in `Drop`.
  - In Hudson-Hawk's `@hudson/broker/SimulatorEngine`, wrap every `dispatch_queue_t` and `CGColorSpaceRef` in Effect `Effect.acquireRelease` finalizers calling `dispatch_release` and `CGColorSpaceRelease`.

### 5.2 Android Headless Emulator, gRPC/ES256-JWK & Embedded `a11y.dex`

- **Headless Boot & Local-Emulator Isolation (`river-pilot/crates/core/src/simulator/android/mod.rs`):** Launch `emulator -avd <avd> -no-window -no-boot-anim -grpc-use-token` (plus `-gpu host` on macOS for Metal/MoltenVK) in its own process group with 3-stage readiness: (1) `getprop sys.boot_completed == "1"`, (2) gRPC `getStatus.booted == true`, (3) `am wait-for-broadcast-idle`. Strictly enforce `emulator-<digits>` serials everywhere so physical USB/network devices are never listed or touched; POSIX single-quote all `adb shell` arguments.
- **gRPC Client & Ephemeral ES256 JWK (`grpc.rs`, `jwk.rs`):** Implements 8 `EmulatorController` RPCs (`32 MiB` max message) over `http://127.0.0.1:<port>` supporting static Bearer token (redacted in logs), unauthenticated (re-verifying `getStatus` AVD name on every `ensure_live` to defeat port reuse), or ephemeral in-memory P-256 ES256 JWK (`header.typ = None`, `iss: "android-studio"`, `aud: [method_path]`, public 7-key JWK written `0600` to `<jwks_dir>/river-pilot-<pid>-<32hex>.jwk`, crash leftovers swept only after `O_NOFOLLOW`, `pid_gone`, `<= 64 KiB`, and exact 7-key schema validation).
- **Raw Loopback ADB Client & Embedded `river-pilot-a11y.dex` (`adb_client.rs`, `a11y.rs`, `helper/**/*.java`):**
  - Speaks raw ADB TCP (`127.0.0.1:5037`, rejecting non-loopback `ADB_SERVER_SOCKET`) for `sync: STAT/SEND` (confined to `/data/local/tmp/`), `shell,v2,raw:`, and `localabstract:` — zero per-call `adb` CLI spawns and zero host `adb forward` TCP ports.
  - Content-addresses embedded `river-pilot-a11y-<sha12>.dex` (atomic `.part` + `chmod 0444` + `mv -f`).
  - Launches `app_process / ai.river.pilot.simulator.a11y.Main 'river-pilot-a11y-<uuid>'`, writes a **32-byte CSPRNG secret (`64` hex chars) to `stdin`** (never `argv`, zeroized on drop), keeps `ShellStream` open as lifecycle tether, and authenticates over `localabstract:` within `AUTH_DEADLINE_MS = 2,000` using constant-time `MessageDigest.isEqual`.
  - **Password Redaction at Source:** When `node.isPassword()` is true, `A11yReader.java` omits `txt` and emits only `txtLen`, so password text never crosses the socket into host memory or the LLM.
  - **Unicode Clipboard Paste (`ClipboardPaste.java`):** Sets `SUPPRESS_CLIPBOARD_OVERLAY = true` (API 33+), runs 3-step ladder (`ACTION_PASTE` after re-fetching live focused node -> `KEYCODE_PASTE` -> cursor-spliced `ACTION_SET_TEXT` failing closed on non-empty passwords), polls readback up to `600ms` (ignoring `isShowingHintText()`), and always restores/clears prior clipboard in `finally`.
  - **Single `UiAutomation` Slot Hygiene:** Auto-releases after `30s` idle (`HELPER_IDLE_TIMEOUT`), checks consent every `200ms`, confirms `UiAutomation.disconnect()` before replying to `release_a11y` (preventing Espresso collisions), and revalidates live PID/serial before `pkill`ing sibling helpers.

### 5.3 LLM-First Tree Normalization, Dual Hashes & 4-Pass `@eN` Ref Tracking

- **Normalization (`river-pilot/crates/core/src/simulator/android/a11y_tree.rs`):** Filters `TYPE_INPUT_METHOD` (marking occluded elements `under_keyboard = true`) and thin `com.android.systemui` bars, detects system/permission/ANR `alerts`, absorbs inert visible descendant texts into unlabeled clickable containers, and sorts siblings in `8 dp` vertical bands.
- **Dual Hashing (`v1:<16hex>`):**
  - `contentHash`: exact element text + `0.1 dp` bounds + flags.
  - `interactionHash`: `foreground_app` + `keyboard_shown` + `alerts` + **only interactive elements** with bounds **quantized to `4 dp` buckets** so sub-dp jitter or ticking clocks do not spuriously invalidate `if_interaction` guards.
  - Per-caller diff baselines (`MAX_CALLER_BASELINES = 32`, `DIFF_CHURN_THRESHOLD = 0.60`); internal selector calls never advance the caller's diff baseline.
- **4-Pass Monotonic `@eN` Tracking with `RecyclerView` Anti-Recycling:** Resets only on emulator PID change. Computes hierarchical `row_context` across enclosing scrollable containers (`RecyclerView`, `ListView`, `GridView`, `AdapterView`, `ViewPager`, `ScrollView`, `Spinner`):
  1. **Pass 1:** `(window_id, source_node_id, role)` requiring matching `(full_label, row_context)` inside scrollables (else matching `full_label` or center `<= 8 dp`).
  2. **Pass 2:** Unique app `resource_id` (excluding `android:id/*`) + `(package, role)` (+ `row_context` in scrollables).
  3. **Pass 3:** `(package, role, resource_id, full_label)` (+ `row_context`) within `<= 24 dp`.
  4. **Pass 4:** Reclaim from `recent_hidden` 256-entry FIFO ring (restoring refs after dismissing dialogs) within `<= 8 dp`, else mint next `@eN`.
- **Fail-Closed Selectors:** Reject `stale_interaction` (embedding fresh snapshot JSON), `not_found`, `ambiguous_selector` (up to 6 candidates), `element_disabled`, and `element_under_keyboard` (except `type`). Promote matched inert leaves strictly to their recorded `clickable_ancestor_raw_index`.

### 5.4 Consent, Thread Isolation, `LocalProbe` & Desktop Pane Wire-Spec

- **Default-Deny Consent (`permissions.rs`):** `<root>/simulator-consent.json` (`0600`) defaults to `{ agentToolsEnabled: true, allowedDevices: [], isolationMode: "isolated", sharedDevices: [] }` and fails closed (`agentToolsEnabled: false`, empty allowlist) on corruption. Per-`(root, udid)` `simulator_consent_lock` coalesces concurrent approval cards; `ConsentWatcher` polls every `50ms` to cancel active operations immediately upon revocation. `Install`, `Launch`, and `OpenUrl` additionally prompt `SimulatorAction`.
- **Thread Isolation & Auto-Shutdown (`lifecycle.rs`):** `simulator-owned.json` (`0600`) separates River Pilot-booted `devices` (pinned to `boot_instance = ios-boot:<secs> | android-pid:<pid>`) from `leases` (allowing leases on externally booted devices without ever auto-shutting them down). In `Isolated` mode: busy unrelated threads fail preflight before any approval card pops; idle unrelated threads trigger `LeaseKind::Takeover`; child/reviewer descendants trigger `LeaseKind::Borrowed` (allowed while ancestor is idle, **refused** on `shutdown`). Auto-shutdown runs only when River Pilot booted the device, `boot_instance` matches, all owners released (`10m` `DETACH_SHUTDOWN_DELAY` after pane detach), zero actions are in flight, and zero legacy windows remain connected.
- **Split-UUID `/tmp` `LocalProbe`:** Proves Desktop UI and Daemon share the same UID and OS kernel before allowing consent/lifecycle mutations. Client creates `/tmp/river-pilot-sim-local-<uuid_id>` (`O_CREAT | O_EXCL`, mode `0600`) containing a *different* `<uuid_secret>` (so `readdir("/tmp")` never leaks `<secret>`) and sends `"<id>:<secret>"` over RPC. Daemon validates `id != secret`, checks `lstat` (rejecting FIFOs/symlinks before `open`), opens `O_NOFOLLOW | O_NONBLOCK`, verifies `fstat` (`is_file`, `uid == geteuid()`, `mode == 0600`, `len == 36`), and matches `secret`.
- **Desktop Simulator Pane Wire-Spec:**
  - **Slots:** Up to two concurrent live streams (`Primary` and `Secondary`) sharing a monotonic `generation` fence; opening the same UDID in both slots is refused; queued input/rotate/fold/screenshot commands are dropped if `generation` no longer matches.
  - **Controls:** Device picker (grouped by booted/off, displaying `usageState` badges `In use` / `Leased` / `Unassigned` / `Off` and owner thread link), Boot/Shutdown button, Rotate Left/Right (disabled on foldables), Fold Angle slider (`0°–180°` on foldables), Hardware buttons (`Home`, `Lock`, `Back` [Android], `Vol+`, `Vol-`), Save Screenshot (`create_new(true)` to Desktop), Consent & Isolation popover (Allow/Revoke per device, Agent Tools toggle, Isolated vs Shared toggle, Release/Claim thread lease).
  - **View-Only Degradation:** When `connect_input` returns `InputUnavailable` (Xcode < 27), display a non-blocking banner `"View-only mode (Xcode 27+ required for touch/keyboard)"` while keeping live JPEG streaming and screenshot saving active.
  - **Deliberate Omissions:** No physical USB/Wi-Fi device discovery; no remote-daemon local consent mutation (`LocalProbe` required); no raw unauthenticated TCP port forwarding for Android accessibility.

---

## 6. Concrete Hudson-Hawk Target Specification (Effect v4 + Effect UI)

### 6.1 Hudson-Hawk Advantages to Preserve (Non-Negotiable)

When implementing this spec, **do not regress** any of these existing Hudson-Hawk subsystems:

1. **Deferred Tool Mounting & Hard Resident Budgets** (`packages/agent/src/tools/registry.ts`, `packages/agent/src/discovery.ts`, `packages/agent/src/types.ts`): 16 resident / 77 deferred tools (`<= 20` functions, `< 6,500` tokens), BM25 `tool_search`, and untrusted MCP schema ReDoS + `$ref` cycle compiler (`packages/protocol/src/json-schema-runtime.ts`).
2. **QuickJS-WASI Code Mode (`exec`)** (`packages/agent/src/codemode.ts`): Sandboxed multi-tool batching with `CodeModePrivacyMap` PII tokenization and interrupt step caps.
3. **Semantic `unbash` AST Policy + `GuardJudge` + Spend Caps & Halts** (`packages/policy/src/classify.ts`, `packages/policy/src/never.ts`, `packages/policy/src/snapshot.ts`, `packages/policy/src/guard.ts`, `packages/policy/src/spend.ts`, `packages/policy/src/held.ts`, `packages/policy/src/halt.ts`, `packages/policy/src/service.ts`).
4. **Streaming Multi-Encoding Aho-Corasick Redactor & Vault Custody** (`packages/telemetry/src/redact.ts`, `packages/broker/src/secrets.ts`, `packages/broker/src/mcp/stdio.ts`): 8+ encodings per secret with carry-buffer `zeroize()` and linear-time PEM/JWT/URL/Luhn/IBAN/OTP scanners.
5. **Multi-Forge Direct HTTP/GraphQL Client (GitHub + GitLab) & Signed Webhooks** (`apps/cli/src/runner-forge.ts`, `packages/events/src/sources/github.ts`): Keep direct HTTP/GraphQL (avoiding River Pilot's `gh` CLI stderr-parsing fragility) and use signed GitHub webhooks to accelerate cache invalidation.
6. **Declarative `ui_render`, E2E Encrypted `shared_reviews` & Out-of-Process `WebContentsView`** (`packages/elements/src/ui-spec-view.ts`, `packages/project/src/shared-reviews.ts`, `packages/project/src/picture-details.ts`, `apps/desktop/src/desktop-windows.ts`, `apps/control/src/apps-origin.ts`).
7. **Durable SQLite Command/Tool State Machine & Hardened FS Layer** (`packages/runner/src/commands.ts`, `packages/runner/src/tool-runner.ts`, `packages/store/src/fs.ts`, `packages/store/src/reader-child.ts`).

### 6.2 P0/P1 Remediation & Gap-Closure Matrix

Every finding below was verified directly in Hudson-Hawk's source tree and mapped to its target Effect v4 remediation respecting the strict inward DAG (`docs/effect-redesign/03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md` §1.1, enforced by `scripts/check.ts`).

| Priority | Audited Hudson-Hawk Defect (`Today`) | Existing Source Evidence | Target Hudson-Hawk Fix (Effect v4 / Effect UI) |
| --- | --- | --- | --- |
| **P0** | Per-command `SandboxManager.reset()` kills concurrent/background sandboxed command proxies, Linux `socat` bridges, and `bwrap` mounts | `packages/policy/src/sandbox-apply.ts` | Introduce `@hudson/policy/SandboxRuntimeSession` scoped per normalized network-policy fingerprint (`Semaphore(1)` + active lease `Ref`); disable `enableLogMonitor` by default; emit raw + canonical Seatbelt paths |
| **P0** | Runner & `git-output` secret redaction is a silent no-op (`redactor.register()` never called in runner; `git-output` creates empty redactor); `exec_command` writes raw unredacted stdout/stderr permanently to disk + unbounded `capturedRedactedLog` RAM | `apps/cli/src/runner-maint/work-runtime.ts`, `apps/cli/src/verbs/shims.ts`, `apps/cli/src/runner-ports/helper.ts`, `packages/runner/src/commands.ts`, `packages/telemetry/src/redact.ts` | Add `threadDiagnosticByteStream()` combining Aho-Corasick handles + linear PEM/JWT/URL/token scanners; register `spawnSecret`, `toolsRoute.token`, and broker-dispensed git passwords before reply; pipe child stdout/stderr through `ByteRedactionStream` *before* writing disk output; replace `capturedRedactedLog` with bounded ring buffer + `statfs` floor; add `@hudson/runner/PipedExec` |
| **P0** | `apply_patch` & Code Mode `exec` (`kind: "custom"`) silently dropped on Anthropic and Gemini | `packages/inference/src/providers/anthropic.ts`, `packages/inference/src/providers/gemini.ts`, `packages/agent/src/tools/catalogue-core.ts` | Extract `packages/inference/src/providers/openai-request.ts`'s custom-to-function fallback into shared provider normalizer and wire into Anthropic & Gemini alongside Draft 2020-12 `drop_null`, `oneOf` flattening, and `patternProperties` translation |
| **P0** | `apply_patch` lacks edit lock/fence, `(dev, ino)` deduplication, `openat(O_NOFOLLOW)` confinement, `fsync`, and honest reverse rollback; `resolveWorkspacePath` swallows dangling symlinks & allows `.git` writes | `packages/agent/src/tools/patch.ts`, `packages/agent/src/tools/workspace-path.ts`, `packages/runner/src/mcp-bridge.ts` | Lift `openWorkspaceFileNoFollowFd` into `@hudson/store/fs` with `F_GETPATH`/`/proc/self/fd` verification; add `@hudson/agent/WorkspaceEditLock` (`Semaphore(1)` + `Effect.uninterruptibleMask` + `fence()`); enforce component-wise `lstat` dangling-symlink expansion, `.git`/NTFS guards, `(dev, ino)` dedup, `fsync`, and reverse rollback reporting failures |
| **P0** | `writeClosed` & `skills` unwired in `policy-host.ts`; `helper-*.sock` unauthenticated; `never.ts` `systemDevices: []` & `realPaths` dead in production; `TMPDIR` never exported | `packages/host/src/policy-host.ts`, `apps/cli/src/runner-ports/helper.ts`, `apps/cli/src/runner-ports/policy.ts`, `apps/cli/src/runner-maint/work-runtime.ts`, `packages/policy/src/profiles.ts` | Pass `writeClosed` (`layout.home`, sockets, DBs) and `skills` in `policy-host.ts`; require 32B `HUDSON_HELPER_TOKEN` + `peerUid`/PID check on `helper-*.sock`; populate `systemDevices`, `mounts`, `realPaths`, `startedProcesses`, and short `0o700` `TMPDIR` in runner boot |
| **P0** | Split-brain Git hardening: runner `packages/agent/src/scm.ts` bypasses `executive-git.ts`; `executive-git.ts` breaks Git LFS by hard-rejecting `filter.*` | `packages/agent/src/scm.ts`, `packages/host/src/executive-git.ts`, `apps/cli/src/runner-ports/workspace-git.ts` | Unify pure Git safety constants + dynamic `GIT_CONFIG_COUNT` helper neutralization in `@hudson/shared` and enforce across both `@hudson/agent/scm` and `@hudson/host/executive-git` |
| **P0** | `thread.fork --worktree` runs `cpSync(..., { verbatimSymlinks: true })` (creating shared symlinks!); `workspace.handoff` lacks 2-step `--no-checkout` and rollback | `apps/cli/src/runner-requests.ts`, `packages/host/src/ssp/thread-fork.ts`, `packages/host/src/rp/workspace-handoff.ts` | Replace `cpSync` and single-step handoff with `@hudson/host/WorktreeService` (2-step `--no-checkout` -> `config.worktree`/`onbranch:` check -> `reset --hard`, rollback `worktree remove --force` + `branch -D`, per-dest `Semaphore(1)`) |
| **P0** | `send_files` follows symlinks, lacks `.git`/`.hudson`/`ProtectedDirs` checks, FD confinement, and credential/EXIF preflight | `apps/cli/src/runner-send-files.ts`, `packages/store/src/blobs.ts` | Route `send_files` through `@hudson/store/fs` `openConfinedRegularFile` (`openat O_NOFOLLOW` + `F_GETPATH`/`/proc/self/fd` + `FileStabilityStamp`) + `containsCommitCredential` + `holdsHiddenDetails` before `BlobStore.put` |
| **P0** | Preview HTML regex-injection enables capture-phase `MessagePort` hijack; unescaped `SharedPage.mediaType` enables XSS under `script-src 'unsafe-inline'` | `apps/web/src/room-previews.ts`, `packages/protocol/src/shared-ops.ts`, `packages/shared/src/preview-bridge.ts`, `packages/app/src/review/link.ts`, `packages/app/src/review/view.ts` | Narrow `SharedPage.mediaType` to strict `Schema.Literals`, serve image/text previews with `script-src 'none'`, drop `allow-forms`, make tickets one-shot, and move Desktop bridge to Electron isolated world + `WebContentsView` + `GestureGate` |
| **P1** | Unbatched per-runner PR polling (`first:100×100` cost bomb), zero quota throttling, array-index review dedup, missing merge-queue/required-checks/Commit Statuses, broken `auto=true` merge default | `apps/cli/src/runner-forge.ts`, `apps/cli/src/runner-change-watch.ts`, `apps/cli/src/runner-ports/scm.ts` | Introduce host-owned `@hudson/host/PrPoller` (6-PR batched GraphQL, `reviewThreads(first:10)`, `headRefOid` consistency, `2x`/`4x`/`<20%` pause, merge-queue state machine, webhook acceleration, ID-keyed review dedup, safe `change_request_merge`) |
| **P1** | Hosted search gated on `call_tool` (broken in `tool_search` mode); zero PUA `U+E200..E202` stripping; zero Anthropic hosted search; `pause_turn` terminates turn as `"stop"`; `stopReason === "length"` fails whole turn | `packages/inference/src/providers/hosted-search.ts`, `packages/inference/src/providers/openai-request.ts`, `packages/inference/src/providers/anthropic.ts`, `packages/runner/src/scheduler/journal-ops.ts` | Fix `hosted-search.ts` gating, add OpenAI `sources` + streaming PUA citation stripper, implement Anthropic hosted search + ZDR downgrade + `(model, baseUrl)` origin stamping + `encrypted_*` stripping + `pause_turn` loop (`MAX_PAUSED_CONTINUATIONS = 8`), and emit per-call cut-off errors on `"length"` |
| **P1** | `read`/`hydrateUserAttachments` ignore 2000px / 30k-patch limits, drop `>4 MiB` photos, lose PNG alpha, skip EXIF; `read` bypasses byte pagination & allocates 3× 32 MiB; `grep` lacks caps/timeout; naive video sniffer | `packages/agent/src/tools/read.ts`, `packages/agent/src/images.ts`, `packages/runner/src/scheduler/messages.ts`, `packages/agent/src/tools/grep.ts`, `packages/channels/src/attachments-edge.ts` | Enforce `2000px` / `30,000` 32px-patch / EXIF / alpha checks in `ImageProcessor` + user hydration; stream `read` with `byte_offset` + always-on page budget; add `grep` timeout/`1.6 MB` line/`16 KB` stderr caps; unify strict 29-brand MP4/EBML video sniffer + native Gemini video |
| **P1** | Orphan PGIDs on normal exit, post-reap PGID reuse races, 1s `/bin/ps` probes, single-PID runner kills, no Linux transient systemd sub-slices, unauthenticated `SIGTERM`/`SIGUSR2` | `packages/runner/src/commands.ts`, `packages/runner/src/external-drivers/process.ts`, `packages/host/src/runners.ts`, `packages/store/src/fs.ts`, `apps/cli/src/main.ts`, `apps/cli/src/verbs/daemon.ts` | Add `bun:ffi` `PROC_PIDUNIQIDENTIFIERINFO` + `waitid(WNOWAIT)`/kqueue teardown, detached runner PGIDs, Linux transient systemd sub-slices + subreaper keeper + Landlock v6/seccomp `prlimit64`, `SA_SIGINFO` signal auth, and `SO_PEERCRED`/`LOCAL_PEERPID` peer gate |
| **P2** | No automatic merged-worktree cleanup, no external link publisher (`github-gist`/BYO HTTPS), no built-in iOS/Android simulator automation, no two-tier low-disk floor | `packages/host/src/admission.ts`, `packages/store/src/volume.ts`, `packages/agent/src/scm.ts` | Add `@hudson/host/WorktreeReaper`, modular `@hudson/host/ExternalShareService`, `@hudson/broker/SimulatorEngine`, bounded `inspectWorkspaceDiff`, and proportional `30 GiB/10%` + `5 GiB/1%` low-disk guard |

### 6.3 Target Effect v4 Service Contracts & DAG Placement

All proposed services strictly obey the inward DAG (`shared` -> `protocol` -> `store`/`telemetry` -> `policy` -> `inference` -> `agent` -> `broker` -> `runner` -> `host`) and the 800-line module ceiling (`scripts/module-size.ts`), with zero explanatory comments in implementation code:

```ts
import { Context, Effect, Scope } from "effect";

export class SandboxRuntimeSession extends Context.Service<
	SandboxRuntimeSession,
	{
		readonly wrapCommand: (
			profile: CompiledProfile,
			command: string,
			cwd: string,
		) => Effect.Effect<
			{ readonly argv: readonly [string, ...string[]]; readonly leaseId: string },
			SandboxApplyError,
			Scope.Scope
		>;
	}
>()("@hudson/policy/SandboxRuntimeSession") {}

export class WorkspaceEditLock extends Context.Service<
	WorkspaceEditLock,
	{
		readonly withEditLock: <A, E, R>(
			stage: Effect.Effect<A, E, R>,
			commit: (staged: A) => Effect.Effect<void, E, R>,
		) => Effect.Effect<A, E, R>;
		readonly fence: Effect.Effect<void>;
	}
>()("@hudson/agent/WorkspaceEditLock") {}

export class PipedExec extends Context.Service<
	PipedExec,
	{
		readonly run: (request: {
			readonly argv: readonly [string, ...string[]];
			readonly cwd: string;
			readonly env: Readonly<Record<string, string>>;
			readonly stdin?: Uint8Array;
			readonly maxInputBytes?: number;
			readonly maxOutputBytes?: number;
			readonly timeoutMs?: number;
		}) => Effect.Effect<
			{ readonly exitCode: number | null; readonly stdout: Uint8Array; readonly stderr: Uint8Array },
			PipedExecError,
			Scope.Scope
		>;
	}
>()("@hudson/runner/PipedExec") {}

export class WorktreeService extends Context.Service<
	WorktreeService,
	{
		readonly create: (spec: {
			readonly repoRoot: string;
			readonly destination: string;
			readonly branch: string;
			readonly baseRef: string;
			readonly sandboxed: boolean;
		}) => Effect.Effect<{ readonly path: string; readonly headOid: string }, WorktreeError>;
	}
>()("@hudson/host/WorktreeService") {}

export class WorktreeReaper extends Context.Service<
	WorktreeReaper,
	{
		readonly sweepNow: Effect.Effect<ReaperReport, WorktreeError>;
		readonly isRemoving: (path: string) => Effect.Effect<boolean>;
	}
>()("@hudson/host/WorktreeReaper") {}

export class PrPoller extends Context.Service<
	PrPoller,
	{
		readonly snapshot: (prUrl: string, opts?: { readonly force?: boolean }) => Effect.Effect<PrSnapshot, ForgeError>;
		readonly watch: (
			threadId: string,
			prUrl: string,
			until: readonly PrWatchEvent[],
			timeoutMs: number,
		) => Effect.Effect<PrWatchOutcome, ForgeError>;
		readonly notifyWebhook: (repo: string, number: number) => Effect.Effect<void>;
	}
>()("@hudson/host/PrPoller") {}

export class SimulatorEngine extends Context.Service<
	SimulatorEngine,
	{
		readonly listDevices: Effect.Effect<readonly SimulatorDevice[], SimulatorError>;
		readonly execute: (
			threadId: string,
			op: SimulatorOperation,
		) => Effect.Effect<SimulatorActionResult, SimulatorError, Scope.Scope>;
		readonly openStream: (
			udid: string,
			slot: "primary" | "secondary",
			options: SimulatorStreamOptions,
		) => Effect.Effect<SimulatorStreamHandle, SimulatorError, Scope.Scope>;
		readonly verifyLocalProbe: (probe: string) => Effect.Effect<boolean>;
	}
>()("@hudson/broker/SimulatorEngine") {}
```

**Module Decomposition Rules:**
- `@hudson/shared`: Pure Git safety constants and `GIT_CONFIG_COUNT` builder, streaming OpenAI PUA citation stripper, and unified strict media/video sniffer.
- `@hudson/store/fs`: Lifted `openat(O_NOFOLLOW)` confined file opener, macOS `F_GETPATH` / Linux `/proc/self/fd` verifier, `FileStabilityStamp`, `bun:ffi` `PROC_PIDUNIQIDENTIFIERINFO` identity reader, and two-tier proportional volume space classifier.
- `@hudson/host`: Modular `WorktreeService`, `WorktreeReaper`, `PrPoller`, `PeerOriginGate`, and `ExternalShareService` split cleanly across `<= 600`-line submodules (`preflight`, `ledger`, `revoker`, `watcher`, `github-gist`, `byo-http`, `approval`), never replicating River Pilot's 7,728-line monolith.
- `@hudson/broker/SimulatorEngine`: Split into `macos-objc`, `macos-screen`, `macos-xpc` (with Effect `Scope` `dispatch_release` + `CGColorSpaceRelease` finalizers), `android-grpc`, `android-jwk`, `android-adb`, `android-a11y`, `a11y-tree`, `lifecycle`, and `consent` (with Effect `PubSub` event-driven revocation replacing 50ms/200ms/350ms polling loops where possible).

### 6.4 User-Facing & Fault-Injection Verification Matrix (`AGENTS.md` Rule 5)

All verification uses E2E journeys, real OS fault injection, invariant properties, and protocol corpora (zero unit tests or Hudson module mocks):

1. **Tool & Schema Matrix:** Run end-to-end tool calls (`apply_patch`, `exec`, `read`, `grep`, `web_search`, `view_image`) against recorded wire fixtures for OpenAI Responses, Anthropic Messages, and Gemini Interactions verifying zero dropped `kind: "custom"` tools, zero `oneOf`/`patternProperties`/omittable-`null` wire violations, streaming PUA stripping, Anthropic `pause_turn` continuation + `encrypted_*` origin downgrade, and `2000px` / `30k`-patch / EXIF / alpha image fitting.
2. **Durability & OS Fault-Injection Matrix:**
   - Concurrent `sealed`-network background + foreground `exec_command` proving `SandboxRuntimeSession` never breaks Command A's proxy or mounts.
   - Real `SIGKILL` and mid-edit cancellation fault injection on `apply_patch` proving reverse rollback, `(dev, ino)` deduplication, and `WorkspaceEditLock` fencing.
   - Real grandchild/orphan-spawning commands on Linux and macOS proving zero leaked PGIDs, Linux transient sub-slice `oomKilled: true` attribution while daemon survives, `ExecStartPre` recovery after daemon `SIGKILL`, and rejected `SIGTERM`/`SIGUSR2` from tool subprocesses.
   - Secret redaction E2E proving raw/base64/URL-encoded broker-dispensed git passwords, PEM blocks, and `GIT_CURL_VERBOSE`/`ssh Match exec` stderr never hit `<threadDir>/commands/<cmdId>/out`, SQLite, or `hudson git-output`.
3. **Git, Worktree, PR & Sharing Invariants:**
   - Malicious `.git/config` corpus (`core.fsmonitor`, `filter.*`, `diff.external`, `url.*.insteadOf`, `=` credential keys, 4-hop `include.path`, Git LFS compatibility) across `scm.ts`, `thread.fork --worktree`, `workspace.handoff`, and `WorktreeReaper`.
   - `send_files` and `ExternalShareService` adversarial symlink/dangling-link/hard-link/TOCTOU-swap/withheld-thread-obfuscation/120s-uncertain-revoke-grace tests.
   - `PrPoller` 6-PR batching, `headRefOid` mid-pagination mutation abort, merge-queue `RemovedFromMergeQueueEvent(MERGED)` race, and `<50%`/`<33%`/`<20%` quota throttling journeys.
4. **Simulator E2E & Resource-Leak Verification:**
   - Local iOS Simulator and headless Android AVD journeys verifying `LocalProbe` rejection of symlinks/FIFOs/wrong-UID, consent revocation cancelling in-flight actions, `RecyclerView` `@eN` stability, `if_interaction` stale rejection, `release_a11y` Espresso handoff, and 50-cycle open/close native handle stability (verifying zero `dispatch_queue` or `CGColorSpace` leaks).
