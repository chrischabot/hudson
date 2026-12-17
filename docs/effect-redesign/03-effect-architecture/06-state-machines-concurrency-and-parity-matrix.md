# System-Wide Layers, State Machines, Concurrency & 100% Parity Traceability Matrix

**Blueprint 06 (Phase 3 Master Integration · Rev 3 — Post-CR2b & Post-CR3a Ring-Order Aligned) · Author: Gemini (XHigh) · Cross-Reviewed: the primary reasoning model (XHigh) · Date: 1 December 2026**  
> **Greenfield Clean-Slate v1 Amendment (`ADR-E11`):** Following owner approval to retire vendored Pi/Chord tarballs and legacy DB/wire compatibility shims, [Phase 6 Synthesis §1 & §4](../05-pi-and-ui-native-ports/05-combined-impact-optimization-and-onion-update.md) supersedes the legacy-compatibility clauses below (external Pi runner, legacy Chord stateful dictionaries, and old-peer `dataBase64` wire fallback) while retaining 100% of user journeys, durability cuts, and the 25-package DAG.  
**Purpose:** Integrates [Blueprint 01 (Core & Store)](01-effect-v4-core-layers-protocol-store.md), [Blueprint 02 (Agent, Runner & Harnesses)](02-agent-runner-inference-and-harnesses.md), [Blueprint 03 (Host, Broker, Moves & Hub)](03-host-broker-sandboxes-moves-and-hub.md), [Blueprint 04 (Project, Chief, Memory, Events & Channels)](04-project-chief-memory-events-and-channels.md), and [Blueprint 05 (Client, Effect UI, Multi-Frontend & Shells)](05-effect-ui-client-and-multi-frontend.md) into a single conflict-free contract — incorporating all resolutions from [CR2 (BP05)](reviews/cr2-bp05-review.md), [CR2 (BP01–04)](reviews/cr2-bp01-04-review.md), and [CR2b (Final Sign-Off)](reviews/cr2b-bp05-06-signoff.md).

---

## 1. Unified 25-Package Workspace DAG & Direct-Import Allowlist (`N5`, `N7`)

Every package and target compiles under `strict: true` and `exactOptionalPropertyTypes: true` against pinned **`effect@4.1.7`** (`Context.Service`, `Layer.effect`, `Effect.acquireRelease`, `Effect.forkScoped`, `FiberSet`, `Schema.TaggedError`, `Schema.TaggedStruct`, `Schema.TaggedUnion`, `effect/cli`) and **`Effect-TS/ui@9a74c8278e18ceea2ef0aa153d1b78fb69a8694a`**. All Effect `Context.Service` lookup keys follow ONE canonical standard: **`@hudson/<package>/<ServiceName>`** exported from the owning package (`N7`; unrelated protocol domain strings, schema tags, and UI atom display names keep their existing identifiers).

The active workspace after `[DIR-01]` comprises **21 runtime workspace packages** (`@hudson/ui-swift-bridge` was retired when `[DIR-01]` resolved `ADR-E08` in favor of Thin Electron; `@hudson/config`, `@hudson/fixtures`, and `@hudson/testkit` remain non-runtime test/config roots), plus **9 application roots** (`apps/{cli,desktop,web,mobile,control,update,telemetry,site,workbench}`), **2 verification/native roots** (`e2e/`, `native/`), and the **built-ins-only OS launcher** (zero runtime package dependencies).

### 1.1 Authoritative Direct-Import Allowlist (Enforced by Post-Migration `scripts/check-deps.ts`)

Transitive reachability NEVER substitutes for a direct import allowlist. Every package may directly import ONLY the workspace packages listed in its row:

| Workspace Package (25 Total) | Classification | Permitted Direct Workspace Imports | Forbidden / Role Guards |
| --- | --- | --- | --- |
| `@hudson/config` | Build/tooling | *(none)* | Build & TS config only; never imported at runtime |
| `@hudson/protocol` | Runtime core | *(none)* | Zero workspace deps; pure Effect Schema `R24` + wire/crypto/trust/keeper/arbiter |
| `@hudson/shared` | Runtime core | `protocol` | Pure utilities, `Timing`, `RingQueue`, `Coalescer`, SQL/outbox `R5`/`R25`, `R28`, UI catalog |
| `@hudson/events` | Runtime domain | `protocol`, `shared` | Civil schedules `R9`, triage, event folds |
| `@hudson/store` | Runtime storage | `protocol`, `shared` | Bun SQLite/FFI adapters strictly under Bun role roots; zero UI/daemon |
| `@hudson/policy` | Runtime policy | `protocol`, `shared` | Guard, access, spend, halt; DB/audit/decide injected as ports |
| `@hudson/telemetry` | Runtime obs | `protocol`, `shared`, `store` (subpaths) | Logs, `AuditLedger`, `Redactor`, `Doctor`, OTLP, product telemetry |
| `@hudson/inference` | Runtime infer | `protocol`, `shared`, `store` (subpaths) | SIWC, custody, governor, SSE stream, `R28` `decide()` |
| `@hudson/channels` | Runtime gateway | `protocol`, `shared`, `events` | Cloud + Bun channel adapters on separate entry points |
| `@hudson/project` | Runtime project | `protocol`, `shared`, `events`, `store`, `telemetry` | Deterministic home, Chief, AD-29 memory, Design 15 |
| `@hudson/agent` | Runtime agent | `protocol`, `shared`, `store`, `inference`, `policy` | 5-layer composer, 93 tools, BM25, compaction, lazy QuickJS |
| `@hudson/broker` | Runtime broker | `protocol`, `shared`, `store`, `telemetry`, `policy` | BP/1, MCP, Rust browse client, computer, 1Password, commerce |
| `@hudson/runner` | Runtime peer | `protocol`, `shared`, `agent`, `inference`, `store`, `policy`, `telemetry` | Pinned Pi Durable + AD-46 external harnesses; zero UI/hub/daemon |
| `@hudson/host` | Runtime daemon | `protocol`, `shared`, `events`, `store`, `policy`, `telemetry`, `inference`, `channels`, `project` | Spawns `runner` & `broker` as compiled executables (imports protocol/launch descriptors ONLY, never their `main`!) |
| `@hudson/hub` | Workerd edge | `protocol`, `shared`, `events`, `channels` | Zero Bun, zero `host`/`runner`/`store`/`project` imports |
| `@hudson/client` | Client core | `protocol`, `shared` | Zero React, zero DOM globals, zero TanStack, zero `@effect/ui` |
| `@hudson/platform` | Shell facade | `protocol`, `shared`, `client` (link port) | Web, Electron, Mobile, TUI capability ports (`web-local` stays sandbox-free) |
| `@hudson/ui-logic` | UI core (new) | `protocol`, `shared`, `client` | Host-neutral `@effect/ui` core ONLY; zero `@effect/ui/html`, `@effect/ui-kit`, `@effect/ui-opentui`, `@effect/ui-native`, DOM, or Node/Bun |
| `@hudson/ui` | HTML primitives | `protocol`, `shared` (tokens/types) | ONLY package importing `@effect/ui-kit`; `@effect/ui/html` + Tailwind v4; zero `client`, zero React |
| `@hudson/elements` | HTML elements | `protocol`, `shared`, `ui` | `@effect/ui/html` + scoped imperative `Mount` engines; zero `client`, zero `@effect/ui-kit` raw primitives, zero React |
| `@hudson/app` | HTML app root | `protocol`, `shared`, `client`, `platform`, `ui-logic`, `ui`, `elements` | Binds Tier 1/2/3 for Desktop, Web, Mobile HTML shells; zero React |
| `@hudson/ui-tui` | TUI root (new) | `protocol`, `shared`, `client`, `platform`, `ui-logic` | `@effect/ui-opentui`; lazy-loaded ONLY on `hudson tui` |
| `@hudson/fixtures` | Test data | `protocol`, `shared` | Zero production imports into fixtures |
| `@hudson/testkit` | Test doubles | Runtime packages as needed for boundary doubles | Zero production package may import `testkit` or `e2e` |

