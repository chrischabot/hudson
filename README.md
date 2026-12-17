# Hudson

The nicest thing Hudson can tell me when I've got twenty agents working is that nobody needs me.

It used to take me quite a while to find that out. Even if each agent wrote a perfectly good summary, I still had to stop what I was doing, remember where we'd got to on that project and read far enough to work out whether I had to do anything about it. By the time I'd caught up, there were more updates.

I built Hudson so I could leave them to it. Each project has a **product manager agent**. We agree on priorities and it organises the work and follows up with the team. I can glance at one inbox to see what needs me across all my projects and get back to what I was doing.

![The product manager discussing the European launch and the outstanding billing decision](docs/images/product-manager.png)

## When something does need me

Take the European launch in this example. The team is waiting for a decision on pricing. I can see that in the inbox, along with what it'll hold up if I leave it until tomorrow.

![Decisions from the European launch and two other projects in one inbox](docs/images/inbox.png)

Opening the decision tells me we're still waiting for VAT registration and what each option would mean for the launch. The supporting documents are there if I want to check them.

![The VAT registration issue, the available choices and the evidence for each one](docs/images/inbox-decision.png)

## A closer look at the checkout

Sometimes I want to talk a decision through. On the shared whiteboard I can point at the queue and ask out loud, “If that worker dies after Stripe takes the payment, do we charge the customer twice?”

The voice agent can ask one worker to check the project records and another to read the implementation. We can draw the answer on the board as we talk. In this example, the important detail is when we save the idempotency key. The worker writes it to the outbox before contacting Stripe, so a retry uses the same key.

![The shared whiteboard showing where the billing worker records the payment and how it retries](docs/images/whiteboard.png)

## Why the product manager has no shell

My first attempts got progressively worse as the day went on. Give an agent a few hundred turns of shell output, diffs and retries and sooner or later it starts talking to you about shell output, diffs and retries.

So I gave the product manager a different set of tools. It can read the goals, change the brief, ask for work and bring a decision to me. It can't open a shell. A separate orchestrator assigns the work to engineers, designers and other specialists. They report what they found and where to check it. The build logs and diffs stay out of the conversation about the product.

If I want to know how the launch is going, the product manager can tell me what's ready for customers and what's holding us up. I can still open the drawer to see who is working on what.

![The team working on the European launch, with the work log and project goals open](docs/images/backstage-team.png)

## What the team remembers

The next time someone works on billing, they need to know the terms we agreed with the customer. They have very little use for the transcript of the meeting.

Workers can propose a finding for the project memory. Hudson keeps its source and who may read it. A scheduled review reconciles new decisions with existing entries, updates the relevant pages and retires obsolete guidance. I can undo a review for 30 days or remove an entry from memory, the wiki and search.

![The customer record, project rules and revision history in Hudson](docs/images/strategic-memory.png)

## How it works

