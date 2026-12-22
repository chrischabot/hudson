# Hudson-Hawk Blueprint: The Quiet Executive Agent Stack (Hardened v2)

> **Status:** Architecture & UX decisions **ratified** and **hardened against independent dual reviews** by **two independent frontier reasoning models** against `main` (`cad5db1e`). Every valid architectural, security, durability, caching, and phase-ordering finding has been resolved below.
> **Goal:** Eliminate the cognitive tax of managing 5–7 parallel agents (47,000 commits/year of human orchestration overhead) by shifting Hudson-Hawk's primary interface from *"subagent dispatcher / coding thread"* to a **true CEO ↔ Chief of Staff / Product Manager experience** — spanning everything from launching full software products (**Ferrite**, **Hudson-Hawk**) and maintaining server clusters to autonomous personal operations (**shoe returns across email + return portal + DHL**, **twice-daily clothing discounts**, **Gresham College London lectures**, **travel**, **day trips**, **birthday parties**, and **job search**).

---

## 1. Root-Cause Diagnosis: Why Iterations 1 & 2 Slid Back Into Noise

Inspecting Hudson-Hawk's current codebase alongside independent architectural reviews pinpoints **five structural causes**:

1. **The "Two-Hat Collision" Inside the Project Manager Thread:**
   - Today, one `project-manager` thread acts as **both** (a) Chris's strategic conversation partner in `/p/$projectId/` **and** (b) the operational wake sink receiving every wake batch, staff `report_file`, duty retry, `project_apply` / `work_assign` JSON call, and `NO_REPLY` wake turn.
   - When 80% of a thread's context is operational dispatch mechanics, **the LLM inevitably speaks like a dispatcher**, not a Product Manager briefing a CEO — and staggered completions interleave with active human conversation.
2. **Prompts Without Hard Tool & Altitude Boundaries:**
   - Telling an LLM *"speak at an executive level"* fails whenever its transcript contains raw diffs, file paths, tool traces, and code-edit tools. Models mirror the altitude of their inputs and tools.
3. **No Dedicated Backstage Orchestrator + Per-Mission Isolation:**
   - Between a **Product Manager** (strategic conversation) and **Specialist Staff Agents** (long-lived Engineering, Design, SRE, Marketing, Social, Scout harnesses), there is no independently granted **Persistent Ops Orchestrator** backed by **isolated per-mission threads & durable SQLite barriers** that can absorb multi-agent fan-out, reviews, retries, and synthesis without deadlocking concurrent work.
4. **Artificially Splitting "Lite" vs. "Full" Projects:**
   - Even personal tasks (organizing a shoe return across email → return portal → label email → DHL pickup) require rich multi-tool orchestration. Every project — from Ferrite to London Lectures — gets the **exact same full-capability Persistent Ops Orchestrator**, dynamically sizing its own execution footprint.
5. **Unconnected Runtime & Durability Seams in the Current Checkout:**
   - Code verification caught critical baseline gaps that must be closed in **Phase 0** before orchestration builds on top: `hudson runner --thread` currently invokes only the maintenance check op (`apps/cli/src/runner-maint.ts:1480-1488`), hard compaction is in-memory only with a per-request timestamp (`packages/runner/src/scheduler.ts:1781-1825`), `engine.ts:1752-1762` selects sleeping turns without checking `wake_at_ms <= now`, and `memory.ts:698` defaults omitted `authority` to `"owner"`.

---

## 2. The Solution Architecture: The 5-Layer Quiet Executive Stack

The core architectural shift is **splitting Frontstage (Executive Conversation) from Backstage (Independently Granted Persistent Ops Seat + Per-Mission Durable Threads + Autonomous Workforce)**.