```mermaid
flowchart BT
  protocol["@hudson/protocol"]
  shared["@hudson/shared"]
  events["@hudson/events"]
  store["@hudson/store"]
  policy["@hudson/policy"]
  telemetry["@hudson/telemetry"]
  inference["@hudson/inference"]
  channels["@hudson/channels"]
  project["@hudson/project"]
  agent["@hudson/agent"]
  broker["@hudson/broker"]
  runner["@hudson/runner"]
  host["@hudson/host"]
  hub["@hudson/hub (Workerd)"]
  client["@hudson/client"]
  platform["@hudson/platform"]
  uilogic["@hudson/ui-logic"]
  ui["@hudson/ui (@effect/ui-kit)"]
  elements["@hudson/elements"]
  app["@hudson/app"]
  uitui["@hudson/ui-tui (OpenTUI)"]

  shared --> protocol
  events & store & policy & client --> shared
  telemetry & inference --> store
  channels --> events
  project --> events & store & telemetry
  agent --> store & inference & policy
  broker --> store & telemetry & policy
  runner --> agent & inference & store & policy & telemetry
  host --> project & telemetry & inference & policy & channels
  hub --> channels & events
  platform --> client
  uilogic --> client
  elements --> ui
  app --> client & platform & uilogic & ui & elements
  uitui --> client & platform & uilogic
```

*(Non-runtime workspace roots: `@hudson/config`, `@hudson/fixtures`, `@hudson/testkit`, `e2e/`, `native/`, built-ins-only launcher, and `apps/{cli,desktop,web,mobile,control,update,telemetry,site,workbench}` sit strictly outside the runtime package DAG above. Existing repository `AD-52` checks stay active until the migration adopts this allowlist.)*

---

## 2. Canonical Cross-Blueprint Resolutions Locked (`N1`–`N10`, Post-CR2b Refined)

