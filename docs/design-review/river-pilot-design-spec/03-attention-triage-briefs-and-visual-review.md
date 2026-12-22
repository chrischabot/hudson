# 03 — Calm Attention Firewall, Decision Triage, Briefs & Visual Review Surfaces Spec

> **Status:** Design Specification (Reverse-Engineered Reference + Hudson-Hawk Fusion Target)  
> **Scope:** Human attention filtering, zero-jump keyboard decision triage, Gmail-style & Rich HTML briefs, conflict-resilient daily outlining, sandboxed interactive visual review surfaces, ambient mission-control telemetry, and clean-room Effect v4 + `@effect/ui` fusion into Hudson-Hawk.  
> **Companion Specs:** [01 — Product Model & Multi-Team Orchestration](./01-product-model-and-multi-team-orchestration.md) · [02 — Desktop UI & Interaction Spec](./02-desktop-ui-and-interaction-spec.md) · [04 — Onboarding, Away-from-Desk & Mobile Spec](./04-onboarding-away-from-desk-and-mobile-spec.md) · [06 — Tools, Sandboxing, Git PRs & Simulators Spec](./06-tools-sandboxing-git-prs-and-simulators-spec.md) · [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)

---

## 1. Executive Architectural Thesis & Cross-Surface Flow

Supervising 5 to 20 concurrent multi-disciplinary agent teams fails in two symmetric ways:

1. **Alert saturation ("Christmas tree cockpit"):** Unsynchronized spinners, OS chimes on background thread completions, unread counts masquerading as Dock badges, sub-agents escalating directly to the human, and dynamic lists shifting rows out from under the cursor mid-click.
2. **Silent stalls ("black hole delegation"):** Agents go idle with unresolved merge conflicts, failing CI checks, or unanswered questions hidden inside collapsed project groups, leaving a team blocked for hours with zero signal.

River Pilot resolves both failure modes by separating **attention routing** from **execution chatter**, turning the human's experience from a log-reader into a **visual director**. Instead of polling 15 raw transcripts, a human operates through five tightly coupled layers: (1) a 5-tier Attention Firewall backed by deterministic stall recovery, (2) zero-jump keyboard triage capable of resolving 10 decisions in 60 seconds, (3) Gmail-style & Rich HTML Briefs with bidirectional decision sync plus a conflict-resilient Daily outliner, (4) zero-HTML-rewriting interactive visual review surfaces with universal `Cmd+E` quoting back to the owning thread, and (5) an optional, zero-cost-when-off ambient telemetry layer (`Sortie` / Genesis).

Hudson-Hawk already surpasses River Pilot in several deep executive surfaces—consequence-first Scope Review, interactive What-If calculators, DST-safe coverage timelines, collaborative block-editable `WorkingDocument` plans, multiplayer spatial-pin `ReviewView`, `Studio` critique pinboards, and live-voice `Whiteboard`. This specification documents River Pilot's mechanisms at wire and state-machine fidelity, then defines the concrete fusion architecture that unites both systems inside Hudson-Hawk's Effect v4 (`effect@4.1.7`) and `@effect/ui` stack.

```mermaid
flowchart TD
    Agents["Worker & Captain Sessions (5-20 Concurrent Projects)"]
    Firewall["Tier 0-4 Attention Firewall (Quiet Ticks, Relay Gate, Priority, Dock/Tray, Decision Schema)"]
    StallNet["Deterministic Stall Safety Net (nudge.rs / MERGE_HEAD / PR checks / Plan Tasks)"]
    Triage["Zero-Jump Keyboard Triage (NeedsYou, Inbox, DecisionDock, QuestionCard, ApprovalPanel)"]
    Briefs["Briefs & Daily Outliner (BriefList, BriefBar, RichHtmlBrief 3-Pass Sync, DailyWriter, DailyGutter)"]
    Review["Visual Review Stage (Opaque Interactive Pages, BrowserPage, PdfViewer, ThreadChanges, ZoomLightbox, 206 Video)"]
    Ambient["Optional Ambient Telemetry (Sortie Globe, Streamgraph, Hex Console, Watch Mode, 90ms Web Audio)"]

    Agents --> Firewall
    Agents --> StallNet
    StallNet -- "After 3 failed nudges: PeerKind::Blocker" --> Firewall
    Firewall -- "Blocking question / approval / decision" --> Triage
    Firewall -- "Durable report / digest" --> Briefs
    Agents -- "open_document / media capture" --> Review
    Briefs <-- "river-pilot.decisions.sync + Host Confirm Stripe" --> Triage
    Review -- "Cmd+E Quote / Gesture-Gated postMessage" --> Agents
    Agents -. "Read-only DOM & push streams (zero backend queries)" .-> Ambient
```

---

## 2. The 5-Tier Human Attention Firewall

River Pilot's attention pipeline is an explicit firewall between raw agent activity and human interrupts. Every event must earn its promotion across five tiers before consuming human focus.

### 2.1 End-to-End Firewall Topology

| Tier | Boundary / Gate | Reference Modules | Concrete Suppression & Promotion Rules |
| :--- | :--- | :--- | :--- |
| **Tier 0** | **Quiet-Tick Hiding & Sidebar Calm** | `river-pilot/crates/core/src/sleep.rs`, `river-pilot/apps/desktop/src/sidebarFocus.ts`, `river-pilot/apps/desktop/src/noticeKind.ts` | Persistent coordinators arm hash-staggered safety-net ticks (`phase(host, id, min(interval, 10m))`). Consecutive zero-tool ticks (`quiet_tick_turn`) exponentially double interval up to `tick_backoff_max_minutes` and leave no unread noise; any tool call resets backoff immediately. Provider quota errors cool down for `[8h, 7d]` instead of tight-looping; wake errors back off `30s -> 60s -> 120s -> 1h`. In the sidebar, quiet thread families idle `> 60m` (`FOLD_IDLE_MS`) auto-fold once a group exceeds `4` (`FOLD_AFTER`), never folding an all-quiet group or the open thread. Thread banners cap at **1** top strip (`migrating` > `incompatible` > `moved` > `retired` > `sleeping` > `stopped` > remote `syncing`/`offline`). |
| **Tier 1** | **Upstream `notify_recipient` Delegation Relay** | `river-pilot/crates/core/src/notify.rs`, `river-pilot/crates/core/src/nudge.rs` | When a worker calls `notify_user`, `store.notify_recipient(thread_id)` checks whether the thread has an active parent caller (`Caller::Thread`) or `reports_to` (excluding direct replies to human-typed messages, Chief `delegate`, or standing top-level threads). If so, the notification is **intercepted and relayed upstream** as `PeerKind::Message` to the Captain or Chief; its declared `needs` are serialized as text instead of entering `NeedsHuman`, and the tool tells the worker that its parent decides what reaches the user. |
| **Tier 2** | **OS Notification Priority & Focus Suppression** | `river-pilot/crates/core/src/notify.rs`, `river-pilot/apps/desktop/src-tauri/src/notifications.rs`, `river-pilot/apps/desktop/src/needNavigation.ts` | Human-bound alerts pass `alert(priority, enabled, shown)`: `Priority::Fyi` never fires an OS alert (transcript + unread dot only); `Priority::Normal` obeys per-event config (`on_idle`, `on_waiting`, `on_failed`); `Priority::Urgent` overrides disabled alert toggles and forces `"Glass"` sound. Hard `shown()` guard suppresses **even `Urgent`** alerts when the window is focused on that exact `thread_id`, while macOS `shouldPresentNotification` returns `true` when frontmost on a *different* thread. Plain assistant replies never alert; idle completions fire at most once (`completedSeq > readSeq` and `> notificationId.seq`, non-sleeping, non-persistent). Click activation carries `NotificationTarget { threadId, itemId }` (live + cold-launch) and maps through `notificationDestination()` to auto-unfold the target decision card. |
| **Tier 3** | **Blocking-Only OS Dock Badge vs. Two-Tier Tray Dot** | `river-pilot/apps/desktop/src/App.tsx`, `river-pilot/crates/core/src/badge.rs`, `river-pilot/apps/desktop/src-tauri/src/tray.rs`, `river-pilot/apps/desktop/src/trayMenu.ts` | **macOS Dock badge** ignores core daemon `unread_count` and instead counts **strictly** `inboxCounts(state.needsHuman).waiting`—only pending `question` and `approval` items actively blocking an agent. A badge of `3` guarantees exactly 3 agents are stopped waiting on the user; 12 overnight completions remain calm sidebar unread dots. Atomic `apply_viewing` holds the store lock while reading window focus and active thread; remote hosts receive `OwnerRead { unread_rev, instance }` so stale clear requests cannot erase fresh unread state. **Windows/Linux Tray** omits macOS tray duplication (`has_tray("macos") == false`), renders a `72x72` white-with-dark-halo icon with a two-tier priority dot (**Amber `#eeb02e`** for `needs_you` outranking **Blue `#3b82f6`** for `unread`), and exposes a right-click menu listing top 5 Needs-You items (agent-pausing > `P0`–`P3` > newest; remainder up to 15 in `More`) + top 3 recent threads using dual-generation `NeedTargets::{current, previous}` so clicks during menu rebuilds never misroute. |
| **Tier 4** | **Self-Contained Decision Schema & Zero Silent Auto-Expiry** | `river-pilot/crates/core/src/needs_human.rs`, `river-pilot/crates/core/src/board.rs`, `river-pilot/crates/core/src/questions.rs` | Every human decision enforces a self-contained schema: mandatory `blocked_on` (single sentence stating what the human must do) and `question`, paired with `context` (situation, problem, proposed fix, and inline visuals), `priority` (`P0`–`P3`), `options`, `recommendation` (validated against `options`), and `about` (`thread:<id>` or PR URL). **Zero silent auto-expiry:** pending decisions never quietly vanish on a timer; they leave the queue only through explicit human resolution (`answer`, `complete_need`, `Ignore`, `dismiss_need`) or explicit agent withdrawal (`withdrawn`). Re-declaring an identical card on a standing tick is a strict idempotent no-op that never revives a dismissed or user-completed (`completed_needs`) item. |

