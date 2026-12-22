# 01 — Product Model, Roles, Warps & Multi-Disciplinary Team Orchestration Spec

**Series:** [Index](./README.md) · **01 Product Model & Orchestration** · [02 Desktop UI & Interaction](./02-desktop-ui-and-interaction-spec.md) · [03 Attention Triage, Briefs & Visual Review](./03-attention-triage-briefs-and-visual-review.md) · [04 Onboarding & Mobile](./04-onboarding-away-from-desk-and-mobile-spec.md) · [05 Prompts, KV Cache & Compaction](./05-prompts-kv-cache-inference-and-compaction-spec.md) · [06 Tools, Sandboxing, Git, PRs & Simulators](./06-tools-sandboxing-git-prs-and-simulators-spec.md) · [07 Durable Runtime & Verification](./07-durable-runtime-networking-upgrades-and-verification-spec.md) · [08 Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)

**Specimen Reference:** `riverai-org/river-pilot` @ `1628c6e80b226756bd3ec86cdb65f871250f45be`
**Target System:** Hudson-Hawk (`effect@4.1.7` + Effect UI `@effect/ui` / `@effect/ui-kit` / `@effect/ui-opentui`)

---

## 1. Executive Thesis & The 5-Concept Mental Model

River Pilot's product thesis is stated in a single organizing principle: **organize agents the way a company organizes people, not as fifteen multiplexed terminals.** Rather than exposing DAG editors, YAML agent manifests, role-administration dashboards, or per-thread log tails, River Pilot models multi-agent execution as a SQLite-backed state machine over durable peer threads (`river-pilot/crates/core/src/store.rs`) projected onto **five calm user-facing concepts**.

### 1.1 The 5-Concept User Mental Model

| Concept | User Meaning | Backing River Pilot Primitives | Primary UI Surface |
| --- | --- | --- | --- |
| **1. Staff** | Standing operational partners (Chief of Staff, Janitor) that hold portfolio continuity, spin up teams, sweep git hygiene, and absorb routine churn. | Ordinary persistent threads (`Thread::persistent`) pinned in the `Staff` warp (`top: true`), configured via file-backed Markdown commissions (`river-pilot/crates/core/src/instructions.rs`) and an explicit human-only `Thread::delegate` (**Acts for me**) bit. | Top pinned `Staff` warp in sidebar; `Instructions` & `Scratchpad` workspace tabs. |
| **2. Warps** | Lightweight visual and operational project rooms grouping a Warp Captain, parallel specialist workers, and auto-retiring reviewers. | `warps`, `dissolved_warps`, `shared_warps` tables (`river-pilot/crates/core/src/warps.rs`), 14-color palette + optional `WarpStyle`, `Families::displayed` nesting. | Color-tinted collapsible sidebar containers with live worker countdowns (`↻ N`), nested team hairlines, and rolled-up needs counts. |
| **3. Shared Plans** | Revision-locked execution blueprints that act simultaneously as the user's reviewable memo and the ephemeral team charter. | `artifacts` (`kind = 'plan'`), `artifact_revisions`, `PlanTask` (`pending`/`in_progress`/`completed`/`cancelled`), `builtRevision`, `previousOwners` (`river-pilot/crates/core/src/plans.rs`). | Side-by-side `Plans` pane opening automatically on `create_plan`, with a single-click `Build` button and atomic `delegate` handoff. |
| **4. Needs-You** | The single prioritized, declaration-only human decision queue across all warps and linked machines. | `human_decisions`, `dismissed_needs`, `completed_needs`, `brief_links`, `items` (`kind = 'question'`) (`river-pilot/crates/core/src/needs_human.rs`, `river-pilot/crates/core/src/questions.rs`, `river-pilot/crates/core/src/board.rs`). | Sticky **Decision Dock** pinned above the composer + cross-host `Needs you` inbox + OS Dock badge (questions & approvals only). |
| **5. Briefs & Interactive Pages** | Durable reference digests, daily shared outlines, and sandboxed runnable artifacts that outlive chat transcripts and ephemeral worktrees. | `artifacts` (`kind = 'brief'`, dual HTML + derived Markdown), `daily_blocks`/`daily_pages` (`river-pilot/crates/core/src/daily.rs`), `status_board.rs`, opaque-origin HTML previews with gesture-gated `postMessage` (`river-pilot/crates/core/src/briefs.rs`). | `Briefs` table, `Status board` (KPIs + journal-derived Live History + Analytics), `Daily` outline, and right-pane interactive HTML / Browser tabs. |

### 1.2 Deliberate Omissions: Why There Is No Role Manager Wizard or Standalone "New Project" Modal

A defining discipline of River Pilot's product design is what it intentionally **refuses** to build:

1. **Zero shipped commissions and no Role Manager / Agent-Builder wizard.**
   - `river-pilot/skills/chief-of-staff/SKILL.md` ships no pre-baked org chart, role catalog editor, or schedule form. Invoking `/chief-of-staff` auto-discovers principal identity (`git config user.name`, `gh api user`), renames the thread, enables `persist`, pins it into the `Staff` warp (`top: true`), drafts a minimal Markdown commission file (`commissions/chief-of-staff.md` with header `warp · model · tick · kill criteria`), and surfaces **one** consolidated approval gate (`Adopt these standing orders?` on `Needs you`, or a PR in a user-named policy repo).
   - Cloning an existing team's playbook (`/chief-of-staff copy <dir>`) rewrites paths and principal metadata automatically and asks **one consolidated question** (which lanes to run and each lane's budget), silently dropping unselected lanes.
   - **Why this works:** Role wizards force users to invent an organizational topology *before* they have real work. Conversational commissioning turns staffing into an inspectable, diffable document adopted in one click.

2. **No standalone "New Project" modal or project-configuration form.**
   - Projects materialize on demand from work itself. Saying *"plan a warp to build X"* in any thread triggers `create_plan`, and either clicking **Build** or running `delegate` (`delegate_plan_attributed` in `river-pilot/crates/core/src/plans.rs`) automatically creates a color-coded warp named after the source thread and pulls the thread family into it.
   - Alternatively, telling the Chief of Staff *"spin up a team for X"* invokes `warp spawn { relationship: "top_level", new_warp: "<Project>" }` directly.
   - **Why this works:** Eliminates pre-work administrative friction. A 2-thread task never pays project-creation ceremony, while a 6-thread initiative automatically promotes into a visual warp with a Captain.

3. **No static workflow DAG editor or fixed staffing templates.**
   - `river-pilot/skills/river-pilot-warps/SKILL.md` directs coordinators to size the warp from the brief's independent deliverables rather than a rigid template. A single organizational threshold—**any warp reaching 4 or more threads receives a persistent `/warp-captain`**—keeps small efforts lightweight (zero coordinator overhead for 1–3 threads) while preventing coordination collapse at 4–12 threads.

4. **Prose never mutates triage queues.**
   - Writing a question in chat prose or attaching a PR via `attach_pr` never places a chip on `Needs you`. Only structured declarations (`ask_question`, tool approvals, `board`, or `notify_user.needs`) enter human triage, preventing agent verbosity from flooding attention.

---

## 2. Five Orthogonal Control Planes & Composable Topologies

The central architectural breakthrough in `river-pilot/crates/core/src/warps.rs`, `river-pilot/crates/core/src/delegation.rs`, and `river-pilot/crates/core/src/notify.rs` is refusing to overload a single parent/child tree with grouping, lifecycle ownership, reply routing, notification escalation, and control permissions. Instead, River Pilot separates **five orthogonal control planes**.

```mermaid
flowchart LR
    subgraph P1["Plane 1: Warp Grouping (Thread::warp)"]
        WStaff["Warp: Staff (top: true)"]
        WProj["Warp: Project X (color 0..13)"]
    end

    subgraph P2["Plane 2: Delegation Ownership (Thread::parent + delegation)"]
        Par["Parent Thread (Status::Delegating)"]
        Ch["Child Thread (Working -> ResultReady -> Finished)"]
        Par -. "warp finish / warp acknowledge(delivery)" .-> Ch
    end

    subgraph P3["Plane 3: Request Routing (requests.caller)"]
        CallT["Caller::Thread (any warp/sibling)"]
        CallU["Caller::User (typed: true)"]
        Target["Target Worker Thread"]
        CallT -->|"warp send kind=request (Steer)"| Target
        Target -->|"Auto PeerKind::Result (64 KiB chunks)"| CallT
        CallU -->|"Direct human prompt"| Target
        Target -->|"Replies directly to Human"| CallU
    end

    subgraph P4["Plane 4: Escalation Firewall (Thread::reports_to)"]
        Sub["Subordinate Worker"]
        Sup["Supervisor (Captain / Caller)"]
        Hum["Human / Needs You"]
        Sub -->|"notify_user + needs (intercepted)"| Sup
        Sup -->|"Curated escalation only"| Hum
    end

    subgraph P5["Plane 5: Control Authority (Authority enum)"]
        Auth1["ActsForUser (delegate: true, human-only)"]
        Auth2["Parent (target.parent == caller)"]
        Auth3["Captain (target.reports_to == caller)"]
        Act["warp act + reopen retired + sidebar ops"]
        Auth1 --> Act
        Auth2 --> Act
        Auth3 --> Act
    end
```

### 2.1 Detailed Specification of Each Plane