Hudson runs on your machines. I built it in TypeScript with [Effect v4](https://effect.website), [Effect UI](vendor/effect-ui), SQLite and Bun. Each agent has its own process and journal. A worker can crash and recover without interrupting the conversation with the product manager.

An agent can't jump the queue by calling something urgent. Hudson [checks the deadline, how much work is blocked and how long the request has been waiting](packages/host/src/inbox/rank.ts). I can see why a decision came up first. If someone changes the price while I'm reading, my answer can't approve the new price. Hudson checks the decision revision and row version together before accepting it.

The screenshots show Hudson running against a local SQLite database with a sample European launch and scripted replies. The [design of the product manager](https://chabot.dev/blog/how-to-design-a-product-manager-agent-and-reduce-cognitive-overhead/) explains why I separated the conversation from the work.

| Capability | Mechanism | Trade-Off | Source & Tests to Inspect |
| --- | --- | --- | --- |
| **Approvals** | Host projects decisions, questions, reviews, and handoffs from SQLite into a frozen-order list (`inbox.list` / `inbox.get`). Answering requires matching `(decision_rev, expected_row_version)` and idempotent request IDs. | If facts change mid-read, the owner must re-confirm instead of firing an immediate click; adds a round-trip check before action execution. | [`packages/host/src/inbox/projection.ts`](packages/host/src/inbox/projection.ts), [`packages/project/src/decisions.ts`](packages/project/src/decisions.ts), [`packages/project/src/decision-authority.ts`](packages/project/src/decision-authority.ts), [`packages/app/src/inbox/screen.ts`](packages/app/src/inbox/screen.ts), [`e2e/mission-control/inbox-screen.test.ts`](e2e/mission-control/inbox-screen.test.ts), [`e2e/executive/p5/decision.test.ts`](e2e/executive/p5/decision.test.ts) |
| **Voice and whiteboard** | Local canvas state persists per device with revision-checked `read_whiteboard` / `draw_whiteboard` tools. On macOS, voice runs over WebRTC through an isolated, ephemeral read-only Codex app-server child process with host secrets stripped. | Strict process isolation and explicit `Context` file selection keep room data and API keys out of the voice child, at the cost of macOS-only voice support and requiring a compatible local Codex sign-in. | [`packages/app/src/whiteboard/view.ts`](packages/app/src/whiteboard/view.ts), [`apps/desktop/src/whiteboard/call.ts`](apps/desktop/src/whiteboard/call.ts), [`apps/desktop/src/whiteboard/codex-pipe.ts`](apps/desktop/src/whiteboard/codex-pipe.ts), [`docs/whiteboard.md`](docs/whiteboard.md), [`e2e/desktop/whiteboard.test.ts`](e2e/desktop/whiteboard.test.ts) |
| **Product manager and orchestrator** | Tool mount lists are enforced per role (`manager` vs `ops` vs `mission` vs specialist worker). Workers execute in isolated workdirs or external harnesses and return structured settlements + artifacts. | Hiding raw command logs keeps the manager's prompt short and non-technical, at the cost of one extra click into the execution drawer when you want raw diffs or terminal output. | [`packages/agent/src/executive-tools.ts`](packages/agent/src/executive-tools.ts), [`packages/project/src/roles.ts`](packages/project/src/roles.ts), [`packages/project/src/missions.ts`](packages/project/src/missions.ts), [`packages/runner/src/external-drivers.ts`](packages/runner/src/external-drivers.ts), [`e2e/executive/p2/role-tools.test.ts`](e2e/executive/p2/role-tools.test.ts), [`e2e/mission-control/agents.test.ts`](e2e/mission-control/agents.test.ts) |
| **Recovery and model selection** | Effect v4 runner engine with SQLite fencing, crash-safe turn recovery (`SIGKILL` matrix), explicit role-based model routing (`conversation`, `work`, `browser`), and refusal instead of silent model substitution. | Refusing to substitute an unavailable model prevents silent quality regressions, at the cost of pausing the task until the owner approves another model in Settings. | [`packages/runner/src/engine.ts`](packages/runner/src/engine.ts), [`packages/protocol/src/harness-models.ts`](packages/protocol/src/harness-models.ts), [`packages/host/src/model-policy.ts`](packages/host/src/model-policy.ts), [`e2e/executive/p1/crash-matrix.test.ts`](e2e/executive/p1/crash-matrix.test.ts), [`e2e/mission-control/models.test.ts`](e2e/mission-control/models.test.ts) |
| **Project memory** | Scoped memory store with provenance, privacy audience intersection, scheduled investigator/dream passes, revisioned entity wiki pages, 30-day pass undo, and hard-forget. | Periodic consolidation and explicit review prevent raw tool exhaust from bloating context, at the cost of delayed availability until a pass settles new candidates. | [`packages/project/src/memory.ts`](packages/project/src/memory.ts), [`packages/project/src/memory-dream.ts`](packages/project/src/memory-dream.ts), [`packages/project/src/investigator.ts`](packages/project/src/investigator.ts), [`e2e/executive/p4/editorial.test.ts`](e2e/executive/p4/editorial.test.ts), [`e2e/executive/p5/memory.test.ts`](e2e/executive/p5/memory.test.ts) |

## Quick start

**Requirements:** [Bun](https://bun.sh) `1.4.5+` (see [`package.json`](package.json)). No provider API keys are needed to run the typecheck, lint, web build, or deterministic test suites.

```bash
# 1. Install workspace dependencies
bun install

# 2. Run static guards, TypeScript 7 typecheck, Biome lint, secret scan, and doc-ref check
bun run check

# 3. Build the Effect UI web client
bun run build:web

# 4. Run the inbox, model selection, delegation, decision and memory tests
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

For voice on macOS, sign in to Codex locally. Hudson uses the default reasoning model offered by your account and lets Codex choose the realtime voice model. See the [whiteboard guide](docs/whiteboard.md) and [optional overrides](.env.example).

### Running with live agents

The tests use local fixtures for external CLIs. For live work, sign in to your provider or configure its API key. Install and authenticate the CLIs you want to use (Codex, Claude Code or Antigravity). Voice needs a compatible Codex app-server on macOS. Drawing, panning, undo and local storage work offline.

Shared live review uses a local relay and is off by default. The [implementation notes](docs/mission-control/implementation.md) describe its current limits. Credit estimates in [the usage tracker](packages/inference/src/usage.ts) are for budgeting. Your provider determines the bill.

## Repository layout and design notes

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

## Licence

Copyright 2026 Chris Chabot. Hudson is licensed under the [Apache License, Version 2.0](LICENSE).

Bundled third-party code retains its own licences and notices, including [Effect UI](vendor/effect-ui/LICENSE), [the browser](native/browse/LICENSE), [the browser extension](native/browse-extension/LICENSE) and [Codex](packages/agent/vendor/codex/NOTICE). Run `bun run licenses` to check installed dependencies.
