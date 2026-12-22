# Hudson-Hawk: Past-Week Patch Churn & Structural Root-Cause Analysis

> **Status (2026-12-22 — Resolved on `feat/waves-0-3-hardening`):** All 12 Tier 1–3 structural prevention items and every residual defect cataloged below from `076edc34` have been implemented and verified (`bun run check`, `bun run tlc` 30/30 models, `specs/tla/parity-manifest.json` 23/23 witnesses, and E2E verification suites). See the Resolution Map below.
>
> **Scope:** Forensic analysis of all 32 commits on `main` from `2026-12-14` through `076edc34` (`7bb7030c` initial publish on `2026-12-17 19:18` followed by 31 post-publish commits: `12 fix`, `8 docs`, `4 test`, `3 feat`, `3 perf`, `1 refactor`, `1 chore`).

## Resolution Map (Implemented on `feat/waves-0-3-hardening`)

| Roadmap Item | Status | Enforcing Code / Guard / Model |
|---|---|---|
| 1. Unified `ChannelDrainService` + `WakeDeadlineMs` | Done | `packages/channels/src/drain.ts`, `packages/channels/src/algebra.ts`, `packages/channels/src/streams.ts`, `apps/control/src/durable-objects.ts`, `specs/tla/channels/ChannelDelivery.tla`, `e2e/channels/carrier-laws.test.ts` |
| 2. `CustodyAuthority` (`FencedWriteTx`) + split principal IDs | Done | `packages/host/src/custody-authority.ts`, `packages/host/src/ssp/instruction.ts`, `packages/host/src/ssp/studio.ts`, `packages/project/src/move-owner.ts`, `scripts/check-custody-guard.ts`, `specs/tla/teleport/MissionMove.tla` |
| 3. Tagged `LimitPhase` + Scoped `ProbeLease` + discriminated `PolicyView.account` | Done | `packages/inference/src/governor.ts`, `packages/host/src/rp/inference.ts`, `packages/protocol/src/ssp/model-policy.ts`, `packages/app/src/host-settings-models.ts`, `specs/tla/governor/PlanGovernor.tla` |
| 4. Canonical `PresentationArtifactSchema` + `PresentationProjector` + split thread topics | Done | `packages/shared/src/ui-catalog.ts`, `packages/client/src/presentation-projector.ts`, `packages/elements/src/ui-spec-view.ts`, `packages/host/src/session.ts`, `e2e/harness/presentation-pipeline.test.ts` |
| 5. Open-world capability-driven `ModelSelector` | Done | `packages/inference/src/model-selector.ts`, `scripts/check-model-selector-guard.ts`, `e2e/inference/model-selector-open-world.test.ts` |
| 6. Normalized `decision_relations` + live `EXPLAIN QUERY PLAN` guard | Done | `packages/project/src/storage.ts`, `packages/project/src/mission-routing.ts`, `packages/store/src/query-plan-guard.ts`, `e2e/host/sqlite-query-plan-scale.test.ts` |
| 7. Scoped Whiteboard runtime + `VerifiedCodexSession` | Done | `apps/desktop/src/whiteboard/session-gate.ts`, `apps/desktop/src/whiteboard/codex-pipe.ts`, `apps/desktop/src/whiteboard/call.ts`, `apps/desktop/src/whiteboard/standby.ts` |
| 8. `VerifiedBytes` artifacts + `WireEnvelopeTap` MCP ingress | Done | `packages/project/src/artifacts.ts`, `packages/broker/src/mcp/wire-envelope-tap.ts` |
| 9. Production-reachability pass in deadcode scanner | Done | `scripts/deadcode-prod.ts`, `scripts/deadcode.ts` |
| 10. TLA+ parity manifest + all 5 `Release.tla` reproductions | Done | `specs/tla/parity-manifest.json`, `scripts/tlc.ts`, `packages/host/test/release-tla-recovery.test.ts` |
| 11. Scoped test harness, AST test guards, `*.pace.test.ts`, process reaping | Done | `scripts/check-test-guards.ts`, `scripts/test.ts`, `scripts/test-waits.ts`, `e2e/executive/fixtures/host-process.ts` |
| 12. Stepped module-size baselines + live `.good-engineering/state.json` | Done | `scripts/module-size.ts`, `scripts/good-engineering.ts`, `.good-engineering/state.json` |

---

## Executive Diagnosis: The Meta-Pattern

Across 12 bug-fix commits, 4 test-flake commits, and 3 performance patches in 48 hours of post-publish hardening, the same structural fault line appears in every subsystem:

> **Boundary fragmentation + opt-in invariant enforcement.**
>
> Critical invariants — single-writer delivery, retry wake liveness, project custody/pause fencing, multi-harness `ui_render` projection, open-world model capability selection, state-machine recovery, and SQLite query cardinality — are re-implemented per adapter, surface, or runtime instead of enforced once at a typed Effect v4 chokepoint backed by compile-time typestates, AST rules, cross-adapter law suites, and TLA+ liveness specs.

Because invariants are opt-in at each call site rather than unbypassable at the boundary, every new adapter (Slack/Discord/iMessage, Cloudflare Durable Object, Claude/Codex/Antigravity harness), every new caller (`packages/host/src/ssp/instruction.ts`, `packages/project/src/documents.ts`, `packages/project/src/mission-routing.ts`), or every new upstream change (newer provider model slugs, 10k settled decisions, load-53 concurrency) rediscovers the same bug class and attracts another sequential point fix.

---

## Quantitative Churn Hotspots (`7bb7030c..076edc34`)

| File | Total Commits | `fix(` Commits | Churn Signal |
|---|---:|---:|---|
| `scripts/module-size-baseline.json` | 5 | 4 | Global contested ratchet edited on routine bug fixes |
| `packages/channels/src/local-runtime.ts` | 3 | 3 | 1,476 LOC; 3 fixes in 2 hours for streaming delivery |
| `packages/channels/src/stream-repair.ts` | 3 | 3 | Patched in lockstep with `local-runtime.ts` & hosted DO |
| `docs/mission-control/qualification.md` | 3 | 3 | Living log of discovered live/scale defects |
| `e2e/desktop/whiteboard.test.ts` | 3 | 0 | Perf + standby + voice-call churn |
| `packages/channels/src/streams.ts` | 2 | 2 | 954 LOC; volatile delivery state + ledger |
| `packages/channels/src/mirror.ts` | 2 | 2 | Multi-carrier idempotency catch-up |
| `packages/project/src/documents.ts` | 2 | 2 | Custody checks + move-time integrity |
| `packages/protocol/src/harness-models.ts` | 2 | 1 | Closed-world model family resolution |
| `packages/host/src/model-policy.ts` | 2 | 0 | Model admission + `retryAt` plumbing |

---

## The 5 Recurring Patch Clusters & Residual Defects

### Cluster 1 — Channel Streaming Delivery, Idempotency & Hosted/Local Split
- **Commits:** `ee1c9904`, `3dd356d6`, `8da5717d`, `f2877369` (4 sequential `fix` commits in 2 hours).
- **Root causes:** Four uncoordinated delivery/repair loops (`packages/channels/src/local-runtime.ts`, `packages/channels/src/stream-repair.ts`, `apps/cli/src/runner-maint/work-loop.ts`, `apps/control/src/durable-objects.ts`); volatile in-memory `Map`s (`turns`, `heldUntil`, `waiting`) on durable `StreamRecord`; leaky `CarrierFailure` algebra; no liveness invariant requiring `WakeDeadlineMs` for non-terminal states; `packages/channels` excluded from `CLOCKED_PACKAGES` and lacking a TLA+ spec.
- **Residual defect on `076edc34`:** `ChannelGatewayObject.alarm()` in `apps/control/src/durable-objects.ts` still never drains `outboxLedger`, leaving `postAgain()` rows stranded on hosted Durable Objects.

### Cluster 2 — `ui_render` Presentation Pipeline, Multi-Harness Projection, Identity & Live-Stream Coupling
- **Commits:** `2f282d5e`, `0c17141f`, `7e8e0de8`, `aa306448`, `11ec3cf5`, `076edc34` (6 commits in 36 hours).
- **Root causes:** Three disconnected untyped presentation projection paths (`structured` vs `details.uiSpec` `"blob:<sha>"` vs `frontstage-view.ts`); unbranded multi-field `callId`/`row.id` identity fallback + divergent outer keys + `init`-only `spec.state` copy; asymmetric `bindPath`/`$bindState` read/write paths; 40ms ephemeral live deltas multiplexed onto `thread:<id>` committed-entry wake topic (triggering ~450 empty `thread.entries` RPCs/turn); fire-and-forget `void promise.then` (`HtmlRenderFrameMount`) and nested `rAF` focus callbacks outside Effect `Scope`.

### Cluster 3 — Distributed Custody, Mission Moves/Teleport, Read-Time Integrity & Lossy SDK Boundaries
- **Commits:** `192b4a44`, `d071e9ee`, `8669a39f`, `1fa612af`.
- **Root causes:** Unfenced raw SQLite write handles (`missionHome.maintenanceConnection`) bypassing `assertProjectHomeWritableSync` alongside 30+ scattered `placement_state`/`project_meta.status` checks; conflating machine-derived `HostPrincipalId` with stable `OwnerPrincipalId` (forcing an incomplete `OWN_WORK` table list in `packages/project/src/move-owner.ts`); unverified artifact byte reads; untyped JSON bags silently dropping `risks_and_stalls`; monkey-patching MCP `transport.onmessage` to recover `writeOnly`.
- **Residual defects on `076edc34`:** `packages/host/src/ssp/instruction.ts` and `packages/host/src/ssp/studio.ts` still bypass `assertProjectHomeWritableSync`; `OWN_WORK` in `packages/project/src/move-owner.ts` omits `sittings`.