```mermaid
flowchart TD
    Event["Agent Emits Event or notify_user"] --> QTick{"Quiet zero-tool tick?"}
    QTick -- "Yes" --> Backoff["Tier 0: Double interval backoff, zero unread/alert"]
    QTick -- "No" --> Relay{"notify_recipient == Parent / Chief?"}
    Relay -- "Yes" --> PeerMsg["Tier 1: Relay PeerKind::Message upstream; serialize needs as text"]
    Relay -- "No (Human-Bound)" --> Schema{"Valid Decision / Need Schema?"}
    Schema -- "Blocking question / approval" --> Dock["Tier 3: Increment OS Dock Badge + Amber Tray Dot"]
    Schema -- "Non-blocking / FYI / Unread" --> Dot["Tier 3: Sidebar Shape/Dot + Blue Tray Dot (Dock unchanged)"]
    Dock --> Focus{"Window focused on exact thread_id?"}
    Dot --> Focus
    Focus -- "Yes" --> Suppress["Tier 2: Hard Suppress OS Banner"]
    Focus -- "No" --> Prio{"Priority Tier"}
    Prio -- "Fyi" --> Suppress
    Prio -- "Normal (enabled)" --> OSBanner["Tier 2: OS Notification w/ NotificationTarget deep-link"]
    Prio -- "Urgent" --> OSForce["Tier 2: Force OS Notification + Glass Sound"]
```

### 2.2 Anti-Silent-Stall Counterpart & Shape-First Visual Grammar

Calmness only earns operator trust when blocked or stalled teams cannot vanish silently:

1. **Deterministic Stall-Nudge & Escalation Engine (`river-pilot/crates/core/src/nudge.rs`):** Whenever a non-persistent thread transitions to `idle`, the daemon checks three deterministic signals without spawning unnecessary subprocesses: (a) `MERGE_HEAD` presence in the worktree filesystem, (b) attached open non-draft PRs with `pending` or `failed` checks, and (c) active plan tasks still `in_progress`. While any signal holds, peer caller requests remain open and a scheduled nudge fires after `nudge_after_secs` instructing the thread to finish, wait explicitly (`watch_pr`, `sleep_thread`, `ask_question`), or report its blocker. After **`MAX_NUDGES = 3`** failed self-recoveries, the daemon automatically posts `PeerKind::Blocker` to every waiting parent caller.
2. **Six Color-Blind-Safe Sidebar Shapes (`river-pilot/apps/desktop/src/threadShape.ts`, `river-pilot/apps/desktop/src/threadSpinner.ts`):** Every `16x16` thread indicator communicates state by geometry first and color second, ranked in 14 strict precedence rules across **6 shapes**:
   - **Filled Diamond** (`warning`): undismissed system alert or `status === 'waiting'` (needs human input).
   - **3/4 Spinning Arc** (`text`): actively running; unread state moves to a **center dot** (`r=3`) inside the arc rather than the top-right corner dot (`cx=13, cy=3`) used by all other shapes.
   - **Dashed Ring** (`warning` or `muted`): stalled idle with open task, unresponsive remote host (`useOwnerSilence`), blocked subthread, sleeping, persistent armed tick, or delegating/awaiting parent review.
   - **Solid Dot** (`unread`): idle with unread reply.
   - **Hollow Ring** (`subtle`): idle, read.
   - **Rounded Square** (`subtle` or `error`): paused persistent thread, manually stopped (`killed`), or `failed`/`disconnected`.
   - All working arcs (`ARC_MS = 1150ms`) and inline tool spinners (`SPIN_MS = 800ms`) share **one global 30 Hz timer** that suspends completely when `document.hidden`, `prefers-reduced-motion` is enabled, or zero spinners are mounted.
3. **Collapsed-Group Rollups & Buried Alert Rescue (`river-pilot/apps/desktop/src/ThreadAlertBanner.tsx`, `river-pilot/apps/desktop/src/sidebarFocus.ts`):** Switching the sidebar focus toggle to `Needs you` hides all families past `Failed` (`NeedsYou (0) < Failed (1) < Unread (2) < Working (3) < Pending (4) < Quiet (5)`), ignores retired children in `familyAttention()`, and surfaces hidden waiting/working counts on every collapsed Warp header. If a long-running thread has undismissed system alerts scrolled out of view, a sticky top strip offers `Jump to message`, `Dismiss`, and `Dismiss all`, suppressing itself whenever a single alert is already visible at the bottom of the transcript.

---

## 3. Zero-Jump Keyboard Decision Triage

River Pilot's triage architecture spans five coordinated components—`NeedsYou`, `Inbox`, `DecisionDock`, `QuestionCard`, and `ApprovalPanel`—engineered around a single latency and safety benchmark: **clear 10 heterogeneous decisions in under 60 seconds with zero misclicks and zero cursor-target drift.**

### 3.1 Row Stability, Cross-Host Deduplication & Versioned Seen Tracking (`NeedsYou.tsx`)

Defined in `river-pilot/apps/desktop/src/NeedsYou.tsx` and `river-pilot/apps/desktop/src/needNavigation.ts`:

- **Zero-Jump Row Position Locking (`usePlacedNeeds` / `placeRows`):** Every rendered Needs-You list (Status Board, Daily, Inbox) pins each row to the slot index where it first appeared. Newly arriving items append **after** existing rows within their group instead of inserting at index `0` and shifting cards under an active click.
- **Multi-Host PR Deduplication (`needKey`):** For `pr_approval` items, GitHub PR URLs (`https://github.com/<owner>/<repo>/pull/<number>`, validated with `BigInt(number) <= U64_MAX`) normalize to lowercase `pr:<owner>/<repo>/<number>`. Identical PRs reported by two linked hosts collapse to one row; all other kinds key on `need.id`.
- **In-Thread Control Reconciliation (`needControlKey` & `threadNeedCounts`):** Open `question`, pending `decision.question`, and `approval` items map to `<threadId>\0question:<itemId>` or `<threadId>\0approval:<itemId>`, merge with live transcript `state.items`, and subtract locally optimistic `heldAnswers` and `resolvedControls` (covering snapshots lagging behind `rowsStore`) to drive accurate sidebar badges without flicker.
- **`id@version` Seen Accounting (`NeedsShown`, `seenKey`, `useNeedsShown`):** Seen state persists in `localStorage['river-pilot-seen-needs']` as `${need.id}@${need.version}`. Only cards physically rendered in an expanded, visible view report themselves seen; filtered-out Inbox rows or collapsed sections remain unseen, and reissued decisions with a bumped `version` automatically light the quiet `.chief-new` dot again.
- **Strict 4-Group Display Order + Collapsed Dismissed Bin:**
  1. `PR approvals` (`kind === 'pr_approval'`)
  2. `Actions` (`kind === 'decision' && declaredKind === 'action' && !legacy`)
  3. `Decisions` (`question`, `approval`, non-action `decision`; group `<h3>` omitted if this is the sole active group)
  4. `Legacy decisions` (`legacy === true`, with bulk `Dismiss all` via `Promise.all` and no per-card dismiss controls)
  - Within each group, agent-pausing items (`question`/`approval`) float ahead of non-pausing peers while preserving `usePlacedNeeds` stability among peers.
  - Below active groups sits a collapsed-by-default `Dismissed` drawer offering `Restore`.
- **Inline Memory Proposals (`MemoryProposal`):** Needs tied to candidate memory notes replace `need.body` with live note text (`max-height: 20vh`), `Confirm` (gated on `memory_confirm` capability and `note.author.who !== 'external'`, sending `memory promote` with idempotent `crypto.randomUUID()`), and `Retire` (`memory invalidate`).
- **Card Keyboard & Action Controls:** Active non-legacy cards expose `Open` (validated `https:` without credentials, or `thread:<id>`), `Done` (`complete_need`, permanently resolving actions so ticks never re-open them), and `x` (`dismiss_need`, also bound to `Escape` on focused `<li>`).

### 3.2 10-Decisions-in-60-Seconds Choreography (`Inbox.tsx` & `QuestionCard.tsx`)

In `river-pilot/apps/desktop/src/destinations.ts`, `inbox` is deliberately omitted from `LISTED_DESTINATIONS` (`['overview', 'prs', 'history']`) to avoid duplicating attention counters already visible on threads and Chief of Staff; users enter `Inbox` from Overview's clickable `Needs you` KPI card or deep links.

#### Wire-Spec: `Inbox` Master-Detail Triage (`river-pilot/apps/desktop/src/Inbox.tsx`)
- **Header & Segmented Filter:** `<DestinationHeader name="Inbox" counts="N waiting on you · M to look at" />` plus a `.inbox-filter` segmented group rendered only when `> 1` kind is present (`All`, `Questions`, `Approvals`, `Pull requests`, `Actions`, `Decisions`). If the active filter empties, it falls back automatically to `All`.
- **Responsive Two-Column Grid:** `1fr 1fr` (collapsing to `1fr` when `data-detail="none"` or stacked vertically at `@container (max-width: 720px)`).
- **Sticky Index Retention:** Answering or dismissing row `i` keeps selection at `Math.min(i, rows.length - 1)` so the next decision slides into the right detail pane with zero pointer motion.
- **Direct No-Focus-Shift Keyboard Loop:** While focus stays on `.inbox-list` (`role="listbox"`, `aria-activedescendant`):
  - `↑` / `↓` moves selection and calls `scrollIntoView({ block: 'nearest' })`.
  - **`A`–`Z`** (unmodified, non-IME) directly clicks and focuses the matching `.question-option` index inside the right pane's open `.question-card[open] fieldset:not(:disabled)` **without requiring a Tab/click focus shift first**.
  - `Enter` submits the focused option inside `QuestionCard` (or opens the owning thread when invoked on a non-question row).
  - `Escape` inside a `QuestionCard` `<textarea>` jumps focus back to the first `.question-option` so `A`–`Z` single-key triage resumes immediately.

