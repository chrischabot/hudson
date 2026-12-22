# 07 — Durable SQLite Runtime, Multi-Host/P2P Networking, Upgrades & Verification Spec

> **Document Role:** Systems Design Specification covering durable local persistence, lock hygiene, turn/queue admission, error routing, daemon supervision, zero-lost-thread upgrades, unified multi-host/P2P networking, six-tier verification, supply-chain governance, and concrete Hudson-Hawk Effect v4 / Effect UI implementation targets.  
> **Companion Specs:** [Overview & Index](./README.md) · [Onboarding, Mobile & Away-From-Desk](./04-onboarding-away-from-desk-and-mobile-spec.md) · [Tools, Sandboxing, Git/PRs & Simulators](./06-tools-sandboxing-git-prs-and-simulators-spec.md) · [Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)  
> **Reference Baseline:** River Pilot (`riverai-org/river-pilot@1628c6e80b22`) vs. Hudson-Hawk (`effect@4.1.7`, 100% Effect UI, strictly verified against current repository source).

---

## 1. Durable SQLite WAL Runtime, Lock Hygiene & Error Routing

An always-on autonomous agent daemon faces a harsh systems tension: hundreds of background operations (transcript folding, FTS/archive sweeps, log pruning, peer catch-up, retention purging) compete directly against sub-50 ms interactive UI reads, 33 ms streaming token deltas, and cross-host durability boundaries. River Pilot resolves this tension through strict SQLite role separation, OS boot-identity durability tracking, compile-time admission witnesses, and agent-directed error routing.

### 1.1 Four-Role SQLite Connection Topology & Lock Hygiene

Rather than serializing all database traffic through one connection mutex, River Pilot splits `threads.sqlite` into four distinct connection roles inside `river-pilot/crates/core/src/app.rs` and instruments every acquisition in `river-pilot/crates/core/src/store_lock.rs`:

```mermaid
flowchart TD
    Clients["Clients (Desktop / CLI / Phone / Peer)"] --> Session["session.rs Request Dispatch (Control vs Data Lanes)"]
    Session -->|"Interactive Reads & Paging"| Readers["Readers Pool (4 RO SQLite Conns + Condvar)"]
    Session -->|"Search / Pruning / Backfills"| Archive["archive RO Conn (progress_handler: 1,000 steps)"]
    Session -->|"30s JSONL/MD Export"| Archiver["archiver RO Conn (progress_handler: 1,000 steps)"]
    Session -->|"Mutating Actions"| Queue["queue.rs + agent.rs (Checked Witness + admit_turn)"]
    Queue -->|"Interactive Writes"| StoreLock["StoreLock (1 RW SQLite Conn + SpawnsForbidden)"]
    Projector["projector.rs + turn_rows.rs + purge.rs"] -->|"lock_fair() Chunked Writes"| StoreLock
    StoreLock --> WAL["threads.sqlite (WAL, auto_vacuum=INCREMENTAL, wal_autocheckpoint=0)"]
    WAL -->|"wal_hook + CommitTracker"| Checkpointer["WalCheckpointer OS Thread (2s quiet / 8s max / F_FULLFSYNC)"]
    WAL -->|"log::COMMITTED Notify"| Projector
    Queue -->|"Thread-Scoped Failures"| ErrorRouter["errors.rs (PeerKind::Failure + 10m Dedup / Notice / Opaque Refusal)"]
```

| Connection Role | Mode & Count | Workload & Concurrency Contract | Shutdown & Hygiene Guard |
| --- | --- | --- | --- |
| `store: StoreLock` | 1 RW (`parking_lot::Mutex<Store>`) | All mutations, atomic `BEGIN IMMEDIATE` / `SAVEPOINT` transactions, `ThreadCache` invalidation. | `SpawnsForbidden` RAII guard, `lock_fair()` for background tasks, `try_lock_for(timeout)` on shutdown, 160-bucket octave wait/hold histograms (`>= 100 ms` warn, `>= 5 ms` debug). |
| `reader: Readers` | 4 RO (`SQLITE_OPEN_READ_ONLY`) + `Condvar` | Sidebar projections, transcript paging, `projector`, `turn_rows` reads, `keep_awake` checks. | `StoreGuard` drops `MutexGuard` strictly *before* `ReaderNotify` signals `Condvar`; `HELD_READERS` thread-local detects nested same-pool borrows (panic in debug/test, warn-once in release). |
| `archive` | 1 RO (`TimedMutex<Store>`) | Search, pruning, edit totals, online backfills, replica catch-up. | `sqlite3_progress_handler` every `SHUTDOWN_CHECK_STEPS = 1_000` VM steps aborts cold-disk scans immediately when `agent.shutting_down()` flips true. |
| `archiver` | 1 RO (`TimedMutex<Store>`) | Dedicated 30 s thread JSONL/Markdown export (`records::archive_changed_shared`). | Isolated from `archive` so multi-second disk writes never stall search/catch-up; armed with `end_reads_at_shutdown`. |

Four structural lock-hygiene invariants prevent production deadlocks and starvation:

1. **`SpawnsForbidden` under DB locks:** Every `StoreGuard` and `TimedGuard` holds `forbid_spawns(site)` from `river-pilot/crates/core/src/store_lock.rs`, preventing any thread from spawning a subprocess while holding a SQLite lock (which otherwise wedges daemon shutdown if the child blocks).
2. **`HELD_READERS` nested-pool deadlock detector:** With a 4-connection reader pool, 4 threads each acquiring a second reader deadlock permanently. A thread-local `(pool_ptr, Location)` stack catches re-entrant pool borrows immediately.
3. **Debug lock-order enforcement (`STORE_LOCK_DEPTH`):** Asserts `!artifact_shares::shares_lock_held()` before acquiring any `Store`/`Reader` lock, enforcing a strict global lock hierarchy (`admit_unless_draining` / `SHARE_MUTATION_LOCK` -> `store.lock()` -> never `Shares -> Store`).
4. **Fair background yielding & bounded work:** Background writers (`projector.rs`, `turn_rows.rs`, `purge.rs`) acquire `StoreLock` via `lock_fair()` (`MutexGuard::unlock_fair`) so queued interactive requests always take precedence. Work is strictly chunked: `turn_rows` writes at most `16` rows per hold with `5 ms` pauses (deleting `turns_through` on chunk 1 and rewriting it on the final chunk so mid-fold crashes self-repair on boot); `projector` applies proportional rest (`REST = 3`, capping any hyperactive thread to `<= 25%` of fold time); `purge` caps each batch at `500` rows, `1 MiB`, and `20 ms`.

### 1.2 OS Boot-ID Sidecar, `synchronous=NORMAL` & Bounded `<= 10 s` Power-Loss Durability

Running SQLite in `PRAGMA synchronous = FULL` with APFS `F_FULLFSYNC` on every commit destroys interactive throughput; running `synchronous = NORMAL` blindly risks silent cross-boot WAL rollback causing replication sequence reuse with peers and windows. River Pilot solves both in `river-pilot/crates/core/src/store.rs`:

- **Initial Pragmas:** `busy_timeout = 5 s`, `auto_vacuum = INCREMENTAL` (on fresh DB), `wal_autocheckpoint = 0` (eliminating inline checkpoints under `StoreLock`), `journal_size_limit = 64 MiB`, `journal_mode = WAL`, `foreign_keys = ON`, and on macOS APFS `PRAGMA checkpoint_fullfsync = ON` (forcing real `F_FULLFSYNC` disk cache flushes during checkpoints).
- **OS Boot-Identity Sidecar (`<root>/store-boot-state`):** Persists `v1\nuuid:<id>\nopen|clean\n` using platform kernel boot identifiers:
  - Linux: `/proc/sys/kernel/random/boot_id`
  - macOS: `sysctlbyname("kern.bootsessionuuid")` (fallback: `kern.boottime`)
  - Windows: `NtQuerySystemInformation(SystemBootEnvironmentInformation /* 90 */)` 128-bit `BootIdentifier` GUID
  - **Recovery semantics:** Under `synchronous = NORMAL`, same-boot process kills (`SIGKILL` / `TerminateProcess`) retain all committed WAL frames in the OS page cache, so `Store::open` preserves `log_self.generation` and resumes normally. If `store-boot-state` shows `open` from a *different* boot (kernel panic / power loss) or `Corrupt`, `Store::open` stays in `synchronous = FULL` (+ `fullfsync = ON` on macOS), executes `log::forget(&tx)` to rotate `log_self.generation` (forcing all peers and clients to rebase cleanly instead of colliding on rolled-back log sequences), runs `PRAGMA wal_checkpoint(TRUNCATE)` if corrupt, flushes a fresh `(current_boot, open)` marker, and only then switches to `synchronous = NORMAL`.