### Cluster 4 — Closed-World Model Catalogues, Absorbing Limit Latches & Imperative Whiteboard Runtime
- **Commits:** `dd690f58`, `e33be1b7`, `8669a39f`, `ab00a5e3`, `d73b52d6`.
- **Root causes:** Closed-world `parseModelVersion`/`MODEL_FAMILIES` regexes and static `NATIVE_OPENAI_MODELS` fallbacks; absorbing limit latches (`recordProbeAnswer()` in `packages/inference/src/governor.ts` had zero production callers — test-only); weak flat optional SSP struct (`PolicyView.account` in `packages/protocol/src/ssp/model-policy.ts`); imperative non-Effect async/timer/subprocess choreography in `apps/desktop/src/whiteboard/`.
- **Residual defects on `076edc34`:** Closed-world checks/slugs remain in `packages/host/src/ssp/project.ts`, `packages/host/src/thread-title.ts`, `packages/host/src/model-policy.ts` (`familyOf(model) !== 'pro'`), mixed-catalogue accounts, and `apps/desktop/src/whiteboard/call.ts` (`'gpt-live-1.2-codex'`); `recordProbeAnswer()` remains dead in production; `rp/inference.ts` `holdState` polls `phase !== 'ok'` without triggering probes; `profile.limitState` can diverge from `inference_governor_limits`.

### Cluster 5 — Load-Sensitive Tests, Unchecked SQLite Scale Cliffs, Monolith Ratchet Friction & Model-to-Code Drift
- **Commits:** `d27b8dae`, `a68e27c0`, `ee855b95`, `01f65f5f`, `8b3b3c51`, `676b636b` + 5-commit meta-churn on `scripts/module-size-baseline.json`.
- **Root causes:** 111.8s grandfathered fixed test waits across 63 files, fixed microtask flushes, non-Scoped HTTP test doubles (`paired-edge.ts`), unpinned crash-subprocess SQLite handles, manual `MEASURES_SPEED`, 257 MB happy-dom failure dumps; no live `EXPLAIN QUERY PLAN` gate over executed SQL and under-seeded scale fixtures (`pace.test.ts` omitted `decision_cards`; `relatedDecisions()` still $O(\text{open}^2)$); 176 oversized modules (36 > 2,000 LOC) + zero-hysteresis global `scripts/module-size-baseline.json` causing reactive 13–32 line splits; 4 of 5 `Release.tla` fixes lack real-code recovery tests while `.good-engineering/state.json` uses static heuristics.

---

## Prioritized 12-Item Structural Prevention Roadmap

### Tier 1 — Immediate High-Leverage Structural Chokepoints
1. **Unified `ChannelDrainService` + `WakeDeadlineMs` Typestate:** Single `@hudson/channels/ChannelDrainService` shared by local runtime, CLI work-loop, and CF `ChannelGatewayObject` (fixing the DO `alarm()` drain bug). Non-terminal `DeliveryOutcome` requires `WakeDeadlineMs`. Durable CAS-fenced leases/backoff replace volatile `Map`s. Two-phase `CarrierEffect` algebra + cross-carrier law suite + `specs/tla/channels/ChannelDelivery.tla` + add `packages/channels` to `CLOCKED_PACKAGES`.
2. **`CustodyAuthority` Service (`FencedWriteTx`) + Branded `HostPrincipalId` vs `OwnerPrincipalId`:** Replace raw `maintenanceConnection` writes with `@hudson/host/CustodyAuthority.withHomeWrite(projectId, capability, fn)` gated by `Match.exhaustive` capability tables (`Active`, `Paused`, `DrainingRunnerFinish`, `Moved`), fixing `instruction.ts` and `studio.ts`. Ban raw `placement_state`/`project_meta.status` SQL outside `CustodyAuthority` in `scripts/check.ts`. Split `OwnerPrincipalId` from `HostPrincipalId` (eliminating `OWN_WORK` and fixing `sittings`). Extend `MissionMove.tla` with `DrainingRunnerFinish`.
3. **Tagged Typestate `PlanGovernor` + Scoped `ProbeLease` + Discriminated SSP Projections:** Replace flat nullable limit fields + mutable `internal.probing` with persisted `LimitPhase = Ok | Limited(resetAtMs, nextProbeAtMs) | Probing(probeId, deadlineMs) | Unavailable(nextProbeAtMs, attempts)`. `ProbeLease` uses `Effect.acquireRelease` to force explicit `ProbeOutcome` settlement (deleting dead `recordProbeAnswer()`). Wake held threads in `rp/inference.ts` when `probeDue` becomes true. Make `PolicyView.account` a `Schema.Union` of `Schema.TaggedStruct`s rendered with `Match.tagsExhaustive`. Add `specs/tla/governor/PlanGovernor.tla`.
4. **Canonical `PresentationArtifactSchema` + Single `PresentationProjector` + Split PubSub Topics:** One typed `PresentationArtifactSchema` + `@hudson/client/PresentationProjector` across direct, Claude, Codex, and Antigravity harnesses (with a cross-harness replay matrix). Branded `ToolCallId`/`PresentationKey` + unified overlay-state `HudsonUiSpecHost`. Normalize `bindPath` -> `$bindState` once at decode into an atomic `ControlBinding` lens. Split `thread.committed:<id>` from `thread.live:<id>`. Bind sanitization & focus to Effect `Scope` (`FiberHandle` + `FocusCoordinator`) with AST ban on fire-and-forget `void promise.then` in `packages/elements`.