#### Wire-Spec: `QuestionCard` & Shared `answerUploads` Store
Defined in `river-pilot/apps/desktop/src/QuestionCard.tsx`, `river-pilot/apps/desktop/src/answerUploads.ts`, and `river-pilot/apps/desktop/src/waiting.tsx`:

- **Inline Option Anatomy:** Each option button (`.question-option`, `aria-pressed`) renders a `16x16` radio/checkbox `<ChoiceMark>`, `<MarkdownLabel>`, an inline **`Recommended`** badge matched from `Recommendation` context, and a right-aligned `<kbd>` letter (`A`–`Z`). Clicking a selected single-select option toggles it off. Multi-question items add a per-question `Skip this question` control (clearing selections, text, and uploads for that question).
- **Three Non-Destructive Action Buttons:**
  1. **`Send`** (`primary`): enabled once every question has a selection, trimmed text, picture, or `skipped === true` (and no uploads are in flight or stranded). Clicking incomplete focuses the first unanswered `fieldset`.
  2. **`Ignore`**: explicitly transmits `{ selected: [], text: '', skipped: true }` for all questions and cancels pending uploads so the agent proceeds without re-asking.
  3. **`Explain`** (transitions to disabled **`Asked`** without dismissing the card): calls `actions.explain(threadId, prompt)` with a quoted clarification request so the agent supplies deeper context and re-asks if needed.
- **Blocking Panel Replacement (`WaitingStop`):** When `item.request?.blocking !== false`, `.question-panel[data-replaces-composer]` caps height at `70%` of the pane, hides `.composer`, and renders `WaitingStop` (`Stop` / `Stopping...`) in `.question-panel-footer` so the user either answers or terminates cleanly.
- **Shared `answerUploads` External Store:** Held outside React component state via `useSyncExternalStore` so folding a card or switching between `NeedsYou` and `ThreadChat` keeps pasted/attached images intact.
  - **Raster-only filter:** Accepts `image/png`, `image/jpeg`, `image/gif`, `image/webp`—deliberately excluding `.svg`.
  - **Rollback-safe dual-key drafts:** Plain drafts store under `river-pilot:question:<threadId>:<questionId>`; once images attach, storage migrates to `<key>:draft` + `<key>:pictures` so older builds lacking `answer_attachments` cannot accidentally submit a partial text-only answer without its images.
  - **Ordered & race-safe uploads:** Waits for `launchCommitted()`, chains per-question `tails` promises to preserve attachment order, tags each batch with a generational `stamp(key)` (`${fresh}:${takenBack}`) so mid-upload `Skip`/`Ignore` discards late completions, blocks `Send` with an alert if pictures become stranded on an unsupported host, and restores both draft text and pictures once per refusal ID on `outgoing.state === 'refused'`.

### 3.3 Floating 4-Row `DecisionDock` & Transcript `DecisionBrief`

In `river-pilot/apps/desktop/src/DecisionDock.tsx`, `river-pilot/apps/desktop/src/dockDecisions.ts`, and `river-pilot/apps/desktop/src/DecisionBrief.tsx`:

- **9-Layer `.conversation-dock` Stack:** Floats at the bottom of `ThreadChat` with a `20px` vertical `linear-gradient` fade (avoiding WebKitGTK backdrop-blur jank and leaving `16px` clear for the scrollbar): `.anchor-capped` -> `.latest-anchor` -> `.report-card` (`max-height: 30%`, shrinks first) -> **`<DecisionDock>`** (`max-height: 55%`) -> **`<ApprovalPanel>`** (`max-height: 50%`) -> **`<ThreadGrants>`** (tucked `12px` behind composer) -> `.after-turn` -> `<PlanStrip>` -> `<Composer>`.
- **Collapsed Default & Lone-Decision Lock:** `DecisionDock` starts collapsed (`folded = true`) as a `34px` pill showing an amber count badge (`N decisions`) and chevron. When `decisions.length === 1`, expanding automatically opens that row and **keeps it open** even if additional decisions arrive later—only the human closes an expanded row. Deep-linking via `reveal` forces `folded = false`, expands the target, and focuses `answerControl(row)`.
- **4-Row Viewport Budget & 5-Column Subgrid:** A `ResizeObserver` caps list height at `Math.max(heightOfFirst4Rows, openRow.offsetHeight)` (`ROWS_BEFORE_SCROLL = 4`, bounded by `55%` pane height). Each row uses a 5-column CSS subgrid (`auto minmax(0, 1fr) auto auto auto`): (1) `P0`–`P3` priority badge, (2) 2-line clamped question summary (`+ N questions`), (3) cross-thread `.warp-tag` (`max-width: 120px`, colored via `--warp`), (4) `14x14` `x` quick-ignore icon (collapsed only, above full-row hit area), and (5) chevron. Expanded `.dock-detail` renders `need.context` Markdown + `<QuestionCard alwaysOpen />` with redundant summary chrome suppressed by CSS.

### 3.4 Serialized Single-Slot `ApprovalPanel` & Anti-Footgun Lockouts

Defined in `river-pilot/apps/desktop/src/Approval.tsx` and `river-pilot/apps/desktop/src/waiting.tsx`:

- **Strict Single-Slot FIFO Queue:** Only the oldest unresolved approval renders open above `.composer` (leaving the composer active so the user can message the waiting thread). Resolved approvals collapse on the click frame into 1-line optimistic receipts (`Allowed once` / `Allowed for this thread` / `Declined` + `<code>summary</code>`) with automatic rollback on host error; remaining approvals render a quiet counter (`N more approvals wait behind this one.`).
- **5 Typed Request Presenters (`approvalAsk`):** `command` (`bash`/`shell` with unselectable `$ ` prompt and `in <cwd>`), `edit` (`write_file`/`edit_file` with 12-line `<InlineDiff>`), `share` (`share_artifact` publish reading **exclusively server-enriched canonical camelCase fields**, flagging `anyone_with_link` and `audienceWidens` in amber warning style), `tool` (generic `<dl>`), and `text`.
- **Mid-Draft & Key-Repeat / Spacebar Lockout:**
  - `midDraft()` returns `true` whenever `document.activeElement` is an `<input>` or `<textarea>` with non-empty `value`. `ApprovalPanel` auto-focuses `Allow once` **only** when `takeFocus && !midDraft() && !focusElsewhereInPane(button)`.
  - On `Allow once`, `keydown` explicitly blocks **`Enter` with `event.repeat === true`** (holding Return cannot drain queued approvals behind the current one) and blocks **`Space`** on both `keydown` and `keyup` (starting to type a space-led message never authorizes a command).
- **Rule-Specific `Always allow` Exclusions & One-Click Revocation (`RULES` & `ThreadGrants`):**

| Rule Key (`request.reason`) | Scope & Risk Class | `Always allow ... in this thread` (`for_thread: true`) | Revocation Surface (`ThreadGrants`) |
| :--- | :--- | :--- | :--- |
| `edits` | Workspace file edits | **Allowed** (`Always allow edits in this thread`) | `Ask again` -> `revoke_grant` |
| `shell` | Workspace shell commands | **Allowed** (`Always allow commands in this thread`) | `Ask again` -> `revoke_grant` |
| `simulator_action` | Simulator install / launch / open URL | **Allowed** (`Always allow simulator app/URL actions in this thread`) | `Ask again` -> `revoke_grant` |
| `restricted_edit` | `.git`, config/data/state/credential dirs, unsafe path | **Prohibited** (always asks per call) | N/A |
| `external` | Writes outside workspace/scratch, commits, worktrees, PR merges | **Prohibited** (always asks per call) | N/A |
| `remote_spawn` | Spawning a thread on another host | **Prohibited** (always asks per call) | N/A |
| `sensitive_read` | Reading outside workspace or sensitive directories | **Prohibited** (always asks per call) | N/A |
| `simulator_device` | First agent access to a concrete simulator UDID | **Prohibited** (device-level consent grant) | Simulator settings popover |
| `share` | External artifact publication (Gist / BYO HTTP) | **Prohibited** (always asks per publish/widen) | `SharePopover` `Revoke` |

```mermaid
stateDiagram-v2
    [*] --> PendingInQueue: "Approval / Question arrives"
    PendingInQueue --> GuardCheck: "Promoted to active FIFO slot"
    GuardCheck --> PassiveVisible: "midDraft() == true OR focusElsewhereInPane()"
    GuardCheck --> FocusedAllow: "No active draft -> focus Allow once / answerControl"
    FocusedAllow --> BlockedKey: "Enter (repeat) OR Space pressed"
    BlockedKey --> FocusedAllow: "preventDefault() - no action"
    FocusedAllow --> OptimisticClear: "Fresh Enter / Click Allow / A-Z + Send / Ignore"
    PassiveVisible --> OptimisticClear: "Explicit user click"
    OptimisticClear --> HostCommitted: "RPC accepted -> collapse to 1-line receipt"
    OptimisticClear --> RestoredDraft: "RPC refused -> restore form, pictures & error alert"
    RestoredDraft --> PassiveVisible
    HostCommitted --> [*]
```

---

## 4. Gmail-Style Briefs, Rich HTML Briefs & Daily Outliner

Durable reports and daily coordination sit outside the chat scrollback in two purpose-built workspaces: **Briefs** (portfolio reports and interactive decision documents) and **Daily** (conflict-resilient day-level outline with transcript marginalia).

