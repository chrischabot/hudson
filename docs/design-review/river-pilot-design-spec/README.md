# River Pilot Teardown & Hudson-Hawk Product/Architecture Design Specification

> **Implementation Status (2026-12-22):** Waves 0–3 and the 12 structural hardening slices derived from this specification and [weekly-churn-root-cause-analysis.md](../weekly-churn-root-cause-analysis.md) have been implemented and verified on `feat/waves-0-3-hardening`.

**Specification Suite Version:** 1.0 (2026-12-19)  
**Primary Reference Specimen:** `riverai-org/river-pilot` at commit `1628c6e80b226756bd3ec86cdb65f871250f45be` (Apache-2.0)  
**Target Architecture:** Hudson-Hawk (`effect@4.1.7`, Effect UI, strict inward DAG, per-thread `STRICT` SQLite, TLA+-verified durability)  
**Source Evidence Dossier:** Hartlib Book `B0249` — [https://hartlib.chabot.dev/b/B0249](https://hartlib.chabot.dev/b/B0249) (Inquiry `I0045`; 117 pinned sources, 215 verified facts, 416 desktop UI files cataloged, 10 first-hand Hudson-Hawk subsystem audits, 39 specialist teardown reports totaling ~2.1 MB)

---

## 1. Executive Overview

### 1.1 What River Pilot Is

**River Pilot** (`riverai-org/river-pilot`, Apache-2.0, by River AI Inc., co-founder & CEO Igor Babuschkin) is a local-first, daemon-backed multi-agent orchestration workstation and mobile remote-control platform designed to manage 5–20+ concurrent, multi-hour software engineering and product workstreams across a user's laptop, remote Linux workstations/cloud VMs, and mobile devices. Its codebase spans roughly 50 MB of source across five runtime surfaces:

- **Rust Core & Daemon (~28.4 MB, ~55%):** Three primary crates (`river-pilot-harness`, `river-pilot-core`, `river-pilot-daemon`) owning every agent turn loop, provider wire dialect, SQLite WAL event store, OS sandbox/process control, git/worktree orchestration, memory consolidation, and P2P Iroh QUIC transport. Because the daemon owns execution rather than the UI process, closing windows, upgrading binaries, or sleeping a laptop while remote-host threads run does not kill active work.
- **Desktop Application (~11.7 MB TypeScript + 2.0 MB JS, ~27%):** A thin Tauri shell (`river-pilot/src-tauri`) hosting a 416-file React/TypeScript workspace (`river-pilot/apps/desktop/src/`) built around a single `Request` enum RPC boundary, DOM-preserving CSS Grid split views, a 20-tab right `RecordPane`, sandboxed interactive HTML previews, live native iOS/Android simulator panes, and an optional lazy-loaded `Sortie` ("Genesis") 3D tactical mode.
- **Native Mobile Companion Apps (~8.2 MB combined):** Native Swift/SwiftUI iOS & iPadOS (`river-pilot/apps/ios`, App Store `id6831316446`) and native Kotlin/Jetpack Compose Android (`river-pilot/apps/android`) clients communicating directly over Ed25519-authenticated Iroh QUIC—including direct phone-to-VM pairing so mobile supervision survives laptop sleep—paired with an in-memory `SampleComputer` 7-thread demo (`river-pilot://pair?demo`).

### 1.2 Product Thesis: Director of a Company of Agents

River Pilot explicitly declares on `https://river.ai/pilot` that **"River Pilot is not a code editor."** Its core product thesis is organizational rather than IDE-centric: **organize agents the way a high-functioning company organizes people, and treat the human as a Product Director rather than a terminal babysitter or HR administrator.**

Rather than asking a user to babysit 20 flat terminal tabs or configure rigid multi-agent DAG workflows upfront, River Pilot maps every project onto a minimal, legible hierarchy:

1. **Chief of Staff & Janitor (`Staff`):** A persistent top-level executive thread coordinates across projects, routes errands, and intercepts ambient churn, while background housekeeping consolidates memory and cleans up stale state.
2. **Warps (`Captain` → parallel worktree `Workers` → auto-retiring `Reviewers`):** Each project or multi-hour effort lives inside a color-tinted Warp container. A `Warp Captain` decomposes work against a shared plan, fans out specialist workers into isolated git worktrees, and dispatches a dedicated cross-family reviewer (defaulting to a distinct model family such as `gpt-6-astra`) that auto-retires after rendering a verdict and wakes in-place only if new commits land.
3. **Human Governance Reserved for Irreversible Decisions (`Needs you`):** Routine progress, quiet heartbeats, and delegated worker sub-notifications are absorbed inside the hierarchy; only blocking questions, consequential approvals, and PR readiness cross the attention firewall onto the human's desk.

Strategically, River Pilot is Layer 3 of River AI's four-layer vertical stack (async RL/training API → continual-learning personalized models → daily agent interface → personal local hardware). Its launch offer—"Free Kimi 3.1 Pro while you share your model traces"—uses River Pilot as a daily trace-generation harness while preserving a zero-telemetry desktop default and centralizing every outbound network flow on a single `Settings → Privacy` audit page.

### 1.3 Launch Timeline, Release Velocity & Empirical Reception Reality

An honest evaluation of River Pilot separates verified release telemetry from hype. As of the `2026-12-19T21:18Z` research snapshot, **public announcement occurred less than 30 hours earlier** (late 18 December / early 19 December 2026) after 13 days of rapid open-source staging and internal dogfooding:

| Date (UTC) | Verified Milestone | Engineering & Product Signal |
|---|---|---|
| `2026-12-04` – `2026-12-05` | Repo created (`riverai-org/river-pilot`, Apache-2.0); initial commit `6055623b` synced by `River Pilot Bot` | Launched straight into live dogfooding with ~30–60 internal/beta macOS seats plus headless Linux build/dev VMs |
| `2026-12-05` – `2026-12-17` | 13-day rapid dogfooding sprint across 4 engineering arcs | Shipped KV-cache preservation across compaction & worktree switches, native Iroh QUIC host links, SQLite WAL `synchronous=NORMAL`, fail-closed privacy epochs, direct phone-to-VM pairing, on-device voice dictation, BYO HTTP + Gist sharing, `.deb`/`.rpm` Linux packages, and team-sharing sandboxes |
| `2026-12-15` – `2026-12-17` | Real-world UX pivot on thread triage | Shipped modal confirmations for Backlog/Retire on Dec 15–16, hit modal fatigue immediately in dogfooding, and replaced them 48 hours later with immediate action + an 8-second `PlacementUndoBar` (`Cmd+Z`, 5-minute daemon token window) |
| `2026-12-11` | Attempted 180k forced compaction cap on persistent threads | Reverted to off-by-default 15 hours later after proving aggressive forced compaction degraded persistent-agent quality |
| `2026-12-18` – `2026-12-19` | iOS App Store release (`id6831316446`, v1.0.5), companion 1.57M-LOC AI-built compiler showcase (`riverai-org/godel`), and public X launch (`@ibab`) | Total velocity reached **52 squashed sync commits** (~3.5/day) and **127 GitHub Releases** (91 desktop/daemon + 36 Android, shipping 35 signed artifacts per desktop release with minisign + SLSA attestations) |

**Observed Day-1 Demand & Early Friction:**

- **Cross-Platform Reality Exceeded macOS Assumptions:** On launch day (`2026-12-19` partial-day counts), Windows `setup.exe` fresh installs (`218`) exceeded macOS `.dmg` installs (`135`), Linux desktop/daemon downloads hit `312`, and Android `.apk` downloads hit `133` (cumulative across Dec 5–19: `5,809` updater polls, `2,340` macOS auto-updates, `393` macOS `.dmg`, `826` Windows packages, `1,295` Linux packages, `251` Android APKs). Shipping Windows/Linux desktop parity and headless Linux `.deb`/`.rpm` + `systemd` daemon packaging before launch paid off immediately.
- **Public Sentiment Status (Honest Baseline):** At <30 hours post-launch, third-party reviews are sparse (`0` Hacker News threads, `0` Lobste.rs threads, `0` App Store ratings, `0` published external customer case studies; `52` GitHub stars, `2` forks, `3` open issues). Early aggregator discussion centered on skepticism toward the Gödel compiler benchmark claims (`clang -O3` / `nvcc`).
- **Immediate External & Beta Sharp Edges:** The first three GitHub issues (`#1`, `#2`, `#3`) exposed exact friction points Hudson-Hawk must design around from Day 1: (1) failed-turn prompt copy/retry friction on Android (`#1`), (2) mobile thread-hygiene parity for Backlog/Retire (`#2` — fixed in code within 24 hours on Dec 12, though left unclosed on GitHub), (3) immediate Day-1 demand for non-English localization (`#3`, Simplified Chinese `zh-CN`), plus Android sideloading friction (no Play Store distribution), launch-offer trace-sharing consent hotfixes, and an explicit "no unsolicited pull requests" policy in `river-pilot/CONTRIBUTING.md`.

---

## 2. High-Level System & Product Architecture

River Pilot achieves its calm surface and multi-device responsiveness by cleanly separating **five user-facing product anchors** from **three daemon-owned Rust execution layers**, a single local-first SQLite WAL state engine, and a peer-to-peer Iroh QUIC transport fabric.

```mermaid
flowchart TB
    subgraph Anchors["Five User-Facing Product Anchors"]
        direction LR
        A1["1. Staff\n(Chief of Staff + Janitor)"]
        A2["2. Warps\n(Captain -> Worktree Workers -> Auto-Retiring Reviewers)"]
        A3["3. Shared Live Plans\n(Derived 4-Stage Charter + Build Gate)"]
        A4["4. Needs You\n(5-Tier Attention Firewall + Zero-Jump Triage)"]
        A5["5. Briefs & Interactive Pages\n(Rich HTML + Bidirectional Decision Cards + Daily)"]
    end

    subgraph Surfaces["Client Presentation Surfaces (Zero Agent Loop Ownership)"]
        direction LR
        D["Desktop Tauri + React\n(river-pilot/apps/desktop/src/, 416 files)\nSidebar Tree | DOM-Preserving Split | 20-Tab RecordPane\nHTML Preview | Browser Overlay | SimulatorPane | Sortie"]
        M["Native Mobile Clients\n(river-pilot/apps/ios Swift & apps/android Compose)\n4-Tab Glass Dock | Focus Triage | Voice Dictation\nMobile PR Merge + CI Logs | SampleComputer Demo"]
        C["CLI & Headless Ops\n(onboard doctor | systemd daemon | Cmd+Shift+D Self-Debug)"]
    end

    subgraph Transport["Authenticated Transport & Sync Fabric"]
        direction LR
        T1["Local IPC / Single Request Enum\n(Tauri invoke + streaming event bus)"]
        T2["Iroh QUIC P2P Mesh (Ed25519)\nDirect LAN/WAN + Encrypted Relay Fallback\nHost-to-Host | Direct Phone-to-VM | river-pilot/team/1"]
    end

    subgraph Daemon["river-pilot-daemon (Process Owner & Host Boundary)"]
        direction LR
        DM1["Multi-Host Router & Cursor Catch-Up\n(Privacy Epochs + Fail-Closed Tombstones)"]
        DM2["Git/Worktree, Batched PR Poller &\nSimulator Engine (CoreSimulator / ADB)"]
        DM3["OS Sandbox, Process-Group Reaper,\nArtifact Server & Signed Auto-Updater"]
    end

    subgraph Core["river-pilot-core (Headless Orchestration & Domain Engine)"]
        direction LR
        CR1["Turn Scheduler, Prompt Prefix Compiler\n& Byte-for-Byte KV-Cache Invariants"]
        CR2["Warp / Plan / Needs-You / Undo State\n(5-min place_with_undo + 15 Bundled Skills)"]
        CR3["Two-Half Offline Dreaming Memory\n(Directive vs Note + Quiet-Tick Backoff)"]
    end

    subgraph Harness["river-pilot-harness (Inference & Tool Execution)"]
        direction LR
        HR1["Wire Dialects & Streaming Guards\n(OpenAI Responses, Anthropic, Gemini,\nChat Completions / OpenRouter; Repetition & Stall Guards)"]
        HR2["Tool Runtime, Compaction Engine,\nImage Upload Metering & LeftOut Memoization"]
    end

    subgraph Storage["Durable Local Persistence"]
        ST["SQLite WAL Store (threads.sqlite)\nSingleton Writer + Reader Pool | synchronous=NORMAL\nBounded Incremental Checkpointer | Zstd Cold Archive\n64 KiB HTML localStorage KV | Atomic Steer/Enqueue Tx"]
    end

    A1 & A2 & A3 & A4 & A5 --> D
    A1 & A2 & A4 & A5 --> M
    A1 & A2 --> C

    D --> T1
    C --> T1
    M --> T2
    D --> T2

    T1 --> DM1 & DM2 & DM3
    T2 --> DM1

    DM1 & DM2 & DM3 --> CR1 & CR2 & CR3
    CR1 & CR2 & CR3 --> HR1 & HR2
    CR1 & CR2 & CR3 --> ST
    DM1 & DM2 & DM3 --> ST
```

### Architectural Properties That Matter Most to Hudson-Hawk

1. **Strict Separation Between UI Surfaces and Execution Ownership:** Neither the Tauri desktop renderer nor the mobile clients own turn state, compaction, or retry timers. All orchestration executes inside `river-pilot-core` under `river-pilot-daemon`, enabling headless deterministic testing (`river-pilot/crates/core/src/prompt_cache_tests.rs`) and uninterrupted work across UI restarts or remote-host disconnects.
2. **Prefix Stability as a Cross-Layer Contract:** Memory, worktree paths, dynamic dates, and mid-turn instructions are deliberately kept out of static system prompts and emitted as append-only durable conversation entries so provider KV caches remain byte-identical across turns, worktree switches, and compaction.
3. **One Attention Funnel Backed by Structural Interception:** Worker `notify_user` and `needs` events are intercepted upward to the parent Captain or Chief of Staff rather than leaking to the OS Dock badge or user inbox, ensuring the desktop and mobile surfaces remain calm even when 15+ threads stream concurrently.
4. **Offline-First Multi-Device Continuity:** Direct phone-to-VM Iroh QUIC pairing, atomic single-transaction mid-turn steering (`steer + enqueue`), cursor-paged reconnect catch-up, and trigger-maintained byte-budgeted mobile SQLite caches make away-from-desk supervision reliable over constrained networks.

---

## 3. The Two-Half Synthesis for Hudson-Hawk

Comparing River Pilot directly against a first-hand source audit of all 10 subsystems of Hudson-Hawk reveals an asymmetric diagnosis. Hudson-Hawk does **not** need a rewrite of its core foundations; its underlying architecture is already structurally stronger than River Pilot's in formal verification, concurrency discipline, storage isolation, security policy, and multi-channel reach. Instead, Hudson-Hawk suffers from **two distinct, solvable deficits**: a **live-path wiring deficit** in the runtime (Half A) and a **cognitive-surface fragmentation deficit** in the product UX (Half B).

### 3.1 Half A: Systems & Live-Path Wiring

Hudson-Hawk's engineering foundations are genuinely ahead of River Pilot: 21 TLC-verified TLA+ specifications with negative witness configs (`specs/tla`), built-in AST mutation testing (`scripts/mutate.ts`), Effect v4 `Context.Service`/`Layer`/`Scope`/`FiberSet` dependency injection with an enforced inward DAG (`scripts/check.ts`) and 800-line module cap (`scripts/module-size.ts`), per-thread `STRICT` SQLite isolation (`packages/store/src/schema-v1.ts`), runner-surviving live daemon swaps (`SIGUSR2`), semantic `unbash` AST shell inspection + `GuardJudge`, 16-resident / 77-deferred tool budgets with QuickJS-WASI Code Mode, and a zero-React Effect UI holding a 480 KB JS / 12.8 KB CSS cold bundle budget.

Yet auditing every production execution path against River Pilot's runtime invariants exposed a systemic failure pattern: **critical Hudson-Hawk subsystems were built, typed, and tested in isolation, but remain unwired, bypassed, or broken on the live production path.** Across 10 subsystem audits, we verified **72 concrete bugs**, **62 high-leverage improvements**, and **54 missing additions**, anchored by 17 P0 clusters:

| P0 Failure Domain | Verified Live-Path Breakdowns in Hudson-Hawk | Primary Audited Paths |
|---|---|---|
| **KV-Cache, Reasoning & Compaction** | Anthropic and Gemini hoist mid-stream developer/system messages into static `system`/`systemInstruction` (100% cache bust from token 0) while Anthropic emits zero `cache_control` markers; OpenAI `encryptedReasoning` is persisted in `payloads.ts` and expected by `openai-request.ts` but never hydrated in `messages.ts`; sliding ephemeral deltas and floating `appContextDocs` shift index every turn; `cwd`, `HUDSON_BLOBS`, `<current_date>`, and usage-sorted `memoryMap` pollute static instructions; live compaction bypasses `runCompactionCheckpoint` (`'ride'` mode), omits tools/`promptCacheKey`, emits `role: 'developer'` checkpoints while `isCheckpointItem` expects `role === 'user'`, and fails as `model_error`; production `work-runtime.ts` never passes `promptSkills`, `promptCapabilities`, `promptMemory`, or `promptContext` into `createDefaultNativeWorkLoader` (eval-vs-runtime wiring gap). | `packages/inference/src/providers/anthropic.ts`, `packages/inference/src/providers/gemini.ts`, `packages/inference/src/providers/openai-request.ts`, `packages/runner/src/scheduler/payloads.ts`, `packages/runner/src/scheduler/messages.ts`, `packages/runner/src/scheduler/compaction.ts`, `packages/runner/src/scheduler/phase-request.ts`, `packages/runner/src/boot.ts`, `packages/agent/src/context.ts`, `packages/agent/src/prompts.ts`, `packages/agent/src/layout.ts`, `packages/project/src/memory.ts`, `apps/cli/src/runner-maint/work-runtime.ts` |
| **Security, Sandbox, Git, Previews & Custody** | Per-command `SandboxManager.reset()` tears down HTTP/SOCKS proxies, Linux socat bridges, and `bwrap` mounts of concurrent running commands; child command stdout/stderr writes raw unredacted secrets to disk and `redactor.thread()` fast-paths to identity because runner/helper never register secrets; `policy-host.ts` omits `writeClosed` and `skills`, `helper.ts` lacks token/UID/PID peer auth, `policy.ts` passes empty `systemDevices`/`mounts`/`realPaths` disabling `never.ts`, and `workspace-path.ts`/`patch.ts` swallow `ENOENT` on dangling symlinks; `scm.ts` skips Git safety config flags while `thread.fork --worktree` uses `cpSync(..., { verbatimSymlinks: true })`; `room-previews.ts` allows unvalidated `mediaType` XSS and `MessagePort` hijack before `load`; `reviews.ts` injects unframed guest comments as owner text; `runner-send-files.ts` skips `O_NOFOLLOW`/`.git`/EXIF checks; non-admin `"member"` sockets get host-wide read/submit in `registry.ts`; Hub `device-code.ts` runs `INSERT OR REPLACE INTO principals` wiping custody/epochs; iOS APNs E2EE (`push-transports.ts` vs `NotificationService.swift`) mismatches envelope and cipher and breaks AES-GCM AAD on collapse (`push.ts`); failed `admit` in `inference-transfer.ts` leaks receipts causing OAuth destruction; LAN WebSocket preface triggers unauthenticated Hub fetches (`native-carriers.ts`). | `packages/policy/src/sandbox-apply.ts`, `packages/policy/src/never.ts`, `packages/runner/src/commands.ts`, `packages/telemetry/src/redact.ts`, `packages/host/src/policy-host.ts`, `apps/cli/src/runner-ports/helper.ts`, `apps/cli/src/runner-ports/policy.ts`, `packages/agent/src/tools/workspace-path.ts`, `packages/agent/src/tools/patch.ts`, `packages/agent/src/scm.ts`, `apps/cli/src/runner-requests.ts`, `apps/web/src/room-previews.ts`, `packages/project/src/reviews.ts`, `apps/cli/src/runner-send-files.ts`, `packages/host/src/ssp/registry.ts`, `packages/hub/src/device-code.ts`, `packages/hub/src/push-transports.ts`, `packages/hub/src/push.ts`, `apps/mobile/ios/App/NotificationService/NotificationService.swift`, `packages/host/src/inference-transfer.ts`, `packages/host/src/native-carriers.ts` |
| **Durable Runtime, Scheduling, Tools & UI Fast Lane** | `RunAdmissionService` has zero callers; `host.pause`/`host.halt` writes `target=identity.hostId` while `dispatch.ts` filters `target='*'` (pause never blocks dispatch); `thread.continue` clears `'damaged'` quarantine before validation and strands `'suspended'` deliveries; single-connection `Semaphore(1)` SQLite serializes all reads behind writes and 1000-page checkpoints while `schema-executive.ts` eagerly bumps `min_reader_version=2` and `host.sqlite` skips version validation; `Release.tla`'s `WF_vars(Recovery)` lacks a core-free self-healer binary; non-exact `:00` crons enter a 10ms infinite spin (~100 SQLite writes/sec); idle workers hit a 12-hour black hole (`plans.ts`) and `workspace_overlap` never populates `changedPaths` (`missions.ts`); `governor.ts` clamps multi-day quota resets to 10m with no backoff; five daemon RP inference handlers (`rp/inference.ts`) have zero callers; `runner-session.ts` drops HTTP 429 `rate_limited` into `Effect.void`; Claude/Gemini drop `kind: 'custom'` (`apply_patch`); `commands.ts` buffers unbounded logs in RAM; `patch.ts` lacks edit locks, `(dev, ino)` dedup, and reverse rollback; `messages.ts` inlines 4 MiB images past refusal threshold; UI `appendStreamingToken`/`LiveTailAtomFamily` has zero callers while `controller-scroller.ts` triple-reconciles `O(N)` per tick; `product-edge.ts` hardcodes `'0.0.0'` so live releases HTTP 400 telemetry. | `packages/host/src/admission.ts`, `packages/host/src/daemon/dispatch.ts`, `packages/host/src/ssp/host.ts`, `packages/host/src/ssp/thread.ts`, `packages/store/src/sqlite.ts`, `packages/store/src/schema-executive.ts`, `packages/host/src/store.ts`, `specs/tla/release/Release.tla`, `packages/host/src/scheduler.ts`, `packages/events/src/schedule.ts`, `packages/host/src/daemon/loops.ts`, `packages/project/src/plans.ts`, `packages/host/src/mission-home/missions.ts`, `packages/inference/src/governor.ts`, `packages/host/src/rp/inference.ts`, `packages/inference/src/providers/runner-session.ts`, `packages/runner/src/commands.ts`, `packages/app/src/shell/controller.ts`, `packages/app/src/shell/controller-scroller.ts`, `packages/telemetry/src/product-edge.ts` |

Every P0 item above is a concrete, bounded remediation with clear regression tests—detailed line-by-line in [08-hudson-hawk-p0-remediation-and-architecture-plan.md](./08-hudson-hawk-p0-remediation-and-architecture-plan.md).

### 3.2 Half B: Product & Multi-Team Ergonomics

On the product surface, the contrast is equally sharp. River Pilot makes supervising 5–20 concurrent projects feel calm and effortless through **five crisp concepts and radical subtraction**:

- **Zero Role-Manager Bureaucracy:** There is no "New Project" form wall or Role Manager wizard in the sidebar. Users describe a goal to Chief of Staff or any thread, review a derived 4-stage shared plan, and press **Build (`Cmd+Enter`)**—or right-click a thread to wrap it in a Warp (name + 14 curated OKLCH swatches only). Roles are transparent Markdown instructions + skills inspectable live in `ThreadInstructions`.
- **Reversible Undo Over Modal Nagging:** High-frequency Backlog/Retire actions fire immediately via `place_with_undo` and display an 8-second `PlacementUndoBar` (`Cmd+Z`, 5-minute daemon window), eliminating confirmation modal friction.
- **5-Tier Attention Firewall & 10-Decisions-in-60-Seconds Triage:** Quiet ticks back off exponentially (`60m → 480m`) and vanish from the status board; worker alerts intercept upward to Captains/Chief; OS Dock badges count blocking questions/approvals only; `usePlacedNeeds` locks card positions so nothing jumps under a cursor; pressing `A–Z` in `Inbox` directly selects an option in the right-pane `QuestionCard` without stealing focus while drafting (`midDraft()`), and `ApprovalPanel` serializes one approval at a time with held-key lockout.
- **Calm Information Density:** Six colorblind-safe indicator shapes (`arc`, `diamond`, `dashed-ring`, `dot`, `ring`, `square`) run on one shared 30 Hz clock; Warp headers never show animated spinners; >4 quiet threads older than 60m auto-fold; single-host users never see host glyphs or host pickers; Split View keeps panes sorted by `thread.id` in DOM and swaps sides via CSS Grid `gridColumn: 1 | 3` so panes never remount; onboarding runs as a 4-step full-window takeover with hover-preview themes, Claude Code/Codex session import, and an indestructible `Cmd+Shift+D` local self-debug thread.

Meanwhile, **Hudson-Hawk already built extraordinary executive UX crown jewels that River Pilot lacks entirely:**

- Block-editable collaborative `WorkingDocument` (`packages/app/src/document/view.ts`) with inline `"Ask"`, `"Make one to try"` prototypes, and `"Settled in advance"` Owner Instructions;
- Multiplayer spatial-pin `ReviewView` (`packages/app/src/review/view.ts`) with desktop/tablet/phone viewport toggles and synchronized before/after compare;
- Multi-image `Studio` critique pinboard (`packages/app/src/studio/view.ts`) and live-voice infinite `Whiteboard` (`packages/app/src/whiteboard/view.ts`);
- 27-component native Effect UI `ui_render` catalog (`packages/elements/src/ui-spec-view.ts`, `packages/ui/src/ui-spec.ts`, `packages/shared/src/ui-catalog.ts`) with What-If calculators, DST-safe `TimeSpanBar` schedules, `SplitBar`, `CheckGrid`, and `DataTable`;
- Cross-project `"What changed?"` Executive Brief (`packages/app/src/brief/view.ts`);
- Heterogeneous multi-harness teams (`native`, `codex`, `claude`, `antigravity` via `packages/protocol/src/harness-models.ts` and `packages/app/src/agents/view.ts`);
- Sealed E2EE push and a 6-platform away-from-desk messaging gateway (`packages/channels/src/adapters`: Slack, Telegram, WhatsApp, iMessage, Discord, GitHub).

**Why Hudson-Hawk currently feels heavier despite having richer capabilities:**

1. **Three Stacked UX Eras & Vocabulary Leaks:** Era 1 (raw thread/host directory, `/today` rendering a raw thread list, `HIDDEN_SIDEBAR_WORK_KINDS` hiding active missions/workers in `packages/app/src/workspace-views/directory.ts`, full-origin `doc.location.assign` reloads between projects in `packages/app/src/workspace-views/active-screen.ts`, raw SQL textareas on Space cards in `packages/app/src/workspace-views/executive.ts`), Era 2 (exposed `"Backstage"`, `"Backstage Ops"`, raw `JSON.stringify` approval action dumps, `"Product manager"` vs `"Project manager"` naming drift across `packages/app/src/setup-view.ts`, `packages/app/src/frontstage-view.ts`, and `packages/project/src/roles.ts`), and Era 3 (`WorkingDocument`, `ReviewView`, `brief/view.ts`, `inbox/list-view.ts` buried behind tiny icons or full-screen list/detail flips instead of persistent rails and split triage).
2. **Three Concrete Time-to-Team Bottlenecks:**
   - `StageKind` in `packages/protocol/src/agents.ts` hardcodes only `"build" | "review"` (`AssignmentStage`: `"build" | "integrate" | "review"`), blocking cross-disciplinary teams (research, design, writing, analysis, ops, verification).
   - `room_setup_preview` in `packages/project/src/frontstage.ts` rejects multi-paragraph input (`\n\s*\n`) and parses only 6 hardcoded English regexes, ignoring 11 of the 17 authored roles in `packages/project/src/roles.ts`.
   - `registerRuntimeKind` in `packages/agent/src/prompts.ts` explicitly instructs Chief of Staff that projects may only start via the owner's New Project modal rather than proposing a 1-click multi-disciplinary team inline in conversation.

#### Concept Compression Table (12+ Overlapping Primitives → 6 Calm Anchors)

| Current Hudson Surface (12+ Overlapping Concepts) | Target Calm Anchor (6 User-Facing Concepts) | Disposition & Engineering Mechanism |
|---|---|---|
| Chief of Staff (`/chief`) + hidden `dream` / `coordinator_sweep` jobs + exposed `Backstage Ops` (`ops`) | **1. Staff** (`Chief of Staff` + `Housekeeping`) | Elevate Chief to propose projects/teams inline; surface memory dreaming, stale-worker sweeps, and spend hygiene as calm **Housekeeping** in Daily Brief; hide `Backstage Ops`, `staff_seats` 9-state HR FSM, `work_items`, and `barriers` completely. |
| Projects (`/projects`, `/p/:id`) with flat 6-item limit & full-origin reload | **2. Projects** | Deterministic 8-hue semantic accents (`packages/ui/src/tokens.ts`), live busy counters (`● 3`), client-side transitions without `doc.location.assign`, collapsible `"More projects"`. |
| Hidden `mission` threads + `work_items` + `barriers` + `staff_seats` | **3. Missions (Teams)** + collapsible `Quick Chats` | Remove `HIDDEN_SIDEBAR_WORK_KINDS` suppression; render indented `Mission → Lead → Workers → Independent Reviewer` trees with harness glyphs and inline clickable PR/Deliverable chips. |
| Three disconnected plan models (`living_documents`, `WorkingDocument`, `mission_plans`) | **4. Shared Live Plan** | Collapse into one live block-editable plan mounted by default in the persistent right dock rail (`packages/app/src/shell/view.ts` + `packages/app/src/document/view.ts`). |
| `/needs-you` + room `hireNotices` + `guardSuggestions` + raw JSON approval dumps | **5. Needs You** | Single actionable-only decision queue with wide-screen master-detail split, zero-jump placement, `J/K`/`A–Z`/`1–4`/`Enter`/`P`/`S`/`R` triage, supervisor notification firewall, blocking-only Dock badge, and structured `ApprovalReceiptCard`. |
| `/today` raw thread list + buried `brief/view.ts` + `/spaces/:slug` SQL textareas + `ReviewView` + `Studio` | **6. Briefs & Interactive Pages** | Repurpose `/today` as the Morning/Daily Executive Brief (`packages/app/src/brief/view.ts`); transform Spaces & `html_render` into **Interactive Pages** inside Projects/Deliverables with `ReviewView` pin-commenting and SQL tucked inside an inspector disclosure. |

---

## 4. Complete Document Suite Index

This specification suite consists of nine tightly linked technical documents in `docs/design-review/river-pilot-design-spec/`. Every document pairs an exact teardown of River Pilot's mechanisms with concrete Hudson-Hawk Effect v4 + Effect UI design targets, data models, RPC/wire contracts, and verification criteria.

| Document | Scope & Technical Coverage | Primary Target Audience |
|---|---|---|
| **[README.md](./README.md)** *(this document)* | Executive overview, launch & reception telemetry, high-level system/product architecture diagram, Two-Half Synthesis (72 bugs vs 5-concept product calm), master phased roadmap (Waves 0–3), and "Do Not Regress" Hudson Moat Matrix. | Engineering Leadership, Product Leads, All Implementers |
| **[01-product-model-and-multi-team-orchestration.md](./01-product-model-and-multi-team-orchestration.md)** | Deep teardown of River Pilot's 5-concept product model (Staff, Warps, Shared Plans, Needs-You, Briefs), bundled skill choreography (`/chief-of-staff`, `/warp-captain`, `/janitor`, `/persist`, `/ship`), zero-ceremony role/project lifecycle, and Hudson-Hawk's 1-sentence → 1-click multi-disciplinary team spinning (`StageKind` DAG, `team_propose`, `TeamProposalCard`, 6-concept compression). | Product Engineers, `@hudson/project`, `@hudson/agent`, `@hudson/protocol` Owners |
| **[02-desktop-ui-and-interaction-spec.md](./02-desktop-ui-and-interaction-spec.md)** | Exhaustive desktop UI & interaction specification distilled from all 416 files of `river-pilot/apps/desktop/src/`: title bar, 4-zone sidebar tree, 6-shape colorblind-safe indicators on a single 30 Hz clock, 8s `PlacementUndoBar`, DOM-preserving CSS Grid Split View (`ConnectedViewerHost`), Composer/Model Picker/3-tier Stop escalation, WorkBlock/ActionLine transcripts, `Cmd+E` universal quoting, 20-tab `RecordPane` → persistent 3-tab right rail, Settings search, `Sortie` design patterns, and 16ms frame-budget wiring. | Frontend / Effect UI Engineers (`packages/app`, `packages/ui`, `packages/ui-logic`, `packages/elements`, `apps/desktop`) |
| **[03-attention-triage-briefs-and-visual-review.md](./03-attention-triage-briefs-and-visual-review.md)** | The 5-tier Attention Firewall (quiet-tick exponential backoff, supervisor upward interception, blocking-only OS Dock badge, zero-jump `usePlacedNeeds`, 10-decisions-in-60-seconds keyboard triage), `DecisionDock` ↔ Rich HTML brief bidirectional sync, Gmail-style Briefs & Daily outliner, zero-HTML-rewriting `hudson-artifact://` Interactive Pages with isolated script world & 64 KiB SQLite `localStorage`, `ReviewView` pin-commenting, `Studio`, and `PigeonPost`. | Product & UI Engineers (`packages/app/src/inbox`, `packages/app/src/brief`, `packages/app/src/review`, `apps/web`, `packages/project`) |
| **[04-onboarding-away-from-desk-and-mobile-spec.md](./04-onboarding-away-from-desk-and-mobile-spec.md)** | First-5-minutes 4-step onboarding wizard (`Folder › Appearance › Connect › First thread`), live env detection, Claude Code & Codex session import, `onboard doctor`, indestructible `Cmd+Shift+D` self-debug thread, `Settings → Privacy` outbound flow audit, mobile 4-tab thumb-zone dock, direct phone-to-VM failover, on-device voice dictation, mobile PR merge + CI failure log reader, QR + 6-digit Noise-bound SAS pairing, `Sample Host` demo, hardware-backed mobile keys, Android client, and multi-channel card settlement. | Mobile, Onboarding & Channels Engineers (`apps/mobile`, `apps/cli`, `packages/channels`, `packages/hub`) |
| **[05-prompts-kv-cache-inference-and-compaction-spec.md](./05-prompts-kv-cache-inference-and-compaction-spec.md)** | Byte-for-byte KV-cache invariance across OpenAI Responses (`gpt-6.2+` `input[0]` hoisting), Anthropic Messages (in-place developer mapping + 1h `cache_control`), Gemini (in-place system mapping + Interactions API), and first-class Chat Completions / OpenRouter (`WireDialect` registry); `encryptedReasoning` hydration; worktree/memory/date cache hygiene; `'ride'` mode compaction & deterministic fallbacks; streaming `Repetition`/`ReasoningBurst` guards; generational `PlanGovernor`; metered image uploads & `LeftOut` memoization; two-half parallel memory dreaming & Directive vs Note authority. | Inference, Agent & Memory Engineers (`packages/inference`, `packages/runner`, `packages/agent`, `packages/project`) |
| **[06-tools-sandboxing-git-prs-and-simulators-spec.md](./06-tools-sandboxing-git-prs-and-simulators-spec.md)** | Scope-managed OS sandbox sessions keyed by network-policy hash (fixing `SandboxManager.reset()`), `WNOWAIT` PGID reaping, macOS `kqueue`/`PROC_PIDUNIQIDENTIFIERINFO`, Linux `systemd-run --user --scope` + Landlock v6 + seccomp-BPF, end-to-end secret registration & redaction, authenticated `helper-*.sock`, dangling-symlink & `apply_patch` concurrency/rollback hardening, shared Git safety & 2-step `--no-checkout` worktrees, host-owned batched `PrPoller` (6 PRs/query + merge queue), and built-in native iOS Simulator & Android Emulator engine via Rust UDS sidecar. | Security, Policy, Tools & Broker Engineers (`packages/policy`, `packages/broker`, `packages/agent`, `packages/runner`, `native/`) |
| **[07-durable-runtime-networking-upgrades-and-verification-spec.md](./07-durable-runtime-networking-upgrades-and-verification-spec.md)** | Singleton-writer + scoped N-reader SQLite WAL pool with `FiberRef` deadlock & spawn-ban guards, boot-ID `synchronous=NORMAL` + `WalCheckpointer`, zstd(9) cold-entry archival, `PRAGMA user_version` capability fencing, `RunAdmissionService` & pause/halt wiring, zero-LLM premature-idle nudging, 3-tier `@hudson/host/ErrorRouter`, zero-server P2P Team Sharing (`evaluateShareAccess`, 256 KiB DTOs, external outbox), standalone core-free self-healer binary discharging `Release.tla`, offline full-window UI Lab in `apps/workbench`, 2-sided HTTP fixture gates, and dual-canary test isolation. | Core Runtime, Storage, Networking & Verification Engineers (`packages/store`, `packages/host`, `packages/hub`, `apps/workbench`, `scripts/`, `specs/tla`) |
| **[08-hudson-hawk-p0-remediation-and-architecture-plan.md](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)** | Complete registry of all 72 verified live-path bugs, 17 P0 fix specifications with exact audited file paths, root causes, Effect v4 remediation designs, dependency-ordered rollout slices, `bun run ready` / `bun run full` verification gates, and E2E journey acceptance criteria. | Tech Leads & All Wave 0–3 Implementers |

---

## 5. Master Phased Execution Roadmap

Execution is organized into four dependency-ordered waves. **Wave 0 is a hard prerequisite** before scaling multi-team concurrency or shipping public desktop/mobile builds: fixing live-path KV-cache, security, and runtime wiring defects first prevents Wave 1's multi-agent velocity from amplifying token burn, secret leakage, or SQLite lock stalls.

```mermaid
flowchart LR
    W0["Wave 0: P0 Security,\nKV-Cache & Runtime Fixes\n(17 P0 Clusters / 72 Bugs)"]
    W1["Wave 1: Portfolio Sidebar,\n1-Click Team Spinning &\nCalm Triage UX"]
    W2["Wave 2: Systems Resilience,\nMulti-Reader WAL, Sandbox/Git\n& Batched PR Engine"]
    W3["Wave 3: Interactive Pages,\nSimulators, P2P Team Sharing,\nMobile Dock & UI Lab"]

    W0 --> W1
    W0 --> W2
    W1 --> W3
    W2 --> W3
```

### Wave 0 — P0 Security, KV-Cache & Runtime Live-Path Remediation

**Goal:** Eliminate every live-path wiring gap, cache-busting defect, security/redaction hole, and runtime stall identified in the 10-subsystem audit before introducing new surface complexity.

- **KV-Cache, Reasoning & Compaction Closure:** Stop hoisting mid-stream developer/system messages in `packages/inference/src/providers/anthropic.ts` and `packages/inference/src/providers/gemini.ts`; emit Anthropic 1h ephemeral `cache_control`; hydrate OpenAI `encryptedReasoning` in `packages/runner/src/scheduler/messages.ts` and account for it in token estimation; move `cwd`, `HUDSON_BLOBS`, `<current_date>`, and append-only `(created_at, id) ASC` standing memory out of static instructions into persisted entries; fix sliding ephemeral deltas in `packages/runner/src/scheduler/compaction.ts` and `packages/runner/src/scheduler/phase-request.ts`; wire live compaction through `runCompactionCheckpoint` (`'ride'` mode) with `role: 'user'` checkpoints, real `last_input_tokens`, and deterministic fallback; wire `promptSkills`/`promptCapabilities`/`promptMemory`/`promptContext` in `apps/cli/src/runner-maint/work-runtime.ts`.
- **Security, Sandbox, Preview, Git & Hub/Push Closure:** Replace per-command `SandboxManager.reset()` in `packages/policy/src/sandbox-apply.ts` with Scope-managed sessions keyed by network-policy hash; register and scrub secrets before persisting command logs in `packages/runner/src/commands.ts` and `packages/telemetry/src/redact.ts`; wire `writeClosed`/`skills` in `packages/host/src/policy-host.ts`, peer auth in `apps/cli/src/runner-ports/helper.ts`, real mount/device lists in `apps/cli/src/runner-ports/policy.ts`, and symlink/edit-lock/rollback guards in `packages/agent/src/tools/workspace-path.ts` and `packages/agent/src/tools/patch.ts`; harden `packages/agent/src/scm.ts` and replace `cpSync` `--worktree` in `apps/cli/src/runner-requests.ts` with real git worktrees; fix XSS/`MessagePort` hijack in `apps/web/src/room-previews.ts`, untrusted framing in `packages/project/src/reviews.ts`, `O_NOFOLLOW`/`.git`/EXIF guards in `apps/cli/src/runner-send-files.ts`, and `"member"` socket scopes in `packages/host/src/ssp/registry.ts`; change Hub `device-code.ts` to upsert without wiping custody/epochs; align iOS APNs E2EE envelope/cipher/AAD across `packages/hub/src/push-transports.ts`, `packages/hub/src/push.ts`, and `apps/mobile/ios/App/NotificationService/NotificationService.swift`; clean failed `admit` receipts in `packages/host/src/inference-transfer.ts`; gate Hub fetches in `packages/host/src/native-carriers.ts`.
- **Runtime, Scheduler, Tools & UI Fast Lane Closure:** Wire `packages/host/src/admission.ts` and align `host.pause`/`host.halt` target matching across `packages/host/src/ssp/host.ts` and `packages/host/src/daemon/dispatch.ts`; harden `thread.continue` in `packages/host/src/ssp/thread.ts`; eliminate the `:00` cron spin across `packages/host/src/scheduler.ts`, `packages/events/src/schedule.ts`, and `packages/host/src/daemon/loops.ts`; handle idle workers in `packages/project/src/plans.ts`, populate `changedPaths` in `packages/host/src/mission-home/missions.ts`, and fix quota-reset clamping in `packages/inference/src/governor.ts`; wire the five RP inference handlers in `packages/host/src/rp/inference.ts`, propagate HTTP 429 in `packages/inference/src/providers/runner-session.ts`, forward `kind: 'custom'` (`apply_patch`) on Anthropic/Gemini, cap command log RAM, and enforce image size guards before provider send; wire `appendStreamingToken` in `packages/app/src/shell/controller.ts`, eliminate triple `O(N)` per-tick reconciliation in `packages/app/src/shell/controller-scroller.ts`, add `rAF` coalescing in `packages/app/src/shell/mount.ts`, and inject real release versions in `packages/telemetry/src/product-edge.ts`.
- **Wave 0 Exit Gate:** Cross-provider byte-for-byte prompt-cache invariance tests pass on OpenAI, Anthropic, and Gemini; `bun run ready`, `bun run eval:prompts`, `bun run contracts:check`, and `bun run full` pass with zero regressions.

### Wave 1 — Portfolio Sidebar, 1-Click Multi-Disciplinary Team Spinning & Calm Triage

**Goal:** Deliver the 6-concept calm Director experience on desktop and web, unlocking Hudson-Hawk's existing multi-harness, collaborative Plan, and visual Review superpowers.

- **Vocabulary, Chrome & Cold-Start Cleanup:** Compress 12+ overlapping concepts into 6 anchors (**Staff**, **Projects**, **Missions**, **Shared Plan**, **Needs You**, **Briefs & Interactive Pages**); remove `"Backstage Ops"`, raw `JSON.stringify` approval dumps, and Space SQL textareas from default views (`packages/app/src/frontstage-view.ts`, `packages/app/src/setup-view.ts`, `packages/app/src/workspace-views/executive.ts`); unify `"Project manager"` naming; promote `packages/app/src/brief/view.ts` to `/today` (**Daily Brief**); replace `/welcome` and `/pair` CLI walls with a 4-step conversational onboarding flow (`packages/app/src/workspace-views/onboarding.ts`) featuring live harness/env detection, Claude Code & Codex session import, `onboard doctor`, a `Settings → Privacy` outbound-flow audit page, and an indestructible `Cmd+Shift+D` local self-debug thread.
- **Portfolio Sidebar Tree & Reversible Triage:** Remove `HIDDEN_SIDEBAR_WORK_KINDS` suppression in `packages/app/src/workspace-views/directory.ts` and full-origin reloads in `packages/app/src/workspace-views/active-screen.ts`; upgrade `packages/app/src/shell/rail.ts` with deterministic 8-hue project accents (`packages/ui/src/tokens.ts`), live busy counters, indented `Mission → Lead → Workers → Reviewer` trees with harness glyphs, inline clickable PR/Deliverable chips, 6-shape colorblind-safe indicators on one shared 30 Hz clock, >60m idle auto-folding, and an instant 8-second reversible `PlacementUndoBar` (`Cmd+Z`, 5-minute daemon token window) instead of archive modals.
- **1-Sentence → 1-Click Multi-Disciplinary Team Spinning:** Generalize `StageKind` in `packages/protocol/src/agents.ts` (`research`, `plan`, `design`, `build`, `write`, `analyze`, `ops`, `integrate`, `review`, `verify`) with DAG `dependsOn` and `deliverableKind`; replace the 6-regex single-paragraph parser in `packages/project/src/frontstage.ts` with schema-validated multi-role proposals across all 17 roles in `packages/project/src/roles.ts` + `custom:<slug>`; add a first-class `team_propose` tool in `packages/agent/src/executive-tools.ts`, a team-composition skill, and an inline editable `TeamProposalCard` wired to `packages/app/src/agents/view.ts` (`AgentPickerView`) with atomic 1-click launch; update Chief instructions in `packages/agent/src/prompts.ts` to propose teams directly in conversation.
- **Persistent Right Rail, Split View & Keyboard-First Needs-You:** Transform `packages/app/src/shell/view.ts`'s right dock from trivial `"Session: Idle"` into a persistent 3-tab `Plan | Team | Deliverables` rail surfacing `packages/app/src/document/view.ts` and `packages/app/src/review/view.ts`; extend `ConnectedViewerHost` and `packages/ui-logic/src/layout.ts` to DOM-preserving CSS Grid 2-pane Split View + universal `Cmd+E` selection quoting; add supervisor notification interception, blocking-only OS Dock badge, floating Chief `DecisionDock`, wide-screen master-detail split in `packages/app/src/inbox/list-view.ts` with zero-jump row placement, `J/K`/`A–Z`/`1–4`/`Enter`/`P`/`S`/`R` triage in `packages/app/src/inbox/keys.ts`, and structured `ApprovalReceiptCard`.
- **Wave 1 Exit Gate:** Five new user-facing E2E journeys pass (1-Goal Multi-Disciplinary Spin, Keyboard-Only 5-Item Needs-You Triage, DOM-Preserving Split Continuity, Cross-Channel Settlement, First-5-Minutes Cold Start); `Cmd+N` composer focus latency <250 ms under 200 threads + slow `git status`; `bun run budget:web` stays within cold bundle limits.

### Wave 2 — Systems Resilience, Multi-Reader WAL, Sandbox/Process/Git Hardening & Batch PRs

**Goal:** Close every Tier-1 durability, concurrency, inference-reliability, and developer-workflow gap learned from River Pilot's production dogfooding.

- **SQLite WAL Concurrency & Schema Compatibility:** Split `packages/store/src/sqlite.ts` into a singleton writer + scoped N-reader pool with `FiberRef` nested-reader deadlock detection and `StoreLockHeld` spawn-ban guards; adopt OS boot-ID sidecar + `synchronous=NORMAL` + `wal_autocheckpoint=0` + background `WalCheckpointer` (2 s quiet / 8 s max dirty / 250 ms shutdown fsync fallback) + `withDurableCommit` on irreversible boundaries; add dynamic `PRAGMA user_version` capability fencing and `replay` classification to `SspMethodContract`; implement in-DB zstd(9) cold-entry archival and complete `account.erase` / history reset.
- **Inference Guards, Dialects & Premature-Idle Nudging:** Add 16 KiB sliding-window `Repetition` detection and `ReasoningBurst` detection in `@hudson/inference`; upgrade `PlanGovernor` with generational wave deduplication (`attemptGeneration`) and 250 ms recovery probe pacing; parallelize `checkpoint.slots` tool calls; convert `stopReason === 'length'` cut-off tool calls into recoverable split-edit errors (up to 3 stalled truncations); add 64 KiB metered upload-stall detection & `LeftOut` image memoization; add a data-driven `WireDialect` registry with first-class Chat Completions (OpenRouter, Ollama, LM Studio, Groq, DeepSeek, Custom) and Gemini Interactions API adapters; port zero-LLM structural premature-idle nudging (`.git/MERGE_HEAD`, open non-draft PR checks, `in_progress` plan steps with 3-nudge → blocker escalation), adaptive `idleStreak` doubling, and direct `{entryId, submissionDigest}` return from `thread.submit`.
- **OS Sandbox, Process Teardown, Git & Self-Healer:** Adopt `WNOWAIT` zombie-held PGID teardown + macOS `bun:ffi` `PROC_PIDUNIQIDENTIFIERINFO` + `kqueue NOTE_EXIT`; add Linux `systemd-run --user --scope` transient sub-slices + subreaper keeper + Landlock v6 + seccomp-BPF `prlimit64` filter for untrusted turns; centralize shared Git safety constants + dynamic `GIT_CONFIG_COUNT` helper neutralization + 2-step `--no-checkout` worktree creation + rollback-safe merged worktree cleanup; ship a host-owned batched `PrPoller` (6 PRs/GraphQL query, merge-queue state machine, webhook-accelerated); build a standalone core-free self-healer binary (`effect` + `@hudson/protocol` release module only, LaunchAgent / FNV-1a jittered systemd timer) plus kernel `ExitWatch` (`kqueue`/`pidfd_open`) and protocol `swap_guard` to formally discharge `Release.tla`'s `WF_vars(Recovery)` assumption.
- **Wave 2 Exit Gate:** `bun run tlc`, `bun run mutate` (`--min-score 45`), `bun run bench:gate`, 10-thread real-store streaming `probe_ms` load test, and `SIGKILL` crash/recovery matrix all green.

### Wave 3 — Interactive Pages, Simulators, Zero-Server Team Sharing, Mobile Dock & Offline UI Lab

**Goal:** Deliver River Pilot's highest-leverage visual, collaborative, mobile, and verification differentiators natively in Hudson-Hawk's Effect v4 + Effect UI architecture.

- **Zero-HTML-Rewriting Interactive Pages & 3-Tier Error Routing:** Serve desktop Interactive Pages over a dedicated `hudson-artifact://` scheme with an isolated script world, 64 KiB SQLite-backed `localStorage` shim, `GestureGate`, and native `ReviewView` pin-commenting (eliminating regex HTML injection); deploy a three-tier `@hudson/host/ErrorRouter` routing thread-scoped operational failures into the thread's agent inbox with 10-minute dedup while keeping raw errors off status bars and surfacing structured `report_problem` notices; upgrade memory consolidation in `packages/project/src/memory-dream.ts` with two-half tool-less parallel dreaming and explicit `Directive` vs `Note` authority tiers.
- **Built-In Native iOS Simulator & Android Emulator Engine:** Implement a proposed `@hudson/broker/SimulatorEngine` backed by a native Rust UDS sidecar (`CoreSimulator`/`SimulatorKit`/`libxpc *_4sim` HID with clean `dispatch_release`/`CGColorSpaceRelease` hygiene + Android headless gRPC/ES256-JWK + embedded accessibility `.dex` over loopback ADB), `interactionHash` / 4-pass `@eN` ref tracking, split-UUID `/tmp` local probe, and `PubSub` per-UDID consent revocation plugged into `LiveViewHub`.
- **Zero-Server P2P Team Sharing:** Implement a proposed `@hudson/host/TeamSharing` service with 6-digit CSPRNG peer pairing over direct LAN/WebRTC/Noise_IK, single-source zero-oracle `evaluateShareAccess` with post-snapshot WAL re-check, 256 KiB deny-by-default projection DTOs, `<external-team-context>` escaping, `"external_team"` principal allowlist, and durable per-peer reply outbox.
- **Mobile 30-Second Portfolio Triage & Native Parity:** Replace the hamburger drawer in `apps/mobile` with a thumb-zone 4-tab bottom dock (`Threads`, `Docs`, `Pull requests`, `Search`) + floating `Needs-you` pill; add sequential `Focus Mode` + `Peek chat tail`, mobile PR merge + searchable CI failure-log reader, native iOS/Android on-device voice dictation, durable offline send outbox, direct phone-to-VM LAN/tailnet failover, QR + 6-digit Noise-bound SAS pairing, hardware-backed keys (`SecureEnclave.P256` / Android Keystore), Android client parity, trigger-maintained byte-budgeted mobile SQLite cache (`auto_vacuum = INCREMENTAL`) tested under 100 kbit/s chaos simulation, and an in-memory `Sample Host` demo.
- **Full-Window Offline UI Lab & Deterministic Test Gates:** Expand `apps/workbench` into a full-window offline UI Lab (60+ desktop & mobile scenes, torture presets, unanswered-RPC auditor, visual-diff contact sheet, 100+ thread fleet simulator); add two-sided HTTP fixture gates to burn down the fixed-wait entries in `scripts/test-waits-baseline.json`, dual-canary host pollution traps, git-range first-parent secret scanning, and negative meta-tests for `scripts/check.ts` and `scripts/secrets.ts`; prepare i18n string extraction (`packages/ui`, `packages/app`) and signed multi-platform installers (macOS, Windows, Linux `.deb`/`.rpm` + headless `systemd` unit).
- **Wave 3 Exit Gate:** Full `bun run full`, `bun run licenses`, `bun run secrets`, `bun run doc-refs`, `bun run ready --repeat 10`, and end-to-end visual regression snapshots in `apps/workbench` pass cleanly.

---

## 6. The "Do Not Regress" Hudson Moat Matrix

Adopting River Pilot's product calm and runtime pragmatism must **never** weaken the structural and product moats where Hudson-Hawk is already decisively ahead. Every Wave 0–3 design review and pull request must verify compliance against the matrix below.

| Moat Category | Why Hudson-Hawk Is Ahead | Enforced Guardrail / Verification Anchor | What NOT to Copy from River Pilot |
|---|---|---|---|
| **Formal & Mutation Verification** | 21 TLC-verified TLA+ models with negative witnesses (`specs/tla/teleport/MissionMove.tla`, `specs/tla/siwc/SiwcCustody.tla`, `specs/tla/siwc/SiwcLease.tla`, `specs/tla/release/Release.tla`), AST mutation testing (`scripts/mutate.ts`, `--min-score 45`), bidirectional SSP/RP contract coverage (`e2e/replay/contract-coverage.test.ts`), calibrated W1–W8 bench gates (`bun run bench:gate`). | `bun run tlc`, `bun run mutate`, `bun run contracts:check`, `bun run bench:gate`, `bun run full` | Zero formal verification, zero mutation testing, and loosely typed string-dispatched Backend/Workflow RPCs. |
| **Effect v4 Concurrency & Module Discipline** | Pure Effect v4 `Context.Service` / `Layer` / `Scope` / `FiberSet` DI, zero process-global mutable singletons, strict inward DAG enforced by `scripts/check.ts`, 800-line first-party module cap (`scripts/module-size.ts`), zero type-escape ratchet (`scripts/type-escapes.ts`), zero dead-code ratchet. | `bun run check`, `bun run module-size`, `bun run type-escapes`, `bun run deadcode` | Process-global `LazyLock<Mutex<...>>` singletons, 3,000–9,166-line monoliths (`river-pilot/crates/core/src/store.rs`, `river-pilot/crates/daemon/src/link/client.rs`), and 1-second SQLite polling loops. |
| **Per-Thread Storage Isolation & Live Upgrades** | Per-thread `STRICT` SQLite databases (`packages/store/src/schema-v1.ts`), isolated reader processes, forensic `.recover` salvage, and runner-surviving live daemon upgrades (`SIGUSR2`) that keep active turns alive across releases. | `specs/tla/release/Release.tla`, `SIGKILL` crash & live-swap durability suites | Monolithic JSON-in-body `threads.sqlite` with `json_extract` indexes; 30-minute idle waits or killed turns during upgrades. |
| **Semantic Policy, Cryptographic Authority & Quarantined Readers** | `unbash` AST shell inspection + LLM `GuardJudge`, cryptographically bound ES256 grants & `owner_submission_ref` proofs (`packages/host/src/executive-ops.ts`), minor-unit spend caps, independent non-author verification (`packages/project/src/work-reviews.ts`, `packages/project/src/mission-reviews.ts`), and zero-tool Quarantined Readers (`packages/agent/src/executive-tools.ts`) isolating untrusted email/web inputs. | Policy mutation suite, cryptographic digest & floor invariant tests | Opaque `Class::Shell` policy rules, prompt-politeness delegation framing, `O(N)` whole-file `journal.jsonl` rewrites, naive substring memory recall, and agent-inflatable `P0..P3` priorities. |
| **Tool Budget, Code Mode & SIWC Custody** | 16-resident / 77-deferred tool budget (`<= 6,500` tokens), QuickJS-WASI Code Mode, MCP ReDoS-safe schema compilation, TLA+-verified SIWC custody & HPKE access-only leases, and hierarchical `PlanGovernor`. | `bun run verify:agent`, `bun run verify:mcp`, `specs/tla/siwc/SiwcCustody.tla`, `specs/tla/siwc/SiwcLease.tla` | Flat 35–55+ resident tool schemas bloating every turn prefix, and in-memory unrevoked OAuth queues. |
| **Zero-React Effect UI & Bundle Budget** | 100% Effect UI (`@effect/ui`, `@effect/ui-kit`, `@effect/ui-opentui`) with 480 KB JS / 12.8 KB CSS cold bundle budget (`bun run budget:web`), sub-paragraph streaming markdown, DOM-preserving `ConnectedViewerHost` (`packages/app/src/shell/view.ts`), and 27 typed native `ui_render` components (`packages/elements/src/ui-spec-view.ts`, `packages/shared/src/ui-catalog.ts`). | `bun run budget:web`, `bun run check` (banning React/third-party UI frameworks) | React/Tauri webview bundle bloat, 10 Hz CLI/TUI polling loops, or falling back to raw HTML strings for structured briefings/calculators where native `ui_render` is cleaner and faster. |
| **True Multi-Harness Multi-Model Orchestration** | Native multi-harness dispatch across `native`, `codex`, `claude`, and `antigravity` (`packages/protocol/src/harness-models.ts`, `packages/project/src/mission-plan.ts`, `packages/app/src/agents/view.ts`) with Home-enforced host/payer/isolation invariants. | Mission plan & multi-harness assignment tests | Locking orchestration to a single runtime harness or letting sub-agents swap payers/hosts behind the owner's back. |
| **Away-From-Desk Channels, Teleport & Visual Critique** | 6-platform messaging gateway (`packages/channels/src/adapters`: Slack, Telegram, WhatsApp, iMessage, Discord, GitHub) with durable settlement (`packages/channels/src/cards.ts`, `packages/channels/src/card-answer.ts`), TLA+-verified cross-machine Mission Teleport (`packages/host/src/placement-arbiter.ts`, `packages/host/src/mission-move.ts`), sealed E2EE push, opt-in first-party telemetry with zero 3P SaaS, plus multiplayer spatial-pin `ReviewView` (`packages/app/src/review/view.ts`), `Studio` (`packages/app/src/studio/view.ts`), and voice `Whiteboard` (`packages/app/src/whiteboard/view.ts`). | `specs/tla/teleport/MissionMove.tla`, channel settlement & sealed-push E2E journeys, `bun run secrets` | Always-on iOS Mixpanel analytics, deleted push notifications, disconnect/reconnect on transport fallback, desktop-only approval silos, or "no unsolicited PRs" community-hostile policies. |

---

## 7. Spec Governance & Verification Contract

Every implementation ticket derived from this specification suite must adhere to Hudson-Hawk's standing engineering gates before commit:

1. **Pre-Commit Fast Gate:** `bun run ready` (runs `scripts/check.ts`, Biome lint, affected tests, prompt evals, TLC for touched models, and SSP contract coverage).
2. **Flake & Order Independence:** `bun run ready --repeat 10` for all new or modified E2E journeys, model tests, and durability tests.
3. **Documentation Reference Integrity:** `bun run doc-refs` must pass with zero unresolved Hudson-Hawk paths, line ranges, anchors, or `bun run` scripts. All River Pilot paths in this suite remain strictly prefixed with `river-pilot/`.
4. **Full Local Release Gate:** `bun run full` (includes `bun run tlc`, `bun run mutate` with `--min-score 45`, `bun run licenses`, `bun run secrets`, `bun run bench:gate`, and randomized suite execution) at the end of every wave.