| ID | Canonical System-Wide Rule (Authoritative Across BP01–BP05) |
| --- | --- |
| **`N1`** | **Monotonic Time & Ordering:** Subtract same-clock `bigint` nanosecond readings (`const deltaNs = endNs - startNs`) **before** converting intervals to floating-point milliseconds (`Number(deltaNs) / 1_000_000`). Do NOT convert raw absolute nanoseconds >`2^53` directly to float before subtracting (adjacent nanosecond values coincide past 104.25 days of monotonic magnitude). Document float-ms resolution/ties on numeric APIs and use explicit monotonic sequence numbers whenever strict total ordering is required. |
| **`N2`** | **`R24` Strict/Loose Schema Policy:** Construct `args(fields)` as a closed struct with node-local excess-key rejection that preserves closed decoded/encoded TypeScript types (erasing any rest index signature and avoiding per-key `Record` cloning on strict hot paths), while preserving mixed strict-in-loose and loose-in-strict nesting, original error paths, and frozen published JSON schemas. On `stored(fields)`, note `effect@4.1.7` (`internal/record.ts`) already defines own data properties safely for `__proto__`; preserve baseline key treatment (do NOT apply a blanket ban on `constructor`/`prototype` that breaks loose records), test exact forwarded bytes, and use safe own-property writes (`Object.defineProperty` / null-prototype maps) at downstream merges. |
| **`N3`** | **External Harness Interrupt Discipline:** Owner turn interrupts invoke `ExternalSession.interruptTurn()` and drain `runTurn` inside a separately owned turn scope (NEVER by aborting the sole stream observer prematurely), with a bounded escalation path (`SIGTERM → grace → SIGKILL`). Flush pending `deferredCommit` (thinking then text) and join any in-flight commit before close. Preserve bootstrap ownership of `hudson.run_end` (`emitRunEndEntry: false` on task; NEVER append a duplicate `run_end` inside a stream finalizer). Exercise EOF, missing terminal frame, signal failure, and SIGKILL between flush and settlement. |
| **`N4`** | **Authoritative Compaction & Working-Window Ceilings (`AD-10`, `R30`):** Standardize identically across `BP01`–`BP04`: **(1) Working window** = `min(modelWindow, zstdConfirmed ? 272_000 : 200_000)` on **both** branches (preserving models smaller than 200k and absent/invalid model handling); **(2) Calibrated hard admission** = `tokens >= calibratedCeiling OR tokens > role.hard` where `calibratedCeiling` is `200_000` normally and **`217,000`** on the confirmed-compressed path; **(3) Soft background admission** = strict `tokens > role.soft`; **(4) Role table (target / soft / hard / tail)** = Staff `35k/115k/180k/15k`, Reader `35k/150k/200k/15k`, Manager `20k/60k/100k/8k`, Chief `15k/45k/80k/6k`, Errand `10k/30k/60k/4k`; preserve Pi reserve/background overrides and separate R30 freshness checks. |
| **`N5`** | **Unified Workspace DAG:** Adopt §1.1 across ALL blueprints (`@hudson/client`, `@hudson/ui-logic`, `@hudson/ui`, `@hudson/elements`, `@hudson/app`, `@hudson/ui-tui`; `@hudson/ui-swift-bridge` retired in `[DIR-01]`). |
| **`N6`** | **Dual SQLite Execution Topology (`ADR-E07`):** Split `StoreLive` into **(a) `HostStoreWorkerLive`** (dedicated Bun `Worker` thread routing `host`, `project`, and `account` stores, with per-file waiting priority that cannot preempt an already executing synchronous SQL op, plus independently locked `policy.sqlite` under `policy.sqlite.writer.lock` and attached transactions) and **(b) `ThreadStoreLive`** (runner main-thread fenced writer keeping same-handle query-only reads where permitted, separate-PID `IsolatedReaderLive` (`sqlite-reader`) for independent `quick_check`/`VACUUM INTO`, and required `TRUNCATE` checkpoints at export/close). Because `PASSIVE` checkpoints alone cannot guarantee a 10 s heartbeat under stalled disk I/O, enforce measured pause telemetry, the 32 s watchdog, and safe recovery. |
| **`N7`** | **Service Tag Standard:** All Effect `Context.Service` lookup keys use `@hudson/<package>/<ServiceName>`, exported from their owner and resolved via provider Layers (protocol domain strings, schema tags, and atom display names stay untouched). |
| **`N8`** | **Negotiated `browser-frame-bytes.v1` Live-View Extension:** Two-sided `hello` negotiation standardized on `image/jpeg` for v1 (matching `BP01`, `BP03`, and `browser-stream.ts#L605`; any future WebP requires explicit MIME negotiation). Specify `SNAP`/`UPD` header/body validation, SID/cursor/ACK, encoded/decoded size caps, reconnect/downgrade, metadata-only deltas, latest-frame coalescing, multi-viewer fan-out, slow readers, explicit transfer detachment (transferring an `ArrayBuffer` detaches the sender, so multi-viewer fan-out retains/copies appropriately before transfer, and Noise encryption produces new ciphertext bytes), plus full mixed-version fallback to inline `dataBase64` + hash/size blob-read. |
| **`N9`** | **Channel Outbox Persisted States & Ambiguous Delivery (`AD-32`):** Gateway ledger owns pre-send claim/digest; persisted states match `packages/channels/src/outbox.ts#L88` verbatim: **`queued`, `sending`, `sent`, `abandoned`** (do NOT invent stored `unknown`/`failed` states!). Mask interruption during post-call receipt persistence. A crashed Worker cannot transition on eviction — recovery reads `sending`, checks listener receipts and recent carrier messages, and on a non-idempotent miss may post with literal `(may be a duplicate)`, preserving rate-limit backoff, 24 h abandonment, and owner-visible error reporting. |
| **`N10`** | **Granular Baseline Qualification & Gap Ledger:** Split all 14 independently closeable baseline gaps/pending qualifications in §5.3 below, correcting `steerActiveInference` vs `websocket.ts` `steer` (`models/hudson.ts#L114`) and classifying daemon `251.3 / 274.0 MB` accurately as **within** the `300 MB` daemon ceiling. |

---

## 3. Process Isolation vs. Durable Recovery & Concurrency Contract

Effect fiber scopes govern **in-process resource disposal** (sockets, handles, subscriptions, DOM mounts); durable authorities govern **cross-process survival and recovery**:

| Runtime Domain | Process / Host Model | Durable Authority & Fence | Recovery Behavior on Process / Scope Loss |
| --- | --- | --- | --- |
| **OS Launcher** | `launchd` / `systemd` / built-ins-only launcher | Release pin, trial journal, synced pretrial `host.sqlite` snapshot | Restarts daemon from service state; rolls back broken candidate before opening admission (`UJ-21`). |
| **Host Daemon** | Compiled Bun (`hudson daemon`) | `HostStoreWorkerLive` (`host`/`project`/`account` DBs) + `policy.sqlite.writer.lock` + R7 daemon lease | Swap detaches runner links without killing running turns; restart recovers pending removals, schedules, custody, and surviving runners. |
| **Loaded Thread Writer** | Dedicated compiled Bun (`hudson runner`) | 3-layer fence: `flock(thread.lock)` + SQLite `writerEpoch` + Arbiter `placementEpoch`; Pi Durable journal | Reopening runner replays Pi journal & request/effect ledgers across all 9 SIGKILL cuts; stale writer gets `Superseded`. |
| **Isolated SQLite Reader** | Short-lived child (`hudson sqlite-reader`) | Read-only OS process separate from writer PID (Linux `close()`-drops-`fcntl` safety) | Dead reader is reaped & reopened cleanly; never modifies writer DB or holds writer lease. |
| **Capability Broker** | On-demand compiled Bun (`hudson broker`) + Rust `hudson-browse` + macOS `helper` | Broker SQLite (18 migrations), request/round/task/payment/website ledgers | Crashed broker restarts on demand; unfinished calls reconcile from committed `admitted`/`running` rows before any retry. |
| **Cloudflare Edge DOs** | Workerd (`apps/control`, `apps/update`, `apps/telemetry`) | DO SQLite + WebSocket hibernation attachments (`<=16,384 B`) + single R10 alarm + R2/D1 | Evicted isolate reconstructs state strictly from SQLite & socket attachments on next wake; ZERO idle fibers or timers. |
| **Desktop / Web / Mobile Client** | Desktop: Electron Main + Utility (shared links/Hub/directory/notices) + per-window Renderers; Web/Mobile: tab/WebView (no utility process) | `hudson-user` v3 (outbox/drafts/visits/attention/receipts) + per-account Web Lock (or SQLite `election_generation`-fenced lease in TUI/Swift) | Closing modal/tab/window drops volatile fibers; surviving/reopened window acquires lock/lease and reconciles persisted `requestId`s. **Volatile fallback mode** cannot survive process exit prior to receiver receipt! |
| **Presentation Views & Mounts** | `@effect/ui` Components (`HTML` / `OpenTUI` / `SwiftUI`) | Ephemeral view state; private queries bound client-only with `restore: false` & `idleTimeToLive` | Unmount / cover / account-switch disposes queries, workers, GPU contexts, and DOM/native handles cleanly (`ADR-E10`). |