### 4.1 `BriefList` & `BriefBar` Portfolio Experience

Defined in `river-pilot/apps/desktop/src/BriefList.tsx`, `river-pilot/apps/desktop/src/BriefBar.tsx`, `river-pilot/apps/desktop/src/briefState.ts`, and `river-pilot/apps/desktop/src/briefDownload.ts`:

- **Persistent Hidden-Mount Inbox (`BriefList`):** Stays mounted with `hidden={true}` when a brief opens in-place so filters (`All` | `Unread` | `Archived` returning to `lastActiveFilter`), `All threads` scope toggle, search text, column widths/visibility (`river-pilot-brief-hidden-columns`), and scroll offset survive `Back to briefs`. Switching filters clears checkbox selection so hidden briefs are never bulk-mutated.
- **Dual-Layer Search with Proactive Prefetch Cancellation:** Metadata runs `Fzf` `extendedMatch` while long-form body search parses extended query syntax (`!negated`, `'exact`, `^prefix`, `suffix$`, `|` OR) via exact substring matching (failing closed on unloaded bodies for `!negated` terms). `useBriefSearchBodies` queues missing/stale bodies via `prefetchBriefs(targets, searchSource)` strictly while `!hidden && searchQuery`, canceling prefetch immediately on clear, hide, or unmount.
- **Tri-State Bulk Bar & Focus Restoration:** Checking `>= 1` row swaps the table header into a tinted bulk bar (`N selected`, `Archive`/`Unarchive`, `Mark read`, `Mark unread`, `Clear`) and deterministically restores keyboard focus (`Select all` -> active filter -> search input) via `restoreFocus()`.
- **Optimistic Multi-Host State (`briefState.ts`):** Resolves read/archived state in `< 16ms` through a 3-layer precedence: (1) in-flight optimistic `pending` override -> (2) auto-retiring legacy `localStorage['river-pilot-brief-state:<hostId>']` fallback -> (3) authoritative daemon state. Single updates serialize per brief via `writeQueues` (`set_brief_state`); bulk updates use one `set_brief_states` RPC and gracefully degrade per host to bounded `FALLBACK_CONCURRENCY = 8` calls on older hubs.
- **`BriefBar` Gmail Toolbar & Structural Warp Captain Jump:**
  - **Stepping:** In-place Briefs view renders `Back to briefs` (`<-`), `Previous brief` (`[`), `<index+1> / <total>` (`aria-live="polite"`), and `Next brief` (`]`). `[` and `]` step in-place without stacking history (disabled inside dialogs, menus, inputs, or CodeMirror). Opening an unread brief auto-marks it read; archiving in-place auto-steps to `briefSeries[i+1] ?? briefSeries[i-1]` or returns to the list.
  - **Structural `findWarpCaptain()` Jump:** Clicking the colored `.warp-tag` walks `reportsTo` -> `parent` with cycle detection (or ranks non-retired non-helper roots by direct reports/children and `delegate`/`persistent` flags, returning `undefined` if ambiguous) and switches chat directly to the Warp's coordinating Captain **without closing the brief**.
  - **Action Controls:** Owner thread jump (`<owner.title> ↗`), `viewSlot` portal (`Preview`/`Editor` toggle + page-replies permission icon), `Link to chat`, `Download`, `<ShareTrigger targetKind="brief" />`, `Archive`/`Unarchive`, and `Move to new tab`.
- **Script-Stripped Offline Download (`briefDownload.ts`):** Saves `YYYY-MM-DD-<slug>.md|html` (grapheme-segmented slug `<= 80` UTF-8 bytes) while keeping an anchored `Loading...` toast alive every `1000ms`. For HTML briefs, `briefFileHtml` expands `<section data-rp-questions>` into static readable `<p><strong>` + `<ul><li>`, runs `DOMPurify` iteratively up to `MAX_PURIFY_PASSES = 4` until idempotent, injects `script-src 'none'` CSP + print-ready `BRIEF_BASE_STYLES`, **re-parses the final DOM** (throwing if any `<script>`, `on*` attribute, extra `<meta>`, or load-bearing tag survives), and prepends a UTF-8 BOM (`\uFEFF`).

### 4.2 Self-Contained Rich HTML Briefs & 3-Pass Bidirectional Decision Sync

Defined in `river-pilot/crates/core/src/briefs.rs`, `river-pilot/apps/desktop/src/RichHtmlBrief.tsx`, `river-pilot/apps/desktop/src/briefHtml.ts`, `river-pilot/apps/desktop/src/briefDecisions.ts`, and `river-pilot/apps/desktop/src/HtmlPreview.tsx`:

- **Content-Driven Classification & Dual Storage (`<= 2 MiB`, Zero Network):** `detect_brief_format` / `isHtmlBrief` classifies strictly from content (`artifact.html`, `<!DOCTYPE html>`, `<html>`, `<head>`, `<body>`, or `<style>...</style>` followed by a top-level HTML container—never misclassifying Markdown containing inline `<table>`/`<details>` or fenced HTML). `split_brief_body` stores full HTML in `artifact.html` and extracts a bounded Markdown fallback (preserving headings, GFM tables capped at `64 cols` / `20,000 cells`, SVG labels, citation links, and `[data-rp-questions]` options) into `artifact.text` for Windows (`supportsRichHtmlPreview() === false`), mobile apps, and Markdown exports. If an older client edits the Markdown fallback, newer clients surface an explicit `Restore HTML` / `Keep Markdown` (`recoveredHtml`) conflict bar before saving.
- **Defense-in-Depth Preparation (`prepareBriefHtml`):** Runs in an opaque-origin `river-pilot-page:` iframe (`sandbox="allow-scripts"`, never `allow-same-origin`, `allowImages: false`, zero network), synced live to `<html data-theme>` via `MutationObserver`. Strips `noscript`, declarative shadow DOM `template[shadowrootmode]`, frames, `object`/`embed`, `base`, refresh/CSP `<meta>`, external `<script src|href>`, non-`data:image/` `<link>`, `srcdoc`, `ping`, dangerous URLs, and remote SVG `<use>`/`<image>`. Injects `BRIEF_QUESTIONS_RUNTIME` (`window.RiverPilotBrief`) conditionally only when `[data-rp-questions]` or `RiverPilotBrief` appears.
- **Declarative `<section data-rp-questions>` Runtime:** Renders native-parity decision cards inside the brief (`Choose one` / `Select all that apply`, `Recommended` pill, `A`–`Z` shortcuts, per-question `Skip this question`, `Additional note`, `Send` / `Ignore` / `Explain`, `Edit` / `Reopen`). Enforces `MAX_TEXT_CHARS = 2000`, `MAX_TEXT_BYTES = 6000`, `MAX_DATA_BYTES = 8192` (shedding redundant fields before failing), persists drafts and up to `32` applied nonces in `localStorage['rp-questions']` within `48 KB` / `800 keys` / `3200 nodes`, and reconciles active nonces on boot via `river-pilot.ack.sync.request`.
- **3-Pass Global Bidirectional Sync (`briefDecisions.ts`):**
  - Strictly scoped to linkable single-question decisions (`isLinkableDecisionCard` refuses multi-question `ask_question` items so sibling questions cannot be silently dropped) referencing `brief:<id>` (8+ hex prefix on owning thread, full ID cross-thread) or explicit brief IDs.
  - Both Host -> Iframe (`river-pilot.decisions.sync`) and Iframe -> Host (`matchBriefSubmissionToOpenNeeds`) execute the exact same global 3-pass matcher across all declarative cards:
    - **Pass 1 (Explicit IDs):** Matches `needId`, `decisionId`, `questionId`, or `q.id`.
    - **Pass 2 (Normalized Question Text):** Matches brief-referencing open needs by normalized prompt text.
    - **Pass 3 (Bijective Option Match or 1:1 Singleton):** Matches unambiguous option lists via `parseOptionLabel` / `matchOptionLabel` (normalizing `A: Foo`, `Option A (Recommended) — Foo`, `1) Foo` without conflating differing bodies) or a 1:1 singleton.
  - Answering in `NeedsYou` or `DecisionDock` immediately marks the inline brief card `Answered`/`Skipped`; withdrawal or refusal reopens the card and restores the pre-sync draft.
- **Mandatory Trusted Host Confirmation Stripe (`.html-preview-decision-confirm`):** Even when a brief holds an `Always` page-reply grant, mutating native `NeedsHuman` cards from an untrusted iframe **always** pauses for a native host banner summarizing every mapped resolution (`describeDecisionResolution`, e.g., `Answer "Rollout strategy": Canary · Also send reply: ...`) with **`Confirm`** (or **`Always & Confirm`** for mixed ungranted submissions), **`Cancel`**, and **`Never`**. Unmatched brief-only questions route to chat outbox without duplicating resolved native answers; pre- and post-delivery revalidation catches concurrent races (`StaleLinkedDecisionError`).

```mermaid
sequenceDiagram
    participant User
    participant BriefFrame as "Rich HTML Brief Iframe (opaque origin)"
    participant Host as "Trusted Desktop Host (HtmlPreview)"
    participant Outbox as "NeedsHuman / Outbox Store"

    Outbox->>Host: "needsHuman + resolved_decisions + heldAnswers"
    Host->>BriefFrame: "postMessage(river-pilot.decisions.sync)"
    User->>BriefFrame: "Select option A + Click Send (trusted gesture)"
    BriefFrame->>Host: "postMessage(river-pilot.reply, nonce, data)"
    Host->>Host: "Verify GestureGate (1.5s, 1:1, focused) + 3-Pass Match"
    Host->>User: "Show Trusted Host Confirmation Stripe (Confirm / Cancel / Never)"
    User->>Host: "Click Confirm"
    Host->>Outbox: "actions.answer(matched) + submitOutbox(unmatched)"
    Outbox-->>Host: "Ack / RequestOutcome (revalidated)"
    Host->>Host: "Record in 128 KiB Nonce Ack Ledger"
    Host->>BriefFrame: "postMessage(river-pilot.ack, status: sent, nonce)"
```

