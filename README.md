# Hudson

Hudson is a local-first agent workspace built in TypeScript on [Effect v4](https://effect.website) (`effect@4.1.7`), [Effect UI](vendor/effect-ui), SQLite, and Bun. It is structured around four interface and architecture choices aimed at managing many concurrent agents without drowning in raw execution logs:

1. **Decision Inbox** — distills cross-project agent activity into a single queue of revision-bound approvals and reviewable evidence.
2. **Bidirectional Voice Whiteboard** — lets you talk through an interactive diagram with a voice-connected agent that reads the board revision and draws annotations live.
3. **Project Manager / Execution Separation** — keeps the human-facing project manager in product terms while an execution orchestrator dispatches specialized workers (engineering, design, marketing, social, business ops, review) without feeding raw diffs or shell output back into the manager's context.
4. **Reviewed Strategic Memory & Consolidation** — stores curated project rules and entity wiki pages with explicit provenance, scheduled consolidation ("dreaming") to resolve conflicts and prune stale entries, a 30-day undo window, and hard-forget.

---

## Quick Start

**Requirements:** [Bun](https://bun.sh) `1.4.5+` (see [`package.json`](package.json)). No provider API keys are needed to run the typecheck, lint, web build, or deterministic test suites.

```bash
# 1. Install workspace dependencies
bun install

# 2. Run static guards, TypeScript 7 typecheck, Biome lint, secret scan, and doc-ref check
bun run check

# 3. Build the Effect UI web client
bun run build:web

# 4. Run targeted end-to-end journeys (all deterministic, zero ambient API keys)
bun scripts/test.ts \
  e2e/mission-control/inbox-screen.test.ts \
  e2e/mission-control/models.test.ts \
  e2e/mission-control/agents.test.ts \
  e2e/executive/p5/decision.test.ts \
  e2e/executive/p5/memory.test.ts
```

To run the full local suite or formal/mutation gates:

```bash
bun run verify          # full package, app, and e2e test suites
bun run eval:prompts    # verify prompt templates, budgets, and snapshots
bun run licenses        # verify third-party SPDX license compliance
bun run full            # all local gates (check, verify, evals, TLA+, mutation, licenses)
```

For live provider connections and macOS desktop voice whiteboarding, copy [`.env.example`](.env.example) and configure your local environment. The desktop whiteboard defaults to `HUDSON_WHITEBOARD_MODEL=gpt-5.2-pro` and `HUDSON_WHITEBOARD_VOICE_MODEL=gpt-realtime` through a local Codex sign-in (see [`docs/whiteboard.md`](docs/whiteboard.md)).

---

## Walkthrough: One Decision Through the System

Consider a concrete launch morning across three active projects (**EU Expansion**, **Ferrite**, and **Growth & Brand**). You need to approve **EU launch pricing & VAT billing**, and before signing off you want to verify what happens if a billing worker restarts halfway through a customer payment.

### 1. Triage in the Decision Inbox

Instead of opening six separate chat threads, pending decisions from every project land in one **Inbox** (`Needs you · In progress · Closed`). Each row carries who is asking, the subject, the immediate question, priority, and age.

![Hudson Decision Inbox showing five pending decisions across EU Expansion, Ferrite, and Growth & Brand](docs/images/inbox.png)

Opening **EU launch pricing & VAT billing** brings up a focused decision card:

- **Exception first:** the card surfaces the VAT-registration blocker before any choice.
- **Explicit trade-offs:** each option states its concrete consequence and risk rather than hiding them in prose.
- **Proof on demand:** supporting artifacts (`VAT registration checklist · Passed`, `Ocean Blue billing terms · Verified`) stay one click away.
- **Revision-bound approval:** the action bar (`Send answer ↵`) binds your confirmation to `(decision_rev, expected_row_version)`. If an agent updates the terms, price, or evidence while you are reading, the host rejects the stale revision (`conflict`) and disarms the button until you review the updated card.

![Focused decision card for EU launch pricing & VAT billing with exception warning, radio options, collapsible proof, and pinned action bar](docs/images/inbox-decision.png)

### 2. Deep-Dive on the Bidirectional Voice Whiteboard

Before clicking approve, you want to verify the checkout reliability boundary without reading five files of payment code. You open the **Whiteboard** on the `EU Expansion · Checkout & Billing` architecture, attach two source files (`Context (2)`), and ask by voice:

> *"Walk me through what happens if a worker restarts halfway through a payment."*

The voice session reads the current canvas revision and selected context, highlights the `idempotent webhook` connector, circles the **Billing Worker → Stripe API** boundary in amber, and explains the failure path aloud while updating the live transcript: a pending charge intent is written to the SQLite outbox first, so a mid-flight worker restart replays the same Payment Intent idempotency key and cannot double-charge the customer.

![Bidirectional voice whiteboard explaining mid-payment worker restart recovery with highlighted idempotent webhook connector, amber hand-drawn boundary ring, and synchronized conversation transcript](docs/images/whiteboard.png)

### 3. Product-Level Direction Without Worker Noise

Back in the **EU Expansion** project room, you talk with the **Project Manager** about market rollout, enterprise VAT invoicing, and launch messaging—never about git branches, test runner flags, or stack traces.

![EU Expansion project manager room showing clean goal update disclosure and plain-language executive summary without technical logs](docs/images/product-manager.png)

The separation is enforced at the runtime layer, not by prompting alone:

- The **Project Manager** only receives high-level tools (goals, decisions, memory, brief updates, and mission dispatch to the orchestrator). It has no shell, file-edit, or raw diff tools, so command output and worker retries never enter its prompt prefix.
- An **Execution Orchestrator** turns each brief into bounded missions and assigns specialized worker seats (**Full stack engineer**, **Designer**, **Marketing lead**, **Social media manager**, **Business operations**, **Reviewer**), each running on an explicit model/harness connection (native Hudson, Codex, Claude Code, or Antigravity).
- When you do want the operational trace, opening the side drawer reveals live mission progress (`Queued / Working / Done`), the chronological mission log, the full team roster, and project goals.

![Project execution drawer showing EU expansion readiness mission progress, live mission log, specialized eight-seat team roster, and active goals](docs/images/backstage-team.png)

### 4. Reviewed Strategic Memory & Consolidation

Long-term memory is kept at the same altitude as the project room. Instead of indexing every shell transcript and worker retry, Hudson promotes durable project rules, customer constraints, and entity pages into a structured **Memory & Entity Wiki** (`ocean-blue-billing`, `eu-launch-rules`, `messaging-guardrails`, `week-one-activation`).

![Strategic Memory & Entity Wiki view showing curated project memories, revision history with undo availability, and forgotten memory count](docs/images/strategic-memory.png)

- **Controlled promotion:** worker findings arrive as candidates; only attributed, audience-safe facts enter project memory.
- **Scheduled consolidation ("dreaming"):** background investigator/editorial passes compare recent decisions and outcomes against existing memory, resolve contradictions, update entity pages with revision numbers, and retire outdated rules.
- **Undo and hard-forget:** consolidation passes remain reversible within a 30-day undo window (`Revision 1 · Undo available`), and forgetting an entry removes it from active memory, wiki projections, and search indices cleanly (`2 memories forgotten`).

---

## How It Works, Trade-Offs & Where to Look

| Capability | Mechanism | Trade-Off | Source & Tests to Inspect |
| --- | --- | --- | --- |
| **Decision Inbox & stale-approval guard** | Host projects decisions, questions, reviews, and handoffs from SQLite into a frozen-order list (`inbox.list` / `inbox.get`). Answering requires matching `(decision_rev, expected_row_version)` and idempotent request IDs. | If facts change mid-read, the owner must re-confirm instead of firing an immediate click; adds a round-trip check before action execution. | [`packages/host/src/inbox/projection.ts`](packages/host/src/inbox/projection.ts), [`packages/project/src/decisions.ts`](packages/project/src/decisions.ts), [`packages/project/src/decision-authority.ts`](packages/project/src/decision-authority.ts), [`packages/app/src/inbox/screen.ts`](packages/app/src/inbox/screen.ts), [`e2e/mission-control/inbox-screen.test.ts`](e2e/mission-control/inbox-screen.test.ts), [`e2e/executive/p5/decision.test.ts`](e2e/executive/p5/decision.test.ts) |
| **Bidirectional Voice Whiteboard** | Local canvas state persists per device with revision-checked `read_whiteboard` / `draw_whiteboard` tools. On macOS, voice runs over WebRTC through an isolated, ephemeral read-only Codex app-server child process with host secrets stripped. | Strict process isolation and explicit `Context` file selection keep room data and API keys out of the voice child, at the cost of macOS-only voice support and requiring a compatible local Codex sign-in. | [`packages/app/src/whiteboard/view.ts`](packages/app/src/whiteboard/view.ts), [`apps/desktop/src/whiteboard/call.ts`](apps/desktop/src/whiteboard/call.ts), [`apps/desktop/src/whiteboard/codex-pipe.ts`](apps/desktop/src/whiteboard/codex-pipe.ts), [`docs/whiteboard.md`](docs/whiteboard.md), [`e2e/desktop/whiteboard.test.ts`](e2e/desktop/whiteboard.test.ts) |
| **Project Manager / Orchestrator Split** | Tool mount lists are enforced per role (`manager` vs `ops` vs `mission` vs specialist worker). Workers execute in isolated workdirs or external harnesses and return structured settlements + artifacts. | Hiding raw command logs keeps the manager's prompt short and non-technical, at the cost of one extra click into the execution drawer when you want raw diffs or terminal output. | [`packages/agent/src/executive-tools.ts`](packages/agent/src/executive-tools.ts), [`packages/project/src/roles.ts`](packages/project/src/roles.ts), [`packages/project/src/missions.ts`](packages/project/src/missions.ts), [`packages/runner/src/external-drivers.ts`](packages/runner/src/external-drivers.ts), [`e2e/executive/p2/role-tools.test.ts`](e2e/executive/p2/role-tools.test.ts), [`e2e/mission-control/agents.test.ts`](e2e/mission-control/agents.test.ts) |
| **Durable Execution & Model Routing** | Effect v4 runner engine with SQLite fencing, crash-safe turn recovery (`SIGKILL` matrix), explicit role-based model routing (`conversation`, `work`, `browser`), and refusal instead of silent model substitution. | Refusing to substitute an unavailable model prevents silent quality regressions, at the cost of pausing the task until the owner approves another model in Settings. | [`packages/runner/src/engine.ts`](packages/runner/src/engine.ts), [`packages/protocol/src/harness-models.ts`](packages/protocol/src/harness-models.ts), [`packages/host/src/model-policy.ts`](packages/host/src/model-policy.ts), [`e2e/executive/p1/crash-matrix.test.ts`](e2e/executive/p1/crash-matrix.test.ts), [`e2e/mission-control/models.test.ts`](e2e/mission-control/models.test.ts) |
| **Strategic Memory & Consolidation** | Scoped memory store with provenance, privacy audience intersection, scheduled investigator/dream passes, revisioned entity wiki pages, 30-day pass undo, and hard-forget. | Periodic consolidation and explicit review prevent raw tool exhaust from bloating context, at the cost of delayed availability until a pass settles new candidates. | [`packages/project/src/memory.ts`](packages/project/src/memory.ts), [`packages/project/src/memory-dream.ts`](packages/project/src/memory-dream.ts), [`packages/project/src/investigator.ts`](packages/project/src/investigator.ts), [`e2e/executive/p4/editorial.test.ts`](e2e/executive/p4/editorial.test.ts), [`e2e/executive/p5/memory.test.ts`](e2e/executive/p5/memory.test.ts) |

---

## Implementation Status: Real Runtime vs. Demo Data

Everything shown in the walkthrough runs in Hudson's real codebase, with clear boundaries between local deterministic execution and live external dependencies:

- **Implemented and tested locally (no network or API keys):**
  - Full Effect v4 daemon/host, SQLite storage, SSP/RP/BP typed protocols, Effect UI web & TUI clients, Inbox projection and revision-bound decision cards, PM/orchestrator/worker tool separation, multi-harness worker dispatch (via fake vendor CLIs in E2E tests), strategic memory + dreaming consolidation + undo + hard-forget, prompt evaluation snapshots, and TLA+ protocol models (`specs/tla/`).
  - **About the screenshots above:** all six images in `docs/images/` were rendered directly from Hudson's real Effect UI web application and whiteboard renderer backed by a real local SQLite host daemon, seeded with a deterministic **EU Expansion** scenario and scripted model replies (no live LLM calls or mocked UI components).
- **Requires live local configuration or external accounts:**
  - Live inference requires signing in with a provider account or setting API keys (see [`.env.example`](.env.example)).
  - External worker harnesses (`codex`, `claude`, `agy`) require those CLIs to be installed and authenticated locally.
  - Bidirectional voice on the whiteboard requires **macOS** and a local Codex app-server supporting `thread/realtime/start` (`v3` WebRTC) and the configured `HUDSON_WHITEBOARD_MODEL` / `HUDSON_WHITEBOARD_VOICE_MODEL`; drawing, panning, undo/redo, and local persistence work offline without voice.
  - Shared multi-person live review is implemented and tested behind a local relay, and remains **off by default** pending further usability trials (see [`docs/mission-control/implementation.md`](docs/mission-control/implementation.md)).
- **Known gaps & notes:**
  - `PLAN_CREDIT_RATES` in [`packages/inference/src/usage.ts`](packages/inference/src/usage.ts) are local rough estimates for display and budgeting, not authoritative provider billing.
  - No root `LICENSE` file is included in this repository snapshot yet; third-party dependency licenses are checked by `bun run licenses`, and [`vendor/effect-ui`](vendor/effect-ui) retains its upstream license and provenance.

---

## Repository Layout & Architecture Docs

```text
packages/
  protocol/    Typed schemas, SSP/RP/BP wire contracts, model descriptors
  store/       SQLite persistence, migrations, fencing, and backup/restore
  inference/   Provider clients (lazy SDK imports), model catalogue, governor
  agent/       Prompt composition, cache-frame measurement, role toolsets
  runner/      Durable turn engine, compaction, sandbox, external harness drivers
  broker/      Policy-gated tool & browser broker
  project/     Projects, Inbox, decisions, missions, strategic memory & dreaming
  host/        Daemon runtime, RPC handlers, model policy, room server
  app/         Effect UI views (Inbox, rooms, whiteboard, settings, drawer)
  elements/    Effect UI conversation, diff, plan, and decision components
  ui/          Design tokens and primitives built on vendor/effect-ui
apps/
  cli/         `hudson` CLI and daemon entrypoint
  web/         Standalone Effect UI web bundle
  desktop/     macOS Electron shell + isolated Codex voice whiteboard bridge
  tui/         Terminal UI client (@effect/ui-opentui)
e2e/           End-to-end journeys, crash matrices, layout and accessibility suites
specs/tla/     TLA+ models for custody, teleport, and release swap
```

- **Whiteboard protocol & privacy boundaries:** [`docs/whiteboard.md`](docs/whiteboard.md)
- **Mission Control Inbox specification & qualification status:** [`docs/mission-control/README.md`](docs/mission-control/README.md), [`docs/mission-control/implementation.md`](docs/mission-control/implementation.md)
- **Executive agent stack blueprint:** [`docs/executive-agent-stack/01-blueprint.md`](docs/executive-agent-stack/01-blueprint.md)
- **Effect v4 & Effect UI architecture blueprints:** [`docs/effect-redesign/README.md`](docs/effect-redesign/README.md)