#### Plane 1 — Warp Grouping (`Thread::warp`, `warps`, `dissolved_warps`, `shared_warps`)
- **Semantics:** Pure sidebar organization, visual framing, and `watch { scope: "warp" }` visibility boundary (`river-pilot/crates/core/src/warps.rs`).
- **Model:** `Warp { id, name, color: u8, style: WarpStyle, shared_host: Option<String> }` over a 14-color palette (`COLORS = 14`), auto-selecting the first unused index or wrapping `used.len() % 14`.
- **Uniqueness & Resolution:** `Store::resolve_warp` resolves exact `id`, exact `name`, then case-insensitive `name` (bailing with all `"<name> (<id>)"` candidates on ambiguity). `refuse_taken_warp_name` forbids duplicate personal warp names case-insensitively.
- **Non-Destructive Dissolution:** `WarpOp::Dissolve` refuses if any member carries `delegate: true` (`keeps_pin`) or if `shared_host.is_some()`. Otherwise it writes a single `warp_dissolved` journal entry, deletes from `warps`, clears `thread.warp = None`, revokes team shares, and writes a permanent `dissolved_warps` tombstone under `with_durable_commit` (`PRAGMA synchronous = FULL` + macOS `fullfsync = ON`) so linked hosts never resurrect dissolved warps. Threads, worktrees, files, and parent edges remain untouched.
- **Sidebar Ordering & Minimal-Rewrite Retired Slots:** Outside `Placement::Retired`, `write_order_at` keeps every warp contiguous and depth-first (`Families::displayed`, nesting `Role::Reviewer { author }` beneath its author with cycle detection). Inside `Placement::Retired`, slots are spaced by `RETIRED_GAP = 1024`; `retired_slots` runs an O(n log n) longest strictly increasing subsequence (`longest_increasing`) to keep the maximum number of rows untouched, minimizing cross-host WAL replication churn.