### Tier 2 — Architectural & Scale Hardening
5. **Open-World Capability-Driven `ModelSelector` Service:** Consolidate model selection into `@hudson/inference/ModelSelector` querying live catalogue capabilities and returning branded `OfferedModelSlug`. Ban `MODEL_FAMILIES`/`parseModelVersion`/`NATIVE_OPENAI_MODELS` imports outside `model-selector.ts` and literal model slugs in host/desktop runtime via `scripts/check.ts` + open-world e2e matrix.
6. **Live `EXPLAIN QUERY PLAN` Interceptor + Normalized `decision_relations` Edge Table:** Normalize `decision_cards.body_json $.related` into indexed `decision_relations(from_decision_id, to_decision_id)`. Add a test-only `SqliteConnection` Layer running `explainQueryPlan()` on every distinct executed SQL against a Schema-derived 10k-row realistic corpus (checking child-table population ratios) and failing on unallowlisted `SCAN` / `CROSS JOIN` / `USE TEMP B-TREE`.
7. **Effect v4 Scoped Whiteboard Runtime + `VerifiedCodexSession` Token:** Move `apps/desktop/src/whiteboard/` onto `Effect.acquireRelease`, `Scope`, `Clock`, `SynchronizedRef`, and structured concurrency (`Effect.all` DAG). Require a branded `VerifiedCodexSession` token from `CodexSessionGate` before any call/standby/voice action. Add `apps/desktop` & `packages/inference` to `CLOCKED_PACKAGES`.
8. **Branded `VerifiedBytes` Artifacts & Typed `WireEnvelopeTap` MCP Ingress:** Require hash-verified `VerifiedBytes` union at artifact read boundary; replace `transport.onmessage` monkey-patching with a Scoped `WireEnvelopeTap` ingress adapter; strict branded BFF/settlement schemas.

### Tier 3 — Verification & Guardrail Meta-Upgrades
9. **Production-Reachability Pass in `scripts/deadcode.ts`:** Distinguish production callers from `test/`-only callers so state-machine transition methods with zero production reachability fail `bun run check`.
10. **Machine-Checked TLA+ Witness-to-Reproduction Parity Manifest:** Add `specs/tla/parity-manifest.json` checked by `scripts/tlc.ts --check-parity` and close the 4 open `Release.tla` code reproductions (`preparedIsTrial`, `bootRecovers`, `activateBeforeRollback`, `recoverRestarts`).
11. **Scoped `TestHarness`, GC-Pinned `CrashFixture` & DOM/Perf AST Guards:** `Effect.acquireRelease` + `FiberSet` shutdown barriers; `CrashFixture` pinning handles on `globalThis` + `Bun.gc(true)` before ready signal; AST rules banning `flushMicrotasks + setTimeout` and raw `expect(Element)`; `*.pace.test.ts` naming replacing manual `MEASURES_SPEED`; wait-baseline burn-down ceiling. Also fix orphan `browse-relay` headless Chrome and `hh-p020-recover-trial-*` daemon leaks on test teardown/interrupt.
12. **Per-Package Stepped Module-Size Baselines + Evidence-Computed `.good-engineering/state.json`:** Replace single global exact-line `scripts/module-size-baseline.json` with per-package baselines (`packages/<pkg>/.module-size.json`) with 50-line step-down hysteresis + anti-gaming guard against <40-line single-caller splits; compute `.good-engineering/state.json` directly from real check/flake telemetry.