### 4.3 Conflict-Resilient `Daily` Outliner & `DailyGutter` Marginalia

Defined in `river-pilot/crates/core/src/daily.rs`, `river-pilot/apps/desktop/src/Daily.tsx`, `river-pilot/apps/desktop/src/dailyOutline.ts`, `river-pilot/apps/desktop/src/dailyWriter.ts`, and `river-pilot/apps/desktop/src/DailyGutter.tsx`:

- **Shared Day View & Carry-Over:** Sticky header (`‹`, locale date, `›`, `Today`, `<N> unread` jump, `Copy as Markdown`), today's embedded `<NeedsYou>`, and an indented outline (`calc(4px + var(--depth) * 22px)`). Unchecked top-level blocks carry over once per day (`carry_over`), preserving subpages and stamping clickable `↩ <shortDay>` (`carriedFrom`) / `→ <shortDay>` (`carriedTo`) jump pills. Agent-authored rows display a `16x16` deterministic-OKLCH `<ThreadMarker>` badge clicking straight to the authoring thread.
- **ASD-STE100 Agent Brevity Guardrails (`daily.rs`):** Agents are schema-capped at **`MAX_STEPS = 7`** sub-items per block and **`MAX_STEP_WORDS = 20`** words per sub-item, and may only edit or delete blocks they authored (enforced via optimistic `revision`), keeping agent updates concise and preventing bloat.
- **Outline Keyboard Grammar:** `Enter` (outdent empty nested block, else split into first child or next sibling), `⌘↵` (`daily_toggle` check + clear unread), `Tab` / `⇧Tab` (indent under preceding sibling / outdent after parent), `Backspace` at col `0` (delete empty leaf or outdent non-empty nested block), `↑` / `↓` (cross row boundaries at start/end), `Escape` (exit edit mode).
- **4-Stage Conflict-Resilient `DailyWriter` Queue (`dailyWriter.ts`):**
  1. **Coalesced Single-Flight + Deferred Reload:** Sends one `DailyOp` at a time, coalescing rapid keystrokes per block and deferring `river-pilot-daily` reloads while `writer.busy` so live updates never clobber typing.
  2. **Revision Conflict Recovery:** First rejected `edit` halts queue (`stalled = true`), rereads the day, overlays pending `drafts` + `inserts` onto fresh server blocks (`recover()`), and retries once at the updated revision.
  3. **Top-Level Text Rescue:** If the retried `edit` fails again or an `insert` loses its parent, `abandon()` drops queued writes for that block and calls `keep(latestText)` to save the text as a new top-level block on today's outline.
  4. **Local Unsaved Vault:** If even rescue insertion fails, text persists to `localStorage['river-pilot-daily-unsaved']`, rendering a top `role="alert"` banner (`Not saved: <text>`, `Try again`, `Discard`) while retrying `load()` every `3000ms` until connectivity returns.
- **Subpages & Lazy `FileView`:** Any outline row opens or creates a subpage (`Files` + green-bordered `Results` list + inline `Add a note...` input), automatically clearing `unread` (`seen` op). Attachments (`IMG`, `HTML`, `MD`, `TXT`, `FILE`, `URL`) render inline thumbnails or lazy-fetched previews (`daily_file_text`) mounting `<HtmlPreview>` only while `DailyActive` is true.
- **`DailyGutter` Transcript Marginalia (`14px -> 180px`):** Mounted along the right edge of `ThreadChat` when `config.daily` is active. `anchorItem` snaps each thread moment to its spanning `daily` tool call (or latest prior item); `placeMoments` stacks visible items without overlap (`ROW = 22`, `GAP = 2`) and groups off-screen moments into top/bottom edge stacks (`STACK = 3` pills + `+<more>`). At rest, the gutter occupies just `14px` (`26px` rail) showing `8x8px` dots (`--accent` block, `--success` page, `2px` `--unread` ring); on hover or focus it glides (`0.14s ease-out`) to `180px` cards showing 3-line labels, forwards wheel events directly to the chat scroller, and clicks straight to both the chat anchor and the Daily block/subpage.

---

## 5. Interactive Visual Review Surfaces

River Pilot treats visual outputs—playable prototypes, localhost apps, PDFs, git diffs, screenshots, shell-recorded videos, and Mermaid diagrams—as first-class review stages with a bi-directional back-channel into the owning thread.

### 5.1 Zero-HTML-Rewriting Opaque-Origin Interactive Pages (`river-pilot-page:`)

Defined in `river-pilot/apps/desktop/src-tauri/src/page_preview.rs`, `river-pilot/crates/core/src/page_storage.rs`, `river-pilot/apps/desktop/src/HtmlPreview.tsx`, `river-pilot/apps/desktop/src/pageBridge.ts`, and `river-pilot/apps/desktop/src/pagePreview.ts`:

```mermaid
flowchart LR
    Disk["Workspace HTML / Rich Brief (Unmodified Bytes + SHA-256)"]
    Proto["Custom Protocol Handler (river-pilot-page://<uuid>/__doc__/...)"]
    Iframe["Opaque-Origin Iframe (sandbox='allow-scripts', origin='null')"]
    World["Isolated WKContentWorld (river-pilot-preview-world)"]
    SQLite["SQLite WAL page-storage.sqlite (64 KiB cap, SHA-256 scope key)"]
    Gate["Host Security Boundary (GestureGate 1.5s, 5/min RateLimit, 500-LRU Grants, Ack Ledger)"]
    Chat["Owning Thread Outbox ('From <file>' Untrusted Framing)"]

    Disk -- "One-shot read (MAX_SESSIONS=64)" --> Proto
    Proto -- "Strict CSP (default-src 'none', exact connect-src)" --> Iframe
    Iframe <-- "DocumentStart Proxy localStorage -> /__riverPilot_state__" --> SQLite
    World -- "Tamper-proof interact clock, links, 256KiB selection, CSS Highlight find, swipe" --> Gate
    Iframe -- "parent.postMessage (reply / explain / open)" --> Gate
    Gate -- "Verified 1:1 gesture + Ask-Once Always/Never" --> Chat
    Gate -- "river-pilot.ack (sent/dismissed/limited/failed)" --> Iframe
```

1. **Zero-HTML-Rewriting Protocol & Opaque Isolation:** `page_preview_open` registers a 128-bit UUID session (bounded to `MAX_SESSIONS = 64`) on `river-pilot-page://<session>/__doc__/.../__riverPilot_index__.html` (Windows WebView2: `http://river-pilot-page.<session>.localhost/...`). The HTML bytes are served unmodified and consumed one-shot (`session.html.take()`), computing the authoritative `sha256` over the exact live bytes served. `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` **never** enables `allow-same-origin` or `allow-forms`. Response CSP locks `default-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-src 'none'`, session-only `img-src` (5 raster/SVG MIME types via `ReadImage`; disabled entirely for Rich HTML briefs), and `connect-src` restricted strictly to `data: blob:` plus the exact path `<session-origin>/__riverPilot_state__`.
2. **Isolated `WKContentWorld` (`river-pilot-preview-world`):** Injects a read-only observer into a separate WebKit script world whose native handler (`window.webkit.messageHandlers.riverPilotPreview`) is invisible to page JS, providing six tamper-proof capabilities:
   - **`interact`:** Trusted, non-repeating `pointerdown`/`keydown` timestamps using the isolated world's own clock.
   - **`link`:** Trusted anchor clicks (`#fragment` in-frame scroll, drag-selection preservation, allowlisted external/internal routing).
   - **`selection`:** Bounded `256 KiB` UTF-8 text selection mirroring for `Cmd+E` quoting + `river-pilot.clearSelection`.
   - **`swipe`:** Two-finger sideways trackpad Back/Forward (`150ms` gap, `120px` travel, respecting horizontally scrollable ancestors).
   - **`escape` / `history`:** Forwards unhandled `Escape` and `#hash` Back/Forward deltas.
   - **`find` / `find_text`:** Zero-DOM-mutation in-frame `Cmd+F` using `CSS.highlights` (`500` painted ranges, `2,000` max matches, `200ms` / `2 MiB` budget, auto-opening collapsed `<details>`, `250ms` `MutationObserver` refresh, linear `indexOf` in-frame and off-thread cancellable regex worker in parent).