- **Off-Writer-Path `WalCheckpointer` Thread:** A dedicated `"river-pilot-wal-checkpoint"` OS thread wired to SQLite's `wal_hook` via a lock-free `CommitTracker` (`dirty`, `commits`, `checkpointed_pages`, `active_writers`, `shutdown_fenced`) enforces `WalCheckpointPolicy::production()`:
  - `quiet_delay = 2 s` (coalesces write bursts)
  - `max_dirty_window = 8 s` (hard upper bound so OS-crash rollback stays `<= 10 s`)
  - Immediate wake when newly appended WAL frames `pages - checkpointed_pages >= 1_000` (`~4 MiB`)
  - Exponential retry backoff `250 ms -> 2 s` with `busy_timeout = 100 ms`
  - **Pinned-reader safety fallback:** If a long-lived reader prevents `PRAGMA wal_checkpoint(PASSIVE)` from resetting WAL frame 1 (`partial == true`), `WalCheckpointer` directly `fsync`s `threads.sqlite-wal` (`sync_data()` + one-time Unix parent dir `sync_all()`) so the `<= 10 s` power-loss durability bound holds without blocking readers.
- **Irreversible Cross-Host Durability (`with_durable_commit`):** Around irreversible boundaries (`delete_thread`, `delete_warp`, acknowledged peer/team outbox receipts), the writer temporarily elevates `PRAGMA synchronous = FULL` (+ `fullfsync = ON` on macOS) so `-wal` reaches stable media *before* `-shm` exposes the commit to concurrent reader connections, unconditionally restoring `NORMAL` on exit or error.
- **Clean Shutdown Fence (`checkpoint_for_shutdown`):** Stops `WalCheckpointer`, sets `shutdown_fenced = true` (SeqCst), confirms `active_writers == 0`, switches the writer to `PRAGMA query_only = ON`, runs `PRAGMA wal_checkpoint(PASSIVE)` with `SHUTDOWN_CHECKPOINT_TIMEOUT = 250 ms` (falling back to direct `sync_wal_file` + `threads.sqlite` `sync_all()` if pinned), and writes `clean` to `store-boot-state` only if `commits` did not advance and `active_writers == 0`.
- **OS Advisory Lock (`store.lock`):** `HeldLock::drop` calls explicit `file.unlock()` *before* closing the FD on Unix (preventing a concurrently forked child from keeping the flock alive until `exec`). On Windows, where byte-range locks are mandatory, it locks a 1-byte sentinel at `u64::MAX - 1` so other processes can still read the holder description prefix `"{who} (pid {pid}), {doing}\n"`.

### 1.3 Dynamic `PRAGMA user_version` Rollback Fencing & Sidecar Configs

To guarantee safe binary downgrades without corrupting state or silently bypassing newer security invariants, River Pilot pairs dynamic SQLite version fencing (`river-pilot/crates/core/src/store.rs`) with sidecar TOML isolation (`river-pilot/crates/core/src/config.rs`):

| `PRAGMA user_version` | Active Condition Raising Fence | Security / Correctness Invariant Protected | Downgrade Behavior |
| --- | --- | --- | --- |
| `2` | Baseline schema (default when quiescent) | Core thread/item/event/log schema | Openable by all current & N-1 builds |
| `3` | Non-purged thread has `flags` or `peer_outbox` has `sourceFlags` | Privacy flag filtering across peers | Drops back to `2` when flags clear |
| `4` | `events_archive` cold segments present | External compressed event segment lookup | Drops back once segments rehydrated/purged |
| `6` | `local_only` private thread/outbox rows exist | Prevents older builds from replicating private threads | Drops back when `local_only` rows clear |
| `7` | Active rows in `deferred_retirements` (`placement_undo`) | 5-minute reversible retirement window | Drops back after `finalize_due` clears rows |
| `8` | `maintenance(task='team_shares_active', done=1)` | Active P2P team share grants | Drops back when all shares revoked |
| `9` | Unsettled `Caller::ExternalTeam` or undelivered external reply | External turn isolation & durable reply delivery | Drops back once replies settle & deliver |
| `> 9` | Future binary | Fail-closed refusal on open | Explicit error naming older binary |

Because `config.toml` and `hosts.toml` use `#[serde(deny_unknown_fields)]`, every newer feature writes to its own sidecar file (`chat.toml`, `sidebar.toml`, `memory.toml`, `updates.toml`, `connections.toml`, `shared-hosts.toml`, `iroh-hosts.toml`, `iroh-links.toml`, `team-sharing.toml`, `team-peers.toml`) so rolled-back binaries continue booting cleanly. In particular, `shared-hosts.toml` is separated from `hosts.toml` so an older build can never accidentally treat a shared team daemon as a trusted personal peer.

### 1.4 Single Turn Gate, Compile-Time `Checked` Witness & Exhaustive Replay Safety

River Pilot turns subtle multi-client concurrency hazards into compiler-enforced invariants across `river-pilot/crates/core/src/agent.rs`, `river-pilot/crates/core/src/queue.rs`, and `river-pilot/crates/core/src/session.rs`:

1. **Single Lowest-Level Turn Gate (`Agent::admit_turn`):** Every turn trigger (queued user prompt, crash resume, restart notice, peer wake, external team turn) must pass `Agent::admit_turn` under `store.lock()` before private `count_admission` increments `admissions`. Checks execute in fixed order: `stop_epoch == epochs.stops` -> `kill_epoch == epochs.kills` -> `!thread.queue_paused` -> `team_sharing::authorize_external_team_turn`.
2. **Compile-Time `queue::Checked` Typestate Witness:** Only `queue.rs` can mint `Checked::after_checks(thread)`, strictly *after* every validation check that could reject an action has succeeded. `Agent::release_queue(&mut store, checked, epochs)` consumes `Checked` by value and clears `queue_paused`, `stopped_by_all`, `interrupted_by_all`, and `stopped_by_user` *only* if `stop_epoch(id) == epochs.stops`. This mechanically enforces all six Stop/Stop-All invariants (a rejected action can never lift Stop All's pause; every Stop wins over anything read before it via `Epochs { stops, kills }`; no `Running` state exists without a live turn or reservation).
3. **Exhaustive `Request::replay()` & `command_receipts`:** `Request::replay()` and `action_replay()` forbid wildcard match arms — every RPC variant and every `Backend`/`Workflow` method must explicitly declare `Replay::Safe` or `Replay::Unsafe` (with undeclared string methods failing closed via `refuse_undeclared`). `Request::only_while_connected()` blocks stale reconnect replays for ephemeral UI flows (`SuggestNextMessage`, `SimulatorConsent`, `PhonePairOffer`). Idempotent phone/client gestures carry freshness-checked receipts in `command_receipts` (and `PlaceWithUndo`/`UndoPlacement` synthesize deterministic `"{label}:{token}"` receipts from gesture timestamp `at`).
4. **Streaming Fast Path & Crash Recovery:** Steady-state 33 ms updates to already-running items execute `store.update_running_item` directly without deserializing the `Thread` JSON or emitting `log` triggers. On unclean shutdown, `Store::open` strips transient fields, resets `sending` messages to `queued`, marks interrupted turns `Disconnected` (preserving active `requests` when `resumes == true`), and `app::start` runs `sleep::resume_interrupted` synchronously *before* accepting clients so UIs never flash spurious Resume buttons.

### 1.5 Three-Tier Agent-Directed Error Routing

River Pilot replaces status-bar toast spam with a three-tier routing doctrine in `river-pilot/crates/core/src/errors.rs`:

- **Tier 1 — Thread-Scoped Operational Errors -> Agent Inbox (`PeerKind::Failure`):** Operational failures tied to a thread route into `peer_inbox` with `from = "river-pilot"` and `kind = PeerKind::Failure`, waking the agent so it self-remediates or explains the issue in-thread. A 10-minute dedup map (`REPEAT_WINDOW = 600 s`, rolled back if `post_peer` fails) suppresses infinite self-wake loops.
- **Tier 2 — Storage / I/O / JSON Internals -> Scrubbed Log + Opaque Refusal:** `errors::refusal` walks the error chain; any `rusqlite::Error`, `std::io::Error`, or `serde_json::Error` logs the credential-scrubbed cause internally and returns the single constant `INTERNAL_FAILURE` (`"River Pilot could not complete that. Details are in the daemon log."`), preventing raw schema/path leakage across RPC boundaries.
- **Tier 3 — User-Actionable Only -> `Notice` Cards:** UI `Notice` cards are reserved exclusively for issues requiring human action (provider sign-in, credentials, updates, startup config diagnosis via `errors::diagnose`), carrying structured CTA targets, replacing in-place per `account`, and auto-withdrawing upon recovery.

---

## 2. Daemon Lifecycle, Zero-Lost-Thread Upgrades & Core-Free Self-Healer

Upgrading an autonomous multi-host daemon without interrupting in-flight agent turns, breaking connected desktop clients, or bricking unattended remote machines requires separating runtime execution (`river-pilot/crates/daemon`) from a zero-core-dependency healer (`river-pilot/crates/installer`).

### 2.1 Supervision Topologies & Zero-Lost-Thread Upgrade Handshake

| Platform / Mode | Daemon Supervisor | Self-Healer / Updater | Special Safety Controls |
| --- | --- | --- | --- |
| macOS Desktop | LaunchAgent `ai.river.pilot.daemon` (`KeepAlive: !SuccessfulExit`) | LaunchAgent `ai.river.pilot.installer` (hourly + `RunAtLoad`) | `retire_replaced` + `stale::sweep` (`plutil` verified); refuses reload during `store.migration.json` |
| Linux Headless Daemon | `systemd --user` (`Restart=always`, `2s`, `OOMPolicy=continue`, `TimeoutStopSec=120`) | `systemd --user` timer (`Persistent=true`) | 64-bit FNV-1a hashed second (`<hostname>\n<home> mod 3600`) prevents fleet prompt-cache thundering herd |
| Linux `.deb` / `.rpm` | Window / systemd daemon | Disabled via `bundle.json` (`RiverPilotPackageManager`) | `adopt` / `heal` never mutate `/usr/lib/river-pilot` |
| Windows Desktop | Pure-Rust `supervise` (`CreateProcessW`, `bInheritHandles = 0`, Named Events) | On-demand in-app `apply --drain` | `UserOnlySecurity` Named Pipes (`\\.\pipe\river-pilot-<slug>-<hash32>`), `PinnedWindowsProcess` creation-time guard |
| Container / No-systemd | `sh` restart loop (`2s -> 60s` exponential backoff) | Manual / SSH `daemon install` | `spawn_started` stdout-EOF barrier; `descends_from` anti-self-stop guard |

The upgrade lifecycle coordinates four mechanisms — **Swap Guard**, **Connection-Lifetime Drain**, **Kernel `ExitWatch` Handover**, and **Post-Runtime WAL Checkpoint**:

```mermaid
sequenceDiagram
    participant Healer as "river-pilot-installer (core-free)"
    participant OldD as "Old Daemon (pid N)"
    participant Store as "store.lock + threads.sqlite"
    participant NewD as "New Daemon (pid M)"

    Healer->>Healer: "Verify minisign + Team ID + BuildOrder + SwapGuard (candidate <= client linkLevels)"
    loop "Up to BUSY_WAIT (30m), poll every 10s (6h cooldown if forced)"
        Healer->>OldD: "status (outside installer lock)"
        OldD-->>Healer: "threads.turns == 0"
    end
    Healer->>OldD: "Open control socket: drain"
    OldD->>OldD: "agent::drain(core) + checkpoint_wal_passive()"
    OldD-->>Healer: "{ draining: true } (held for socket lifetime)"
    Healer->>OldD: "Re-verify status: turns == 0"
    Healer->>Healer: "Atomic swap (renameatx_np/renameat2 RENAME_EXCHANGE or symlink .current.tmp)"
    Healer->>OldD: "SIGTERM (or Windows Named Stop Event)"
    OldD->>Store: "mark_stopping() -> 'river-pilot-daemon (pid N), stopping'"
    OldD->>OldD: "Tear down peers, notify phones (4006), unlink socket iff (dev,ino,ctime,O_PATH) matches"
    NewD->>Store: "Start -> Exclusive::try_acquire -> sees Holder::Stopping(pid N)"
    NewD->>OldD: "Arm kernel ExitWatch (pidfd_open / kqueue NOTE_EXIT / OpenProcess) + re-verify holder"
    OldD->>OldD: "drop(SessionRuntime) -> drop(main Tokio runtime)"
    OldD->>Store: "checkpoint_for_shutdown (250ms PASSIVE / sync_wal_file) -> store-boot-state=clean -> unlock()"
    OldD-->>NewD: "ExitWatch wakes (0 polling)"
    NewD->>Store: "Exclusive::acquire + open SQLite + resume queued/interrupted turns"
    Healer->>NewD: "Observe active(running) & NRestarts==0 for 30s -> promote_installer() or rollback()"
```

Key operational invariants in `river-pilot/crates/daemon/src/run.rs` and `river-pilot/crates/installer/src/daemon.rs`:

- **Connection-Lifetime `drain` Gate:** Holding `drain` blocks new turn admissions while continuing to queue incoming messages and peer events. Because drain lifetime is bound to the control socket FD, if the updater crashes mid-upgrade the OS closes the socket and immediately releases drain. If `BUSY_WAIT` (`30 min`) expires with running turns, Linux heal enforces a `6 h` cooldown (`COOLDOWN_SLACK = 10 m`) since the last forced restart under turns before interrupting.
- **Swap Guard ("Client first, never daemon first"):** Both SSH provisioning (`river-pilot/crates/daemon/src/swap_guard.rs`) and hourly heal run `swap-check --level` on the candidate binary and check every connected client/peer in `status["clients"]` (`name`, `linkLevel`). If any connected client speaks a lower `linkLevel`, the upgrade pauses (`Waiting::LinkLevel` with `held_by`) rather than stranding active windows.
- **Detached Upgrade Over Iroh (`run_detached_over_iroh`):** Stopping a remote daemon tears down its `river-pilot/ssh/1` tunnel mid-command. Activation splits into Phase 1 (synchronous prep + `RIVER_PILOT_DETACHED <op_id>` + spawning a `trap '' HUP` detached subshell sleeping `1 s` before `stop -> ln -sfn -> start` and atomically writing `.op-<id>.json`) and Phase 2 (idempotent read-only polling until the completion marker appears).
- **Socket & Lock Handover Hygiene:**
  - `SocketGuard` captures `(dev, ino, ctime, ctime_nsec)` plus a Linux `O_PATH | O_NOFOLLOW | O_CLOEXEC` pinned FD, unlinking the socket path only when all four metadata fields still match.
  - `another_apps_daemon()` and `this_build_serves()` prevent multi-flavor collisions and double-start loops using `sha256_hex(exe)[..16]`.
  - Control socket explicitly refuses `"stop"` commands (`run.rs`), enforces peer UID + external-team isolation checks, and runs on a dedicated 2-worker `SessionRuntime` so pings never stall behind `StoreLock`.
  - `checkpoint_for_shutdown()` executes *strictly after* `drop(runtime)` so no background Tokio task can commit after `store-boot-state` transitions to `clean`.
  - `panic_hook.rs` installs a lock-free, OOM-safe credential-scrubbing panic handler writing directly via `writev` / `WriteFile` before argument parsing; `bg_verify_sweep.rs` cleans stale `.threads.sqlite.bg-verify-*` snapshots only when `.owner` shows a *different* boot ID AND an exclusive `flock` with `(dev, ino)` verification succeeds.

### 2.2 Core-Free `river-pilot-installer`, Pure `decide.rs` & Cryptographic Trust

`river-pilot/crates/installer` intentionally **does not link `river-pilot-core`**, guaranteeing self-healing and rollback survive catastrophic core or schema regressions:

- **Pure ~50-Line Recovery Policy (`river-pilot/crates/installer/src/decide.rs`):** Evaluates `(transaction, facts)` with `HEALTH_TIMEOUT = 120 s`, `LAUNCH_TIMEOUT = 60 s`, and `CRASH_LIMIT = 2` into `Commit | Abandon | Wait | Rollback(NeverLaunched | Crashed | Unresponsive) | Missing`. While `facts.migrating` is true (pre-daemon store copy), running launches return `Wait` and `touch_launch()` advances `launched_at` under a dedicated `HealthLock` (separate from the installer `Locked` mutex to prevent deadlock with `apply`).
- **4-Tier Local-First Build Ordering & `go_back` Gate (`order.rs`, `install.rs`):** `BuildId` is strictly 15 ASCII bytes (`YYMMDD-COMMIT8`). `order()` resolves equal build/commit, different `YYMMDD`, or distinct same-day `RiverPilotBuildTimestamp` with **0 API calls**, falling back to streaming GitHub `/compare` (parsing only top-level `.status` in O(1) memory) only on tied same-day timestamps. Extracted signed bundle timestamps are cross-checked against manifest metadata to block unsigned downgrade spoofing. Explicit downgrades require a matching `state.go_back` `(build, channel, from == installed)` and never auto-activate during hourly `heal`.
- **Cryptographic Verification & Atomic Bundle Swaps:**
  - Embedded minisign key `updater.pub` (key ID `6127A035EE4CD529`) + `ROTATION_PUBLIC_KEYS` for zero-downtime key rotation; macOS additionally pins Apple Developer ID `team_sha256` and runs `codesign --verify --deep --strict`, `xcrun stapler validate`, and `spctl --assess --type execute`.
  - Downloads enforce HTTPS-only GitHub release host confinement (`github.com`, `api.github.com`, `*.githubusercontent.com`), `<= 5` redirects, and `1 GiB` archive / `4 MiB` metadata caps. `install.sh` validates every `tar` archive entry via an `awk` script rejecting path traversal, escaping symlinks, and case-insensitive collisions before extraction.
  - Unix bundle swaps execute a single atomic `renameatx_np` / `renameat2` (`RENAME_EXCHANGE`) inside a same-mount staging slot (`meta.dev()` + Linux `statx(MNT_ID)`). Windows executes a 3-rename swap (`app -> .swap-backup`, `staged -> app`, `.swap-backup -> staged`) preserving NSIS `uninstall.exe`, with deterministic `recover_interrupted_swap()` on startup and a 14-step `~400 ms` NTFS sharing-violation retry schedule on state reads.
- **Signed Static CDN Pointers Cross-Checked Against Live GitHub (`cdn_pointer.rs`, `cdn_publish.rs`):**
  - Verifies the minisign `.minisig` *before* JSON parsing (`Policy::none()` no redirects, `64 KiB` JSON / `8 KiB` sig, `<= 14 d` validity, `<= 300 s` future skew).
  - **Steady-state zero-GitHub contract:** When `installed == pointer.build`, makes **zero** GitHub API calls. Whenever a build *would* change, `verify_against_github()` cross-checks live GitHub; if GitHub diverged (e.g., an emergency rollback), the client ignores the stale CDN pointer and follows GitHub, failing closed if GitHub is unreachable.
  - Self-promotion (`promote_installer`) updates `river-pilot-installer` only *after* the new daemon survives its 30 s `observe()` window and the candidate installer passes `--version`, `supports direct-https`, and `status --daemon` against a scratch `HOME`.

---

## 3. Multi-Host Networking, Unified Iroh QUIC & Zero-Server P2P Team Sharing

River Pilot replaces cloud relay dependencies with a single process-wide Ed25519 Iroh QUIC endpoint (`river-pilot/crates/net`) serving personal host replication, mobile sync (detailed further in [04 — Onboarding, Away-From-Desk & Mobile Spec](./04-onboarding-away-from-desk-and-mobile-spec.md)), SSH tunneling, and zero-server teammate collaboration.

### 3.1 Single-Endpoint Multi-ALPN Multiplexing & Three-Tier Admission

Every daemon binds **at most one `river_pilot_net::Endpoint`** per process (enforced via `BOUND: HashSet<EndpointId>` because two endpoints sharing one key go deaf behind an Iroh relay). Its 32-byte Ed25519 key resides in `<root>/iroh.key` (`0600`, zeroized on `Drop`, macOS Time Machine excluded via hand-rolled `bplist00` xattr) paired with `<root>/iroh.key.host` so legacy full resets automatically invalidate stale keys.

Four ALPNs share this single endpoint, with `river-pilot/team/1` and `river-pilot/phone/1` dynamically hot-mounted via `Endpoint::add_protocol` / `remove_protocol` without restarting the endpoint or dropping existing sessions:

```mermaid
flowchart LR
    Internet["Direct UDP / LAN / NAT / Relays"] --> Retry{"Direct & !validated?"}
    Retry -->|"Yes (room available)"| QRetry["QUIC Retry Token (15s TTL)"]
    Retry -->|"No room & relays configured"| Drop["incoming.ignore() (Drop Unanswered -> Preserves Dual-Path Relay)"]
    QRetry --> Pools["3-Tier Admission + 10s STEP_DEADLINE + 1 MiB BEFORE_WELCOME_WINDOW"]
    Internet -->|"Relayed"| Pools
    Pools -->|"Pool::Paired (4/id relay, 4/id unwelcomed)"| Phone["ALPN: river-pilot/phone/1 (P-256 EKM + Sync Engine)"]
    Pools -->|"Pool::Paired"| Link["ALPN: river-pilot/link/1 (hello.host==granted -> Local Socket)"]
    Pools -->|"Pool::Paired"| Ssh["ALPN: river-pilot/ssh/1 (127.0.0.1:sshPort TCP_NODELAY)"]
    Pools -->|"Pool::Team (16/4 hs, 64/4 live conns)"| Team["ALPN: river-pilot/team/1 (Dynamic Hot-Mount)"]
    Pools -->|"Pool::Stranger (16 global)"| Pair["Pairing Only (Phone QR / Team 6-Digit Code)"]
```

| Admission Control | Exact Limit | Security / Availability Purpose |
| --- | --- | --- |
| `HANDSHAKES` / `SOURCE_HANDSHAKES` | `16` global / `4` per IPv4 or IPv6 `/64` | Bounds direct + stranger handshake CPU/state; IPv4-mapped IPv6 normalized to IPv4. |
| `PAIRED_HANDSHAKES` | `4` per paired `EndpointId` (outside `HANDSHAKES`) | Internet scanners or noisy teammates can never starve personal phones or hosts over relay. |
| `TEAM_HANDSHAKES` / `TEAM_CONNECTIONS` | `16` global (`4`/id) hs; `64` global (`4`/id) live | Isolates teammate traffic into `Pool::Team`; slot transfers atomically on `welcome()`. |
| `STRIKES` / `COOL_OFF` / `STRIKE_TABLE` | `8` failures / `60 s` / `1_024` LRU entries | Rate-limits direct abuse; only *locally generated* TLS alert `120` is exempt (spoofed remote close is not). |
| `BEFORE_WELCOME_*` / `STEP_DEADLINE` | `1` bidi, `0` uni, `1 MiB` window, `10 s` deadline | Enforced via both QUIC flow control and `Metered` `AsyncRead` before any app-layer auth. |
| Dual-Path Preservation | `incoming.ignore()` when direct pool full | Never sends Retry or Refuse when full + relays enabled, avoiding killing the peer's concurrent relayed dial. |
| Relay Spoofing & Duplicate Dial | `relay_claim_holds()` + `end_earlier_handshakes` | Verifies TLS `EndpointId` matches relay claim (`4003 BAD_HELLO` on mismatch); aborts stale earlier dials immediately. |

Deterministic QUIC application close codes (`river-pilot/crates/net/src/close.rs`) govern client state transitions without heuristics: `4001 NOT_PAIRED` (`revoked`/`reset`), `4002 CODE_REFUSED` (`expired`/`used`/`unknown`), `4003 BAD_HELLO`, `4004 PHONES_OFF`, `4005 REFUSED_ON_COMPUTER` (`denied`/`leaked`), `4006 RESTARTING` (immediate redial), `4007 CANCELLED`, `4008 REVOKED`, `4009 NOT_LINKED` (fallback `link/1 -> ssh/1`), `4010 TEAM_REVOKED`, `4011 TEAM_OFF`, `1011 RETRY` (no strike), and `1013 RESYNC`. On shutdown, `Endpoint::shut` spawns a dedicated OS thread (`river-pilot-net-shut`) to drop the final `iroh::Endpoint` handle off-runtime so `netwatch` releases UDP descriptors synchronously before immediate restart re-bind.

### 3.2 Split Control/Data `link` Protocol, Shell-Agnostic SSH Bootstrap & `PEER_TAIL`

Personal multi-host links (`river-pilot/crates/core/src/link/*`) separate every dialed host into two supervised streams — `Role::Control` (RPC calls, replies, focus, `1 s` pings) and `Role::Data` (streaming events, deltas, change-log batches, bulk RPC replies) — following a self-healing 3-step transport ladder:

1. **Native Iroh (`river-pilot/link/1`):** Opens Control and Data bidi streams over a single pooled QUIC connection. Native grants live in `iroh-links.toml` and remain valid *only while* `iroh-hosts.toml` holds a matching `(endpoint, addedAt)` entry (preventing stale native grants after an older binary disallows and re-allows a host). `LinkProtocol` verifies `is_link_hello(&first, &granted_host)` (resetting spoofed/window hellos with `NOT_A_LINK`), supersedes stale connections with `4006 RESTARTING`, and verifies local socket peer UID + PID (`peer_cred()` / `GetNamedPipeServerProcessId`) before bridging.
2. **SSH-over-Iroh (`river-pilot/ssh/1`):** Automatic fallback on TLS `no_application_protocol` or `4009 NOT_LINKED` (cooling down `NATIVE_RECHECK = 10 min`). OpenSSH invokes `ProxyCommand='<exe> iroh-proxy --endpoint <id> --host <host> --socket <sock>' -o ProxyJump=none -o StrictHostKeyChecking=yes`; `SshProtocol` forwards strictly to `127.0.0.1:<sshPort>` with `TCP_NODELAY` (finishing rather than resetting the QUIC stream on `ECONNRESET` if `forwarded > 0` so SSH banners are never truncated).
3. **Direct SSH Fallback (`fallbackSsh = true`):** If Iroh fails *before* `RIVER_PILOT_READY`, `FallbackState.use_direct` atomically flips both Control and Data halves (preventing split transports) and switches to direct SSH in `500 ms`. SSH host-key or authentication failures latch `iroh_refused = true` so fallback does not loop.

**Login-Shell-Agnostic SSH Execution (`river-pilot/crates/core/src/ssh.rs`):** Every remote bootstrap script is prefixed with `# river-pilot\n`, base64-encoded, and executed as `exec sh -c '<decoder>' sh '<base64>'`. Because only single-quoted ASCII without quotes, backslashes, bangs, or newlines reaches the login shell, it works identically on `sh`, `bash`, `zsh`, `fish`, `csh`, `tcsh`, `nushell`, and `elvish`. The inline decoder tries `base64 -d`, `base64 -D` (macOS), and `openssl base64 -d -A`, validating the `# river-pilot` header before executing. Scripts emit `RIVER_PILOT_READY` before starting the `10 s` application handshake timeout; mutating scripts use `ready_with_ack` blocking on stdin for `GO\n` so a lost `READY` never causes double-execution on fallback.

**RTT-Adaptive Credit Flow Control & `PEER_TAIL` Replication:**
- **Adaptive Byte Window (`link/serve.rs`):** Initial `DATA_WINDOW = 32 KiB` (client sends `DataMsg::Credit` every `8 KiB`), bounded to `[64 KiB, 1 MiB]`, targeting `QUEUE_TARGET = 200 ms` against a `10 s` sliding `best` RTT (growing linearly when `rtt <= best + max(best/2, 200 ms)`, shrinking `* 4 / 5` on congestion). `Pong` bypasses the byte window via `biased;` select; `prefer_frames` interleaves one live event ahead of consecutive bulk replies; `Outbox` coalesces up to `20_000` whole-state frames per thread (`100 ms` selected, `1 s` background) before emitting `Resync`.
- **Client Backpressure & Sleep Recovery (`link/client.rs`):** Peer Data frames queue into a single FIFO applier capped at `MAX_PEER_FIFO_BYTES = 8 MiB` (`64` items / `2 MiB` decoded batch) releasing `Credit` only *after* SQLite application completes. Comparing `SystemTime::elapsed()` vs `Instant::elapsed()` detects OS sleep (`SLEPT_AFTER = 5 s`), immediately cycling peer links cleanly; `Control` replies cache for `REPLY_CACHE = 120 s` keyed by `(ClientId, CallId)` so safe replays deduplicate and unseen unsafe calls fail closed with `REPLAY_UNKNOWN`.
- **`PEER_TAIL` + `reads_through` (`peers.rs`, `sync.rs`, `peer_rows.rs`):** Instead of copying all remote transcripts into the hub's `threads.sqlite`, the owner suppresses broadcast spam (streaming only the focused thread plus `tools`, `compacting`, `threadDeleted`, `approval`/`question`/`system`) and emits lightweight `river-pilot-peer-head` notices (`50 ms` settle, `30 s` repeat). The hub pulls incremental `sync::replica` pages (`60 KiB` tail / `256 KiB` boot, keyed by `peer_cursors(host, generation, seq, flags)` with capability digests and per-process HMAC `BootTailKey` boot-tail cursors to prevent probing withheld private rows), serves full transcript pages live via `owner_page`, and caches the newest 20 folded turns per thread in `<root>/peers/<host>.sqlite` (`64 MiB` byte-budgeted cache). `HUB_LOCAL` UI fields (`position`, `draft`, `scroll`, `scrollAnchor`, `hubRev`) are never overwritten by owner updates.

### 3.3 Zero-Server P2P Team Sharing (`river-pilot/team/1`)

Team sharing (`river-pilot/crates/core/src/team_sharing/*`) enables direct, mutual-Ed25519 collaboration between independent users' daemons with zero central server, backed by `team-sharing.toml`, `team-peers.toml` (host-ID stamped, max `256` peers, mirrored in a zero-I/O `Arc<RwLock<HashSet<EndpointId>>>`), and `<root>/team-sharing.sqlite` (8 tables including `team_shares`, `team_share_acl`, `team_share_revocations`, `remote_routes`, `remote_request_routes`, and `team_reply_outbox`):

1. **Zero-Server 2-Step Pairing:** Offerer generates an unbiased CSPRNG 6-digit code (`< 4_294_000_000` rejection sampling, `10 min` TTL) in `river-pilot://team-pair?endpoint=...&code=...`. Joiner dials `river-pilot/team/1` (`Pool::Stranger`); offerer verifies the code in constant time (`aws_lc_rs`), burns the offer after `5` failed attempts (`5` per peer per `10 min`), calls `conn.heard()`, and waits for local human confirmation (`team.pair.confirm`). Single-use on both Allow and Deny.
2. **Single-Source Zero-Oracle Authorization & Post-Snapshot WAL Re-Check (`auth.rs`):**
   - `evaluate_share_access` is the sole choke point for both inbound reads and external turns (`authorize_external_team_turn` at turn start and every tool call).
   - **Zero existence oracle:** Coverage is evaluated *before* thread eligibility, collapsing missing, blocked, unauthorized, and revoked targets into a single opaque `("not_found", "Unavailable")` wire code; clients map wire codes strictly to static strings (`map_remote_error`), discarding remote error text to block prompt injection.
   - **Read vs. Write asymmetry:** `Read` traverses up to `64` eligible ancestor threads (`share_covers_thread_with_ancestry`); `Write` requires direct thread/warp coverage so sharing a parent never grants write access to delegated children. `delegate = true` threads are hard-capped read-only externally.
   - **4-Point Revocation & Post-Snapshot Re-Check:** `on_hello` checks authorization before `welcome()`, re-checks after `TeamLines::insert()` (closing TOCTOU with `team.peers.remove`), and `on_rpc` re-checks before and inside `spawn_blocking`. `ExternalTeamAuthContext::run_verified_read` executes reads inside one SQLite read snapshot, closes it, re-opens live committed config + `team-sharing.sqlite`, and re-verifies authorization *before* returning any bytes.
3. **256 KiB Deny-by-Default Projection DTOs & `<external-team-context>` Framing:**
   - Transcripts project *only* `user` and `assistant` items (stripping `system`, `peer`, `reasoning`, `tool`, `error`, `approval`, `question`, `cwd`, `worktree`, `draft`, `prs`, and uncovered parent/child links); journals project only `milestone`, `plan`, `brief`, and `request_settled` (`id`, `at`, `kind`, `text` only).
   - Hard wire cap `256 KiB` (`224 KiB` payload budget) with binary-halving truncation and `truncated: true`.
   - Every external payload entering an agent turn is wrapped in `<external-team-context kind="..." peer="..." share="...">...</external-team-context>` with attribute sanitization, case-insensitive/whitespace-tolerant tag escaping (`&lt;`), and local mention neutralization (`](item:` -> `] (item:`, `](thread:` -> `] (thread:`).
4. **Isolated External Turns, Git Checkout Sandboxing & Durable Reply Outbox:**
   - External requests cap text at `64 KiB`, derive deterministic UUIDv5-shaped SHA-256 request IDs for idempotency, commit via `with_durable_commit`, and queue strictly via `Delivery::Queue` (never `Steer`). External turns never share a live session with owner turns (`TurnShape.external_team`) and are restricted to a 6-tool allowlist (`read_thread`, `read_brief`, `read_file`, `view_image`, `edit_file`, `write_file`; zero shell/search/git/host tools).
   - Before any mutating external tool runs, `fence_unsandboxed_git_and_drain_async` drains overlapping background Git inspections (up to `35 s`) and crash-atomically records the checkout + canonical `.git` common dir in `<root>/sandboxed-checkouts.json` (`write -> sync_all -> rename -> dir sync_all`), keeping unsandboxed Git helpers permanently disabled even after revocation or thread deletion.
   - Settled replies (`<= 12 KiB`) enqueue in `team_reply_outbox`; a background worker re-verifies `reply_still_authorized_async` *twice* (before dial and before `write_frame`), and the receiver commits the reply via `with_durable_commit` *before* marking `remote_request_routes.state = "delivered"`.

---

## 4. Six-Tier Verification Pyramid, Telemetry & Supply-Chain Hygiene

River Pilot verifies multi-process, multi-OS durability and security with zero retries, zero fixed sleeps, and zero silent host-state leakage (`river-pilot/scripts/*`, `river-pilot/apps/desktop/scripts/*`, `river-pilot/crates/core/src/*_tests.rs`).

| Tier | Cadence & Scope | Concrete Enforcement & Meta-Verification |
| --- | --- | --- |
| **1. Static Compiler & Supply-Chain** | Every PR / Merge Queue | Clippy `disallowed-methods` / `disallowed-types` banning raw `Command::new` & 7 `kill`/`killpg` APIs + 21 filesystem mutation bans in `crates/core/clippy.toml` (confining resets to `reset_fs.rs`); offline throwaway-crate meta-test `river-pilot/scripts/test_spawn_lint.py`; `gitleaks` (`--diff-merges=first-parent`) + seeded blast-radius meta-test `test_scan_secrets.py`; YAML cache-save audit `test_cache_saves.py`; Linux-hosted macOS linting via `cargo-zigbuild`; 14-license parity across `deny.toml`, `about.toml`, and `check-licenses.mjs`; REUSE 3.3; 7-language CodeQL. |
| **2. Headless Core, Harness & Daemon** | Every PR (`cargo-nextest`, 0 retries) | 136 core test modules + 50 daemon integration binaries + doc tests; dual-layer host pollution traps (`RIVER_PILOT_HOME` canary + 5 logged PATH shims: `systemctl`, `systemd-run`, `launchctl`, `loginctl`, `busctl` + `refuse_unsealed` exit 97); `ETXTBSY`-proof `executable()` fixture; real `systemd --user` OOM cgroup test with `sudo swapoff -a`; dual vendor sign-in feature matrix (`openai` vs `""`). |
| **3. Deterministic Desktop E2E** | Nightly 8-Shard Linux + On-Demand macOS | 154 WebdriverIO specs (`retries = 0`, `bail: true`, LPT runtime-balanced shards, `/dev/shm` `TMPDIR`, per-scenario `Xvfb`, non-ephemeral loopback port allocator, JSONL executed-test receipts, bidirectional `scenario-env.test.ts` allowlist lock); **two-sided HTTP fixture gates** (`GET/POST/PUT /test/gates/<name>`); TCP-like `link-proxy` faults (`blackhole`/`stall`/`delay`/`rate-kbps`); macOS Swift `NSWorkspace` focus-steal killer (`watch-test-focus.swift` + `focus-guard.mjs`) + `window.__riverPilotClipboardViolations` check. |
| **4. Adversarial Fuzzing, Chaos & Load** | PR + On-Demand Stress | `hardening_tests.rs`: zero-dep `SplitMix64` fuzzing across parsers/sanitizers/redaction/HID/histograms, exhaustive prefix truncation + 64 bit flips on compressed `events_archive_segments`, multi-thread store rollback + `PRAGMA integrity_check` chaos, symlink/FIFO confinement; `approval_grant_tests.rs`: SQLite `BEFORE UPDATE` trigger fault injection proving lock release before `errors::internal`; `big_host_load_tests.rs`: 3,000 retired threads, 11×25k-item threads, 3,800 PRs, 27 streaming workers, 4 MiB `sync_all()` pressure, 2-worker Tokio starvation guard. |
| **5. Rootless Linux Netns & N-1 Matrix** | Nightly (`network-tests.yml`) | Re-execs inside unprivileged `bwrap --unshare-user --unshare-net --unshare-pid` building 6 namespaces (`wan`, `natd`, `daemon`, `natp`, `natc`, `phone`) with real `nftables` Easy/Symmetric NAT, UDP-drop firewall, real `miniupnpd`, `tcpdump` PCP/NAT-PMP/UPnP lease verification, and mid-stream roaming (`eth0 -> eth1`); downloads true strict-ancestor **N-1** published `river-pilot/main` daemon (`SHA256SUMS` verified) for real-binary upgrade, rollback, and re-upgrade matrices (`version_matrix.rs`). |
| **6. Packaging, Mobile & Privacy** | Release / On-Demand | `linux-package-smoke.sh` (`.deb`/`.rpm`, `GLIBC <= 2.35`, Fedora/AlmaLinux 10 Docker smoke, `adopt` refuses package-managed installs); `windows-smoke-test.ps1` (Named Pipe + side-by-side isolation); `test_mobile_ffi_jni.py`; **zero telemetry** on desktop, daemon, and Android; triple/4-way-locked **12-event** stringless iOS Mixpanel allowlist (`ip=0`, no SDK, ephemeral `URLSession`, in-memory queue only, locked across Swift enum, runtime allowlist, JSON golden, and `river-pilot/docs/privacy.md`). |

**Two-Sided HTTP Fixture Gate Pattern (`river-pilot/apps/desktop/tests/fake-responses.mjs`):** Rather than sleeping in tests to coordinate asynchronous model responses or shell tool executions, the fixture server exposes `GET /test/gates/<name>` (returns `{"waiting": bool}`), `POST /test/gates/<name>` (releases a parked waiter with `204` or returns `409`), and `PUT /test/gates/<name>` (parks the HTTP caller itself until released). Both scripted SSE streams and real agent `bash` tool fixtures (`curl --fail --max-time 30 -X PUT http://127.0.0.1:<port>/test/gates/<name>`) synchronize deterministically in milliseconds with zero fixed waits.

---

## 5. Concrete Hudson-Hawk Target Spec (Effect v4 + Effect UI)

Hudson-Hawk must **not** clone River Pilot's monolithic Rust architecture or process-global statics. Instead, this target spec preserves every subsystem where Hudson-Hawk is structurally ahead, fixes eight verified P0/P1 source-level bugs, and ports River Pilot's operational superpowers cleanly into Effect v4 (`Context.Service`, `Layer`, `Scope`, `FiberSet`, `Ref`, `FiberRef`, `Semaphore`, `PubSub`, `Schema`, `Clock`) and 100% Effect UI.

### 5.1 Architectural Advantages to Preserve (Do NOT Regress)

| Hudson-Hawk Asset | Verified Source Location | Why Hudson Is Ahead (Never Regress) |
| --- | --- | --- |
| **Per-thread `STRICT, WITHOUT ROWID` SQLite** | `packages/store/src/schema-v1.ts`, `packages/host/src/recovery.ts` | Isolates per-thread write contention, enables single-thread corruption quarantine + automatic `host.sqlite` rebuild, and makes thread teleport a clean single-file snapshot. Never merge into a monolithic `threads.sqlite`. |
| **Runner-surviving `SIGUSR2` live daemon swaps** | `packages/host/src/runners.ts`, `packages/host/src/daemon/shutdown.ts`, `packages/host/src/service.ts` | Active agent turns survive daemon upgrades uninterrupted via `runners.detachForSwap()`, `KillMode=process`, `AbandonProcessGroup=true`, and `runners.reconcileOnStartup()`. Use connection-lifetime drain only for maintenance/quiescence, never to kill runners. |
| **Separate-PID `IsolatedReader` & `.recover` salvage** | `packages/store/src/reader-child.ts`, `packages/store/src/recovery.ts` | Runs `quick_check`, `VACUUM INTO`, and forensic salvage in an isolated child PID with `trusted_schema=0`, `cell_size_check=1`, and trigger/view bans. |
| **21 TLC-verified TLA+ models + negative witnesses** | `specs/tla/release/Release.tla`, `specs/tla/teleport/MissionMove.tla`, `specs/tla/siwc/SiwcCustody.tla`, `specs/tla/siwc/SiwcLease.tla`, `scripts/tlc.ts` | Mechanically proves safety and liveness across multi-crash interleavings; every `Without<Fix>.cfg` must emit the exact declared counterexample. |
| **AST mutation testing & host-calibrated W1–W8 gates** | `scripts/mutate.ts`, `scripts/bench-gate.ts` | Enforces `--min-score 45` on policy/protocol/redaction suites and hardware-calibrated latency regression gates. |
| **Zero-drop carrier cutover & push-based SSP channels** | `packages/client/src/transport.ts`, `packages/host/src/session.ts`, `e2e/replay/contract-coverage.test.ts` | Shadow-stages candidate subscriptions across `unix`/`ssh`/`lan`/`rtc`/`hub` with zero dropped frames, shares encoded `Uint8Array` payloads across subscribers, and proves 1:1 SSP/RP contract coverage. |
| **Opt-in first-party telemetry & Effect v4 DI** | `packages/telemetry/src/product.ts`, `packages/protocol/src/noise.ts` | Zero third-party SaaS, strict opt-in (`usage: false, crashes: false`), DNT respect, pre-truncation crash redaction, and zero process-global mutable statics. |

### 5.2 Verified P0 & P1 Defect Remediation Spec

Every defect below was confirmed directly in Hudson-Hawk source files (`Today`) and must land before or alongside new capabilities (see [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md) for sequencing):

| ID | Verified Bug (`Today`) | Exact Remediation Spec (`Target`) |
| --- | --- | --- |
| **R1 (P0)** | **Unwired `RunAdmissionService` + `suspensions` target mismatch:** `packages/host/src/admission.ts` (`selectCandidates`, `tryAdmit`, `releaseSlot`) has 0 production callers. `packages/host/src/daemon/dispatch.ts` queries `suspensions` directly with `target = '*'` and `reason <> 'disk_pressure'`, ignoring `host.pause`/`host.halt` (`packages/host/src/ssp/host.ts`, which writes `target = identity.hostId`), `disk_pressure`, and `scope = 'project'`. `packages/host/src/ssp/settings.ts` has the inverse mismatch. | Canonicalize all host-scope suspensions to `target = '*'` across `packages/host/src/ssp/host.ts`, `packages/host/src/ssp/settings.ts`, `packages/host/src/ssp/account-halt.ts`, and `packages/host/src/policy-host.ts`. Add `CHECK ((scope != 'host') OR (target = '*'))` in `packages/host/src/store.ts`. Wire `admission.selectCandidates()`, `tryAdmit()`, and `releaseSlot()` directly into `packages/host/src/daemon/dispatch.ts` and runner exit/unload callbacks, enforcing `disk_pressure` for non-`slotFreeOnly` deliveries while permitting `abort`/`write`. |
| **R2 (P0)** | **Unsafe `thread.continue` suspension wipe:** `packages/host/src/ssp/thread.ts` unconditionally `DELETE`s *all* thread suspensions (including `damaged` quarantine and policy halts) before validation/runner calls, never checks `stop_epoch`, and never calls `deliveries.releaseHeldForThread(threadId, "suspended")` (stranding deliveries held by `packages/host/src/ssp/thread-lifecycle.ts`). | Wrap `thread.continue` in `contracted()`. Introduce an opaque module-private branded `PauseReleaseWitness` constructible *only* after verifying thread existence, `placement_state === "here"`, absence of `damaged` quarantine, host/project non-halt, and runner readiness. Inside one `store.write()` transaction, verify `stop_epoch` unchanged, delete only liftable reasons (`'suspended'`, `'crash_loop'`, `'user'`), clear `retry_after_ms`/`crash_count`, and call `deliveries.releaseHeldForThread(threadId, "suspended")`. |
| **R3 (P0)** | **Single-`Semaphore(1)` SQLite read/write serialization & rollback-breaking schema:** `packages/store/src/sqlite.ts` enforces one handle per DB file (`openPaths`/`openInodes`), toggling `PRAGMA query_only` on the sole writer for every read; `packages/store/src/schema-executive.ts` eagerly sets `min_reader_version = 2` on every open while trials only snapshot `host.sqlite`; `packages/host/src/store.ts` never checks `schema_version`; `packages/protocol/src/release.ts` `LauncherServiceStateSchema` rejects unknown fields; `close()` throws `checkpoint_busy_on_close`. | Scope the singleton check to *writers* (`openWriterPaths`/`openWriterInodes`); add a `Semaphore(N)`-gated `readonly: true` reader pool (`N = 4` for `host.sqlite`, `2` for `thread.sqlite`) with a `FiberRef<number>` nested-reader deadlock guard and `FiberRef<boolean>` `StoreLockHeld` spawn ban. Add `<dir>/.<db>.boot-state` OS boot-ID tracking (reusing `packages/store/src/fs.ts`), `synchronous = NORMAL` + `wal_autocheckpoint = 0` + `checkpoint_fullfsync = ON` (macOS), a scoped background `WalCheckpointer` fiber (`2 s` quiet / `8 s` max dirty / `1_000` pages / direct `-wal` `fsync` fallback), and `withDurableCommit` wired around `packages/store/src/recovery.ts`, `packages/host/src/removal.ts`, and `packages/host/src/host-outbox.ts`. Make `close()` fall back to `-wal` + DB `fsync` when `cp.busy !== 0` and always release handles. Keep `min_reader_version = 1` for additive tables in `packages/store/src/schema-executive.ts` (or use dynamic capability rows), validate `hudson_host_schema` in `packages/host/src/store.ts`, and switch `LauncherServiceStateSchema` to `Schema.StructWithRest`. |
| **R4 (P0)** | **`device-code.ts` principal metadata wipe:** `packages/hub/src/device-code.ts` runs `INSERT OR REPLACE INTO principals` with `epoch = 1` and `NULL` custody/rotation columns for *all* existing principals upon one mobile device-code approval. | Share the column-preserving upsert logic from `packages/hub/src/membership.ts` so `epoch`, `prev_sig_jkt`, `prev_sig_until`, `pending_resume_epoch`, `delegated_by`, `custody_kind`, `standing_boot_key`, and `keeper_generation` are never reset. |
| **R5 (P0)** | **SIWC transfer receipt leak:** `packages/host/src/inference-transfer.ts` writes `inference_transfer:<id>` KV inside `deps.install` before `deps.admit`; on `admit` failure, `deps.forget` removes the session without deleting the KV receipt, causing a retry to return signed success and triggering source `acknowledge()` to delete the sole OAuth session copy. | Delete `inference_transfer:<id>` atomically in the rollback path whenever `deps.admit` fails (or write the KV receipt strictly inside the same atomic transaction *after* `admit` succeeds), and add a fault-injection test verifying retry does not falsely succeed. |
| **R6 (P0)** | **Unauthenticated LAN Hub fetch DoS + `maxRecord <= 16` loop + Hub HoL blocking:** `packages/host/src/native-carriers.ts` calls `refreshMembership` (`GET /log` + full P-256 chain verify) on every unauthenticated LAN WS preface; `packages/protocol/src/hub-hello.ts` allows `maxRecord <= 16` causing an infinite loop in `packages/host/src/hub-peer.ts` and `packages/platform/src/ssp-hub.ts`; `hub-peer.ts` processes all Hub frames on one unbounded sequential fiber. | Enforce `maxRecord >= 128` in `packages/protocol/src/hub-hello.ts`. Verify LAN/WebRTC prefaces strictly against a zero-I/O in-memory `Ref<VerifiedMembershipState>` inside `@hudson/host/CarrierAdmission` (see §5.3). Split `hub-peer.ts` into bounded Control (`256`) and Data (`1024`) queues with bounded `FiberSet` dispatch for `OPEN_FOR_PEER`/`MAIL_ITEM` and immediate `lastHeardMs` updates in `onmessage`. Fix Linux `packages/host/src/loopback-peer.ts` to verify loopback IP and `TCP_ESTABLISHED` (`01`), and convert `packages/host/src/environments.ts`, `packages/host/src/ssh-install.ts`, and `packages/host/src/fleet.ts` to login-shell-agnostic `exec sh -c '<decoder>' sh '<base64>'` with `HUDSON_READY`/`GO` ack, `StrictHostKeyChecking`, `ServerAliveInterval=15`, and symlink rollback. |
| **R7 (P0)** | **Hardcoded `"0.0.0"` `PRODUCT_CATALOGUE` & unauthenticated D1 burst surface:** `packages/telemetry/src/product-edge.ts` hardcodes `apps: ["0.0.0"]`, `runners: ["0.0.0"]`, and 9 OpenAI-only model IDs; `apps/telemetry/src/main.ts` allows `*` CORS without per-install daily write quotas. | Generate/sync the telemetry version & multi-provider model family catalogue against workspace `package.json` versions, add a 4-way golden allowlist/schema/version/doc lock test in `e2e/telemetry/product-telemetry.test.ts`, and enforce per-`(day, install)` batch quotas + restricted CORS origins in `apps/telemetry/src/main.ts`. |
| **R8 (P0/P1)** | **Prompt injection, member privilege escalation & missing SSP replay receipts:** `packages/project/src/reviews.ts` (`changeBrief`) injects guest comments verbatim; `packages/host/src/ssp/registry.ts` permits non-admin `"member"` sockets to call `workspace.read` + `blob.get` across arbitrary threads; `packages/protocol/src/ssp/primitives.ts` lacks `replay` classification and `host_requests` is used only by `packages/host/src/spaces.ts`. | Frame guest review comments/anchors in `<external-review-context>` with tag escaping and mention neutralization; remove/per-thread-scope `workspace.read`, `workspace.search`, `blob.get`, and `thread.submit` from `MEMBER_ALLOWED_SSP_METHODS`; add required `readonly replay: "safe" | "idempotent_receipt" | "unsafe_no_retry"` to `SspMethodContract` and enforce automatic `host_requests` `(method, requestId, sha256(canonicalJson(params)))` deduplication in `packages/host/src/ssp/context.ts`, verified by `e2e/replay/contract-coverage.test.ts`. |

*(Additional P0 mobile push wire/AAD fixes in `packages/hub/src/push-transports.ts`, `packages/hub/src/push.ts`, `apps/mobile/ios/App/NotificationService/NotificationService.swift`, and `apps/control/src/mobile-enrollment.ts`, plus mobile SQLite cache budgeting in `packages/client/src/persistence-sqlite.ts` and Web Locks in `packages/client/src/persistence-idb.ts`, are specified in [04 — Onboarding, Away-From-Desk & Mobile Spec](./04-onboarding-away-from-desk-and-mobile-spec.md) and sequenced in [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md).)*

### 5.3 New Effect v4 Services & Architecture Additions (Strict Inward DAG)

Every addition below follows Hudson-Hawk's strict inward DAG (`scripts/check.ts`), `@hudson/<package>/<ServiceName>` tagging, `<= 800`-line module cap, zero process-global mutable statics, and zero explanatory comments:

#### 1. Standalone Core-Free Self-Healer (`healer` app under `apps/` — Proposed) + `ExitWatch` + SSH Swap Guard
- **Purpose:** Discharge `specs/tla/release/Release.tla`'s `WF_vars(Recovery)` liveness assumption in production so a launcher crash after `stopManagedServiceForTrial` never leaves a host offline, and eliminate `apps/cli/src/host-lifecycle.ts`'s 50 ms `/bin/ps` polling storm.
- **DAG & Isolation:** Proposed standalone binary under `apps/` (`healer`) importing **only** `effect` and pure release schemas from `packages/protocol/src/release.ts` — **zero** imports from `@hudson/host`, `@hudson/store`, `@hudson/agent`, or `@hudson/runner`.
- **Policy & Scheduling:** Pure `decideTrialRecovery(state, facts)` returning `Commit | Wait | Rollback | RestartManaged | Noop`, scheduled via hourly macOS LaunchAgent (`RunAtLoad`) and FNV-1a host-jittered Linux `systemd --user` timer. Extend `specs/tla/release/Release.tla` with an explicit `HealerTick` action and verify all positive + negative `.cfg` models under `bun run tlc`.
- **Handover Hardening:** Add a `bun:ffi` `ExitWatch` module inside `packages/store/src` (`kqueue` `EVFILT_PROC`/`NOTE_EXIT` on macOS, `pidfd_open` + `poll` on Linux) verifying `bootId` + `processStart` *after* arming the watch (also fixing PID reuse in `apps/cli/src/verbs/daemon.ts` and pinning `daemon.json` `(dev, ino)` in `packages/host/src/daemon/shutdown.ts`). Add reversible connection-lifetime `host.drain` in `packages/host/src/daemon/primitives.ts`, `--protocol-versions` Swap Guard + `SIGHUP`-immune detached swap execution in `packages/host/src/ssh-install.ts`, and a scoped `@hudson/host/PowerInhibitor` driving `caffeinate -i -w <pid>` / `systemd-inhibit` from wired `RunAdmissionService` state.

#### 2. Three-Tier `@hudson/host/ErrorRouter` & `report_problem` Pipeline
- **Service Tag:** `Context.Service` `@hudson/host/ErrorRouter` inside `packages/host/src`.
- **Tier 1 (`reportThreadFailure`):** Normalizes volatile tokens (UUIDs, hex digests, timestamps, ephemeral ports — improving on River Pilot's exact-string dedup), checks a scoped `Ref<Map<string, number>>` (`REPEAT_WINDOW_MS = 600_000`, rolled back on delivery failure), and admits a `kind: "wake"` delivery (`sender: { type: "service", id: "hudson-runtime" }`, `data: { kind: "runtime_failure", category, source, message }`) from `apps/cli/src/runner-maint/work-loop.ts`, `packages/host/src/daemon/loops.ts`, and `packages/host/src/daemon/dispatch.ts`.
- **Tier 2 (`sanitizeWireError`):** Boundary filter in `packages/host/src/session.ts` and `packages/host/src/store.ts` catching `StoreError`, `HostStoreError`, `SqlError`, `PrivatePathError`, `SyntaxError`, and OS `ErrnoException`, logging scrubbed internals via `Effect.logError` and emitting a single safe opaque wire refusal.
- **Tier 3 (`report_problem` surface):** Expose `harness_problem` entries recorded by `apps/cli/src/runner-problem.ts` through `packages/host/src/ssp/diagnostics.ts` and `hudson doctor`, routing `blocking: true` items into actionable per-account `Notice` cards.

#### 3. `@hudson/host/CarrierAdmission`
- **Service Tag:** `Context.Service` `@hudson/host/CarrierAdmission` inside `packages/host/src`.
- **Mechanics:** Holds `Ref<VerifiedMembershipState>` refreshed via single-flight `Semaphore.make(1)` background sync (zero outbound HTTP calls on incoming sockets), three independent admission semaphores (`paired`, `team`, `stranger`), per-source (`/24` IPv4 / `/64` IPv6) concurrency cap + bounded `1_024`-entry strike table (`8` strikes -> `60 s` cool-off via `Clock.currentTimeMillis`), and `Effect.timeoutFail` `10 s` handshake deadline across `packages/host/src/native-carriers.ts` and `packages/host/src/daemon/carriers.ts`.

#### 4. Zero-Server P2P `@hudson/host/TeamSharing`
- **Protocol & Auth:** Closed `Schema` DTOs inside `packages/protocol/src` enforcing `256 KiB` wire cap (`224 KiB` payload budget with binary-halving truncation), `frameExternalContext` XML escaping + mention neutralization (shared with `packages/project/src/reviews.ts`), and static client-side error-code mapping.
- **Host Services (`@hudson/host/TeamShareAuth`, `@hudson/host/TeamSharing`):** Single `evaluateShareAccess` zero-oracle choke point (coverage before attributes, `<= 64` read ancestry vs direct-write coverage, chief/delegate read-only cap, post-snapshot SQLite re-check), zero-server 6-digit CSPRNG pairing over direct LAN/WebRTC/Noise_IK (plus mounted `packages/hub/src/review-relay.ts` rendezvous fallback with body/quota limits), crash-atomic `sandboxed-checkouts.json` + background Git drain fence, `"external_team"` principal allowlist in `packages/broker/src/principal-gate.ts`, and a SQLite-backed `team_reply_outbox` drained by **per-peer parallel `FiberSet` workers** (eliminating River Pilot's sequential outbox HoL blocking) with double authorization re-checks before dial and write.

#### 5. Verification Pyramid Upgrades & Full-Window Offline UI Lab in `apps/workbench`
- **Two-Sided HTTP Fixture Gates (`e2e/harness/fixtures/fake-vendor.ts`):** Add `GET / POST / PUT /test/gates/<name>` backed by a scoped `Map<string, Deferred.Deferred<void>>` so both fake SSE responses and real agent tool subprocesses synchronize deterministically — systematically burning down the 65 remaining entries in `scripts/test-waits-baseline.json`.
- **Dual-Canary Isolation & Meta-Tested Guards (`scripts/test.ts`, `scripts/check.ts`, `scripts/secrets.ts`, `e2e/desktop/isolated-desktop.ts`):**
  - Inject per-run `HUDSON_HOME=<tmp>/inherited-canary` + 5 logged service-manager shims (`systemctl`, `systemd-run`, `launchctl`, `loginctl`, `busctl`) into `scripts/test.ts` and `e2e/desktop/isolated-desktop.ts`, failing any test that touches the canary or invokes an unexpected service manager.
  - Add `--git-range <base>..HEAD` (`git log --diff-merges=first-parent -p`) to `scripts/secrets.ts` wired into `bun run ready` and `bun run full`.
  - Add a `scripts/check.ts` ban on raw `Bun.spawn` / `child_process.spawn` outside process-group wrappers, backed by a negative meta-test verifying synthetic violations fail closed.
  - Add a macOS `NSWorkspace` focus-steal guard and clipboard violation assertion to `e2e/desktop/isolated-desktop.ts`.
- **Rootless `bwrap` NAT + N-1 Published Binary Matrix (`e2e/`):** Run inside `bun run dev:shell` / Linux CI to verify `raceCarrierCandidates` across Easy/Symmetric `nftables` NAT + UDP drop + roaming, alongside a real-binary N-1 upgrade/rollback/re-upgrade suite testing actual on-disk SQLite and `service.json` skew.
- **Full-Window Offline UI Lab (`apps/workbench`):** Expand `apps/workbench/src/server.ts` from 7 static routes into a full-window offline Effect UI Lab mounting production `HudsonAppRoot` (`packages/app/src/shell/controller.ts`, `packages/app/src/shell/mount.ts`) over an in-memory SSP/Room fake (`60+` deterministic scenes across all screens, `worst-case`/`rtl`/`200%`/`390px`/`1440px`/`light`/`dark` torture presets, `window.__hudsonLab.unanswered` RPC auditor, continuous 100-thread multi-host fleet soak simulator, and headless Playwright offline SHA-256 visual-diff contact sheets).

### 5.4 Acceptance Criteria & Local Verification Gates

Every slice implemented from this specification must pass Hudson-Hawk's local verification gates with zero hosted CI dependency:

| Verification Gate | Exact Command | Required Outcome |
| --- | --- | --- |
| Fast Pre-Commit Gate | `bun run ready` (`--repeat 10` on new/changed tests) | Static checks, lint, typecheck, affected tests, prompt evals, touched TLA+ models, and SSP contracts green across 10 repeats. |
| Formal Protocol Safety & Liveness | `bun run tlc` | All 21+ TLA+ models (including updated `Release.tla` `HealerTick` positive & negative witness configs) pass TLC. |
| Bidirectional Protocol Coverage | `bun run contracts:check` | 100% of served SSP/RP methods have `Schema` contracts with explicit `replay` classification; 0 uncontracted handlers. |
| Policy / Protocol / Redaction Strength | `bun run mutate` | Mutation score `>= 45%` across policy, protocol, and redaction suites. |
| Performance & Durability Regression | `bun run bench:gate` | W1–W8 (including SQLite WAL throughput `W4`, live streaming `W2`/`W8`, and UI frame budget) within host-calibrated baselines. |
| Secret, License & Doc Integrity | `bun run secrets`, `bun run licenses`, `bun run doc-refs` | Zero unallowlisted working-tree or merge-commit secrets, 100% permissive/reviewed licenses, zero broken doc references. |
| Full Release Verification | `bun run full` | Every gate passes locally with `--randomize` order independence; report full summary output before merge/release. |