#### Plane 2 — Parentage & Two-Tier Delegation Ownership (`Thread::parent`, `Thread::delegation`)
- **Lifecycle:** Delegated children (`relationship: Child`, default on `warp spawn`) traverse `Delegation::Working` → `Delegation::ResultReady` → `Delegation::Finished`. While any child is `Working` or unacknowledged `ResultReady`, the parent remains in `Status::Delegating`.
- **Two-Tier Acceptance (`river-pilot/crates/core/src/delegation.rs`):**
  - **Ephemeral children (`warp finish`):** Requires `!child_running` (no busy status, active turn, running/waiting tools, pending question, queued items, pending peers, or pending answers) and `!unresolved_work(child)`. If idle with a completed assistant reply newer than `max(startedSeq)` of active requests (e.g., held by open-task nudges), `finish_delegation` settles those requests inline, sets `delegation = Finished`, clears `delivery`/`acknowledged`/`sleep`/`nudge`/`allowed`, sets `placement = Retired`, and invalidates placement undo.
  - **Standing/persistent children (`warp acknowledge { thread, delivery }`):** When a child settles, `thread.await_review()` sets `ResultReady` and mints a fresh `delivery` UUID. `acknowledge_result` checks `child_settled` (not running, no active requests—*without* blocking on the child's own sub-workers!), enforces exact `delivery == thread.delivery` CAS (rejecting stale reviews), moves `delivery` into `acknowledged`, re-arms the child's tick (`arm_tick`), and keeps the standing child alive.

#### Plane 3 — Per-Request Caller Routing (`requests` table, `Caller` enum)
- **Decoupled Reply Graph:** `WorkRequest { id, thread_id, caller, state: Queued | Active | Completed, outcome, replyId, completionGroup, completionReplyId, deliveryError, resume, typed, joined, externalTeamCaller }` tracks who asked for each unit of work independently of `Thread::parent` or `Thread::warp`.
- **`Caller` Variants:** `User`, `Thread { thread }`, `Team { conversation }` (legacy), `ExternalTeam { peer_id, share_id, request_id, email, company_domain, verified_org }`.
- **Automatic Single-Result Delivery (`settle_requests_in`):** When a turn settles, River Pilot automatically routes the final assistant reply as `PeerKind::Result` (split on UTF-8 boundaries at `MAX_EVENT_BYTES = 64 KiB` with deterministic IDs `completion:<request_id>:<index>`), deduplicating redundant `resume: true` requests from the same caller and deleting coalescable `PeerKind::Progress` events for `(recipient, from, request_id)`.
- **Four Settlement Modes:** `Deliver` (standard result/failure), `Outage` (appends `OUTAGE_NOTE` promising automatic resume), `Withhold` (returns `(caller, req_id)` for post-restart coalescing), and `Retired` (prefixes `RETIRED_NOTE = "Settled on retirement"`). Missing/retired callers stamp `$.deliveryError`, raise `unread` on the worker, and journal `delivery_error`.
- **Direct Human Intervention Without Breaking Parentage:** If a human types directly into a delegated child (`Caller::User`, `typed: true`), that request settles straight back to the human without disturbing the child's parent delegation edge.

#### Plane 4 — Escalation Firewall (`Thread::reports_to` + `Store::notify_recipient`)
- **Interception Rule (`river-pilot/crates/core/src/notify.rs`):** When a thread calls `notify_user` (with or without `needs`), River Pilot checks `notify_recipient`:
  - If `thread.delegate == true` (**Acts for me**) or `owner_alert` is true (`Caller::User && request.typed`), the notification reaches the human and `Needs you`.
  - Otherwise, if the thread has an active `Caller::Thread` request OR `thread.reports_to` is set (`warp report { thread }`), `notify::relay` intercepts the call, formats `input.needs` as plain text under `"Needs this thread asked to raise (not posted to the user):"`, posts it as `PeerKind::Message` to the supervisor's `peer_inbox`, wakes the supervisor, and informs the worker that the supervisor decides what reaches the user.

#### Plane 5 — Control Authority & Pinning (`Authority` enum, `Thread::delegate`)
- **Strict Authority Hierarchy (`delegation.rs`):** `Authority::ActsForUser` (`sender.delegate`) > `Authority::Parent` (`target.parent == sender`) > `Authority::Captain` (`target.reports_to == sender`).
- **Actuation Matrix (`warp act` in `river-pilot/crates/core/src/warps.rs`):**
  - **Human-only (`USER_ONLY_ACTIONS`):** `publish_thread`, `unpublish_thread`, `set_delegate` — rejected from every agent tool.
  - **`ActsForUser`-only:** `DISPLAY_ACTIONS` (`move_thread`, `move_warp`), `FOR_USER_WORKFLOW` (`build_plan`), plus `approve`, `set_model`, `set_title`, `set_instructions`, `make_independent`, `set_reports_to`, `dismiss_need`. Also gates cross-warp `spawn` (`warp != parent.warp` or `new_warp`), cross-warp `warp wait`, and the exclusive `state` fleet-inspection tool.
  - **`ActsForUser` | `Parent` | `Captain`:** `SETUP_ACTIONS` (`retry_setup`, `dismiss_setup`, `recreate_worktree`) and operational controls (`resume`, `stop`, `kill_thread`, `cancel_tool`, `set_placement`, `set_persistent`). Every execution writes an attributable `"on_behalf"` journal record recording `(actor, authority, action)`.
- **Delegate Pinning (`keeps_pin`):** `Action::SetDelegate` requires `Placement::Active`, `!thread.delegated()`, and `published.is_none()`. Once pinned, the store refuses retiring, backlogging, forking, delegating, moving out of its warp, or dissolving its warp.

### 2.2 Composing Complex Topologies Without Tree Locks

| Scenario | Warp Plane | Parent Plane | Request Caller Plane | Reporting Plane | Authority Plane |
| --- | --- | --- | --- | --- | --- |
| **Cross-family PR Reviewer** | Same warp as author (`Families::displayed` nests under author) | `parent = None` (`top_level`) so author isn't forced into `warp finish` | `Caller::Thread(author)` routes verdict back; triggers atomic auto-retire | Relays to `Caller::Thread` | Author can wake retired reviewer via `warp send kind=request` |
| **Standing Warp Captain** | Owns project warp (`watch scope=warp`) | `Child` of CoS *or* `TopLevel` | `Caller::Thread(CoS)` settled via `warp acknowledge(delivery)` CAS | Workers set `reports_to = Captain` | `Captain` over reporting workers (`retry_setup`, `stop`, `resume`) |
| **Cross-Warp CoS Steering** | CoS in `Staff`; target in `Project B` | No parent link required | `Caller::Thread(CoS)` via `Delivery::Steer` | Target keeps existing `reports_to` | `ActsForUser` permits cross-warp `spawn`, `wait`, `act`, `state` |
| **Human Direct Intervention in Worker** | Worker stays in `Project B` | Child link to Captain stays intact | `Caller::User (typed: true)` | Bypasses `reports_to` for that turn only | User supersedes all planes |
| **External-Team Blast-Radius Isolation** | Read-scoped to shared subset | External caller stored in `externalTeamCaller` | `Caller::ExternalTeam` (rollback-safe settlement) | Blocked from cross-host relays | Hard-blocked from `warp` mutate ops, `answer_question`, `fork_to_host`; cancel sets `queuePaused = true` |

### 2.3 Complete `WarpOp` RPC & Concurrency Contract (`river-pilot/crates/core/src/warps.rs`)

| `WarpOp` | Key Arguments | Core Invariants & Concurrency Behavior |
| --- | --- | --- |
| `List` | — | Runs on `spawn_blocking` against read-only connection (`reader`); returns `{ thread, warp, warps, unwarped }`. |
| `Create` / `Dissolve` | `name` / `warp` | Case-insensitive unique names; `Dissolve` checks `keeps_pin`, refuses `shared_host`, writes durable `dissolved_warps` tombstone. |
| `Assign` | `thread, warp, top, host` | Moves thread family; `top: true` atomically raises warp to position `0` (remote requires `SIDEBAR_RAISE_ONLY` capability). |
| `Spawn` | `title, prompt, warp, new_warp, cwd, host, model, effort, context_window, relationship, persistent, role` | `title <= 40` chars; cross-warp/`new_warp` requires `delegate && TopLevel`; `Reviewer` resolves `[review] model` + `review-effort.toml`; `cwd` inherits local parent or `""` remote; cross-host packs `inheritedModel` and expands linked items. |
| `Finish` / `Acknowledge` | `thread` / `thread, delivery` | `Finish` verifies idle + zero unresolved work, settles held requests, retires child. `Acknowledge` checks exact `delivery` UUID CAS and re-arms tick. |
| `Act` | `thread, action, host` | Enforces `Authority` tiers and `USER_ONLY_ACTIONS`; appends `"on_behalf"` journal record; rejects transitive 3rd-host forwarding. |
| `Report` | `thread` | Sets/clears `Thread::reports_to`; rejects `shared_host` targets. |
| `Send` | `thread, text, kind, request` | `Request` uses `Delivery::Steer`; `Message`/`Blocker`/`Progress`/`Review` use `peer_inbox`; `Review` forces `review=true, delegate=false`; prefetches GitHub PR status (`pr_report::prefetch`). |
| `Wait` | `threads, timeout_minutes` | Default `30m`, hard cap `360m`; subscribes to `COMMITTED.notified()` before acquiring `READER_PERMITS = 4`; snapshot checks via `unchecked_transaction` with `WAIT_RECHECK = 5s`, `WAIT_COALESCE = 25ms`; atomically consumes matching `peer_inbox` events on exit (`take_peers`). |

---

## 3. End-to-End Multi-Disciplinary Team Spinning Lifecycle

River Pilot transforms a single natural-language goal (*"plan a warp to rebuild billing and update docs"* or *"build Rapids"*) into coordinated multi-disciplinary execution, cross-family code review, CI convergence, and safe worktree teardown without configuration wizards.

```mermaid
sequenceDiagram
    autonumber
    participant H as Human (Director / PM)
    participant L as Lead / Chief of Staff
    participant S as Core Store (SQLite)
    participant C as Warp Captain (Persistent)
    participant W as Specialist Workers (N Worktrees / Models)
    participant R as Reviewer (Cross-Family, Auto-Retire)
    participant G as GitHub PR Poller & Janitor

    H->>L: "Plan a warp to ship feature X (code + assets + docs)"
    L->>S: Read-only exploration + ask_question (if forks exist)
    L->>S: create_plan (roster: Title, Context, Worktree, Owns, Prompt, Outputs, Order)
    S-->>H: Opens Plans pane beside chat (revision 1)
    H->>L: Inline critique -> update_plan (revision 2) -> clicks Build
    S->>L: plan_build_prompt (verified revision 2 + fenced JSON tasks)
    L->>S: Auto-create Warp + spawn Captain (if >= 4 threads) with quoted [grant](item:id)
    C->>S: persist(enabled: true) + watch(scope: "warp")
    C->>W: git worktree add per writer + warp spawn (model/effort/host per discipline)
    par Parallel Multi-Disciplinary Execution
        W->>W: Disjoint file edits / UI previews / QA simulator / Briefs
        W-->>C: notify_user intercepted by reports_to -> PeerKind::Message
    end
    W-->>S: Turn ends Idle -> auto PeerKind::Result + Watch digest
    S-->>C: Wakes Captain (coalesced watch digest + host-fetched PR status)
    C->>S: read_thread(records) verify outputs -> warp finish(child) -> merge to integration
    C->>R: warp spawn(role: "reviewer", relationship: "top_level", model omitted -> gpt-6-astra)
    R->>C: Severity-grouped verdict (blocker/should/nit) over committed diff
    R->>S: Atomic auto-retire in Store::event (reviewer_reporting)
    opt Blockers Found
        C->>W: Fix commits -> warp send(R, kind: "request") wakes retired reviewer
        R->>C: Re-review verdict -> auto-retires again
    end
    C->>G: Push + attach_pr + watch_pr (wake on first failure/review/conflict)
    opt Merge Conflict
        C->>G: Janitor merges default branch in isolated worktree & pushes
    end
    G-->>H: board / notify_user(pr_approval) -> Needs-You merge chip
    H->>C: Approves merge (Decision Dock)
    C->>G: merge_pr (or arms GitHub auto-merge) + record_milestone(evidence)
    G->>G: Janitor 4-part safety proof -> removes stale worktrees -> warp dissolve
```

### 3.1 Phase 1 — One-Sentence Trigger & Revision-Locked Plan Charter (`river-pilot/crates/core/src/plans.rs`)

1. **Read-Only Exploration & Plan Authoring:** When the user asks to plan a warp, `river-pilot/skills/plan/SKILL.md` enforces read-only investigation, surfaces real design forks via `ask_question` (mirroring every open plan question so nothing is buried in prose), and saves a single plan via `create_plan`.
2. **Plan-as-Team-Charter Schema:** A warp plan enumerates each proposed thread's **Title** (`<= 40` chars, enforced by `validate_title` in `river-pilot/crates/core/src/tools.rs`), **Context** (fresh vs. forked), **Worktree** (shared vs. dedicated), **Owns** (disjoint path partition), **Prompt** (goal, constraints, validation commands, report shape), **Outputs**, and **Order** (parallel waves vs. sequential stages).
3. **Revision-Locked Feedback Loop:** `create_plan` sets `Thread::document = "artifact:<id>"`, opening the Plans pane automatically. Every follow-up message revises the plan in place via `update_plan` guarded by optimistic concurrency (`reviewed_plan` rejects stale revisions). Conversational agreement (*"Looks good"*) is explicitly distinguished from execution authorization.
4. **Atomic Execution Entry (`Build` vs. `delegate`):**
   - **Click `Build`:** `plan_build_prompt` verifies the thread is idle, unretired, not setting up, and matches the reviewed `revision`, stamps `builtRevision` and `buildRequest` without bumping `revision` (`mark_plan_built`), and injects the plan plus a fence-injection-safe JSON task list (fenced with `longest_backtick_run(body).max(2) + 1` backticks).
   - **Atomic Delegation (`delegate_plan_attributed`):** Transfers `artifacts.thread_id` to a newly spawned thread (`TopLevel` default, or `Child` with `Delegation::Working`), inherits workspace/model/effort/flags (never conversation history or `allowed` grants), **auto-creates a warp named after `source.title`** and moves the source family into it if unwarped, appends the old owner to `previousOwners`, bumps `revision`, writes dual `plan_delegated` journal entries, clears the source's `document` pointer, and opens `artifact:<id>` on the new thread.

### 3.2 Phase 2 — Auto-Warp Creation & The 4-Thread `/warp-captain` Heuristic

- **1–3 Threads:** The lead thread (or Chief of Staff directly) spawns workers, coordinates via `warp wait` or `watch`, verifies outputs, and integrates without adding a middle management layer.
- **4+ Threads:** The default Chief of Staff standing orders establish one crisp threshold: **any project warp reaching 4 or more threads receives a persistent `/warp-captain`**.
- **Captain Initialization (`river-pilot/skills/warp-captain/SKILL.md`):** Enables `persist { enabled: true }`, subscribes via `watch { op: "subscribe", scope: "warp" }`, creates an integration branch and integration worktree, initializes its `16 KiB` scratchpad roster (integration branch, caller ID, verbatim `[grant](item:<id>)`, per-worker branch/worktree/owned files/validation/gate), and sets `reports_to` on subordinate workers so routine churn never escapes the warp.

### 3.3 Phase 3 — Cross-Discipline, Cross-Model & Cross-Host Specialist Fan-Out

River Pilot spins heterogeneous teams dynamically at `WarpOp::Spawn` time without hardcoded role registries:

- **Fuzzy Model Nicknames & Family Resolution (`river-pilot/crates/core/src/providers.rs`):** Coordinators pass short nicknames (e.g., family or unique substring) rather than brittle dated provider slugs. `Catalog::resolve` resolves across configured providers in priority order, picking the configured reviewer model if in the candidate set else the latest numeric version, emitting `shortest_nickname` disambiguation on ambiguity, and refusing to silently cross billing accounts on exact `<provider>/<model>` references. Model-family runtime quirks are absorbed silently (e.g., `GEMINI_GRACE_MS = 10_000` and `KIMI_GRACE_MS = 10_000` vs. default `1_500ms` tool-call grace in `river-pilot/crates/core/src/config.rs`).
- **Worktree & Checkout Discipline:** Writing workers each get a dedicated worktree branched from the integration branch (`git worktree add -b <branch> <path> <integration-branch>`) passed explicitly via `cwd`, with disjoint `Owns` file sets; Captains never edit a worker's checkout and never rebase an integration branch underneath active workers. Read-only investigators and verifiers omit `cwd` to share the integration checkout without worktree sprawl.
- **Cross-Discipline Surfaces:**
  - *Engineering:* Isolated worktrees, measured `record_milestone` (mandatory `evidence`), `/ship` PR loop.
  - *Design / Visual / Prototypes:* Multimodal `view_image`, embedded Markdown images in `Needs you` cards, interactive HTML previews (`ui { action: "open_document" }`), and Rich HTML Briefs (`create_brief`) with inline SVGs and embedded decision cards.
  - *Mobile QA (Cross-Host Simulator Leasing):* Spawning with `host: "mac-studio"` forwards `Request::Warp` with `InheritedModel { provider, model }` across linked hosts; the remote worker uses the `simulator` tool (`usageState: off | unassigned | leased_idle | in_use`) to lease a warm iOS Simulator or Android device with accessibility-tree `@eN` refs + `interactionHash`, captures screenshots, and reports back.
  - *Fork & Cross-Host Handoff (`fork.rs`, `handoff.rs`):* Local forks insert immediately under `Setup::Preparing` and copy history in `1 MiB` / `500`-row chunks pausing `120ms` (> SQLite's `100ms` busy sleep) so live writers never starve, synthesizing outputs for in-flight tool calls. `fork_to_host` packs attachments/captures (blocking `..` traversal), strips URL credentials from `workspaceOrigin`, adapts between direct data-lane `ImportThread` and reverse-dial one-time pull `OFFERS`, validates branches via `git check-ref-format --branch` + 30s `git ls-remote`, and lands a collision-free worktree.

### 3.4 Phase 4 — First-Class Cross-Family Reviewer Pairing (`role: "reviewer"`)

- **Spawn Semantics (`river-pilot/crates/core/src/warps.rs`):** Passing `role: "reviewer"` (paired with `relationship: "top_level"`) sets `Thread::role = Some(Role::Reviewer { author })`, resolves omitted `model` via `catalog.reviewer(&config)` (defaulting to `gpt-6-astra` per `river-pilot/docs/agents.md`) and `effort` via `review-effort.toml` (`reviewer_effort`), and prepends `"Role: reviewer\n\n"` to the prompt.
- **UI & Activity Hygiene:** `Families::displayed` visually nests the reviewer under its author while active, and `status_board.rs` filters reviewer spawn/retire churn out of Live History.
- **Review Protocol (`river-pilot/skills/ship/SKILL.md`):** Runs in parallel with remaining local validation; inspects the committed diff range (`git diff <base>...<head>`, never the dirty working tree), traces callers, state transitions, and failure paths, and reports findings grouped strictly by `blocker` / `should` / `nit`.
- **Atomic Auto-Retire & Wake-in-Place (`river-pilot/crates/core/src/store.rs`, `river-pilot/crates/core/src/delegation.rs`):** When a reviewer turn ends `Idle` and `reviewer_reporting(id)` confirms its verdict reached a non-retired `Caller::Thread` (and `!thread.delegated() && retirement_ready`), `Store::event` retires the reviewer atomically in the same transaction (`JournalActor::System`). If the report was addressed to a human or the caller vanished, it stays `Active` so verdicts are never lost. When the author pushes fixes, `warp send { kind: "request" }` automatically reopens the exact same reviewer thread with full prior context; after delivering the re-review verdict, it auto-retires again.

### 3.5 Phase 5 — `/ship` CI, Merge Queue & Janitor Cleanup Loop

1. **Single-Owner PR Attachment:** `Store::save_pr` (`river-pilot/crates/core/src/records.rs`) rolls PRs opened by delegated children up to their top-level ancestor with `via: child_id` and rejects duplicate ownership across unrelated threads; `pr_status` and `watch_pr` inspect any PR read-only without polluting attachment ownership.
2. **Event-Driven CI & Review Convergence:** `watch_pr` blocks until the first check failure, review change, comment, merge conflict (`conflict` fires even if omitted from `until`), or merge-queue ejection—eliminating wait-for-all CI latency. Mechanical conflicts are dispatched to `/janitor`, which merges the default branch inside its own temporary worktree (never rebasing or force-pushing), runs affected checks, and pushes—kicking design-level conflicts back unmerged.
3. **Human Merge Gate & Auto-Merge Arming:** Green CI never implies merge permission. The owner declares a `pr_approval` card via `board` or `notify_user`. Background polling (`river-pilot/crates/core/src/needs_human.rs`: `60s` cadence, dropping to `UNKNOWN_RETRY = 10s` for `60s` when GitHub returns `mergeable: "UNKNOWN"`) computes required-check-aware chips (`merge`, `approve`, `checks failed`, `conflict`, `changes requested`, `armed`, `queued`). Once approved by the human, `merge_pr` merges immediately or arms GitHub auto-merge (`outcome: "armed"`) / enters a merge queue (`outcome: "queued"`), hiding the card automatically—and **un-dismissing** it immediately if GitHub reports `mergeQueue.state == "ejected"` with a newer timestamp.
4. **Evidence-Gated Closure & Safe Janitor Sweep:** Closing deliverables calls `record_milestone` (which rejects `state: "completed"` if `evidence` is blank). `/janitor` verifies a **4-part safety proof** before removing any named worktree: (a) not bound to any live non-retired thread (`worktrees` tool + `worktree_cleanup::admit`), (b) `git status --porcelain` empty, (c) `git log @{upstream}..` empty or merged, (d) `--ignored` contains exclusively regenerable build/dependency caches (`target/`, `node_modules/`, `.venv/`, `__pycache__/`)—never passing `--force` and escalating `.env` or state files to the coordinator.

---

## 4. Tacit Product Playbook Wisdom & Runtime Invariants

Every rule inside River Pilot's bundled skills and Rust core is a fossilized production incident—a concrete LLM coordination failure or human attention-budget collapse patched with a playbook rule, a host invariant, or both.

### 4.1 Reverse-Engineered Playbook Rules & Host Enforcement

| Playbook (`river-pilot/skills/*/SKILL.md`) | Declarative Rule & Operational Contract | Rust / Tool Enforcement | Failure Mode Prevented |
| --- | --- | --- | --- |
| **Chief of Staff** (`chief-of-staff`) | Standing orders live only in external Markdown files (`commissions/*.md`) reloaded every turn; edited via `Needs you` approval or policy-repo PR; `Acts for me` is human-only; digests are pointers only; preserve `queuePaused` on restart; explicit `PAUSED` wind-down order releasing paid machines. | `set_thread_instructions { previous, previous_file, file }` refuses inline edits when file-backed and blocks sensitive paths (`ProtectedDirs::is_sensitive_path`: `~/.ssh`, `~/.aws`, `~/.gnupg`, config/data/state); `USER_ONLY_ACTIONS` locks `set_delegate`; `state` tool restricted to `delegate == true`; `RESTART_NOTICE_COALESCE_SECS = 600`. | Instruction drift, prompt-injected secret exfiltration into system prompt, silent self-promotion, telephone-game status hallucinations, post-restart stampedes, orphaned cloud spend. |
| **Warp Captain** (`warp-captain`) | One writer per worktree off integration branch; never edit a worker's checkout; never rebase underneath active workers; `persist` + `watch(scope: "warp")` instead of polling; verify via `read_thread`; 1-line-per-change caller reports; silence when nothing changed. | `watch` delivers 1 coalesced digest per `(subscriber, worker)` and suppresses `Status::Running`; `warp finish` blocks on unresolved tools/queues/peers/questions/children; `warp acknowledge` requires exact `delivery` UUID CAS. | Shared-checkout clobbering, git index corruption, deadlocked `warp wait` loops, rubber-stamp merges, hourly "nothing changed" spam. |
| **Janitor** (`janitor`) | Act only on named loads; skip live threads; 4-part clean/merged/cache-only proof before `git worktree remove` (never `--force`); merge-only conflict resolution in own worktree; bounce design conflicts unmerged. | `worktrees` tool maps live thread bindings; `worktree_cleanup::admit` fences bindings under store lock. | Deleting active/paused workers' floors, wiping `.env` or Terraform state via `--force`, force-push destruction of PR review threads. |
| **Persist** (`persist`) | Events are the hot path; `60m` tick is a safety net; quiet ticks must not invent busywork, touch the scratchpad, or alert on idle; aggressive scratchpad-first compaction. | `DEFAULT_TICK_SECS = 3600`, `MAX_TICK_PHASE = 600s` (SHA-256), `tick_backoff_max_minutes = 480`; `idle_turn` excludes zero-tool turns from Status Board; `notify.rs` suppresses idle alerts on persistent threads; compaction keeps `5_000` tokens / `1` message (vs `20_000` / `4` normal). | Thundering-herd ticks, weekend idle billing burn, quota retry storms, busywork fabrication, 1M-context rot in long-lived coordinators. |
| **Thread-Sleep** (`thread-sleep`) | Persistent threads store non-blocking dated `ThreadReminder` without refusing open work; ordinary threads require `sleep_ready`; wake resumes agent only if open task exists, else alerts user without running LLM; resolve DST via `localTime` + `date`. | Separate `DUE_REMINDERS`, `DUE_SLEEPS`, `DUE_IDLE_REMINDERS` indexed queries; `sleep_resumes` checks active `Caller::Thread` or `open_task_signals`; RFC3339 offset validation rejects offset-less/past timestamps. | Unwanted 9 AM autonomous coding on human snoozes, coordinators unable to set reminders while managing children, UTC/DST off-by-one wakeups. |
| **Plan** (`plan`) | Create plans only when asked; stay in plan modification mode until explicit Build; mirror open questions into `ask_question`; revise in place (`revision`) and transfer via `delegate`. | `update_plan` optimistic `revision` CAS; `plan_build_prompt` checks idle/unretired/untrashed; `delegate_plan_attributed` transfers ID + `previousOwners`; `repair_bare_documents` repairs bare UUID pointers. | Unwanted plan-mode friction, premature coding on feedback ("Looks good"), buried open questions, split-brain "Plan v2" copies. |
| **Brief** (`brief`) | Durable reference doc (no Build gate); check `read_brief` and use targeted `edits`; dual HTML + derived Markdown; zero external network/fonts; link as `[Title](brief:<id>)`; in-place unread/archive triage without bumping `revision`. | `brief_html_to_markdown` (`MAX_TABLE_COLS = 64`, `MAX_TABLE_GRID_CELLS = 20_000`); `MAX_BRIEF_BYTES = 2 MiB`; `set_brief_state` preserves `revision`; `brief_links` retains resolved decisions across re-declarations; `localStorage` (`64 KiB`) + gesture-gated `postMessage` (`1.5s`, `5/min`). | 1,500-word chat regurgitation, broken mobile/PDF renders, external CDN leaks, user triage causing agent revision conflicts, rogue `onload` `postMessage` loops. |
| **Ship** (`ship`) | Independent cross-family `role: "reviewer"` on committed diff in parallel with local checks; reuse passing validation; attach only owned PRs; act on first `watch_pr` failure; arm `merge_pr` auto-merge when authorized. | `[review] model` + `review-effort.toml` + atomic auto-retire; `save_pr` single-owner + ancestor roll-up; `watch_pr` mandatory conflict wake; `needs_human::pr_kind` hides `armed`/`queued` and un-dismisses on `ejected`. | Same-model blind spots, dead reviewer sidebar clutter, 15-minute redundant test reruns, unauthorized merges on green CI. |

### 4.2 The 5-Tier Human Attention Funnel

To supervise 6–20+ concurrent workers without alert fatigue, River Pilot enforces five filtration tiers:

- **Tier 0 — Host-Enforced Silence:** Quiet persistent ticks (`idle: true`), `Status::Running`, duplicate statuses, repeated quota failures in a streak, coalesced `PeerKind::Progress`, `Priority::Fyi`, and alerts for the thread currently displayed on screen (`shown == true` across local and linked hosts) produce **zero** user notifications.
- **Tier 1 — Captain & Janitor Absorption:** `notify_recipient` hijacks subordinate `notify_user` / `needs` into `PeerKind::Message` for the Captain/caller; structural nudges retry workers up to 3 times silently; Janitor absorbs stale worktrees and mechanical merge conflicts; Captains answer in-grant questions via `answer_question` (forbidding self-answering).
- **Tier 2 — Chief of Staff Fleet Triage:** Receives 1-line-per-change deltas, `Settled::Stalled`, exhausted `PeerKind::Blocker`, and `watch` digests; inspects all pending work across warps in one `state { filter: { needsHuman: true } }` call; executes safe remediation via `warp act` logged as `on_behalf`; relies on `OUTAGE_NOTE` to avoid duplicate spawns during provider outages.
- **Tier 3 — Declaration-Only `Needs you` Board:** Only `kind: "decision"` and `kind: "pr_approval"` (`ensure_declarable` blocks `kind: "action"` from agent tools). Requires `question` + `blocked_on`, encourages self-contained `context` + `options` + `recommendation` + `priority` (`P0`–`P3`) + `about` (`thread:<id>` routing so CoS-posted cards appear under the subject project). Cards **never auto-expire** on turn completion or retirement (`restore_dropped_decisions` migration history), and unchanged re-declarations on periodic ticks never undo user dismissals or `completed_needs`.
- **Tier 4 — Async Reading Surfaces:** Briefs (capped at `<= 1` digest/project/day by default CoS policy), `Daily` outline with ASD-STE100 caps (`MAX_STEPS = 7`, `MAX_STEP_WORDS = 20`), `may_rewrite` author protection (agents cannot edit/delete user blocks), automatic next-day carry-over (`20 MiB` durable file copies), and multi-host `Status board` (`PEER_BOUND = 2s`, `PEER_ASKS` single-flight sharing, `PEER_PAGE_KEPT = 10s`, multi-host `fetched` watermark pagination, two-pass `ask_peers_settling` open-PR reconciliation).

### 4.3 Six Lossless Multi-Worker Context Handoff Primitives

| # | Primitive | Exact Mechanism & Bounds | Coordination Hazard Eliminated |
| --- | --- | --- | --- |
| **1** | **Revisioned `Plans` (`plans.rs`)** | Monotonic `revision` CAS (`reviewed_plan`), `todos`, `builtRevision`, `previousOwners`, atomic `delegate_plan_attributed`. | Lost concurrent updates between user and worker; split-brain copy-pasted plans losing provenance. |
| **2** | **Scoped `Records` (`records.rs`, `pr_report.rs`)** | `read_thread` 3 views (`records`: 100 journal, 5 completed requests, 5 resolved questions, 50 lean resolved decisions; `state`; 100-item `transcript`), strips `draft`/`instructions` on cross-thread reads; `pr_report.rs` injects independent GitHub truth (`FRESH = 3m`, `FETCH_TIMEOUT = 4s`, `MAX_PRS = 5`); evidence-gated `record_milestone`. | Context blowup on thread inspection; workers mistaking another thread's instructions for their own; hallucinated CI/merge status in handoffs. |
| **3** | **Canonical SHA-256 `command_receipts` (`receipts.rs`)** | Key-sorted recursive JSON SHA-256 (stripping `share_byo.secret`), `other_deliveries` `[Queue, Steer, Now]` cross-version dedup, `1..128` char ID, `24h` skew, `7d` retention, `accepted`/`done`/`failed`/`interrupted`, `replay_safe`, atomic `receipts::committed` on placement moves. | Duplicate messages/spawns across desktop/mobile reconnects, app upgrades changing default delivery, or crashes between SQLite commit and RPC reply. |
| **4** | **Compaction-Proof `16 KiB` `Scratchpad` (`store.rs`, `agent.rs`)** | `SCRATCHPAD_MAX_BYTES = 16 KiB`, `scratchpad_revision` CAS, re-appended on change and after every compaction; stripped on external-team turns. | Coordinator amnesia across aggressive persistent compaction (`5_000` keep tokens / `1` message); private state leakage to external teams. |
| **5** | **Verbatim `[label](item:<id>)` & `[@Title](thread:<id>)` (`mentions.rs`)** | Expands linked items verbatim (`ITEM_CHARS = 8000`, `REFERENCED_BYTES = 40_000`) with host-verified author (`Principal`, `Principal, via Needs you`, `Principal, from an HTML preview page`, `Thread "..."`) and `Blocked on`/`Context`; thread mentions inject `RECENT_MESSAGES = 20` (`1200` chars each) framed as non-authoritative evidence; `with_linked_items` writes `QUOTED_HEADING` and breaks nested links (`](item:` → `] (item:`); revokes authority if a re-declared decision lost original context. | Telephone-game distortion of user grants and reviews across hops; recursive link-expansion bombs; prompt-injected spoofing of principal approval. |
| **6** | **Schema-Checked `threadRefs` (`thread_refs.rs`)** | `#[schemars(transform = thread_refs::mark)]` (`format: "thread-id"`); walks `$defs`/`anyOf`/`oneOf`/`allOf` to emit `river-pilot/apps/desktop/src/threadRefs.json`; `unmarked()` CI lint fails on any unannotated `thread`/`threadId` field. | Phantom-thread race conditions where UI dispatches commands naming thread IDs not yet confirmed by the owning host. |

### 4.4 Deterministic Zero-LLM Structural Nudging, Stall Detection & Adaptive Timing

River Pilot never asks an LLM to guess whether another LLM stopped prematurely. At `Store::event(Status::Idle)` (`river-pilot/crates/core/src/store.rs`, `river-pilot/crates/core/src/nudge.rs`, `river-pilot/crates/core/src/delegation.rs`), turn-end convergence evaluates hard structural state synchronously:

```mermaid
stateDiagram-v2
    [*] --> Running
    Running --> TurnEnd: "Status::Idle / Status::Delegating"

    TurnEnd --> AutoRetired: "Role::Reviewer & report delivered to non-retired Caller::Thread"
    TurnEnd --> CheckSignals: "Non-persistent, !queue_paused, !sleep, !hold"
    TurnEnd --> PersistentConverge: "Thread::persistent"

    state CheckSignals {
        [*] --> Probe: "Lock-free structural check"
        Probe --> HoldAndNudge: "Signal active (MERGE_HEAD | open PR pending/failed | plan in_progress) & count < 3"
        Probe --> EscalateBlocker: "Signal active & count == 3"
        Probe --> EmitStalled: "No signal, no wait/question/queue, but active Caller::Thread"
        Probe --> SettledClean: "No signal & requests settled"
    }

    HoldAndNudge --> Running: "DUE_NUDGES fires (+10m) -> count++"
    HoldAndNudge --> SettledClean: "refresh_open_task clears signals"
    EscalateBlocker --> SettledClean: "Post PeerKind::Blocker to all callers & settle"
    EmitStalled --> SettledClean: "Emit Settled::Stalled to watchers & callers"

    state PersistentConverge {
        [*] --> QuotaCheck
        QuotaCheck --> QuotaCooldown: "is_quota_failure -> reset_at / retry_after / clamp(8h..7d) + SHA256 phase"
        QuotaCheck --> FailureBackoff: "transient failure -> 1m,2m,4m.. cap tick_secs + phase"
        QuotaCheck --> QuietTickCheck: "succeeded"
        QuietTickCheck --> BackoffTick: "zero-tool Notice::Tick -> quiet_ticks++, (tick << quiet_ticks).min(480m) + phase"
        QuietTickCheck --> ResetTick: "any tool/event/reply -> quiet_ticks = 0, tick_secs + phase"
    }
```

#### Structural Open-Task Signals (`river-pilot/crates/core/src/nudge.rs`)
1. **Unfinished Local Git Merge:** Directly checks `git_dir(cwd).join("MERGE_HEAD").is_file()` (resolving `.git` worktree `gitdir:` file pointers in Rust) **without spawning `git`**, so the store lock is never blocked by `fsmonitor` or git hooks. Skipped for remote threads or children sharing a non-retired parent's `(cwd, remote)`.
2. **Open Non-Draft PR with Pending/Failed Checks:** Queries `prs` where `((thread_id = ?1 AND via IS NULL) OR via = ?1) AND state = 'OPEN' AND isDraft = 0 AND checks IN ('pending', 'failed')`.
3. **Active `in_progress` Plan Task:** Queries non-trashed active `plan` artifacts for `todos[*].status == "in_progress"`.

- **Hold & Escalation Policy:** Default `nudge.after_minutes = 10.0` (`0` disables), `MAX_NUDGES = 3`. While `holds_requests()` is true, `Caller::Thread` requests stay `Active` (human requests still settle), `thread.nudge.due` is armed, and each wake increments `nudge.count` and queues `nudge_prompt(&task)`. After the 3rd nudge without resolution, `Store::event` posts `PeerKind::Blocker` to every active thread caller and settles their held requests. `refresh_open_task` immediately releases held requests if a PR turns green or config disables nudging.
- **Immediate Stall Detection (`stalled_callers`):** Even with zero structural signals, if a turn transitions to `Idle` while holding an active `Caller::Thread` request and has no running tools, sleep, reminder, paused queue, queued messages, pending peers, or pending questions, River Pilot immediately fires `Settled::Stalled` to all watchers **and** all active callers.

#### Deterministic Phase Jitter, Quiet-Tick Doubling, Quota Cooldowns & Restart Recovery (`river-pilot/crates/core/src/sleep.rs`)
- **SHA-256 Phase Jitter:** `tick_delay = interval + phase(host, id, interval.min(MAX_TICK_PHASE))` where `MAX_TICK_PHASE = 600s` (10 min) and `phase = u64::from_le_bytes(SHA256("{host}\n{key}")[..8]) % span_ms`. Spreads multi-thread and multi-host wakes deterministically without ever firing early.
- **Quiet-Tick Doubling:** `quiet_tick_turn` is true only when every active request was `Caller::User + Notice::Tick` and zero tool calls, notifications, errors, questions, approvals, peer events, or non-empty assistant replies occurred. Consecutive quiet ticks double the interval (`60m → 120m → 240m → 480m`, configured via `tick_backoff_max_minutes = 480` in `ticks.toml`). Executing even a single read-only tool (`pr_status`, `read_file`) resets `quiet_ticks = 0` so active pollers stay responsive.
- **Quota-Exhaustion Cooldown:** `quota_retry_after` parses provider limit errors (`reset_at` capped at `7d`, else `retry_after_seconds` capped at `7d`, else `tick_secs.clamp(8h, 7d)`) plus `phase(host, id, 600s)`. Consecutive quota failures in a streak suppress duplicate `Settled::Failed` watch digests (`delegation.rs`).
- **Wake Failure & Stop-Race Protection:** Per-thread wake errors never abort the timer sweep (`wake_failure_backoff_secs`: `30s`..`3600s`). Every async wake path (`check_due`, `resume_persistent`, `start_held`, `resume_interrupted`) captures `state.agent.epochs(&id)` *inside the store lock hold* that selects work; any concurrent user `Stop` increments `stop_epoch` and cancels stale dispatches cleanly. `resume_interrupted` derives deterministic request IDs (`derived_id("river-pilot resume\n{id}\n{interrupted_at}")`) for idempotent restart recovery.

---

## 5. Known Leaks & Architectural Failure Modes in River Pilot's Playbook

Forensic review of River Pilot's Rust core and skill playbooks exposes **nine concrete leaks** that Hudson-Hawk must deliberately solve rather than replicate:

| # | Leak / Failure Mode | Root Cause in River Pilot | Concrete Operational Consequence |
| --- | --- | --- | --- |
| **1** | **Coarse boolean `Acts for me` & prompt-only grant enforcement** | `Thread::delegate` (`delegation.rs`) is a single host-wide boolean; standing rules ("no merge", "no spend", "feature branches only") live only as Markdown prose in `commissions/*.md`. | A confused or prompt-injected `delegate` thread can invoke `warp act { action: "approve" }` or `build_plan` on any warp; workers receiving `[grant](item:<id>)` retain unrestricted shell/PR tools gated only by prompt obedience. |
| **2** | **Multi-hop provenance breakage on item links** | `mentions::with_linked_items` deliberately rewrites nested `](item:` to `] (item:` under `QUOTED_HEADING` (`mentions.rs`), and cross-host item refs do not transparently fetch remote items. | In 3-hop chains (`User → CoS → Captain → Worker`), quoting CoS's message breaks the link back to the principal's decision unless manually reconstructed; cross-host workers hit staleness notices and extra `read_thread` turns. |
| **3** | **Convention-only isolation for worktrees, file ownership, reviewers & Janitor** | `create_worktree` lacks a `baseBranch` parameter (forcing Captains into raw `git worktree add`); `Owns` file partitions, reviewer read-only rules, and Janitor's no-`--force`/no-`.env`-delete rules have zero tool-layer enforcement. | Parallel workers still silently collide in git if `cwd` or `Owns` slips; a reviewer or Janitor has full shell write/delete access despite playbook prohibitions. |
| **4** | **Unstructured full-replacement 16 KiB scratchpad amnesia** | `scratchpad { text, revision }` replaces a free-form 16 KiB Markdown blob wholesale, and `nudge_applies` excludes persistent threads (`thread.persistent.is_none()`). | A busy Captain or CoS trimming near 16 KiB can silently drop a waiting worker ID; combined with quiet-tick backoff up to `480m`, a dropped worker can sit forgotten for 8 hours. |
| **5** | **Semantic-only Plan-Mode lock** | No host-level tool restriction blocks repo-editing or delegation tools while a thread owns an active unbuilt plan (`builtRevision` is null). | Ambiguous user feedback (*"Use SQLite instead"*, *"Looks good"*) can still trick an eager model into editing files before the user clicks **Build**. |
| **6** | **Literal question-text decision ID collisions** | `needs_human.rs` keys decision identity as `decision:<thread>:<question>`. | Re-asking an identical question string overwrites the prior row, requiring complex `brief_links` / `replaced_question` repair and causing `mentions.rs` to revoke authorization when prior `context` disappears. |
| **7** | **Brief-to-Needs-You decision disconnect** | `<section data-rp-questions>` cards inside HTML briefs reply via `parent.postMessage` as text (`Principal, from an HTML preview page`), separate from `human_decisions` rows. | Asking a question in both a brief and `Needs you`—or only inside an unopened brief—lacks automatic bidirectional resolution and unified inbox visibility. |
| **8** | **Notification leakage during teardown & shared-host fallback** | `Store::notify_recipient` (`notify.rs`) falls back to `None` (alerting the human directly) when the Captain/caller has retired or resides on a shared host. | If a Captain retires slightly ahead of a lagging sibling worker, routine low-level worker `notify_user` calls leak straight to the human's desktop and phone. |
| **9** | **Git/PR-centric verification blind spots, side-file config sprawl & monolithic lock/polling tax** | `open_task_signals`, `pr_report.rs`, `pr_kind`, `ship`, and `janitor` assume Git + GitHub PRs; `deny_unknown_fields` split settings across 14+ sibling TOML files; monolithic JSON-blob SQLite forces brittle `json_extract` partial indexes and `1s` unconditional `sleep::start` polling. | Research, design, docs, and ops lanes receive zero structural open-task nudges or host-verified delivery proofs; config discovery fragments; idle laptops wake every second taking `store.lock()`. |

---

## 6. Hudson-Hawk Target Design Spec (Effect v4 & Effect UI)

Hudson-Hawk already owns structural advantages River Pilot lacks: ES256-signed `ProjectGrantClaims` (`packages/project/src/executive-grants.ts`), mount-layer tool ceilings (`packages/agent/src/executive-mounts.ts`), zero-tool Quarantined Readers (`packages/agent/src/executive-tools.ts`), cryptographic multi-slot non-author review policies (`packages/project/src/work-policy.ts`, `packages/project/src/work-reviews.ts`, `packages/project/src/mission-reviews.ts`), objective non-gameable inbox ranking (`packages/host/src/inbox/rank.ts`), multi-channel HPKE decision cards (`packages/channels/src/cards.ts`, `packages/channels/src/notifications.ts`), TLA+-verified Teleport (`specs/tla/teleport/MissionMove.tla`, `packages/project/src/move.ts`, `packages/host/src/mission-move.ts`), per-thread `STRICT` SQLite (`packages/store/src/copy.ts`), event-driven Effect `Deferred` daemon loops (`packages/host/src/daemon/loops.ts`, `packages/host/src/daemon/wakes.ts`), and native multi-harness teams (`native`, `codex`, `claude`, `antigravity` in `packages/protocol/src/harness-models.ts`).

**Design Directive:** Preserve every one of those security, formal-verification, multi-harness, and storage moats—while **collapsing Hudson-Hawk's fragmented UX into 6 calm user anchors**, **fixing the 3 multi-disciplinary team-spinning bottlenecks**, **closing all 9 River Pilot leaks structurally in Effect v4**, and **remediating the P0 scheduling/stall/quota bugs discovered in source**.

### 6.1 Collapsing 12+ Surfaces into 6 Calm User Anchors

Audit of `packages/app/src/` reveals three overlapping UX eras leaking internal plumbing (`Backstage Ops`, `staff_seats`, `work_items`, `barriers`, raw `JSON.stringify` approvals, raw SQL textareas on Spaces, three disconnected plans, and `HIDDEN_SIDEBAR_WORK_KINDS` hiding active mission workers). Collapse them into **six user-facing anchors**:

| Calm User Anchor | Replaces / Absorbs | Exact Hudson-Hawk Modules to Refactor | Architectural Rule |
| --- | --- | --- | --- |
| **1. Staff (Chief of Staff + Housekeeping)** | `/chief`, hidden `dream` (`packages/project/src/memory-dream.ts`), `coordinator_sweep`, leaked `"Backstage Ops"` (`packages/app/src/setup-view.ts`, `packages/app/src/frontstage-view.ts`). | `packages/app/src/shell/rail.ts`, `packages/app/src/frontstage-view.ts`, `packages/agent/src/prompts.ts` | Hide `ops` completely as internal execution machinery. Productize `dream` + sweep probes + workspace-overlap + spend hygiene as a quiet **Housekeeping (Janitor)** Staff digest in `/today`. |
| **2. Projects** | Flat 6-item monogram list (`PROJECT_LIMIT = 6`), modal-only regex setup (`packages/app/src/setup-view.ts`). | `packages/app/src/shell/rail.ts`, `packages/app/src/shell/shell.css`, `packages/ui/src/tokens.ts` | Curated 8-hue deterministic project accents, live busy counters (`● 3`), expandable active Mission/Team trees, and direct conversational project creation. |
| **3. Missions (Warps)** | `missions`, `work_items`, `barriers`, `HIDDEN_SIDEBAR_WORK_KINDS` (`packages/app/src/workspace-views/directory.ts`). | `packages/app/src/workspace-views/directory.ts`, `packages/project/src/mission-team.ts`, `packages/project/src/missions.ts` | Project `Mission → Mission Lead → Workers` as an indented sidebar tree with harness icons and clickable Deliverable/PR chips; keep `work_items`/`barriers`/`generations` strictly internal; keep standalone threads in collapsible `Quick Chats`. |
| **4. Shared Plan** | 3 disconnected plans (`living_documents`, `WorkingDocument`, `mission_plans`) + generic `Backstage` drawer (`packages/app/src/frontstage-view.ts`). | `packages/app/src/shell/view.ts`, `packages/app/src/document/view.ts`, `packages/project/src/documents.ts`, `packages/app/src/workspace-views/active-screen.ts` | Dissolve the `Backstage` drawer. Upgrade `inspector-dock` in `packages/app/src/shell/view.ts` from trivial `"Session: Idle"` into a persistent 3-tab right rail: **`Plan` \| `Team` \| `Deliverables`**, mounting `documentView` by default. |
| **5. Needs You** | Split `request_user_input` vs `decision_propose`, scattered `hireNotices` & `guardSuggestions`, raw approval JSON (`packages/app/src/workspace-views/executive.ts`). | `packages/app/src/inbox/list-view.ts`, `packages/app/src/inbox/detail-view.ts`, `packages/app/src/inbox/keys.ts`, `packages/app/src/workspace-views/executive.ts`, `packages/project/src/inbox.ts`, `packages/host/src/inbox/projection.ts` | Single actionable decision queue (master-detail split on wide viewports, keyboard-first `J/K/Enter/1-4/R/S/P/E`), human-readable `ApprovalReceiptCard` (collapsing `effectKey`/`termsDigest` into `<details>`), keeping objective non-gameable `packages/host/src/inbox/rank.ts`. |
| **6. Briefs & Interactive Pages** | Raw thread list at `/today`, hidden `"What changed?"` link, raw SQL textarea on Spaces (`packages/app/src/workspace-views/executive.ts`, `packages/project/src/spaces.ts`). | `packages/app/src/brief/view.ts`, `packages/app/src/review/view.ts`, `packages/app/src/studio/view.ts`, `packages/app/src/whiteboard/view.ts`, `packages/agent/skills/hudson-spaces/SKILL.md` | Promote `brief/view.ts` to `/today` (**Daily Brief**). Elevate Spaces + `html_render` + `ui_render` into **Interactive Pages** pinned in Deliverables with `ReviewView` pin-commenting and collapsed *"Inspect backing data (SQL)"* disclosure. |

### 6.2 Fixing the 3 Multi-Disciplinary Team-Spinning Bottlenecks

Today, three concrete code constraints block one-sentence multi-disciplinary team spinning in Hudson-Hawk:

1. **Bottleneck 1 — Code-Only `StageKind` (`packages/protocol/src/agents.ts`):**
   - *Today:* `StageKind = Schema.Literals(["build", "review"])` and `AssignmentStage = Schema.Literals(["build", "integrate", "review"])`.
   - *Target Spec:* Generalize `StageKind` to a 10-discipline union:
     ```ts
     export const StageKind = Schema.Literals([
       "research",
       "plan",
       "design",
       "build",
       "write",
       "analyze",
       "ops",
       "integrate",
       "review",
       "verify",
     ]);
     ```
     Extend `TeamStageRequest` with optional `roleId` (any of the 17 authored roles in `packages/project/src/roles.ts` or `custom:<slug>`), human `label`, `dependsOn: ReadonlyArray<string>` (explicit stage DAG instead of hardcoded `build → integrate → review`), and `deliverableKind: Schema.Literals(["code_pr", "interactive_page", "document", "space_board", "brief", "external_action"])`. Preserve `assignStage` in `packages/project/src/mission-plan.ts` so Home remains the sole authority binding host, harness, profile, payer, and grant.

2. **Bottleneck 2 — Regex & Single-Paragraph `room_setup_preview` (`packages/project/src/frontstage.ts`):**
   - *Today:* Rejects multi-paragraph goals (`/\n\s*\n/u`) and matches only 6 English role regexes + 15 hardcoded demo watch topics, ignoring 11 of the 17 roles in `packages/project/src/roles.ts`.
   - *Target Spec:* Remove the multi-paragraph ban and replace hardcoded regex classification with schema-validated `SetupProposal` v2 produced by Chief (or a fast structured utility call), selecting across all 17 roles + `custom:<slug>`, mapping each role onto the owner's connected harnesses (`knownAgents`), and surfacing Home-enforced defaults (`spendMinor: 0`, `externalActions: "owner_approval"`, explicit `omittedAuthority`). Add an atomic `proposal_launch` host operation that creates the project (if new), seeds Shared Plan blocks, records per-harness mission grants in one owner consent signature, and dispatches the Mission Lead in a single click.

3. **Bottleneck 3 — Chief Launch Ban & Text DSL (`packages/agent/src/prompts.ts`, `packages/agent/src/executive-tools.ts`):**
   - *Today:* `chief` prompt explicitly forbids starting projects conversationally, and `mission_dispatch` forces a fragile string DSL (`"4 build: Gemini 2.5 Pro"`).
   - *Target Spec:*
     - Add a first-class **`team_propose`** tool to `chief` and `manager` mounts in `packages/agent/src/executive-mounts.ts` and `packages/agent/src/executive-tools.ts`, accepting `{ scope: "new_project" | "current_project" | "standalone_mission", title, goal, planSteps, team, reviewPolicy: "independent" | "self_verified", externalPermissionsNeeded }`.
     - Register a `TeamProposal` semantic component in `packages/shared/src/ui-catalog.ts`, `packages/ui/src/ui-spec.ts`, and `packages/elements/src/ui-spec-view.ts` rendering an inline editable **`TeamProposalCard`** directly inside conversation streams (and degrading cleanly to chat/CLI/TUI/channels).
     - Wire each specialist row's harness/model chip directly to Hudson-Hawk's existing **`AgentPickerView`** (`packages/app/src/agents/view.ts`) so the user can swap any role across `native`, `codex`, `claude`, or `antigravity`, adjust count/effort, see inline isolation/consent terms, and click **"Launch Team (`⌘↵`)"**—submitting one signed `owner_submission_ref` approval.
     - Add a proposed `team-composition` skill teaching cross-disciplinary recipes and **default cross-family independent review pairing** (e.g., Codex builds → Claude or Gemini independently reviews) so review diversity works out of the box without manual configuration.

### 6.3 Typed Effect Schema Capability Grants & Hard Tool Gates (Closing Leaks 1, 3, 5)

Replace River Pilot's coarse boolean `Acts for me` and prose-only conventions with runtime-enforced Effect `Schema` capabilities bound to `ProjectGrantClaims` (`packages/project/src/executive-grants.ts`) and `packages/policy/src/executive-floors.ts`:

```ts
export const DelegatedCapabilityGrant = Schema.Struct({
  grantId: Schema.String,
  seat: Schema.Literals(["chief", "manager", "mission", "staff", "leaf", "reviewer", "housekeeping"]),
  projectId: Schema.String,
  missionId: Schema.NullOr(Schema.String),
  readOnly: Schema.Boolean,
  ownedPaths: Schema.Array(Schema.String),
  allowedBranchPrefixes: Schema.Array(Schema.String),
  allowedActions: Schema.Array(Schema.String),
  forbiddenActions: Schema.Array(
    Schema.Literals(["merge_pr", "push_default", "spend", "external_message", "worktree_force_delete"]),
  ),
  spendCeilingMinor: Schema.NonNegativeInt,
  provenanceItemRef: Schema.NullOr(Schema.String),
  expiresAtMs: Schema.Number,
});
```

- **Hard Tool-Layer Enforcement:**
  - **Reviewer sandbox:** `role = "reviewer"` sets `readOnly: true` at mount time (`packages/agent/src/executive-mounts.ts`), removing file-edit, commit, push, and destructive shell tools structurally rather than relying on prompt rules.
  - **Disjoint `ownedPaths` write lock:** Parallel writers in a mission receive disjoint `ownedPaths` globs checked on every file-write/patch tool call; attempting to mutate a sibling's path fails with a structured refusal citing the owning worker. Complement this by populating `repoId`, `workspaceMode`, `changedPaths`, and `renamedPaths` in `packages/host/src/mission-home/missions.ts` so the already-implemented `workspace_overlap` detector in `packages/project/src/plans.ts` runs live.
  - **Hard Plan-Mode Tool Gate:** While a thread holds an active plan with `builtRevision === null`, the runner's tool policy enforces read-only investigation + plan/question tools only; repo-mutating and implementation-dispatch tools unlock strictly when the signed `Build` state transition commits.
  - **Worktree Base-Branch Parameter:** Support optional `baseBranch` directly in Hudson-Hawk's worktree creation helper so Mission Leads never shell out to raw `git worktree add` to branch from an integration branch.
  - **Multi-Hop Verbatim Provenance:** Adopt River Pilot's `[label](item:<id>)` verbatim expansion with host-verified authorship and loop-breaking, while storing the root `provenanceItemRef` as a structured field on `DelegatedCapabilityGrant` so 3-hop chains (`Owner → Chief → Mission Lead → Worker`) never lose cryptographic lineage when text is quoted.

### 6.4 Orthogonal Thread Planes, Pluggable Non-Code Verifiers & Structural Nudging (Closing Leaks 8, 9 & P0 M2)

Layer River Pilot's sharpest runtime ergonomics directly onto Hudson-Hawk's Effect v4 runner and project services without weakening Home boundaries:

1. **Zero-LLM Structural Nudge & Pluggable Completion Verifiers (`@hudson/runner/StructuralNudgeProbe` + `@hudson/runner/CompletionVerifierRegistry`):**
   - Hook into `packages/runner/src/scheduler/phase-yield-finish.ts` when a turn reaches `outcome === "done"`.
   - Define a pluggable `Context.Service` registry of zero-LLM completion verifiers so both coding and non-coding disciplines receive deterministic anti-stall guarantees:
     - *Git/PR Verifiers (Code):* Lock-free direct `lstat` on `<gitdir>/MERGE_HEAD` (resolving `.git` `gitdir:` pointers without spawning `git`), cached open non-draft PR checks (`pending`/`failed`), and active `in_progress` plan steps.
     - *Non-Code Verifiers (Design / Research / Docs / Ops):* `BriefArtifactVerifier` (checks promised brief/document revision exists and passes schema validation), `InteractivePageVerifier` (verifies declared preview artifact rendered cleanly), `EvidenceMilestoneVerifier` (verifies completed deliverable carries non-empty evidence SHA-256 / URI), and `SimulatorCheckVerifier` (verifies pending mobile QA capture completed).
   - When any verifier reports an open task and `nudgeCount < 3`, hold barrier settlement (`held_by_nudge`), schedule a durable `HostSchedulerService` deadline (`nudgeAfterMs`, default `10m`), and deliver a structured nudge; after 3 nudges, settle with `stalled_after_nudges` and route a blocker incident to the Mission Lead.
   - **Close the 12-Hour Premature-Idle Blind Spot (`packages/project/src/plans.ts` & `packages/host/src/mission-home/missions.ts`):** Add an explicit `w.state === "idle"` branch to `runCoordinatorSweep`: if a non-terminal barrier member is idle with no nudge hold and no pending question/interaction, emit `worker_premature_idle` immediately instead of waiting 12 active hours (`packages/project/src/mission-sweeps.ts`).

2. **Reviewer Auto-Retirement, Standing `acknowledge(deliveryId)` CAS & Leak-Free `reports_to` Relay:**
   - **Reviewer Lifecycle (`packages/project/src/work-reviews.ts`, `packages/project/src/missions.ts`):** Auto-archive ephemeral reviewer threads atomically once their digest-bound `work_review` verdict settles, while allowing `work_review_assign` on `revision + 1` to reactivate the same reviewer cleanly.
   - **Standing Specialist Delivery CAS:** Mint a UUID `delivery_id` whenever a standing `staff_seats` specialist settles a deliverable so supervisors acknowledge exact deliveries (`acknowledge(deliveryId)`) without clobbering newer updates.
   - **Leak-Free `reports_to` Relay (`packages/channels/src/notifications.ts`):** Route subordinate worker notifications to their Mission Lead / supervisor unless the owner directly messaged that worker (`typed` origin). **Fix River Pilot Leak 8:** if a supervisor retired early while a subordinate is still draining, route to the parent Project Manager / Chief of Staff (or Housekeeping queue)—never silently falling back to raw desktop/phone human alerts.

### 6.5 Effect Schema Coordinator State Document & Unified Non-Blocking Ask (Closing Leaks 4, 6, 7 & P1 M5)

1. **Structured `CoordinatorStateDoc` (Upgrading the 16 KiB Scratchpad):**
   - Replace free-form Markdown full-replacement scratchpads with an Effect `Schema`-validated document persisted in SQLite (`revision` CAS + atomic field patches):
     ```ts
     export const CoordinatorStateDoc = Schema.Struct({
       revision: Schema.NonNegativeInt,
       integrationBranch: Schema.NullOr(Schema.String),
       pausedResumeOrder: Schema.NullOr(Schema.String),
       workers: Schema.Array(
         Schema.Struct({
           threadId: Schema.String,
           roleId: Schema.String,
           worktreePath: Schema.NullOr(Schema.String),
           ownedPaths: Schema.Array(Schema.String),
           status: Schema.Literals(["working", "waiting_review", "blocked", "paused", "settled"]),
           nextGate: Schema.NullOr(Schema.String),
           waitingSinceMs: Schema.NullOr(Schema.Number),
         }),
       ),
       openGates: Schema.Array(Schema.String),
       notes: Schema.String, // bounded <= 8 KiB
     });
     ```
   - Re-inject the serialized `CoordinatorStateDoc` into context on every change and after every compaction, enabling aggressive persistent-coordinator compaction (`~5,000` keep tokens) while making it structurally impossible for a coordinator to silently delete a live worker entry during a prose trim.

2. **Unified Non-Blocking `UnifiedAsk` & Zero-Poll Inline Answers:**
   - Unify `request_user_input` (`packages/agent/src/tools/catalogue-core.ts`) and `decision_propose` (`packages/agent/src/executive-tools.ts`, `packages/protocol/src/decisions-executive.ts`) under one schema supporting 1–4 structured questions (single/multi-select, freeform text, attachments) **and** cryptographic `effect_approval` cards (`displayedDigest`, `spendCeilingMinor`, `expiresAtMs`).
   - **Fix Leak 6 (ID Collision):** Key every decision by immutable UUIDv7 (`decisionId`) with explicit `supersedesDecisionId` chains rather than literal question text—eliminating destructive overwrites and preserving cryptographic provenance forever.
   - **Fix Leak 7 (Brief ↔ Needs-You Sync):** Bind Interactive Page `<section data-rp-questions>` / `ui_render` decision forms directly to `decisionId` rows in Home SQLite so answering inside a Brief/Interactive Page atomically resolves the `Needs You` card (and vice versa) across Desktop, Web, Mobile, and external channels.
   - **Eliminate 40ms×250 Polling:** Return `{ entryId, submissionDigest }` synchronously from `thread.submit` (`packages/host/src/ssp/thread.ts`) so `packages/host/src/inline-decisions.ts` settles `owner_submission_ref` in 1 roundtrip instead of polling `history_search` up to 250 times.
   - **PR Chip Reconciliation:** Port River Pilot's `needs_human::pr_kind` rules (`mergeable: UNKNOWN` 10s retry for 60s, required-vs-advisory check filtering, auto-resolve on `MERGED`/`CLOSED`, and merge-queue ejection un-dismissal) into `packages/host/src/inbox/projection.ts`.

### 6.6 P0 Runtime Scheduling, Quota Cooldown & Adaptive Backoff Spec

Full P0 remediation details live in [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md); the orchestration-layer invariants required for calm standing teams are:

| Subsystem | Current Defect in Hudson-Hawk | Target Effect v4 Specification |
| --- | --- | --- |
| **Top-of-Hour Cron Jitter** (`packages/host/src/scheduler.ts`, `packages/events/src/schedule.ts`) | `nextFire` rewinds by `jitter` on `:00` slots while `collectDueOccurrences` advances from un-jittered `slotMs`, freezing every non-`exact` `:00` cron forever and spinning 100 SQLite writes/sec (`packages/host/src/daemon/loops.ts`). | Store explicit `slot_ms` separately from `next_due_ms`; always advance via `exact: true` from `slot_ms`, then add deterministic SHA-256 `phase(hostId, scheduleId, min(5m, period/4))`. |
| **Provider Quota Cooldown** (`packages/inference/src/governor.ts`, `packages/inference/src/types.ts`) | `Math.min(nowMs + 10m, resetAtMs + 5s)` discards multi-hour/multi-day `resetAtMs` and hammers quota-exhausted profiles every 10 minutes without backoff or jitter. | Honor `resetAtMs` up to `7d` + SHA-256 `(hostId, profileId)` phase jitter (`<= 10m`); clamp `retryAfterMs` to `[1s, 7d]`; back off missing-header `plan_limited` up to `8h`; suppress repeat inbox/room alerts during an unbroken `quotaStreakCount > 1`. |
| **Adaptive Quiet-Tick Backoff** (`packages/project/src/wake-engine.ts`, `packages/events/src/wake.ts`, `packages/project/src/domain-watches.ts`, `packages/project/src/investigator.ts`, `packages/project/src/wake-pace.ts`) | `claimWakeSync` hardcodes `idleStreak: 0` and `currentIntervalMs: policy.baseIntervalMs`, leaving `TargetWakeStateMachine` unwired; `wake-pace.ts` uses module-global mutable `Map`; `idleRunners` ticks every `1s`. | Persist `wake_target_state(target_id, current_interval_ms, idle_streak, last_wake_at)` in `packages/project/src/storage.ts`; double quiet zero-tool ticks up to `8h` (resetting on any tool call); scope `wake-pace.ts` via `WeakMap<SqliteConnection, ...>` / Effect `Ref`; move `idleRunners` onto `Deferred` deadline waits. |
| **Cross-Host Non-Destructive Fork** (`packages/host/src/ssp/thread-fork.ts`, `packages/store/src/copy.ts`) | Teleport (`MissionMove.tla`) moves custody destructively; no live cross-host branching. | Add `contracted()` SSP method `thread.forkToHost` using `IsolatedReader` snapshot + TTL-bounded (5 min) `Scope`-managed pull offers (`Ref<Map>`) so reverse-dial offers never leak RAM. |

### 6.7 User-Facing Verification Matrix

Consistent with Hudson-Hawk's verification rules (zero unit tests, zero Hudson module mocks), every slice of this specification is verified solely through user-facing journeys, durability crash matrices, invariant properties, and protocol coverage (`e2e/replay/contract-coverage.test.ts`, `bun run eval:prompts`, `bun run ready --repeat 10`, `bun run full`):

| Verification Suite | Target Invariant & Observable Proof |
| --- | --- |
| **1-Sentence Multi-Disciplinary Team Spin Journey** | Submit *"Research 3 competitors, design a landing page mockup, and implement the pricing toggle"* to Chief → assert `team_propose` renders `TeamProposalCard` with Researcher + Designer + Engineer + cross-family Independent Reviewer → swap 1 harness via `AgentPickerView` → click **Launch Team** → assert accented Project + indented live Team Tree in sidebar + Shared Plan in right rail + Home-enforced `DelegatedCapabilityGrant`s. |
| **Structural Open-Task Nudge & Premature-Idle Crash Matrix** | Create real `.git/MERGE_HEAD` conflict, open non-draft PR with pending check, `in_progress` plan step, and missing non-code brief deliverable across 4 mission workers → advance virtual `Clock` across 3 nudges (with mid-nudge `SIGKILL` recovery) → assert held barrier, blocker escalation after nudge 3, and immediate `worker_premature_idle` (not 12h silence) when an idle worker has zero structural wait. |
| **Capability & Plan-Mode Boundary Properties** | Property-test that (a) unbuilt plan threads reject file-edit/dispatch tools until signed `Build`, (b) `readOnly: true` reviewers reject writes/pushes, (c) parallel writers reject writes outside `ownedPaths`, (d) subordinate `notify_user` never reaches human alerts even if Captain retires mid-drain. |
| **Unified Ask, Brief Sync & Zero-Poll Inline Answer Journey** | Answer a decision inside an Interactive Page → assert immediate `Needs You` resolution without duplicate cards; submit inline answer in chat → assert single-roundtrip settlement with zero `history_search` polling; trigger GitHub merge-queue ejection → assert previously dismissed PR card resurfaces. |
| **Scheduler `:00` Jitter, Quota Cooldown & Quiet-Tick Journey** | Run `0 * * * *` (`exact: false`) across 10 consecutive virtual-clock fires asserting monotonic slot advancement and zero 10ms SQLite spin; simulate `resetAtMs = now + 24h` asserting zero probes before 24h + phase jitter and single owner notice; run 4 zero-tool wake turns asserting interval doubling up to `8h` and immediate reset on a single read-only tool call. |
| **SSP Contract & Prompt Eval Gates** | Wrap `thread.forkToHost`, `proposal_launch`, and `team_propose` endpoints in `contracted()` (`sspMethodTable`), pass `e2e/replay/contract-coverage.test.ts`, and pass `bun run eval:prompts` verifying every named tool exists in its seat mount. |