3. **Synchronous `DocumentStart` 64 KiB SQLite `localStorage` Shim (`page_storage.rs`):** Runs before `<head><script>`, hydrating via synchronous `GET /__riverPilot_state__` XHR and exposing a `Proxy`-backed `window.localStorage` (`toWellFormed()`, microtask-coalesced `POST` flush, `pagehide` `keepalive`). Stored in WAL-mode `page-storage.sqlite` keyed by `SHA-256(JSON([host, thread_id, canonical_path]))`, gated on `canonical_document_paths` (`O_NOFOLLOW` / `GetFinalPathNameByHandleW`) so symlinks cannot cross scopes. Enforces a **64 KiB UTF-8 JSON cap** in both JS (`QuotaExceededError`) and Rust (`413 Payload Too Large`), and enforces strict lock ordering (`PagePreviews` -> `PageStorage`) so thread deletion detaches live sessions before deleting rows.
4. **1:1 `GestureGate`, Ask-Once Consent, Rate Limit & Nonce Ack Ledger (`pageBridge.ts`):**
   - Requires `event.source === frame.contentWindow`, `event.origin === 'null'`, `document.activeElement === frame`, and a 1:1 paired trusted `interact` timestamp within `GESTURE_GRANT_MS = 1500ms` (`5ms` clock slack, `750ms` IPC race buffer, queue cap `4`). Blur or toggle resets the gate.
   - **Rate & Queue Caps:** `PageRateLimiter` allows **5 replies / 60s** per document (`status: 'limited'` + host countdown banner) and `MAX_QUEUED_REPLIES = 8` in-flight/failed drafts.
   - **Ask-Once `Always` / `Never` Grant Store:** Silent until the page's first reply attempt; persists per `(threadId, host, canonicalPagePath)` in `localStorage['river-pilot-page-grants']` (`500`-entry LRU, fail-closed on `QuotaExceededError` so revoked `Always` grants can never resurrect), surfacing a compact toolbar speech-bubble toggle (`Page replies allowed` / `blocked`).
   - **Untrusted Provenance & Crash-Safe Ack Ledger:** Replies carry live-bytes `sha256`, render a clickable **`From <file>`** chip, frame content to the model as unreviewed page output, never expand `@thread` mentions, and are excluded from memory capture. `localStorage['river-pilot-brief-ack-ledger']` (`128 KiB`, `256` docs, `32` acks/doc) maps `(docKey, nonce, payloadKey)` -> outbox `requestId` for crash-safe reconciliation across restarts.

### 5.2 Native `BrowserPage` Overlay-Snapshot Compositing

Defined in `river-pilot/apps/desktop/src/BrowserPage.tsx`:

- Embeds an isolated native child WebView over `.browser-frame` (`browser_show`, `browser_hide`, `browser_navigate`, `browser_step`, `browser_snapshot`), scaled by `useUiZoom() / 100`, with a monotonic `turn` counter dropping stale async replies after tab switches.
- **Smart Omnibox:** `localhost`, `127.0.0.1`, and `[::1]` prepend `http://`; domain-like strings prepend `https://`; everything else queries DuckDuckGo. No River Pilot IPC, camera, or mic access is exposed.
- **Overlay-Snapshot Compositing Trick:** Native child WebViews paint above DOM z-index layers and would otherwise clip modals, command palettes, and context menus. `BrowserPage` captures a bitmap snapshot (`browser_snapshot`) `500ms` after load, on window focus, `400ms` after resize, and when the pointer exits the native frame, rendering it as `.browser-frame` `background-image`. A targeted `MutationObserver` (`recordAffectsCover`) + `ResizeObserver` + capture-phase `toggle` listener evaluates `covered(box)` against open dialogs/popovers/menus and hides the native WebView instantaneously whenever any React overlay intersects the frame—making native web apps and localhost games composite with zero visual seams.

### 5.3 Adaptive PDF Bar, Read-Only Diffs, Document Outline, Vector-Sharp Zoom, Durable Media & `PigeonPost`

| Surface | Reference Files | Exact Behavioral & Resource Specification |
| :--- | :--- | :--- |
| **Adaptive PDF Viewer & Bar** | `river-pilot/apps/desktop/src/PdfViewer.tsx`, `river-pilot/apps/desktop/src-tauri/src/page_preview.rs` | Streams local/remote PDFs via validated monotonic `ReadPdfSlice` (verifying `offset`, `totalBytes`, and `revision` stability), caching up to `128 MiB` (protecting unserved sessions during bulk tab restore) and serving over `river-pilot-page:` into native PDFKit (macOS) or PDFium (Windows), with Linux graceful fallback and `river-pilot-peer-synced` auto-retry. `PdfToolbar` portals `Open in default app` (local only), `Save`, and `Copy path` into the tab header, using `ResizeObserver` to collapse cleanly into `•••` `ActionMenu` and dismissing on `window.blur` when clicking inside the PDF iframe. |
| **Read-Only `ThreadChanges` & `InlineDiff`** | `river-pilot/apps/desktop/src/ThreadChanges.tsx`, `river-pilot/crates/core/src/thread_diff.rs`, `river-pilot/apps/desktop/src/InlineDiff.tsx` | Merge-base diff including uncommitted & untracked files, sandboxed with `--no-ext-diff --no-textconv --ignore-submodules=dirty --submodule=short` and server budgets (`MAX_FILES = 300`, `FILE_LINES = 2000`, `FILE_BYTES = 256 KiB`, `TOTAL_BYTES = 2 MiB`, `30s` timeout). Two-column layout (`minmax(160px, 240px) 1fr`, stacking at `@container (max-width: 520px)`), sticky file headers, **auto-fold budget `OPEN_LINES = 1500`** (subsequent files start collapsed), strictly read-only (no staging/discard/split toggle), with unified diff copy (`registerDiffCopy`) and `Cmd+E` quoting. Chat `InlineDiff` uses LCS alignment up to `250,000` cell comparisons, `3`-line context, and `8`-line default truncation. |
| **`DocumentOutline` Hover-Pin Rail** | `river-pilot/apps/desktop/src/DocumentOutline.tsx` | Activates when `>= 3` `h1`–`h3` headings exist AND container width `>= 1020px`. Default width `200px` (drag/keyboard-resizable `140–480px` while guaranteeing `>= 640px` document width). rAF scroll spy marks active heading with `2px` `--unread` border. Collapses (`200ms`) to a `36px` rail; hovering or focusing opens a `204px` portaled popover with an invisible diagonal bridge (`100ms` grace delay) and swaps the button icon to **`Pin outline open`**. Full `Tab`/`Shift+Tab`/`Escape` keyboard contract. |
| **Vector-Sharp `ZoomLightbox` & Gallery** | `river-pilot/apps/desktop/src/ZoomLightbox.tsx`, `river-pilot/apps/desktop/src/zoomPan.ts`, `river-pilot/apps/desktop/src/ImagePreview.tsx` | Pane-bounded (`12px` inset) or bare `<dialog>` lightbox. Updates layout `width`/`height` + `translate(x, y)` inside `requestAnimationFrame` (`0.25x`–`8x`, zero React renders) so SVGs and theme-synced Mermaid diagrams rasterize vector-sharp at any magnification. Distinguishes notched mouse wheels (`deltaY / ((40 * 6554) / 65536)`) from smooth trackpad pan, supports WebKit pinch, double-click `2x`, `+`/`-`/`0`/`1`/`Cmd+C`, `data-image-gallery` `<-`/`->` series browsing, and `2000`-entry `naturalSizes` zero-CLS aspect cache. External `open_image_file` deliberately blocks `.svg`. |
| **Durable Image & Shell-Video Capture + HTTP 206** | `river-pilot/crates/core/src/markdown_images.rs`, `river-pilot/crates/core/src/made_images.rs`, `river-pilot/apps/desktop/src-tauri/src/media_protocol.rs`, `river-pilot/apps/desktop/src/VideoPreview.tsx` | Asynchronously snapshots up to `32` local Markdown `![alt](path)` images (including `$TMPDIR` and ephemeral worktrees, enforcing `O_NOFOLLOW` and protected-root denial) into `<root>/captures/<thread_id>/`. Automatically harvests `.mp4`/`.mov`/`.webm` files referenced by shell calls (`mtime >= call_start - 2s`, binary header verified, `<= 16 MiB`, max `4` kept), surfacing a lazy-loaded strip beneath collapsed tool blocks (`TurnImages.tsx`). Streams over `<scheme>-media:` via **HTTP `206 Partial Content`** byte ranges (`256` LRU streams across local & remote peers, zero base64 bloat) into `VideoLightbox` (`Space` play/pause, `<-`/`->` `±5s`). |
| **Universal `Cmd+E` Quoting & `PigeonPost`** | `river-pilot/apps/desktop/src/QuoteSelection.tsx`, `river-pilot/apps/desktop/src/pigeonPost.ts` | Floating quote button + `Cmd+E` appends formatted Markdown blockquotes into the owning thread's composer from transcripts, plans, Markdown briefs, `DocumentReader`, `ThreadChanges` diffs, AND opaque-origin `HtmlPreview` iframes. Cross-thread messages fly a decorative `20x11px` 2-frame pixel-art SVG pigeon (`pigeonPost.ts`) along a quadratic Bezier arc (`2700–5400ms`), self-censoring under `prefers-reduced-motion`, hidden windows, unmounted rows, stale events (`> 10s`), or laptop wake gaps (`> 2.5s`, rAF watchdog). |

---

## 6. Ambient Mission-Control (`Sortie` / Genesis)

Defined under `river-pilot/apps/desktop/src/sortie/`, `Sortie` (Genesis) is an optional tactical operations console palette (`data-palette="sortie"`) that transforms multi-agent fleet state into calm peripheral awareness while obeying two strict engineering invariants: **zero cost when off** (lazily dynamic-imported only when selected in `sortie/wear.ts`) and **zero backend queries** (reading solely from live sidebar DOM attributes and existing Tauri push streams `river-pilot-rows`, `river-pilot-live`, `river-pilot-event`, so telemetry can never disagree with the UI or add daemon load).

### 6.1 Modes, Fleet Globe & 3-Minute Dual-Polarity Streamgraph