### Bounded Buffers, Byte Accounting & Interruption Masking
- **Item vs. Byte Caps:** Effect `Queue.bounded` caps **item counts** only, and Hudson's `R29` `RingQueue` caps **slot counts** only (no intrinsic byte counter). Every variable-size queue/ring MUST wrap an explicit **byte-reservation ledger** (reserve bytes before enqueue, release on dequeue/eviction/failure), keep a dedicated control-frame reserve so bulk data never starves ACKs/cancels, define explicit overflow recovery (cursor replay/resnapshot for replaceable display; backpressure/wait for lossless commands/PTY), and track single-owner vs. copied buffer lifetimes across async writes.
- **PubSub Discipline:** Use bounded `PubSub` strictly for transient wake hints backed by a durable cursor/table; a missed hint always recovers from the authoritative head.
- **Continuous Receipt Barrier:** Keep network/process I/O interruptible; once an effect returns a result OR enters a local SQLite transaction, run the **effect-result → durable-receipt commit** transition inside `Effect.uninterruptible` (while explicitly specifying post-crash reconciliation for the unavoidable window between an external network effect succeeding and the local receipt fsync finishing!).

---

## 4. Unified State Machine Compendium (Zero Broken Links, Full Guard/Recovery Semantics)

*(All state transitions below use slash/comma formatting without unescaped pipe characters so Markdown tables render cleanly with 4 intact columns.)*