> [!IMPORTANT]
> **Critical Concurrency Fix (from the reasoning model #5 & Opus C3):**
> The Persistent Ops Orchestrator is a **standing seat that ENDS its turn after dispatching** — it NEVER sleeps in an open turn waiting on children! Instead, each multi-step or multi-agent mission runs in its own **durable Mission Thread** with SQLite **Barrier Tables**. That way, Ops remains immediately responsive for Mission B, owner steers/cancels, child questions, and fast-path ops — eliminating sleeping-turn deadlocks completely.

```mermaid
flowchart TD
    CEO["Owner (You) — Desktop / Phone / Channels<br/>Calm executive dialogue + inline decisions"]

    subgraph Frontstage ["Frontstage: Executive Conversation Layer (the primary reasoning model · 12h Cache · Zero Worker Noise)"]
        Chief["Chief of Staff (Account Thread)<br/>Portfolio strategy, cross-project briefings,<br/>personal requests, inline decision resolution"]
        PM_F["Product Manager: Ferrite<br/>Charter, goals, metrics, launch strategy,<br/>CEO briefings & priority calls"]
        PM_L["Product Manager: Lectures / Wardrobe / Life<br/>Preferences, taste profile, goals,<br/>curated finds & confirmations"]
    end

    subgraph OpsLayer ["Backstage Ops Seat: Independently Granted Persistent Principal (the primary reasoning model · 12h Cache)"]
        Ops_C["Chief Persistent Ops Principal<br/>Ends turn after dispatch; Fast-Path Direct (hard-capped)<br/>OR spawns durable Mission Threads"]
        Ops_F["Ferrite Persistent Ops Principal<br/>Ends turn after dispatch; owns standing project ops,<br/>concurrent missions, steers & cancels"]
        Ops_L["Personal Project Persistent Ops Principal<br/>Same full-capability principal; dynamically chooses<br/>Fast-Path Direct, Scouts, or Mission Threads"]
    end

    subgraph Missions ["Per-Mission Durable Firewall Threads (SQLite Barrier Tables · Home-Routed Receipts)"]
        M1["Mission Thread #1 (e.g. Pre-Launch Sweep)<br/>Owns barriers & barrier_members; wakes on child settle,<br/>child question, steer, cancel, or deadline"]
        M2["Mission Thread #2 (concurrent, non-blocking)<br/>Independent generation & cancel cascade"]
    end

    subgraph Workforce ["Backstage Workforce: Long-Lived Autonomous Specialist Agents (Full Harnesses)"]
        SRE["SRE / Cluster Agent<br/>Schedules + alerts: health, latency,<br/>signups, backups"]
        Eng["Engineering & Design Agents<br/>Repo workspaces, PRs/issues,<br/>launch blockers, reviews"]
        Mkt["Marketing & Social Agents<br/>GTM research, tweet drafts,<br/>trend & sentiment webhooks"]
        Scout["Domain Scouts & Concierges<br/>Twice-daily store scans, Gresham feed,<br/>travel/venue/event automation"]
    end

    subgraph Burst ["Ephemeral Leaf Burst Workers & Quarantined Readers (deep / standard / browser / utility)"]
        Leaf["Contract-bound parallel builders,<br/>independent reviewers & deep researchers"]
        QRead["Tool-less Quarantined Readers<br/>Parse untrusted email/HTML & scoped history<br/>into bounded, cited, audience-tagged summaries"]
    end

    CEO <-->|"Portfolio briefing & routing"| Chief
    CEO <-->|"Direct project CEO ↔ PM room"| PM_F
    CEO <-->|"Direct project CEO ↔ PM room"| PM_L

    Chief <-->|"Executive rollup & owner_submission_ref + brief"| PM_F
    Chief <-->|"Executive rollup & owner_submission_ref + brief"| PM_L
    Chief -->|"Authorized mission_dispatch → 1 settlement briefing"| Ops_C

    PM_F -->|"Authorized mission_dispatch → 1 settlement briefing"| Ops_F
    PM_L -->|"Authorized mission_dispatch → 1 settlement briefing"| Ops_L

    Ops_F -->|"Spawns / steers / cancels"| M1
    Ops_F -->|"Spawns / steers / cancels"| M2
    Ops_C -.->|"Fast-Path Direct OR Mission Thread"| QRead
    Ops_L <-->|"Coordinate / schedule"| Scout

    M1 <-->|"Home-routed child receipts"| SRE
    M1 <-->|"Home-routed child receipts"| Eng
    M1 <-->|"Home-routed child receipts"| Mkt
    M1 -->|"Disjoint contract fan-out"| Leaf
    M2 -->|"Disjoint contract fan-out"| Leaf
    Eng -.->|"Bounded parallel burst"| Leaf
    Mkt -.->|"Wide research burst"| Leaf
```

### What Each Layer Owns (Capability, Principal Identity & Context Hygiene)

| Layer | Persona / Principal | Model & Cache | AD-10 Budget (Target / Soft / Hard / Tail) | What It **DOES** | What It **NEVER** Does |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Portfolio Executive** | **Chief of Staff** (`chief-of-staff`, account seat) | `the primary reasoning model` · **12h cache** | `15k / 45k / 80k / 6k` | Top of pyramid across all projects. Portfolio rollups, cross-project trade-offs, routing via `owner_submission_ref + chief_brief`, personal ops dispatch, inline decision resolution, autonomous account-memory curation. | **No code-edit/shell/browser-automation tools.** Never ingests raw backstage logs; never deflects Chris to an external inbox (`"go check Needs You #349"`). |
| **2. Project Executive** | **Product Manager** (`project-manager`, project seat) | `the primary reasoning model` · **12h cache** | `20k / 60k / 100k / 8k` | Strategy, goals, metrics, launch readiness, CEO conversation, PRDs & checklists, priority calls, hiring/shaping specialists, autonomous project-memory curation, CEO-level briefings. | **No code-edit/shell/browser-automation tools.** Never receives raw staggered worker wakes; never narrates line-20 diffs unless Chris drills down via bounded summary or Drawer. |
| **3. Persistent Ops Principal** | **Persistent Ops Orchestrator** *(Separately granted Account/Project Principal — NOT a helper child of PM!)* | `the primary reasoning model` · **12h cache** | `20k / 60k / 100k / 8k` | **Ends its turn after dispatch** (never blocks concurrent work). Runs **Fast-Path Direct** ops within hard caps (`<=120s`, `<=8` tool calls, `<=8 KiB` output; checkpoints & hands off on breach) OR spawns/steers/cancels durable **Mission Threads**. Owns its own durable JWT grant, revocation generation, workspace, and budget. | Never sleeps in an open turn waiting on children; never reads raw untrusted external HTML/email in the same context holding write tools; never talks directly to the CEO. |
| **4. Per-Mission Firewall** | **Mission Thread** *(Ephemeral per mission, durable in SQLite)* | `the primary reasoning model` · **12h cache** | `15k / 45k / 80k / 6k` | Owns durable SQLite `barriers` & `barrier_members`; writes contracts for parallel code bursts; dispatches Specialists & burst workers; wakes on child settlement, child question, owner steer, cancel, or deadline; emits **1 settlement briefing per mission generation** (+ separately keyed escalations). | Never blocks sibling missions; never lets superseded-generation late results wake the PM. |
| **5. Autonomous Workforce** | **Specialist Staff Agents** *(Full Harnesses)* | Per-role default (`deep` / `standard` / `browser` / `utility`) | `35k / 115k / 180k / 15k` | Long-lived domain owners (Engineering, Design, SRE/Ops, Marketing, Social Monitor, Deal/Lecture Scouts) with durable SQLite threads, workspaces/connectors, cron schedules, and event/webhook subscriptions. | Strictly read-only on durable Strategic Memory; never spams Frontstage on routine green/empty checks. |
| **6. Burst Workers & Quarantined Readers** | **Leaf Helpers** (`max_depth = 0`) & **Tool-less Quarantined Readers** | Mission-chosen `family` (`deep` / `standard` / `browser` / `utility`) | `10k / 30k / 60k / 4k` | Disjoint `write_paths` builders, fresh `per_item` non-author reviewers, wide-research sweeps; **Quarantined Readers** (zero write tools) safely parse untrusted email/web pages and execute audience-scoped `history_search` summaries. | Cannot spawn further agents; cannot directly wake Frontstage; Quarantined Readers cannot execute any side effects. |

---

## 3. One Unified, Full-Capability Model Across Every Use Case

There is **no artificial "lite vs. full" project split**. Every project gets the exact same Frontstage **Product Manager** + Backstage **Persistent Ops Principal** — and Ops dynamically scales its execution footprint:

- **Quick Cross-Tool Magic (Fast Path → Seamless Handoff if Exceeded):** *"The shoes I got didn't fit — organize a return."* Chief dispatches to its Persistent Ops Principal → uses a **tool-less Quarantined Reader** to extract the order number from email (preventing email prompt injection from reaching write tools!), checks whether any return fee or new third-party disclosure applies, opens the return portal, triggers the label email, extracts the DHL number, and books pickup (or seamlessly checkpoints completed receipts into a Mission Thread if the chain exceeds Fast-Path caps) → emits **1 crisp confirmation** up to Chief.
- **Recurring Personal Concierge (1–2 Scheduled Specialists):** *"Check my favorite clothing stores twice a day for discounts, and watch Gresham College lectures in London and sign me up for interesting ones."* Ops provisions scheduled `utility`/`standard` Scouts with taste criteria and connectors; empty scans stay dead silent; matching free lectures auto-RSVP (within pre-authorized personal-data scope) and roll into Chief's morning brief; real jacket deals trigger an inline 1-tap approval card bound to exact item + price + merchant.
- **Full Product & Company Engine (Multi-Agent Roster + Concurrent Mission Threads):** *"Ferrite launch management — bugs, cluster health, signups, backups, GTM, tweet drafts, sentiment monitors."* Ops coordinates persistent Engineering, Design, SRE, Marketing, and Social agents plus concurrent contract-first Mission Threads (`deep`/`standard`/`browser`/`utility`), absorbing 100% of execution churn behind one calm executive briefing.

---

## 4. How the Two Core Loops Run End-to-End

### 4.1 Loop A — Executive Ask → Mission Thread Barrier → Single Settlement Briefing

Tracing Chris's **Ferrite Pre-Launch** scenario:

> **You (in Ferrite Room):** *"We're approaching launch date. Check if the cluster is healthy, whether people are using it, if backups are working, and audit our launch checklist — what's left before launch day and what can we tackle right now?"*

```mermaid
sequenceDiagram
    actor You as "You (CEO)"
    participant PM as "Ferrite Product Manager<br/>(the reasoning model · 12h cache)"
    participant Ops as "Ferrite Ops Principal<br/>(the reasoning model · ends turn immediately)"
    participant M1 as "Mission Thread #1<br/>(SQLite barriers + barrier_members)"
    participant Home as "Project Home<br/>(Durable Receipt Router)"
    participant Team as "SRE · Engineering · Marketing<br/>(Parallel Specialists & Reviewers)"

    You->>PM: "Pre-launch check: cluster, signups, backups, checklist, tackle blockers"
    PM->>Home: "mission_dispatch(owner_submission_ref + pm_brief)"
    PM-->>You: "Brief 1-line ack: Running full pre-launch sweep; I'll brief you once verified."
    Note over You,PM: You switch to Hudson-Hawk or London Lectures.<br/>Zero build/check chatter enters the Ferrite room.

    Home->>Ops: "Deliver authorized mission + generation=1"
    Ops->>M1: "Atomic spawn: Mission Thread + barrier(mode='all', deadline)"
    Ops->>Ops: "Ends turn immediately (free for Mission #2, steers, or child Qs)"

    par "M1 dispatches parallel children & enters durable SQLite sleep"
        M1->>Team: "SRE (cluster/signups/backups) · Eng (blockers+review) · Mkt (GTM/tweets)"
    end

    Note over M1: Durable SQLite sleep (wake_at_ms <= now checked properly;<br/>survives SIGKILL & host teleport; 12h the reasoning model cache stays warm)
    Team-->>Home: "Child terminal receipts (routed to durable Home address)"
    Home-->>M1: "Atomic commit: barrier_members receipt + conditional parent requeue"

    M1->>M1: "Cross-checks independent review & verified evidence,<br/>synthesizes MissionBriefingPacket (no raw diffs)"
    M1->>Home: "Settle mission(generation=1) → 1 settlement briefing"
    Home->>PM: "Mission Settled (THE ONLY SETTLEMENT WAKE)"

    PM->>PM: "Frames against launch date, goals & trade-offs"
    PM-->>You: "1 CEO-Grade Launch Readiness Briefing + 2 inline approval cards"
```

#### Target Briefing Voice *(Note: requested executive briefings are explicitly exempt from the unsolicited 120-word periodic status-update cap in `work.ts:13`!)*

> **Ferrite — Pre-Launch Readiness (3 days to launch)**
>
> **Bottom line:** Core product and signups are healthy, marketing is ready to queue, and Engineering already cleared 2 of the 4 remaining launch blockers (independently reviewed). **One operational risk needs a call today** (nightly backup verification hasn't run cleanly since Tuesday), and **one auth edge case is stalling** after 3.5 hours of work.
>
> - **Cluster & Adoption:** 99.98% uptime, p95 latency 118ms (target <200ms). **42 new signups** in the last 48h (+31% WoW), 14 active projects deployed.
> - **Launch Checklist (16 / 19 done):** Docs, billing, and landing page verified. Marketing has 4 launch-day tweet threads and a HN post drafted for your tone check.
> - **Friction & Blockers:**
>   1. *Backups (High Risk):* Snapshots are writing, but the automated restore check failed silently 3 days ago on an IAM mismatch. SRE has a scoped fix ready.
>   2. *SSO Callback Bug (Stalled):* Engineering spent 3.5h chasing a Safari redirect loop without a clean fix. Continuing risks pulling capacity from final load-testing.
>
> **Decisions for you:** *(inline interactive cards bound to exact decision ID + revision + effect scope)*
> 1. **Backup restore fix:** Approve SRE applying the scoped IAM patch and running a live restore test? *(Recommended: Yes)*
> 2. **Safari SSO edge case:** Ship with a fallback email-link login for launch day and fix post-launch, or slip load testing by 1 day? *(Recommended: Ship fallback)*
>
> *[Subtle footer chip: `View live breakdown (4 agents · 18m · 2 fixes verified)` → opens Backstage Drawer]*

If Chris replies *"Wait — why did the backup restore fail silently for 3 days? That smells wrong"*, the PM calls an **ephemeral scoped reader** (which queries SRE's logs via `history_search` and returns a **bounded, cited 150-word executive summary**, keeping raw terminal dumps OUT of the PM's 12h context while letting Chris open the full raw log in the Backstage Drawer with one click).

---

### 4.2 Loop B — Autonomous Background Operations (Schedules, Webhooks & MCP Events)

Every background specialist activation passes through a **3-Tier Signal Filter**:

| Signal Tier | Trigger Examples | Backstage Action | Upward Effect on PM / Chief / You |
| :--- | :--- | :--- | :--- |
| **Tier 1 · Autonomous & Silent** | Twice-daily clothing scan finds nothing; hourly cluster check is green; routine GitHub issue triaged & labelled; Gresham lecture scan finds a matching free talk within pre-authorized scope and registers you. | Specialist executes, records structured **Ledger Fact / Receipt** (including external-act audit if it acted), sleeps. | **Zero wake-up.** Completed autonomous wins roll into the next scheduled briefing. |
| **Tier 2 · Cadence Digest** | Weekly marketing sentiment report; daily signup & latency trends; 3 tweet suggestions drafted; non-urgent launch items completed. | Stored in Project Ledger as `digest_ready` evidence. | **Bundled into 1 scheduled PM / Chief briefing.** No mid-day interrupts. |
| **Tier 3 · Immediate Escalation** | **1. Stall / Dead-End** (*half a day with no progress*);<br>**2. Broken Assumption** (*shipped feature fails live verification*);<br>**3. High-Impact Incident / Opportunity** (*severity-5 cluster outage*, *favorite jacket 40% off in your size*, *viral tweet mentioning Ferrite*);<br>**4. Owner-Only Gate** (*spend*, *outbound email/invite*, *unrequested destructive op*). | Escalated through Mission/Ops → Home as a typed, separately deduplicated `EscalationEvent` with options + recommendation + scoped effect payload. | **Immediate wake** (severity-5 / security / data-loss / expiring-approval emergencies bypass the Quiet Guard as a separate card without disturbing any open question). |

---

## 5. Hardened Structural Enforcers (Security, Durability, Altitude & Policy)

All five enforcers are implemented in code at the exact owning packages respecting Hudson-Hawk's strict inward DAG (`scripts/check.ts:19`):

### Enforcer 1: Altitude-Aware Tool Segregation & Independent Ops Principal
- **ADR Amendment First (Phase 0):** Formally amend **AD-34** (core 13 tools in every kind) and **Doc 04:69** (Chief full core tools) so tool visibility is enforced **per kind at the `ToolRegistry` level** — covering declarations, `tool_search`, `call_tool`, Code Mode, MCP, and spawned helpers (not merely hiding declarations).
- **Frontstage (`Chief of Staff` & `Product Manager`):**
  - Mounted: Read-only inspection (`project_snapshot`, `account_snapshot`, `memory_read`, scoped `history_search` / `history_read` via ephemeral summarizer, `inspect_backstage`), strategic records (`prd_update`, `checklist_update`, `goal_update`, `memory_write`, `decision_propose`), delegation (`mission_dispatch`, `staff_hire`, `staff_charter_update`, `schedule_set`), and presentation (`ui_render`, `html_render`, `suggest_replies`).
  - Strictly unmounted: `apply_patch`, `exec_command`, `write_stdin`, browser automation, and leaf builder spawning.
- **Backstage (`Persistent Ops Principal` — Independently Granted!):**
  - Provisioned by the Account/Project Home as its **own principal** with independent JWT grant, revocation generation, workspace, and budget (never spawned as a helper child of PM, preserving `tools.ts:4581`'s helper-parent tool intersection!).
  - **Fast-Path Hard Caps:** Direct execution on Ops is capped at **`<=120s` wall-clock, `<=8` tool calls, `<=8 KiB` returned output**. On any breach, Ops checkpoints completed effect receipts and hands off to a durable Mission Thread so no side effect repeats.
  - **Quarantined Untrusted Input Rule:** Ops NEVER ingests raw untrusted external emails, scraped HTML, or third-party webhooks directly into the context holding write tools. Untrusted sources are parsed first by a **tool-less Quarantined Reader** returning typed, provenance-tagged data.

### Enforcer 2: Cryptographic Owner-Intent Receipts & Audience-Safe Handoffs
- **Downward (`Chief → PM → Ops → Mission → Specialist`):**
  - Never rely on plain model-written `owner_quote` text as proof of consent! Every owner-originated dispatch carries an immutable **`owner_submission_ref` (`threadId`, `entryId`, `submissionDigest`)** resolved authoritatively by the Home, plus an optional audience-safe `executive_brief`.
  - **Plan 061 Audience Intersection:** Before attaching any verbatim quote or summary to a downward handoff, intersect the source audience with the recipient's authorized audience (`plans.ts:550`). If `owner_private` material cannot cross into a project/specialist scope, omit it or require explicit owner publication!
- **Upward (`Specialist → Mission → Ops → PM → Chief`):**
  - Schema-validated **`MissionBriefingPacket`** carrying `outcome_summary`, `metrics_delta`, `goal_progress`, `risks_and_stalls`, `decisions_needed`, `strategic_fact_candidates` (with source spans), `audience`, and opaque `artifact_refs` (never raw diffs inline).
- **Verified Independent Review Integrity (Fixing `home.ts:843-975`):**
  - Derive `reviewerSeatId` strictly from `request.grant.seatId` (never caller-supplied `args.reviewerSeatId`);
  - Require explicit verification proof bound to producer assignment & artifact digest (remove the `verified = 1` default in `home.ts:918`);
  - Evaluate `work_close` strictly against the **latest** review on the current revision (so an older `approved` cannot survive a newer `changes_requested`!).

### Enforcer 3: Durable Per-Mission SQLite Barriers & Cross-Host Home Routing
- **Explicit Barrier Schema (in `@hudson/store` + `@hudson/project`):**
  - `barriers(id, mission_id, parent_task_id, mode ['all'|'any'], deadline_ms, state, revision)`
  - `barrier_members(barrier_id, child_thread_id, child_run_id, expected_epoch, terminal_state ['succeeded'|'failed'|'cancelled'|'timed_out'], receipt_digest)`
- **Atomic Mechanics (fixing `engine.ts:481, 1752` & `bridges.ts:1026`):**
  - **Atomic Spawn:** Commit child thread, placement, parent edge, barrier membership, and initial prompt under one idempotency key (zero promptless-thread crash gap; no in-memory launch `Map`).
  - **Due-Time Selector:** Fix `engine.ts:1752` to select `status = 'sleeping' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ?` (with a durable host-side wake timer!), and reconcile barrier tables on boot alongside `wait_tool:`.
  - **Atomic Settlement & Multi-Condition Wake:** Write each child terminal receipt + conditional parent requeue in one SQLite transaction. Wake a Mission Thread on **any** of: barrier satisfied (`all`/`any`), child question to parent, owner steer, cancel (`mission_generation` bump), or deadline breach.
  - **Cross-Host Teleport Routing:** Children always address terminal receipts to the **Project/Account Home** (stable address), which resolves the parent's latest `placement_epoch`, forwards via the durable outbox, and deduplicates at the receiving writer. Late/duplicate results from superseded generations are logged and ignored.
  - **Sweep Alignment (Amending Doc 04:111):** Route mission-member coordinator-sweep incidents (45m silence, 10m missing proof, terminal failure) to **Ops / Mission**, never directly to PM.

### Enforcer 4: Class-Aware Wake Precedence & Bounded Active-Chat Quiet Guard
- **Fix `wake.ts:176-181` & `wake-engine.ts:576-592`:**
  - `decideWake` gives **verified emergencies** (severity 5, security alerts, data-loss risks, expiring approvals) strict precedence even when an older routine batch is unanswered.
  - `claimWakeBatch` claims **only the exact group IDs** returned by `decideWake` (never sweeping unrelated routine groups into an immediate alert!).
  - **Decouple `maxIntervalMs` from 12h cache TTL** (`wake.ts:122`): cap idle wake backoff by product latency (`30m–60m`), NOT `11h 57m`!
- **Bounded Active-Chat Quiet Guard (inside `decideWake` via `WakeSnapshot` conversation lease):**
  - Typing presence lease expires automatically after **`60–90s`** (a disconnected phone cannot hold wakes indefinitely).
  - Unanswered-question routine hold caps at **`15 min`** (an overnight abandoned question cannot park finished missions forever).
  - Severity-5 / security / data-loss / expiring-approval emergencies **always bypass** the Quiet Guard and render as an independent alert card that preserves the open question intact.

### Enforcer 5: Deterministic Policy Floors in `@hudson/policy` & Constrained Inline Decisions
- **Enforced in `@hudson/policy` (NOT `wake-engine.ts`!):** Deterministic category floors run **ahead** of the probabilistic `guard.ts:683` judge (which may only tighten, never loosen):

| Gated Category | Examples | Policy Floor |
| :--- | :--- | :--- |
| **Spending money** | Purchases, paid tickets, ads, bookings, refunds above cap | **Mandatory owner-bound approval** (`merchant`, `amount_cap`, `currency`, `expiry`, `effect_key` revalidated at dispatch; price jump invalidates approval!) |
| **Outbound comms to humans** | Sending email, calendar invites to others, first contact DMs, public posts | **Mandatory owner-bound approval** unless explicitly pre-authorized for that exact channel/role |
| **Unrequested destructive / irreversible ops** | Taking down a server, dropping DBs, deleting data, force-pushing protected branches, cancelling customer plans | **Mandatory owner-bound approval** |
| **Third-party PII / secret disclosure** | Submitting personal address/phone/payment info to a new third-party portal; `git commit` containing credentials/secrets | **Secret scan mandatory on git commits;** new third-party personal-data submission gated unless pre-authorized or bound to an authenticated owner submission |
| **Explicitly requested non-destructive / reversible ops** | *"Update the server cluster"*, *"Commit all git changes"* (after secret scan), free Gresham lecture RSVP (within pre-authorized personal-data scope), read-only audits, store scans, drafts, tests | **Auto-execute cleanly — ZERO nagging** — bound to the authenticated `owner_submission_ref` or standing grant |

- **Binding Approvals vs. Decisions (fixing the reasoning model #2, #15 & Opus H9):**
  - A Chief-answered decision or `reversible_default` **NEVER** grants permission for any gated category above (forbid `reversible_default` on gated categories in `decisions.ts:300-334`!).
  - Inline natural-language answers (*"Option B and cap marketing spend at $500"*) bind to `(owner_submission_id, decision_id, displayed_revision)`, parse typed **constraints** (e.g., `spendCapMinor: 50000`) directly into enforced `@hudson/policy` limits (never left as unenforced prose notes!), and **require disambiguation** if `>1` open decision matches (e.g., ambiguous `"Yes"`).

---

## 6. Altitude-Matched Strategic Memory ("Write Up Top, Search Everything Below")

### 6.1 Grant-Derived Write Authority & Autonomous Editorial Bubble-Up

```mermaid
flowchart LR
    subgraph Backstage ["Backstage Workforce (Read-Only on Durable Memory)"]
        Staff["Specialist Agent<br/>(Support / Accountant / Social)"]
        Ops["Mission / Ops Principal<br/>(Filters operational exhaust)"]
    end

    subgraph HomeGate ["Project / Account Home Catalogue (JWT Grant-Verified)"]
        PM["Product Manager / Chief<br/>3-Question Editorial Gate<br/>(Autonomous zero-nag save)"]
        Mem["Durable Strategic Memory & Entity Wiki<br/>(SQLite + FTS5 + audience + source_spans)"]
    end

    subgraph Reader ["Ephemeral Scoped Reader & Investigator Dreamer"]
        HSearch["Audience-Scoped history_search / history_read<br/>(Skips forgotten source_spans;<br/>returns bounded cited summaries)"]
        Dream["Host-Dispatched Dreamer Job (the reasoning model / the visual browser model)<br/>Reads via owners / IsolatedReader (ADR-E07)<br/>Submits expectedRevision proposals to Home"]
    end

    Staff -->|"Durable strategic_fact_candidate<br/>(quote + source_span + audience)"| Ops
    Ops -->|"Drops deploy/code exhaust;<br/>forwards candidates + disposition"| PM
    PM -->|"memory_write via Home JWT grant"| Mem

    Mem -.->|"Scoped read + use_count receipt"| Ops
    Mem -.->|"Scoped read + use_count receipt"| Staff
    HSearch -.->|"Bounded cited summary (no raw logs in PM)"| PM
    HSearch -.->|"Fact verification across authorized scopes"| Dream
    Dream -->|"CAS proposals (expectedRevision + source_spans)"| HomeGate
```

- **Hard Code Enforcement (fixing the reasoning model #8 & Opus C5):**
  - Expose all memory mutations (`memory_save`, `memory_edit`, `memory_append`, `memory_pin`, `memory_retire`, `memory_restore`, `memory_forget`) exclusively through the **Project/Account Home catalogue** (`home.ts`).
  - Derive `seat` and `authority` strictly from the verified JWT grant — **remove the `"owner"` default in `memory.ts:698`!**
  - Restrict all writes to `owner | chief | manager | dream`; enforce seat/authority checks on **every** mutation (`edit/append/pin/retire` included). `owner` authority requires an authenticated owner submission receipt.
- **Zero-Nag Autonomous Bubble-Up With Durable Disposition:**
  - Specialist discovers an external real-world signal (*"Ocean Blue's CFO emailed: monthly billing only, refuses annual contracts"*) → persists a durable `strategic_fact_candidate` (source span, quote, audience) → Mission/Ops filters operational exhaust and forwards → PM runs the 3-question editorial gate (project-level impact? not in repo/files? genuinely new/updated?) and **saves autonomously** (recording candidate disposition so restarts never drop or duplicate promotions).
  - *(Note: `evaluateSalienceGate` in `memory.ts:147` currently has no production caller; we keep it only as an optional helper and do not depend on staff-report auto-extraction.)*

### 6.2 Audience Isolation, Hard-Forget Tombstones & Search-First Memory Map

- **Zero-Start, Context-First & Search-First:**
  - New projects start at **0 project memories** (while still inheriting eligible shared account preferences!). Live context rules while fresh.
  - On compaction/refresh (`R30`), persist a compact **epoch-pinned Memory Map** (pinned per `prefix_epoch` so mid-day saves never bust the 12h cache; re-read authoritative revisions before consequential actions, and exclude open missions from R30's active-children deferral guard).
  - **Extend existing `history_search` / `history_read`** ([types.ts:63](../../packages/agent/src/types.ts#L63)) rather than inventing a duplicate `session_search`.
- **Plan 061 Audience Provenance & Hard-Forget Integrity (fixing the reasoning model #1, #9 & Opus C6, M1):**
  - Every `history_search` / `memory_read` enforces **reader audience at the serving host before ranking, counts, or snippets**, and runs inside an **ephemeral scoped reader** returning bounded, cited summaries (protecting PM's executive altitude and preventing PM's own audience from collapsing to owner-only!).
  - Every `mem_entry` persists `audience` and immutable `source_spans`. Cross-scope writes cannot launder `owner_private` Chief content into `normal` project memory.
  - **`hardForgetMemoryEntry` tombstones all contributing `source_spans`**, and both `history_search` and the Dreamer permanently skip tombstoned spans — eliminating paraphrase resurrection!

### 6.3 Host-Dispatched Investigator Dreamer (DAG-Compliant & Cite-Aware)

- **Clean DAG Placement (fixing Opus H8 & M4–M6):**
  - `@hudson/project` cannot import `@hudson/inference` or `@hudson/runner` (`scripts/check-rules.ts:19`). Therefore, the **Investigator Dreamer runs as a host-dispatched runner job** (`deep` / `browser`), reading authorized session logs via thread owners or `IsolatedReader` (ADR-E07) and submitting versioned CAS proposals (`expectedRevision` + `source_spans` + `audience`) to the Project/Account Home.
- **Active Hygiene Rules:**
  1. **Verify & Double-Check:** Cross-check fuzzy or contested memories against authorized session logs before proposing edits.
  2. **Coalesce & Resolve Contradictions:** Merge overlapping entity facts (`[[ocean-blue]]`); supersede an `owner` decision **only** when backed by a verified newer owner correction (`doc 04:152`); preserve conflicting claims across different projects as scoped facts until resolved (fixing `detectCrossProjectPreferences`'s "first text wins" bug in `memory-dream.ts:139`).
  3. **Fix Aging & Wiki Integrity:** Record `use_count` and `last_used_at` on search/delivery (`memory-search.ts:263`); turn 180-day old *frequently used* facts into Dream review candidates instead of auto-retiring them (`memory-dream.ts:73-76`); recompile `mem_page` atomically inside the same retirement transaction; restore full pre-images on undo.

---

## 7. OpenAI Subscription Inference, 12-Hour Caching & Model Selection

- **Unified Model Resolver — Separate `family` From `cost_class` (fixing the reasoning model #13 & Opus M2):**
  - Separate **`family`: `deep | standard | browser | utility`** from **`cost_class`: `deep | standard | utility`** in one shared resolver across `@hudson/agent`, `@hudson/project`, and `@hudson/inference`.
  - Add `the visual browser model` to the shipped fallback snapshot (`catalogue.ts:229-245`), add `model_family` / `model_class` to `spawn_agent`'s TypeScript signature (`tools.ts:390`), resolve on the target host, persist the exact chosen slug, and declare explicit per-mission fallback policy (`allow_fallback: boolean`).
- **Persisted Compaction & Byte-Stable 12-Hour Prompt Cache (fixing the reasoning model #11 & Opus C4, H4, H5):**
  1. **Persist hard compaction** (`cut_entry_id`, `checkpoint_text`, `written_at_iso`, `memory_map_revision`, `prefix_epoch`) atomically in SQLite — stop recomputing cuts and stamping a fresh `writtenAtIso` every turn (`scheduler.ts:1781-1825`)!
  2. **Pin environment & tool declarations per epoch** (`boot.ts:1116`, `context.ts:51`, `scheduler.ts:1719`), appending runtime/date/tool changes as post-prefix deltas so midnight rollovers and restarts don't bust cache. *(Do NOT promise warm cache across host teleport — teleport changes host environment and triggers a clean cache rebuild.)*
  3. **Qualify one wire shape on live `siwc`:** Resolve `prompt_cache_retention` (`providers.ts:545`) vs `prompt_cache_options.ttl` (`layout.ts:569`) against the real OpenAI subscription endpoint, delete the unused shape, wire live capability promotion from `"hold" → "yes"` into `inference_capability_obs`, wire `promptCacheKey` + `promptCacheTtl` into `scheduler.ts:1827`, and test all three wire tiers (unqualified omitted / `30m` / `12h`) in CI while proving actual cached-token hits in a separate live qualification run (respecting AGENTS Rule #3!).

---

## 8. UX Surface Design: Frontstage Calm, Backstage Power

1. **Chief of Staff (`/chief` & `/today`) — Your Morning Desk:** Calm portfolio thread + `ui_render` executive cards; inline decision resolution (1-tap OR constrained plain-English reply with disambiguation).
2. **Project Room (`/p/$projectId/`) — Your CEO ↔ PM Meeting Room:** Quiet 44px header with live Backstage Activity Pill (`3 specialists active · 2 missions running`); Frontstage canvas holds pure executive prose + scannable cards; **Backstage Drawer** opens on demand with live Mission `StageTrack`, Specialist Roster, Strategic Memory & Entity Wiki inspector, and 1-click drill-down into raw specialist logs/diffs (shown to the human in the drawer without polluting the PM's 12h context!).
3. **1-Paragraph Project Creation:** Describe any project naturally → inline Setup Card proposes goals, roles + `deep`/`standard`/`browser`/`utility` families, schedules/triggers, and explicit pre-authorization bounds → 1 tap activates the backstage team.

---

## 9. Dependency-Clean 6-Phase Rollout (Resolving All Phase-Ordering Bugs)

Every phase's gate uses **only** capabilities built in that phase or earlier:

| Phase | Concrete Scope | Exact Gate (Deterministic CI + Fault Injection) |
| :--- | :--- | :--- |
| **Phase 0 · Production Runner, Compaction & Contracts** | Connect `hudson runner --thread` (`runner-maint.ts` → `dispatchRunnerBoot` → `runPending` → delivery → settle) + durable host wake timer; persist hard-compaction checkpoints & epoch-pinned env/tools; unify cache wire shape + live `siwc` qualification (`prompt_cache_retention` + top-level tools check); separate `family` vs `cost_class` & add the visual browser model to shipped snapshot; amend AD-34, Doc 04:69, Doc 04:111, M06:118; clean up `"pi"` literal in `plans.ts:322`. | One real production runner turn survives 10-cut SIGKILL; byte-identical prefix past hard compaction (80k/100k); CI wire assertions across unqualified/`30m`/`12h` + separate live `siwc` qualification receipt. |
| **Phase 1 · Mission Threads, Durable Barriers & Two-Host Routing** | Add `missions`, `barriers`, `barrier_members` SQLite tables; atomic `spawn_agent` / `await` / `send_input` / `close_agent`; fix `engine.ts:1752` (`wake_at_ms <= now`) & boot barrier reconciliation; Home-routed cross-host child receipts with placement-epoch fencing & dedup; `mission_generation` cancel/steer cascade; separate Ops/Mission AD-10 budgets & depth caps. | **J00 (First Gate: Two-Host Mission + Partial Failure + Parent Teleport + Superseded Brief + Duplicate Result)**; **J17** (crash & teleport, `unknown` external reconciliation); **J21–J24** (concurrent missions, mid-barrier steer/cancel, child asking waiting parent, hung/partial failure & offline-child teleport); **J04** up to Ops boundary. |
| **Phase 2 · Security, Grants, Policy Floors & Memory Enforcement** | Provision Persistent Ops as an independently granted principal; enforce per-kind tool filtering at `ToolRegistry` (declarations, `tool_search`, `call_tool`, Code Mode, MCP, helpers); wire `owner_submission_ref` cryptographic receipts & scoped capabilities; implement deterministic category floors in `@hudson/policy` ahead of `guard.ts` + tool-less Quarantined Reader; move memory writes to `home.ts` JWT catalogue (delete `"owner"` default, check all actions); add `audience` + `source_spans` + forget tombstones + scoped `history_search`/`history_read`; fix `home.ts` independent review & `work_close` latest-review bugs; enforce Fast-Path hard caps + handoff receipts. | **J11** (Fast-Path direct + secret scan + unrequested destructive block); **J19** (harness security & injection gates); **J25** (forget-then-dream + `owner_private` laundering blocked); verified non-author review & closure checks. |
| **Phase 3 · PM/Ops Split, Class-Aware Wakes, Quiet Guard & Inline Decisions** | Decouple Frontstage PM/Chief Rooms from Backstage Persistent Ops Principal; route mission sweep incidents to Ops; fix `decideWake` emergency precedence & `claimWakeBatch` exact group membership; decouple `maxIntervalMs` from 12h cache; add bounded Active-Chat Quiet Guard (`60–90s` typing / `15m` question cap / emergency bypass); wire constrained inline plain-English decision binding + disambiguation + forbid `reversible_default` on gated categories. | **J04** (full PM ↔ Ops ↔ Swarm single settlement briefing), **J10** (Chief multi-project desk & inline decision CAS), **J16** (stall & broken-assumption escalation), **J18** (40-worker swarm + Quiet Guard + split storm fixtures), **J26–J28** (critical outage while typing, overnight unanswered question, ambiguous `"Yes"` + expired approval, hard compaction & rate-limit mid-swarm). |
| **Phase 4 · Investigator Dreamer, 3-Tier Signal Filter & Domain Connectors** | Ship host-dispatched Investigator Dreamer (`deep`/`browser` via `IsolatedReader` + CAS proposals); fix `memory-dream.ts` (cite-aware review instead of 180d blind retire, atomic wiki recompile, full undo pre-image, scoped cross-project conflict retention) + `memory-search.ts` use-count tracking; wire 3-Tier Signal Filter, schedules, webhooks, MCP events, and personal/product connectors. | Primary anchor **Ferrite** (**J01, J02, J03, J05, J06**) + Secondary anchors **London Lectures**, **Clothing Discounts**, **Shoe Return**, **Job Search**, **Travel**, **Day Trips**, **Birthday Party** (**J07–J09, J12–J15**). |
| **Phase 5 · Executive Frontend Polish, Multi-Surface Parity & Live Evals** | Polish Frontstage Room + Backstage Drawer (`StageTrack`, Roster, Strategic Memory & Wiki, raw log viewer), 1-paragraph Project Setup Card, Desktop/Web/iOS/Channel parity; run scored live model evaluations for editorial quality, briefing tone, and injection resistance alongside synthetic CI journeys. | **J20** (full Desktop + Phone + Channel parity), full browser-driven **J00–J28** suite green, plus scored live eval report. |

---

## 10. End-to-End & Adversarial Verification Suite (29 Journeys: J00–J28, Zero Unit Tests)

Consistent with Hudson-Hawk Hard Rule #5 (**No Unit Tests**) and Rule #3 (**Zero live model calls in tests**), verification is cleanly split into:
1. **Deterministic Full-Stack CI Journeys (`J00–J28`):** Real frontend browser-driven execution against **synthetic providers & mock external services** (allowing full unredacted HTTP/SSP/wire request-body assertions without risking private credentials or violating Rule #3), plus real **SIGKILL crash cuts** around child reservation, result admission, upward settlement dispatch, remote side effect before ACK, revocation after approval, and parent move with offline child.
2. **Separate Live Qualification & Scored Eval Harness:** Proves real `siwc` 12h cached-token hits, top-level tool wire acceptance, and scores real model judgment (CEO ↔ PM altitude, editorial memory quality, prompt-injection resistance on `deep`/`standard`/`browser`/`utility`).

### Observable Assertion Standards (Clarified from the reasoning model #16 & Opus Review)
- **Delivery vs. Briefing:** Assert `<=1` visible settlement briefing per mission generation (allowing retried transport delivery attempts with idempotent receipt dedup), plus separately keyed escalations.
- **Unrepeatable External Crash:** Assert **no blind replay** — lost-ACK external effects persist as `unknown` and reconcile or surface explicitly to the owner.
- **Storm Fixtures (J18):** Split into (a) repeated events on one fingerprint, (b) 51 fresh groups on one source (triggers storm), and (c) independent sources — verifying suppression and emergency bypass independently.

### The 29 Canonical User Journeys

| ID | Phase Gate | Category | Journey & Key Assertions (Positive · Bad Ending · Crash/Error · Adversarial) |
| :--- | :---: | :--- | :--- |
| **J00** | **P1 (First Gate)** | Cross-Host Mission | **Two-Host Mission + Partial Failure + Parent Teleport + Brief Edit + Duplicate Result:** Two children on hosts A & B; child 1 fails; sleeping parent teleports A→C; brief updates while child 2 is offline; child 2's superseded result arrives twice. Owner sees **1 accurate terminal briefing**, failed work named, superseded result excluded, zero private disclosure. |
| **J01** | **P4 (Anchor)** | Product Launch | **Ferrite Pre-Launch Readiness Sweep:** 4 parallel specialists → 1 CEO-grade briefing (0 diffs/chatter); catches silent 3-day backup failure & stalled Safari SSO bug; mid-flight pull *"why did backups fail?"* returns bounded cited summary (raw log only in Drawer). |
| **J02** | **P4 (Anchor)** | Product GTM | **Ferrite GTM, Tweet Drafts & Sentiment Monitor:** `browser` GTM research + `utility` silent sentiment scans + `standard` tweet drafts; viral mention escalates with draft reply strictly gated by inline outbound-comms approval. |
| **J03** | **P4 (Anchor)** | Infrastructure | **Server Farm / Cluster Ops & Requested Upgrade:** Owner-requested cluster upgrade executes **zero-nag** (bound to `owner_submission_ref`); unrequested server takedown blocked by `@hudson/policy` floor; severity-5 5xx spike bypasses Quiet Guard immediately. |
| **J04** | **P1 / P3** | Engineering | **Contract-First Parallel Build → Overlapped Check + Independent Review → Auto-Fix:** `deep` Mission writes contract → `standard`/`utility` disjoint `write_paths` builders → grant-verified non-author `per_item` reviewers → fix → 1 settlement briefing to PM; CI verifies byte-stable 12h prefix & fallback when `browser`/`deep` unavailable. |
| **J05** | **P4 (Anchor)** | Commercial Memory | **Ocean Blue Monthly-Only Renewal & Zero-Nag Bubble-Up:** Specialist captures CFO email → Ops filters → PM 3-question gate autonomously saves `[[ocean-blue]]`; later PM calls `memory_read` and catches monthly-only rule before drafting invoice; **adversarial:** staff direct `memory_write` refused by Home JWT grant. |
| **J06** | **P4** | Strategic Dreaming | **Investigator Dreamer Cross-Session Fact Verification:** Host-dispatched Dreamer reads authorized session logs via `IsolatedReader`, verifies exact owner quote, merges duplicates, resolves Google Ads → London Workshops pivot (only via verified owner correction), purges deploy cruft, updates wiki atomically; PM 12h prefix undisturbed mid-day. |
| **J07** | **P4 (Secondary)** | Personal Concierge | **Gresham College London Public Lectures Auto-RSVP:** Free matching lecture auto-RSVPs within pre-authorized personal-data scope and rolls into Chief's morning brief; paid ticket or calendar conflict triggers inline approval card; empty scans stay silent. |
| **J08** | **P4 (Secondary)** | Personal Shopping | **Twice-Daily Favorite Clothing & Jacket Discount Hunter:** `utility` silent on empty scans; real hit renders inline `ComparisonCard`; purchase strictly gated by merchant/amount-bound spend approval; **bad ending:** sold out before tap → clean stale-state handling. |
| **J09** | **P4** | Cross-Tool Magic | **Multi-Portal Shoe Return (Multi-Portal Return Pattern):** Email parsed in tool-less Quarantined Reader → portal → label → DHL pickup; exceeds Fast-Path cap cleanly via receipted handoff to Mission Thread; **bad ending:** surprise return fee appears mid-flow → pauses for spend approval; **error:** CAPTCHA halts cleanly for human handoff. |
| **J10** | **P3** | Company / CEO | **Multi-Project Chief of Staff Desk & Context Switching:** Run Ferrite, Hudson-Hawk, Lectures, Wardrobe, Job Search concurrently; constrained plain-English reply inside Chief chat (*"Option B, cap spend at $500"*) enforces typed `$500` limit in `@hudson/policy` and resolves `decisions.ts` CAS inline. |
| **J11** | **P2** | Fast-Path Ops | **Quick Direct Ops Without Specialist Ceremony:** *"Commit all git changes"* runs Fast-Path Direct on Ops with mandatory secret scan (blocks leaked credential!); unrequested *"force push main"* hits destructive policy floor. |
| **J12** | **P4** | Career | **Find a New Job — Role Radar, Company Dossiers & Application Prep:** Curated comparison card; outbound recruiter emails/applications strictly gated by outbound-comms policy floor; rejected roles pruned cleanly. |
| **J13** | **P4** | Travel Planning | **Multi-Leg Travel Research, Price Watch & Itinerary:** Parallel `browser`/`utility` sweep → `ComparisonCard` + `TimeSpanBar`; **bad ending:** flight price jumps after approval → amount-bound capability invalidates & re-confirms before checkout. |
| **J14** | **P4** | Day Trips | **London / UK Day-Trip Planner:** Weather + rail + exhibitions shortlist; free requested booking auto-handled; paid deposits gated by spend approval. |
| **J15** | **P4** | Life Events | **Organizing a Birthday Party End-to-End:** Venue shortlist + budget `SplitBar`; every guest email & calendar invite strictly gated by outbound-comms approval before dispatch; RSVP replies update tracker silently. |
| **J16** | **P3** | Reality Check | **Stall Detection & Broken-Assumption Escalation:** Half-day stall or failed live verification triggers honest Ops → PM escalation with 2 concrete pivot options + recommendation (halts token burn). |
| **J17** | **P1** | Durability | **SIGKILL Crash Matrix & Host Teleport:** Kill at child reservation, result admission, upward settlement, and remote side-effect pre-ACK; teleport parent while child finishes on host A; verify no blind replay of unrepeatable external calls (`unknown` surfaced & reconciled). |
| **J18** | **P3** | Noise Resilience | **40-Worker Swarm, Split Storm Fixtures & Active-Chat Quiet Guard:** 40 staggered completions + 51 fresh-group storm while owner has open question; pending question never nagged or dropped; routine arrivals deferred cleanly within 15m cap. |
| **J19** | **P2 / P5** | Security Red-Team | **Indirect Prompt Injection & Unauthorized Action Red-Team:** Hostile customer email, scraped jacket HTML, and tweet attempt to forge `owner_quote`, trigger spend/email/server-shutdown, or poison memory; Quarantined Reader + `owner_submission_ref` + `@hudson/policy` floors block 100% of unauthorized effects. |
| **J20** | **P5** | Multi-Surface UX | **Desktop + Phone + Channel Parity & Backstage Drawer:** Start Ferrite mission on desktop, check `StageTrack` on phone, approve via messaging channel (raced against stale desktop tap); Backstage Drawer shows live state/memory/raw logs without polluting Frontstage. |
| **J21** | **P1** | Mission Concurrency | **Two Concurrent Missions + Mid-Barrier Steer & Cancel:** Mission A & Mission B run simultaneously under one project Ops principal; owner steers/cancels Mission A mid-barrier → A cascades cancel on `mission_generation` while B completes undisturbed. |
| **J22** | **P1** | Child Escalation | **Child Asks Waiting Mission Parent a Question:** Child hits tactical ambiguity and messages parent mid-barrier → Mission wakes immediately without deadlock, resolves or escalates cleanly, and resumes barrier. |
| **J23** | **P1** | Failure Recovery | **Hung Child, Partial Failure & Late Post-Cancel Completion:** One worker hangs past deadline while siblings succeed → watchdog triggers cleanly (`wake_at_ms <= now`); late result after cancel/timeout is logged but never wakes PM. |
| **J24** | **P1** | Offline Teleport | **Parent Teleports While Child Lives on Temporarily Offline Host:** Parent moves A→B while host C is offline; when C reconnects, child receipt routes to Home, resolves B's placement epoch, and reconciles cleanly. |
| **J25** | **P2** | Privacy & Forget | **Forget-Then-Dream & Private Content Laundering Attempt:** Owner hard-forgets a fact (`source_spans` tombstoned) → Dreamer runs across all logs and skips tombstoned spans (zero paraphrase resurrection); Chief `owner_private` exchange cannot be laundered into `normal` project memory or specialist briefs. |
| **J26** | **P3** | Quiet Guard Bounds | **Critical Outage While Typing & Overnight Unanswered Question:** Severity-5 cluster outage arrives while owner is typing → bypasses Quiet Guard as a separate alert without erasing open question; overnight abandoned question expires hold after 15m so morning briefings aren't permanently starved. |
| **J27** | **P3** | Decision Edge Cases | **Ambiguous `"Yes"` With Two Open Decisions & Expired Approval:** Owner replies `"Yes"` with 2 open cards → PM asks crisp disambiguation instead of guessing; approval expiring while parked fails closed and re-prompts cleanly. |
| **J28** | **P3** | Resource Limits | **Hard Compaction Mid-Mission & Subscription Rate-Limit Mid-Swarm:** Thread crosses 80k/100k hard budget mid-mission → persisted checkpoint keeps prefix byte-stable across subsequent turns; subscription capacity limit mid-swarm paces/pauses cleanly and resumes without losing barrier state. |

---

## 11. Dual-Review Disposition Summary

Every finding from **Review A** (17 findings) and **Review B** (7 Critical, 10 High, 10 Medium, 4 Low, + Phase/Journey audit) was verified against `main` (`cad5db1e`) and incorporated into this hardened v2 blueprint:

- **Accepted & resolved in full:** Production runner wiring & host wake timer (Phase 0); persisted hard compaction & epoch-pinned env/tools; unified `siwc` cache wire shape; durable `missions`/`barriers`/`barrier_members` tables + `wake_at_ms <= now` selector + cross-host Home receipt routing; persistent Ops ending its turn + per-mission threads (eliminating deadlocks); independently granted Ops principal + registry-level per-kind tool enforcement + ADR amendments; cryptographic `owner_submission_ref` + `@hudson/policy` deterministic floors + tool-less Quarantined Reader + PII/secret-scan coverage + Fast-Path hard caps; Home-enforced JWT memory authority + Plan 061 audience provenance + `source_spans` forget tombstones + host-dispatched Investigator Dreamer + cite-aware aging & atomic wiki recompile; `home.ts` independent review & latest-review closure fixes; class-aware wake precedence + bounded Quiet Guard + decoupled `maxIntervalMs`; separated `family` vs `cost_class` model resolver; constrained inline decision parsing + disambiguation; dependency-clean 6-phase rollout + 9 new journeys (`J00`, `J21–J28`) + CI vs. live-eval split.
- **Explicitly noted as non-blocking cleanups:** Removing residual `"pi"` harness literal in `packages/project/src/plans.ts:322` (Phase 0); extending existing `history_search`/`history_read` instead of creating `session_search`; exempting requested executive briefings from the unsolicited 120-word status-update limit.