- **`Full` vs. `Calm` Toggle (`sortie/version.ts`, `sortie/launches.ts`):** Persisted in `localStorage['river-pilot-sortie-version']` via a compact title-bar toggle. `Full` runs the behind-chat hex console and displays a 1-shot `1.3s` stepped launch underline (`data-sortie-launch`, cleared after `6000ms`) exclusively on newly launched threads—never continuously underlining running rows—with bloom/glow suppressed (`--sortie-glow: none`). `Calm` completely unmounts the behind-chat canvas (`stopConsole()`) and removes all sidebar row motion while keeping the Overview Globe active.
- **3D Fleet Globe + Dual-Axis Streamgraph (`sortie/OverviewDisplay.tsx`, `sortie/overviewDraw.ts`, `sortie/fleet.ts`):** Rendered on Overview (`380px` tall wide, `700px` stacked under `820px`), backed by an in-memory 4-minute ring buffer (`NOTES = 240`, `1000ms` ticks, collapsing streaming bursts via `STEP_GAP_MS = 350ms`):
  - **Left — 3D Fleet Globe:** Drag-rotatable wireframe sphere turning once per `60s` (`TURN_MS = 60_000`) with exponential momentum coasting. Each Warp occupies a latitude ring (`62°` to `-62°`); each agent renders an arc colored by state (`run` yellow, `relay` orange, `hold` red, `fault` pink, `done` green, `idle` faint). The Chief of Staff sits as a counter-rotating inner sphere (`0.38R`); reported steps drop inward as white pixels over `700ms`. Hovering/clicking a warp dims peers to `0.28` alpha and opens a live callout.
  - **Right — 3-Minute Dual-Polarity Streamgraph:** Scrolls smoothly across `SPAN = 180` one-second buckets (5-sample sliding average). Above the white center baseline: stacked agents in flight by warp. Below the baseline: stacked 12-second rolling step rate/minute by warp. Far right displays vector 7-segment LED readouts (`IN FLIGHT`, `STEPS ON WATCH`, `STEPS / MIN`, and red-when-nonzero `AWAITING YOU`).

### 6.2 Behind-Chat 3D Hex-Floor Console, Adaptive Degradation & Watch Mode

- **Hex-Floor Turn Ring (`sortie/console.ts`):** Projects a 12-slot rotating ring (`SPREAD = [0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11]`) over a hex grid. Each turn step (`thought` white, `tool` yellow, `word` green) spawns 1–5 hex cells, burns during tool runs, and ripples a `1500ms` shockwave ring. Text readability is enforced via `destination-out` alpha masking (`0.37` dark / `0.34` light) plus a `0.45` horizontal feathered mask (`120px` feather) behind `.messages-content`. Chief-of-Staff threads exclusively display a 6-ring radar (three 4-rung radial ladders for in-flight, awaiting-you, and unread/done), a 10-segment per-warp `LOAD` equalizer, and right-margin red `AWAITING YOUR ORDER` / pink `FAULT` callouts only when nonzero.
- **Adaptive 3-Tier Frame-Budget Governor (`sortie/console.ts`):** Runs at an intentional `11 Hz` console cadence (`FRAME_MS = 90ms`), halts completely on `document.hidden`, drops to `1 Hz` on `prefers-reduced-motion`, and profiles every `24` frames. Whenever mean draw time exceeds `9ms`, it sheds load in strict sequence:
  1. **Tier 1:** Disable night bloom haze (`haze = false`).
  2. **Tier 2:** Drop backing-store DPR from `1.5` to `1.0`.
  3. **Tier 3:** Halve render cadence from `90ms` (`11 Hz`) to `180ms` (`5.5 Hz`).
- **Watch Mode Thumbnail Flip (`sortie/watch.ts`, `sortie/placing.ts`, `sortie/typed.ts`):** Clicking the top-right `DISPLAY` preview box (or narrow title-bar eye icon) swaps chat and figure over `220ms`: the transcript shrinks via `transform` + `clip-path` into the top-right `CHAT · ESC` thumbnail while the 3D turn figure expands to 100% strength (`1500ms` 3-stage growth: spokes -> ring -> floor drops) with collision-avoided step labels, drag spin (`exp(-dt / 450)` coast), and a cloned reply typewriter (`0.45 chars/ms`, capped at `1800ms`) forwarding link/button clicks to real DOM nodes via structural path verification (`pairedWith()`). Watch Mode is **never persisted**; `Escape`, clicking a split pane, switching threads, or entering `Calm` restores text immediately.

### 6.3 Procedural 90ms-Clocked Web Audio Synthesizer (`sortie/sound.ts`, `sortie/cues.ts`, `sortie/SoundToggle.tsx`)

- **Zero Audio Files, Off by Default:** Synthesizes 4 Web Audio voices (`blip` sine + 3rd harmonic, `tone` pure sine swell, `thump` `132->66 Hz` + `322 Hz` partial, `hiss`/`click` bandpass white noise), toggled via `SoundToggle` next to the status-bar pin (`localStorage['river-pilot-sortie-sound'] === 'on'`).
- **All-Day Studio Mastering:** Quiet voice peaks (`blip` `-18 dBFS`, `done` `-22 dBFS`, `alert` `-12.5 dBFS`) feed a `20:1` brickwall limiter capped at **`-9 dBFS`** with explicit makeup-gain subtraction (`out.gain = db(-MAKEUP)`) so quiet cues stay gentle and simultaneous alerts never clip or startle.
- **90ms Fleet Quantization & Anti-Fatigue Policy:** Direct user presses (`select`, `send`) fire immediately; all fleet cues snap to `STEP = 0.09s` so 20 agents sound like one instrument. `launch` and steady-state work **never** sound. `done` sounds **only** for the currently open thread **and only** if `askedByUser(id)` is true (agent-to-agent and scheduled ticks finish silently). Background threads sound **only** on `hold` (needs you) and `fault`, throttled to **once per `20,000ms` per cue kind** (`QUIET_MS`) with a **`1500ms` global floor** (`APART_MS`). `AudioContext` auto-suspends after `20,000ms` of silence, and queued cues expire per `PATIENCE` (`120ms`–`1500ms`) so waking audio never bursts.

---

## 7. Fusion Architecture for Hudson-Hawk (Effect v4 + Effect UI)

Hudson-Hawk already owns high-craft executive surfaces that River Pilot lacks. The goal is **synthesis, not replacement**: preserve and elevate Hudson-Hawk's verified advantages while importing River Pilot's attention firewall, zero-jump triage velocity, Rich HTML Briefs, and zero-rewriting desktop artifact isolation into Hudson-Hawk's clean-room Effect v4 (`effect@4.1.7`) and `@effect/ui` architecture.

### 7.1 Comparative Fusion Matrix

| Capability Domain | River Pilot Contribution (Adopt) | Hudson-Hawk Existing Superpower (Keep & Elevate) | Unified Hudson-Hawk Target Surface |
| :--- | :--- | :--- | :--- |
| **Attention Firewall & Sidebar Signals** | 5-tier firewall (`quiet_tick_turn`, upstream `notify_recipient` relay, blocking-only Dock badge, 2-tier tray dot, 6-shape 30 Hz spinner, quiet-thread folding, `nudge.rs` 3-strike blocker escalation) | Quiet feeds (`packages/project/src/quiet-feeds.ts`), wake pacing (`packages/project/src/wake-engine.ts`), native notify (`apps/desktop/src/native-notify.ts`) | `@hudson/host/AttentionFirewall` Effect service + 6-shape shared `Stream.tick(33ms)` indicator in `packages/ui/src/tokens.ts` & `packages/app/src/shell/rail.ts` (replacing hidden-thread blackout in `packages/app/src/workspace-views/directory.ts`) |
| **Decision Triage & Approvals** | Floating 4-row `DecisionDock`, `usePlacedNeeds` + `id@version` seen state, `↑/↓` + direct `A–Z` rapid triage, `Explain` without dismissal, `answerUploads` raster store, `midDraft()` + repeat/`Space` lockout, rule-specific `Always allow` exclusions | Anti-misclick `arrange()` + `Trigger` (`packages/ui-logic/src/inbox.ts`), consequence-first Scope Review, stale-fact refusal (`packages/project/src/decision-sources.ts`), interactive What-If calculators & DST-safe schedules (`packages/app/src/inbox/comparison.ts`, `packages/ui-logic/src/comparison.ts`), `"Settled in advance"` Owner Instructions (`packages/project/src/instructions.ts`, `packages/app/src/document/instructions.ts`) | Unified `Inbox` (`packages/app/src/inbox/list-view.ts`, `packages/app/src/inbox/detail-view.ts`, `packages/app/src/inbox/choices.ts`) + floating `DecisionDock` over Chief/Project composers, combining 60-second `A–Z` triage with live What-If calculators, DST schedules, and stale-fact cryptographic refusal |
| **Briefs, Plans & Daily** | Gmail-style `BriefList` / `BriefBar` (`[/]`, structural Warp Captain jump, script-stripped download), Rich HTML Briefs (`<= 2 MiB`, Markdown fallback, `<section data-hudson-questions>` 3-pass sync + Host Confirm Stripe), conflict-resilient `Daily` + `DailyGutter` | Cross-project `"What changed?"` Executive Brief & `Place` hierarchy (`packages/app/src/brief/view.ts`, `packages/app/src/brief/place-view.ts`), collaborative block-by-block `WorkingDocument` with `"Ask about…"`, `"Make one to try"`, 3-way conflict merge & version restore (`packages/app/src/document/view.ts`, `packages/project/src/documents.ts`) | Promote Brief to primary rail (`packages/app/src/shell/rail.ts`); add `BriefBar` stepping, Rich HTML Brief `<section data-hudson-questions>` 3-pass sync, and persistent `WorkingDocument` side-pane (eliminating hidden project-only icon in `packages/app/src/workspace-views/active-screen.ts`) |
| **Interactive Pages & Visual Review** | Zero-HTML-rewriting opaque-origin `hudson-artifact://` protocol + isolated Electron preload world + 64 KiB SQLite `/__hudson_state__` `localStorage` shim + 1:1 `GestureGate` + `BrowserPage` overlay-snapshot compositing + adaptive PDF bar + read-only `@pierre/diffs` `ThreadChanges` + `DocumentOutline` + `ZoomLightbox` + durable `$TMPDIR` image/HTTP-206 video capture + universal `Cmd+E` quoting | Multiplayer spatial-pin `ReviewView` with Desktop/Tablet/Phone viewports & synchronized `"Move together"` diffing (`packages/app/src/review/view.ts`, `packages/project/src/shared-reviews.ts`), `Studio` visual critique pinboard (`packages/app/src/studio/view.ts`, `packages/project/src/sittings.ts`), Desktop live-voice `Whiteboard` (`packages/app/src/whiteboard/view.ts`, `apps/desktop/src/whiteboard/call.ts`) | Upgrade `apps/web/src/room-previews.ts` & `apps/desktop/src/ipc-router.ts` to zero-rewriting `hudson-artifact://` + `GestureGate`; unify `Studio` + `Whiteboard` into one project-synced creative canvas; keep `ReviewView` spatial pinning alongside `ZoomLightbox`, adaptive PDF bar, `@pierre/diffs` drawer, HTTP `206` video, and universal `Cmd+E` quoting |
| **Ambient Telemetry** | Lazily loaded 0-cost-when-off `Sortie` Fleet Globe, 3-min dual-polarity streamgraph, behind-chat hex console w/ 3-tier frame governor, Watch Mode, 90ms `-9 dBFS` Web Audio | Zero-daemon `apps/workbench` scene harness & strict a11y/reduced-motion discipline | Opt-in lazy ambient telemetry module driven exclusively by existing Effect UI signals (`Full` / `Calm`), exercised in `apps/workbench` multi-team fleet scenes |