| State Machine | States, Guards & Optional Branches | Durable Commit Authority & Replay Key | Owner Blueprints |
| --- | --- | --- | --- |
| **Thread Placement & Teleport (`AD-21`, `UJ-09`)** | `M0 Preflight → M1 Intent → M2 Quiesce & Carry → M3 Snapshot → M4 Transfer → M5 Verify → M6 Hand Over → M7 Activate → M8 Clean Up` (+ `M9` post-cleanup observation). Cancel before begin sent retains `E`; uncertain begin queries arbiter; confirmed pre-release cancel returns `S` at `E+1`; post-`M6` release recovers forward only to `D` at `E+1`. | **Arbiter CAS (`M6`)** committing `settled(D, E+1)` keyed by `(migId, accountId, threadId, E, digest)`. Silence never transfers ownership. | [BP01](01-effect-v4-core-layers-protocol-store.md#noise-trust-keeper-and-arbiter) · [BP03](03-host-broker-sandboxes-moves-and-hub.md#teleport-state-machine-ad-21-uj-09) |
| **Pi Durable Turn & 9 SIGKILL Cuts (`AD-01`)** | `idle → prepare → request/stream/poll → commit assistant & tool slots → beforeTool → execute → afterTool → afterTools (steer/write placement) → generate/yield/finish → afterRun drain`. Optional branches: hold, retry, compaction, abort. | **Fenced `thread.sqlite` writer tx** (`flock`, `writerEpoch`, `placementEpoch`) + Pi task/entry journal keyed by `requestId` & `taskId`. | [BP02](02-agent-runner-inference-and-harnesses.md#runner-and-the-pi-journal) |
| **External Harness Task (`AD-46`, `UJ-25`–`28`)** | Happy path: `idle → auth/spawn → persist process identity → runTurn stream (40 ms / 4,096 UTF-16 deferredCommit) → terminal event → bootstrap run_end → idle`. Optional concurrent branches: `steer` drain (starts post-first-nonterminal), `interruptTurn` (drains to terminal in separate scope before `SIGTERM`/`SIGKILL`), idle harness switch capsule. | **Pi `hudson.external_run` task + `hudson.harness` v1 doc**; bootstrap owns `hudson.run_end` (`emitRunEndEntry: false`); orphan sweep checks `{pid, pgid, bootId, processStart, runTag}`. | [BP02](02-agent-runner-inference-and-harnesses.md#external-harnesses-and-native-mounts) |
| **SIWC Sign-In & Refresh (`AD-07`)** | Sign-in: `pending → exchanging → completed, failed, cancelled, expired, interrupted`. Custody transfer: `active → freeze (>=20 min readiness) → successor first rotation commits turnover → retire`. Lease: `HPKE seal → install E+1 → renew at expiry-12m±1m → revoke`. | **Protected host/self-kept credential store** keyed by `(profileId, attemptId, generation)`; single refresh flight per session; CAS generation check before promote. | [BP02](02-agent-runner-inference-and-harnesses.md#subscription-inference) |
| **Policy Guard, Held Call & Stop (`AD-23`, `AD-36`–`38`)** | Local snapshot (`<50 µs` tool / `<150 µs` shell) → `allow, never, rule(deny/ask/notify), pattern → Judge (6 msgs, 6 s) → held(rev=1, 7 d TTL)`. Answer CAS: `open → allow_once, allow_always(grant), deny, expired`. `withEffect`: `lookup → claim nonce → barrier → execute → settle/unknown`. | **`thread.sqlite` (`hudson.held` + SQL) & `policy.sqlite`** (`policy.sqlite.writer.lock`) keyed by `(threadId, taskId, actionDigest, rev)`. | [BP01](01-effect-v4-core-layers-protocol-store.md#access-actions-and-the-stop-path) |
| **Container & Remote Sandbox (`AD-19`, `AD-49`, `AD-50`)** | Container observed: `requested → creating → bootstrapping → running ↔ stopping/stopped/starting → failed, lost, destroying → destroyed`. Sandbox: `requested → provisioning → bootstrapping → running → pausing/paused → resuming, turning_over (70/85/90%), releasing → released, lost, destroyed`. | **Parent host store (host-kept) or SandboxKeeper DO + Account Arbiter (self-kept)** keyed by `(sandboxId, epoch, opId)`; revival requires provider death proof + `E+1`. | [BP03](03-host-broker-sandboxes-moves-and-hub.md#executionenvironment) |
| **Release Swap & Rollback (`R20`, `UJ-21`)** | `staged → stopping (swap old daemon; runners stay alive) → candidate trial (admission closed) → prepared → launcher commit (opens service)`; fault branch: `crash/timeout → restore pretrial host.sqlite → start previous binary → reconnect runners`. | **OS launcher trial journal + synced pretrial snapshot** keyed by `(trialId, releaseVersion)`. | [BP03](03-host-broker-sandboxes-moves-and-hub.md#recovery-upgrade-export-and-os-service) |
| **Project Seat, Work & Event Wake (`AD-26`–`31`, `D15`)** | Seat: `proposed → onboarding → active ↔ paused, replacing(gen+1) → retiring → retired → archived`. Event group: `open, snoozed, assigned, resolved, muted` (storm >50/min, overflow 5,000). Wake: `admit → freeze batch → submit(steer/followUp) → settle`. | **ProjectHome / AccountHome synchronous SQLite savepoint** keyed by `(causeKey, expectedVersion)` & `(target, class, seqLo, seqHi)`. | [BP04](04-project-chief-memory-events-and-channels.md#deterministic-project-and-account-homes) |
| **Channel Outbox & Card CAS (`AD-32`, `UJ-12`, `N9`)** | Outbox persisted states: `queued → sending → sent, abandoned` (24 h horizon); crashed Worker leaves `sending`, recovery checks listener/recent messages and on non-idempotent miss posts with `(may be a duplicate)`. Card: `stage sealed copy → button/reply/classifier(>=0.85) → authority CAS (1 winner) → edit copies / follow-up`. | **ChannelGateway durable job ledger + target thread/project interaction CAS** keyed by `(bindingId, contentDigest, platformMsgId)` & `channel-answer` ID. | [BP04](04-project-chief-memory-events-and-channels.md#ad-32--the-chief-across-channels) |
| **Client Link Race & SSP Cutover (`M18`, `H6`)** | Link: `idle → connecting (serial unix→ssh→lan→rtc + 500 ms delayed Hub; 1st success wins, terminal refusal aborts) → live ↔ reconnecting, waiting, blocked`. Cutover: `attach candidate → hello → reissue active SIDs → stage frames until SNAP/END on all SIDs → atomic port flip` (failure keeps old port live). | **HostLink race `Deferred` + `SspSession` candidate-activation gate** keyed by `(hostId, sessionEpoch, sid, cursor)`. | [BP05](05-effect-ui-client-and-multi-frontend.md#21-transport-link-selection--zero-drop-ssp1-session-continuity-h6-m18) |
| **Client Durable Intent & Outbox (`M18`, `B2`, `B5`)** | `modal intent → duplicate guard → atomic hudson-user commit (queued + matching draftRev clear) → Web-Lock / generation-fenced SQLite lease CAS claim (sending, uncertainty saved before send) → applied, uncertain (reconcile same requestId), conflict, restored (6 connected no-delivery), failed`. Exceptions: direct secret RPC (re-entry on abort), volatile mode (accepted only on receiver receipt), store erasure (wipe marker). | **`hudson-user` v3 transaction + per-account Web Lock / SQLite `election_generation` lease** keyed by `(accountId, hostId, target, requestId)`. | [BP05](05-effect-ui-client-and-multi-frontend.md#31-durable-command--receipt-architecture-b2-adr-e10) |
| **Transcript Window Projection *(Read Projection, Not a Write Linearizer)* (`ADR-E05`, `B3`, `B4`)** | `wire #window (Chord immutable) → Pi segments #latest + Two-Sided Versioned Dependency & Reverse Index → fenced buildRows slice → h.lazy settled rows + isolated UiAtom.family live tail` (invalidated whenever later page/result/`run_end` arrives or `historyGeneration` bumps). | **Fenced read identity `(hostId, placementEpoch, conversationId, historyGeneration)`**; private transcripts client-only with `restore: false` & `idleTimeToLive`. | [BP05](05-effect-ui-client-and-multi-frontend.md#23-boundary-preserving-windowed-projection--memory-discipline-b3-b4-h2-h4-adr-e05) |

### Additional Critical State Machine Cross-Reference Index
- **Project Proof Import, Report Freeze & `work_owner_accept`:** [BP04 §064](04-project-chief-memory-events-and-channels.md#064--proof-and-owner-acceptance)
- **Inference Governor Priority Queues, Pacing & Limit Probes:** [BP02 §Subscription inference](02-agent-runner-inference-and-harnesses.md#subscription-inference)
- **Hub Pairing (`open → committed → revealed → welcomed`), Passkey Discovery & Sealed Mailbox:** [BP03 §Hub and edge services](03-host-broker-sandboxes-moves-and-hub.md#hub-and-edge-services-ad-13-ad-16-ad-17)
- **Commerce `PurchaseEnvelope` & Deterministic Website Jobs:** [BP03 §Purchases and adjacent broker capabilities](03-host-broker-sandboxes-moves-and-hub.md#purchases-and-adjacent-broker-capabilities)
- **Owner Export, Verified Backup/Restore & Offline Account Erasure (`UJ-22`):** [BP01 §Store](01-effect-v4-core-layers-protocol-store.md#durable-history-migrations-and-exports) · [BP03 §Recovery](03-host-broker-sandboxes-moves-and-hub.md#recovery-upgrade-export-and-os-service)

---

## 5. Complete 100% Parity Traceability Matrix & Granular Qualification Ledger

### 5.1 Quantitative Atlas Denominators (Kept Strictly Separate From Passing Runtime Proofs)

| Denominator Category | Audited Baseline Scope | Responsible Blueprint / Subsystem Owner | Required Runtime Proof Mechanism |
| --- | --- | --- | --- |
| **Source Atlas Coverage** | **3,838 / 3,838** non-test production files across 26 atlas shards (scanner coverage at baseline checkout, NOT yet runtime port proof) | `BP01` (`M01`–`M04`, 565), `BP02` (`M05`–`M09`, `M26`), `BP03` (`M10`–`M13`, `M16`, `M23` workers, `M24`), `BP04` (`M14`, `M15`, `M17`, 562), `BP05` (`M18`–`M23` CLI/site) | File-to-owner join & differential replay/corpus gates per Onion Ring (`04-optimization-and-onion-plan/03-onion-implementation-and-benchmark-roadmap.md`) |
| **Verification & Test Infrastructure (`M25`)** | 147 Testkit entries, workbench fixtures, crash matrix, protocol corpora, 9 registered budgets (`config/budgets.json`) | **Owned by `@hudson/testkit`, `@hudson/fixtures`, `apps/workbench`, `bench/`, `e2e/`** (coordinated across `BP01` §1 & Onion Roadmap Rings 0–6B) | Replay cassettes (`R19`), physical SIGKILL drivers, `bench/lib` JSON reports, cross-shell M3.34 workbench |
| **Architecture Decisions & Shared Blocks** | **54 / 54** ADs (51 preserved; `AD-24`, `AD-25`, `AD-52` replaced by `ADR-E01`–`E10`) · **31 / 31** `R1`–`R31` blocks | `BP01` §2 (`R1`–`R31` single owners) + `BP01`–`BP05` | Static DAG/shared-block checks + ADR closure matrix (`BP05` §7.1) |
| **Model-Facing Prompt & Tool Surface** | **138** prompt/instruction files (+ 33 raw SHA-256 digests) · **93 / 93** fixed tool names · **148 / 148** project refusals | `BP01` (decisions/guard/refusals), `BP02` (5-layer composer/93 tools/skills), `BP04` (17 roles/project/chief/events/channels), `BP05` (memory/Spaces UI prompts) | Strict replay byte-for-byte comparison at provider & vendor CLI boundaries |
| **Broker, Native Browser & Edge Services** | **60 / 60** BP/1 entries (`hello` + 59 ops) · **28** Rust browser tools (`MV3 v3`) · `apps/update` (9) · `apps/telemetry` (10) · `apps/site` (38) | `BP03` (broker, browse, `update`, `telemetry`), `BP05` (`cli`, `site`) | Protocol corpus + kill-at-checkpoint broker ledger + local Worker/D1/R2 + static site `--check` |
| **UI, Elements, Keyboard & Shells** | `packages/ui`: **131** pkg files (**91** src: 66 comps, 11 styles/fonts, 4 icons, 2 hooks, 5 lib, 3 root + 40 pkg/scripts/provenance) · `packages/elements`: **118** pkg files (114 src + 4 pkg) · **99** bindings / **98** labels · **101** Electron channels · **34** iOS calls (20+14) · **42** CLI verbs + **3** switches | `BP05` §§3–6 | 0 production React chunks + M3.34 + 7 adversarial acceptance suites + offline empty-`PATH` packaging + physical iOS ledger |

### 5.2 Complete 29 User Journeys (`UJ-01`–`UJ-29`) Owner, Driver & Surface Matrix

*(Carries forward every witness and driver link from [BP02 §Owner journeys](02-agent-runner-inference-and-harnesses.md#owner-journeys) and [M26 §1](../01-current-map/26-user-journeys-and-parity-baseline.md#1-complete-user-journey-matrix); release qualification, native SwiftUI trial, and owner-only live passes remain distinct evidence columns.)*

| Journey | Contributing Blueprints | Driver & World / Surface | Primary Observable Witness & Ring Gate |
| --- | --- | --- | --- |
| `UJ-01` First install & SIWC | `BP01`, `BP02`, `BP03`, `BP05` | [UJ-01](../../../e2e/journeys/UJ-01.journey.ts) · Desktop + CLI + SIWC double | 4-route onboarding, native sign-in, first admission/reply, zero credential canary (`Ring 2 / 6A`) |
| `UJ-02` Local coding thread | `BP01`, `BP02`, `BP03`, `BP05` | [UJ-02](../../../e2e/journeys/UJ-02.journey.ts) · 2 Desktop windows + CLI + real runner | Ordered steer/followUp, mid-tool SIGKILL recovery, both windows & diff/terminal/IME (`Ring 2 / 5 / 6A`) |
| `UJ-03` Linux server over SSH | `BP02`, `BP03`, `BP05` | [UJ-03](../../../e2e/journeys/UJ-03.journey.ts) · Desktop + SSH Linux + forwarded SIWC | Signed install <=900 s, forwarded SIWC (`BP02`), 2-min partition catch-up, clean uninstall (`Ring 4 / 6A`) |
| `UJ-04` Another Mac over SSH | `BP02`, `BP03`, `BP05` | [UJ-04](../../../e2e/journeys/UJ-04.journey.ts) · Desktop + launchd Mac (`mac2`) | Launchd wake (<150 ms p95 on hardware), remote computer permission/report, exactly-once (`Ring 4 / 6A`) |
| `UJ-05` Local containers | `BP02`, `BP03`, `BP05` | [UJ-05](../../../e2e/journeys/UJ-05.journey.ts) · Desktop UI + Docker/Apple + Pi runner | Mount/clone/tools-only, idle read without wake, engine restart <=60 s, evacuate (`Ring 4 / 5`) |
| `UJ-06` Remote sandbox | `BP02`, `BP03`, `BP05` | [UJ-06](../../../e2e/journeys/UJ-06.journey.ts) · Desktop + Phone + Keeper/Provider double | Price/consent, "Safe to close Mac", phone steer, pause/wake <=60 s, release/adopt (`Ring 4 / 6A`) |
| `UJ-07` Close laptop & phone | `BP01`, `BP03`, `BP05` | [UJ-07](../../../e2e/journeys/UJ-07.journey.ts) · Phone browser (`attachFleetPage`) + *separate native iOS/APNs/VoiceOver ledger* | Cached view, offline queue, 1-winner answer CAS, DO hibernation, E2EE catch-up (`Ring 4 / 5 / 6A`) |
| `UJ-08` Rewind & fork | `BP01`, `BP02`, `BP05` | [UJ-08](../../../e2e/journeys/UJ-08.journey.ts) · Desktop + real Pi runner + shadow Git | Restore exact workspace skipping user edits, retain remote effects, independent fork (`Ring 2 / 5`) |
| `UJ-09` Teleport between hosts | `BP01`, `BP03`, `BP05` | [UJ-09](../../../e2e/journeys/UJ-09.journey.ts) · 2 hosts + Arbiter + SSH/direct/R2 | `M0`–`M8` + `M9` observation, 1 owner at `E+1`, carry IDs, 100 MB across 3 routes (`Ring 4`; see Gap `G-10`) |
| `UJ-10` Project, Manager & staff | `BP04`, `BP05` | [UJ-10](../../../e2e/journeys/UJ-10.journey.ts) · ProjectHome + Desktop/Phone | Shop project, 1 Manager wake/batch, <10% credits, Friday report proof, continuity (`Ring 3 / 4 / 5`) |
| `UJ-11` What staff produce | `BP04` | [UJ-11](../../../e2e/journeys/UJ-11.journey.ts) · ProjectHome + merchant/publish doubles | 3-CSV minor-unit reconciliation (2,300 p / 300 c), duplicate callback → 1 post (`Ring 3`) |
| `UJ-12` Chief across channels | `BP04`, `BP05` | [UJ-12](../../../e2e/journeys/UJ-12.journey.ts) · Telegram/Slack/Discord/WA/iMsg/GH doubles + Desktop | Receipt→run <=5 s, stranger blocked, Slack answer edits Telegram & clears Desktop (`Ring 3 / 4`) |
| `UJ-13` Commerce errands | `BP01`, `BP03`, `BP04`, `BP05` | [UJ-13](../../../e2e/journeys/UJ-13.journey.ts) · Broker + Policy + Merchant double | Quote/caps/EUR 400 mandate, 3 approvals, concurrent devices + lost reply → 1 order (`Ring 3 / 4`) |
| `UJ-14` Events & integrations | `BP04` | [UJ-14](../../../e2e/journeys/UJ-14.journey.ts) · Hub R11 + ProjectHome + EventIngress | 10,000 events/min → 1 bounded wake (all 10k IDs retrievable), 0 overnight accumulation (`Ring 3 / 4`) |
| `UJ-15` MCP servers & Apps | `BP02`, `BP03`, `BP05` | [UJ-15](../../../e2e/journeys/UJ-15.journey.ts) · Broker + Runner + Desktop iframe | Local/remote eras, BM25 across 400 tools, OAuth, list-change, app slot handoff, kill mid-call (`Ring 3 / 4 / 5`) |
| `UJ-16` Skills | `BP02`, `BP03`, `BP05` | [UJ-16](../../../e2e/journeys/UJ-16.journey.ts) · Runner + Broker + 2nd host | Pinned hash, conditional load, script exec, draft/publish, same hash on 2nd host (`Ring 2 / 3 / 4`) |
| `UJ-17` Browse & computer use | `BP03`, `BP05` | [UJ-17](../../../e2e/journeys/UJ-17.journey.ts) · Rust `hudson-browse` + MV3 v3 + 1P + helper | Signed-in form, model-blind fill, payment guard once, handoff/handback, lost script→unknown (`Ring 3 / 4 / 5`) |
| `UJ-18` Multi-day sandbox job | `BP02`, `BP03` | [UJ-18](../../../e2e/journeys/UJ-18.journey.ts) · Self-kept sandbox + Keeper double | 70/85/90% turnover, 10-min limit probe, 80/100% budget, provider death revival, <=5-min adopt (`Ring 4`) |
| `UJ-19` Access levels & stop | `BP01`, `BP03`, `BP04`, `BP05` | [UJ-19](../../../e2e/journeys/UJ-19.journey.ts) · 3 hosts + Phone + Telegram (`BP04`) | `sealed/workspace/desktop/full` immediate change, 3-host Stop Everything & resume (`Ring 1 / 4 / 5`) |
| `UJ-20` Failure & recovery | `BP01`, `BP02`, `BP03` | [UJ-20](../../../e2e/journeys/UJ-20.journey.ts) · Real OS processes + fault injector | 9 Pi SIGKILL cuts, disk full, hub outage, 3 crashes/10 min, clone, forensic audit readback (`Ring 1 / 2 / 4`) |
| `UJ-21` Live release upgrade | `BP03`, `BP05` | [UJ-21](../../../e2e/journeys/UJ-21.journey.ts) · Compiled binaries + launcher + Desktop | Online/offline signed swap keeping running & parked threads alive, candidate fail rollback (`Ring 4 / 6A`; see `G-11`) |
| `UJ-22` Export, backup & erase | `BP01`, `BP03`, `BP05` | [UJ-22](../../../e2e/journeys/UJ-22.journey.ts) · Desktop + Chief + Offline rejoining host | 3-scope export/restore, cross-account fork, secret exclusion, offline host erase receipt (`Ring 1 / 4 / 5`; see `G-12`) |
| `UJ-23` Code Mode across tools | `BP02` | [UJ-23](../../../e2e/journeys/UJ-23.journey.ts) · QuickJS WASM + Pi runner | 300 keyed appends across crash (`Ring 2`; `UJ-23.4` tracked as Gap `G-01`) |
| `UJ-24` A day without prompts | `BP01`, `BP04` | [UJ-24](../../../e2e/journeys/UJ-24.journey.ts) · 3 threads + week-driver | ~2,000 calls → exactly 5 cards, 1 CAS winner, <50 µs tool / <150 µs shell (`Ring 1 / 3 / 4`) |
| `UJ-25` Multi-harness threads | `BP02`, `BP05` | [UJ-25](../../../e2e/journeys/UJ-25.journey.ts) · Codex/Claude/Antigravity CLI doubles | 2 turns per vendor, native resume, all 10 visible families, zero plain-Pi coupling (`Ring 2 / 5`) |
| `UJ-26` Harness safety & handoff | `BP02` | [UJ-26](../../../e2e/journeys/UJ-26.journey.ts) · External CLI doubles + Pi runner | Zero unattended interactive starts, 24 KB capsule direction, zero orphan CLI/tmp (`Ring 2`) |
| `UJ-27` Harness control & budgets | `BP02` | [UJ-27](../../../e2e/journeys/UJ-27.journey.ts) · External CLI doubles + token helper | Active steer, interrupt, SIGKILL + 2nd turn, `codex-token`, 500-delta coalescing, 10-turn soak (`Ring 2`) |
| `UJ-28` Multi-harness real browser | `BP02`, `BP05` | [UJ-28](../../../e2e/journeys/UJ-28.journey.ts) · **Real Chromium**, 2 origins, desktop & mobile viewports, retained ARIA/PNG + axe + perf | Model settings, review dispatch/dismiss, Switch to Pi, isolated HTML across viewports (`Ring 5 / 6A`) |
| `UJ-29` Code Mode real-app | `BP02`, `BP05` | [UJ-29](../../../e2e/journeys/UJ-29.journey.ts) · Real QuickJS + loopback MCP + real app | 250 invoices, 12 parallel reads, pinned script args, published skill in fresh thread (`Ring 5 / 6A`) |

### 5.3 Granular Pre-Existing Baseline Gap & Pending-Qualification Ledger (`N10`, 14 Distinct Items)

| Gap ID | Independent Condition | Source Coordinate | Owner | Status & Closure Proof Required |
| --- | --- | --- | --- | --- |
| `G-01` | `UJ-23.4` foreground `yield_time_ms` returns `yield_unsupported` (detached QuickJS VM unimplemented; detached shell commands work). | `packages/agent/src/codemode/foreground.ts` | `BP02` (Ring 2) | **Open baseline requirement:** Match baseline parity in Ring 2; track detached QuickJS enhancement explicitly as open UJ-23.4 acceptance item. |
| `G-02` | Exported `steerActiveInference` wrapper has zero production callers (note: returned WS client's `steer` **does** have a caller in `models/hudson.ts#L114`). | `packages/inference/src/models/hudson.ts#L114` · `websocket.ts#L458` | `BP02` (Ring 2) | **Baseline disposition:** Keep protocol-tested contract without wiring into normal Pi queue steering. |
| `G-03` | `profile:<name>` at-rest ciphertext unproven by current broker connect path (directory + CAS lease exist). | `packages/broker/src/browser/engine.ts` · `profile-leases.ts` | `BP03` (Ring 3) | **Pending qualification:** Inspect ciphertext at rest AND test killed-holder recovery / stale-release race. |
| `G-04` | `hudson-browse` binary absent from desktop host stager. | `apps/desktop/scripts/package-host.cjs` | `BP03`/`BP05` (Ring 6A) | **Baseline packaging defect:** Stage `hudson-browse` explicitly and verify offline install. |
| `G-05` | Darwin x64 target absent from Browse helper builder. | `scripts/build-browse.ts` | `BP03`/`BP05` (Ring 6A) | **Baseline coverage gap:** Add Darwin x64 helper build or explicitly document target matrix exclusion. |
| `G-06` | Fresh arm64 compiled binary metafile/bytes lacked embedded vendored `rg` sequence (`R3`). | `packages/agent/src/tools/files/ripgrep.ts` · `scripts/binary-graph.ts` | `BP03`/`BP05` (Ring 6A) | **Unverified installed path:** Execute installed `grep` journey outside checkout with empty `PATH` (static scan alone does not prove failure or success). |
| `G-07` | Desktop utility emits `restore {id, head, at}` on directory port with no matching branch in `renderer/links.ts:directory`. | `apps/desktop/src/renderer/links.ts` · `packages/client/src/thread/history.ts#L24` | `BP05` (Ring 6A) | **Proposed integration:** Wire explicitly to history-restore invalidation owner during Ring 6A migration. |
| `G-08` | Mobile JS declares optional streaming file-writer methods with zero iOS Swift plugin registrations. | `apps/mobile/ios/App/App/HudsonShellPlugin.swift` | `BP05` (Ring 6A) | **Capability difference:** Preserve whole-file base64 `saveFile` + picker lifetime; do not assume streaming writer on iOS. |
| `G-09` | `UJ-07` driver tests phone browser (`attachFleetPage`), not native iOS extensions/APNs/Keychain/VoiceOver. | `e2e/journeys/UJ-07.drive.ts` | `BP05` (Ring 6A) | **Hardware qualification pending:** Maintain separate physical-device iOS bridge, extension, APNs, and VoiceOver evidence column. |
| `G-10` | `UJ-09` fleet driver marks precise two-ended M0–M9 controller unreachable. | `e2e/journeys/UJ-09.drive.ts` | `BP03` (Ring 4) | **Qualification dependency:** Provide two-ended kill-and-retry driver covering every M0–M9 cut. |
| `G-11` | `UJ-21` broken-thread-file recovery proof pending in baseline. | `M26` / `e2e/journeys/UJ-21.journey.ts` | `BP03` (Ring 4 / 6A) | **Pending proof:** Add corrupted-thread-file upgrade recovery test to Ring 4/6A exit ledger. |
| `G-12` | `UJ-22` full backup/restore & offline deletion receipt proofs pending in baseline. | `M26` / `e2e/journeys/UJ-22.journey.ts` | `BP03`/`BP05` (Ring 4 / 5) | **Pending proof:** Execute full 3-scope backup/restore and offline-rejoin erasure receipt ledger. |
| `G-13` | Fresh compiled runner missed BOTH Mac budgets: `181.0 MB` RSS (limit `160 MB`) and `388.3 ms` CPU (limit `330 ms`) (`R3`). | `config/budgets.json` · `02-research/03-desktop-runtime-and-bun-aot.md` | `BP02` (Ring 2) | **Active budget breach:** Primary target of Ring 2 6-stage startup waterfall (`<90 MB` / `<165 ms`). |
| `G-14` | Historical host subscriber RSS exceeded `65,536 B` median on Mac & Linux (note: daemon idle `251.3 MB` Mac / `274.0 MB` Linux were **within** the `300 MB` `host.idle.rss.bytes` ceiling, though still targeted for −50% reduction in Phase 4!). | `config/budgets.json` · `docs/facts/03-host-budget-rebaseline.md` | `BP03` (Ring 4) | **Active subscriber breach:** Primary target of Ring 4 equivalence-class publisher (`<32 KiB` median subscriber RSS). |