### 7.2 Concrete Effect v4 Services, Schemas & SSP Contracts

All new Hudson-Hawk backend and host capabilities follow `AGENTS.md` Hard Rules (pure `@hudson/<package>/<ServiceName>` `Context.Service` tags, Effect `Schema` contracts, contracted SSP methods in `packages/protocol/src/ssp.ts`, strict inward DAG, lazy high-value SDKs):

1. **`@hudson/host/AttentionFirewall` (Host / Project Layer):**
   - Extends `packages/project/src/quiet-feeds.ts` and `packages/project/src/wake-engine.ts` with explicit `notifyRecipient` parent-relay routing (worker alerts relay to coordinating Manager/Mission/Chief session unless replying to direct owner input), quiet-tick exponential backoff, and deterministic stall nudging (`MERGE_HEAD`, open PR checks, active plan tasks -> 3 nudges -> typed blocker event).
   - Drives `apps/desktop/src/native-notify.ts` through a typed `NotificationDecision` (`fyi | normal | urgent`, `focusedSessionSuppressed`) and drives the OS Dock badge strictly from blocking `question`/`approval` counts (never total unread).
   - Enforces the merged Decision `Schema` in `packages/protocol/src/decision-card.ts` and `packages/protocol/src/decision-view.ts`: requires `blockedOn`, `context`, `priority` (`p0`–`p3`), `options`, `recommendation` (validated against `options`), `about`, and `version`—while retaining Hudson's `sources` (stale-fact verification), `comparison` (What-If calculator / DST-safe schedule), and `scopeReview` fields. Zero silent auto-expiry; idempotent re-declaration preserves `dismissed` and `completed`.
2. **`@hudson/desktop/ArtifactProtocol` & `@hudson/store/PageStorage` (Desktop + Web Preview Isolation):**
   - Replaces HTML string rewriting (`withBridge`) and `allow-forms` in `apps/web/src/room-previews.ts` with a zero-rewriting per-session opaque-origin scheme (`hudson-artifact://<session-uuid>/...` on Electron via `apps/desktop/src/ipc-router.ts`; per-session localhost subdomain on web), serving untouched bytes one-shot with exact `sha256` provenance and strict response CSP (`default-src 'none'`, `form-action 'none'`, `base-uri 'none'`, exact-path `connect-src /__hudson_state__`).
   - Moves trusted gesture clock (`interact`), link interception, `256 KiB` `Cmd+E` selection quoting, trackpad swipe, and CSS Custom Highlight `Cmd+F` find into an isolated Electron preload script world invisible to page JS.
   - Backs `/__hudson_state__` with `@hudson/store/PageStorage` (SQLite WAL `page_storage` table, `SHA-256(JSON([host, sessionId, canonicalPath]))` scope key gated on `O_NOFOLLOW` canonicalization, `64 KiB` UTF-8 cap, `PagePreviews -> PageStorage` lock order).
   - Ports `GestureGate` (`1500ms`, 1:1 focused gesture), `PageRateLimiter` (`5/min`), fail-closed `500`-LRU `Always`/`Never` grants, mandatory host confirmation stripe, and `128 KiB` crash-safe nonce ack ledger into `packages/ui-logic/src/` alongside `packages/ui-logic/src/inbox.ts`.
3. **Contracted SSP Methods (`packages/protocol/src/ssp.ts`):**
   - `page.reply` (typed page-to-thread submission carrying live-bytes `sha256`, `From <file>` provenance, untrusted model framing, no `@session` mention expansion, excluded from memory capture).
   - `brief.setState` / `brief.setStates` (multi-host optimistic read/archive mutations with bounded fallback) and `brief.syncDecisions` (bidirectional `<section data-hudson-questions>` reconciliation).
   - `thread.diff` (read-only merge-base diff with sandboxed git flags, `300`-file / `2 MiB` / `30s` budgets, rendered via lazy `@pierre/diffs` in `packages/elements/src/viewers.ts` with `1500`-line auto-fold and `Cmd+E` quoting).
   - `media.openStream` (HTTP `206 Partial Content` byte-range streaming for `@hudson/agent/MediaCapture` harvested shell videos and durably snapshotted `$TMPDIR` Markdown images).
4. **Effect UI Surface Upgrades (`packages/app/src/` & `packages/elements/src/`):**
   - **Triage & Dock:** Extend `packages/ui-logic/src/inbox.ts` (`arrange()` / `Trigger`) with `id@version` seen tracking, multi-host PR deduplication, sticky-index `↑/↓` + direct `A–Z` option execution in `packages/app/src/inbox/list-view.ts` and `packages/app/src/inbox/choices.ts`, `Explain` without dismissal, `midDraft()` + repeat/`Space` approval lockouts, and a floating 4-row `DecisionDock` over `packages/elements/src/composer.ts` that opens Hudson's What-If comparison (`packages/app/src/inbox/comparison.ts`) inline when present.
   - **Briefs, Plan & Creative Unification:** Promote `packages/app/src/brief/view.ts` to the top-level rail in `packages/app/src/shell/rail.ts` with Gmail-style `BriefBar` (`[/]`, structural coordinator jump, Rich HTML Briefs, script-stripped offline download); elevate `packages/app/src/document/view.ts` from a hidden project-room header icon to a persistent collaborative Plan side-pane; unify `packages/app/src/studio/view.ts` and `packages/app/src/whiteboard/view.ts` (keeping live voice from `apps/desktop/src/whiteboard/call.ts`) into one project-synced visual workspace; keep `packages/app/src/review/view.ts` spatial pins and multiplayer cursors intact.
   - **Viewers & Native Compositing:** Upgrade `packages/elements/src/viewers.ts`, `packages/elements/src/markdown-media.ts`, `packages/elements/src/markdown-mermaid.ts`, and `packages/elements/src/attachment-thumbnail.ts` with rAF `ZoomLightbox`, `data-image-gallery` series browsing, `ResizeObserver` adaptive PDF bar, HTTP `206` `VideoPreview`/`VideoLightbox`, `DocumentOutline` hover-pin rail, universal `Cmd+E` quoting, and Electron `WebContentsView` overlay-snapshot compositing for embedded live browser tabs.

### 7.3 Failure Modes & User-Facing Verification Matrix

In strict adherence to Hudson-Hawk's verification rules (zero unit tests against internals; user-facing E2E journeys, property tests, protocol fuzzing, and `apps/workbench` plays):

| Invariant / Failure Mode | Guard Mechanism | Required Verification Surface |
| :--- | :--- | :--- |
| **Worker spam bypassing coordinator** | `notifyRecipient` parent relay in `@hudson/host/AttentionFirewall` | Multi-team E2E journey: 6 active workers emit `notify_user`; assert OS Dock badge stays `0`, Needs-You stays empty, and Captain receives relayed peer events. |
| **Row-jump or held-`Enter` approval misclick** | `arrange()` / `placeRows`, `midDraft()`, `event.repeat` & `Space` lockout | Playwright keyboard triage play: type draft in composer while approval arrives -> assert focus never leaves composer; hold `Enter` across 3 queued approvals -> assert only 1 resolves. |
| **Stale-fact decision or Brief double-submit** | Stale-fact source check + `StaleLinkedDecisionError` + `128 KiB` nonce ack ledger | Fault-injection E2E journey: mutate underlying source or crash-restart host mid-brief submission -> assert stale click refused with diff and no duplicate outbox message lands after recovery. |
| **Untrusted HTML iframe script escape / forged click** | Opaque `hudson-artifact://` origin, isolated preload world, `GestureGate` (1.5s, 1:1), Host Confirmation Stripe, 4-pass `DOMPurify` re-parse on download | Adversarial protocol & browser play: page fires load-time `postMessage`, double-posts on 1 click, attempts `fetch()` outside `/__hudson_state__`, or embeds `<script>` in download -> assert all blocked and zero native decisions mutate without host confirmation. |
| **Native WebView clipping React overlays** | `covered(box)` `MutationObserver` + `browser_snapshot` bitmap underlay | Desktop visual regression play: open Command Palette (`Cmd+K`) and context menu over live embedded `WebContentsView` -> assert menu remains visible and interactive over snapshot frame. |
| **Ambient console frame drop or audio fatigue** | 3-tier `9ms` frame-budget governor, `document.hidden` halt, `-9 dBFS` limiter, `20s` per-kind background throttle | `apps/workbench` 100-thread burst scene + performance play: verify zero bundle load when palette inactive, graceful degradation under synthetic slow frames, and zero audio cues on background thread completion. |
