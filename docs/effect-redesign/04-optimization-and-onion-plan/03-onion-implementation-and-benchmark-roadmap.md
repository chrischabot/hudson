# The "Onion" Incremental Implementation, Benchmark & Optimization Roadmap

**Phase 5 Deliverable (Rev 2 — Post-CR3a Buildable Order & Hardened Gates) · Author: Gemini (XHigh) · Cross-Reviewed: the primary reasoning model (XHigh) · Date: 1 December 2026**  
> **Greenfield Clean-Slate v1 Amendment (`ADR-E11`):** For the ratified greenfield clean-slate build (retiring vendored Pi/Chord tarballs, legacy DB migration coexistence, legacy peer fallbacks, and unused UI controls), [Phase 6 Synthesis §1 & §4](../05-pi-and-ui-native-ports/05-combined-impact-optimization-and-onion-update.md) publishes the explicit supersession table and authoritative Ring 0–6B exit gates over the compatibility-era clauses below.  
**Governing Blueprints:** [BP01 (Core & Store)](../03-effect-architecture/01-effect-v4-core-layers-protocol-store.md) · [BP02 (Agent, Runner & Harnesses)](../03-effect-architecture/02-agent-runner-inference-and-harnesses.md) · [BP03 (Host, Broker, Moves & Hub)](../03-effect-architecture/03-host-broker-sandboxes-moves-and-hub.md) · [BP04 (Project, Chief, Memory, Events & Channels)](../03-effect-architecture/04-project-chief-memory-events-and-channels.md) · [BP05 (Client, Effect UI & Shells)](../03-effect-architecture/05-effect-ui-client-and-multi-frontend.md) · [BP06 (Master DAG, FSMs & Parity Matrix)](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md)  
**Optimization Companions:** [01 Simplification & Code Reuse Audit](01-simplification-and-code-reuse-audit.md) · [02 Memory, Speed & Profiling Architecture](02-memory-speed-and-profiling-architecture.md)

---

## 1. The Buildable Concentric "Onion" Sequence (`CR3a B1 & B5`)

Every package edge in [BP06 §1.1](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md#11-authoritative-direct-import-allowlist-enforced-by-post-migration-scriptscheck-depsts) MUST point strictly into an earlier ring OR follow an **explicit acyclic intra-ring build order** (ZERO later-ring imports!). Specifically, because `@hudson/host` consumes `@hudson/project` and `@hudson/channels`, and `@hudson/hub` consumes `@hudson/channels` and `@hudson/events`, **`events` builds in Ring 1 and `broker` + `channels` + `project` build in Ring 3 — BEFORE `host`, `hub`, and the edge workers compose in Ring 4!**

```mermaid
flowchart TB
  R0["Ring 0: Pure Core & Protocol\nprotocol -> shared\nGate: R1-R4/R8/R24/R29 byte corpora + Unix framing microbench"]
  R1["Ring 1: Durable Store, Policy, Pure Events & Telemetry\n(store, policy, events) -> telemetry\nGate: 3-layer fencing, Linux sqlite-reader, W4 standalone, W6 <=1.29/30.67us"]
  R2["Ring 2: Inference, Agent Core & Pinned Pi Runner\ninference -> agent -> runner (tested vs legacy host peer)\nGate: Byte-exact prompts, 93 tools, 9 SIGKILL cuts, W1 runner <90MB/<165ms"]
  R3["Ring 3: Broker, Channels Gateway & Project/Chief Homes\nbroker (+ Rust browse), channels, project\nGate: 60 BP/1 ops, 28 browser tools, 148 refusals, Design 15 (059-066), W5 standalone"]
  R4["Ring 4: Host Daemon, ExecutionEnv, Teleport, Hub & Edge Workers\nhost, hub -> apps/control, apps/update, apps/telemetry\nGate: <32KiB/sub RSS, M0-M9 teleport, full W1/W2/W4/W5/W7 backend integration"]
  R5["Ring 5: Pure Effect Client & 100% Effect UI Workbench\n(client, ui) -> (platform, ui-logic, elements) -> app + apps/workbench\nGate: 0 React in migrated/app closure, W3 2500-row window, B1-B5, M3.34"]
  R6A["Ring 6A: Production Shells, CLI, OpenTUI & Docs Site\nui-tui -> apps/cli; apps/desktop (Thin Electron), apps/web, apps/mobile, apps/site\nGate: Global 0-React closure, 101 IPC, 34 iOS, 42 verbs+3 switches, offline pkg, W1/W2/W7/W8"]
  R6B["Ring 6B: Retired Trial Shells (ADR-E08 Resolved by DIR-01 -> ring6a-thin-electron)\nElectron W1/W2/W7/W8 qualification & 10-target zero-React closure"]

  R0 --> R1 --> R2 --> R3 --> R4 --> R5 --> R6A --> R6B
```

### The Four Non-Negotiable Onion Laws
1. **No Later-Ring Imports + Acyclic Intra-Ring Order (`B1`):** Ring `k` may import ONLY Rings `0..k-1`, explicitly declared earlier intra-ring packages, pinned `effect@4.1.7`, and (from Ring 5 outward) pinned `Effect-TS/ui@9a74c8278e18`. Package manifest dependencies and cold-path runtime import closures are checked separately (`01-simplification-and-code-reuse-audit.md` §6).
2. **Parity First, Optimize Second:** Within every ring, implement the full parity contract and pass 100% of differential replays/corpora/fault-injection suites **before** running hot-path optimizations, then re-verify 100% differential parity after every optimization.
3. **Mandatory 5-Step Ring Exit Gate:** No ring closes until all five stages pass:
   - **Stage A — Scoped Static & Closure Checks:** `tsc --noEmit` (`strict` + `exactOptionalPropertyTypes`), Biome lint, comment checker (`scripts/lint/comments.ts`), and dependency/shared-block/zero-React checks applied to all **declared migrated entries** (leaving existing `AD-52` checks active on unmigrated entries until Ring 5/6A cutover!).
   - **Stage B — Differential Parity & Durability Gate:** Separate homes and copies of identical fixtures; baseline vs. Effect candidate run on identical fake clocks, strict cassettes, protocol corpora, and SIGKILL cuts; compare **logical rows, ordering, receipts, negotiated wire bytes, and user-visible outcomes** (NEVER raw physical SQLite/WAL page bytes across schema migrations!).
   - **Stage C — Paired Uninstrumented Timing + Diagnostic Profiling:** Run the ring's **component-level** (and, once peers exist, **integrated**) workloads from `W1`–`W8` ([02-memory-speed-and-profiling-architecture.md](02-memory-speed-and-profiling-architecture.md#63-eight-standardized-differential-workloads-w1w8-component-vs-integrated-scopes)), keeping acceptance timings uninstrumented and capturing verified profiles (`node:inspector.Session`, `Bun.generateHeapSnapshot("v8")`, `sample`/`perf`, CDP `HeapProfiler.startSampling`, `samply`/`dhat-rs`) in paired diagnostic runs.
   - **Stage D — Targeted Optimization Loop:** Inspect top CPU-ms-per-op stacks, calibrated allocation churn, and fixed-occupancy Epoch A→C retainer slopes until the ring meets its quantified RAM/speed gate (or records an empirical hardware-bounded disposition with owner sign-off — never waiving correctness!).
   - **Stage E — Evidence-Backed Regression Lock:** Attach every `config/budgets.json` update to durable baseline/candidate evidence (binary hashes, raw observation counts, compiler/symbol settings, platform, and affected workload) using the existing checkout's batch review process.
4. **Explicit Coexistence, Legacy-Edge Retirement & Rollback Discipline (`B1`, `B5`):** Pin the baseline binary/source, fixtures, and build receipts before Ring 0 begins. Enforce **strictly one production writer per database** during coexistence.

### 1.1 Complete Workspace Inventory & Legacy-Edge Retirement Plan (`CR3a B1 & B5`)

All **25 workspace packages**, **9 application roots**, **3 build/test inputs** (`@hudson/config`, `@hudson/fixtures`, `@hudson/testkit`), **`e2e/`**, **`native/`**, and the **built-ins-only OS launcher** are accounted for below, alongside the **6 existing legacy manifest edges** retired during the Onion build:

| Legacy Manifest Edge to Retire | Replacement Port / Boundary | Owning Ring & Retirement Check | Coexistence Peer & Rollback Point |
| --- | --- | --- | --- |
| `runner → project, events, channels` | Runner mounts consume protocol RP descriptors + injected store/policy/telemetry ports; project/channel side effects stay behind daemon/project RPC | **Ring 2:** retire before replacing `runner` entry; verify production import closure has 0 `project`/`events`/`channels` edges | Candidate Ring 2 `runner` binary runs against pinned legacy `host` daemon peer; rollback = restore pinned baseline `runner` binary |
| `broker → agent, events` | Shared tool/event schemas live in `@hudson/protocol` & `@hudson/shared`; broker keeps `store`, `telemetry`, `policy` ONLY | **Ring 3:** retire on `broker` cutover; check production closure | Candidate Ring 3 `broker` binary runs against legacy `host`/`runner`; rollback = baseline `broker` binary |
| `channels → policy` | Policy guard/access evaluations inject via port from `host`/`project` (not direct `channels → policy` package edge) | **Ring 3:** retire on `channels` cutover | Tested standalone & with Ring 3 `project`; integrated with Ring 4 `host` & `hub` |
| `project → agent, policy` | Prompt/role assets & policy evaluation ports inject via `protocol`/`shared`/`store`/`telemetry` | **Ring 3:** retire on `project` cutover; verify additive outbox migration coexistence | Candidate `project` runs in isolated test homes first, then mounts in Ring 4 `host` |
| `host → broker, runner` | Daemon spawns `runner` & `broker` as compiled OS executables; imports ONLY `@hudson/protocol` launch/RP/BP descriptors (never their `main`!) | **Ring 4:** retire on `host` cutover; verify daemon startup graph imports 0 `runner`/`broker` runtime modules | Candidate Ring 4 `host` runs with Ring 2 `runner` & Ring 3 `broker`/`project`/`channels`; rollback = pretrial `host.sqlite` + previous binary (`R20`) |
| `app → telemetry` | Client/shell diagnostics pass through `@hudson/client` / `@hudson/platform` ports | **Ring 5:** retire on `@hudson/app` cutover; full migrated zero-React & DAG closure | Tested in `apps/workbench` against Ring 4 `host` before Ring 6A shell cutover |

*(Build/test inputs: `@hudson/config`, `@hudson/fixtures`, `@hudson/testkit`, `e2e/`, and `native/` remain active from Ring 0 onward with zero production imports into `testkit`/`fixtures`; `apps/control` consumes `hub` (Ring 4), `apps/update` consumes `protocol` (Ring 4), `apps/telemetry` consumes `telemetry` (Ring 4), `apps/workbench` consumes `app`+`fixtures` (Ring 5), `apps/cli` consumes `ui-tui` + backend roles (Ring 6A), `apps/desktop`/`apps/web`/`apps/mobile` consume `app` + `platform` (Ring 6A), `apps/site` consumes static docs/manifests (Ring 6A).)*

---

## 2. Concentric Ring-by-Ring Blueprint (`Ring 0` → `Ring 6B`)

### Ring 0 — Pure Core Primitives, Effect Schema (`R24`), Wire Framing (`R8`) & Crypto (`R1`–`R3`)
- **Intra-Ring Build Order:** **`@hudson/protocol`** (0 workspace deps) → **`@hudson/shared`** (`→ protocol`).
- **Pure Package Fence:** Pure TypeScript + `effect@4.1.7` + Web Crypto/audited pure primitives ONLY. Zero SQLite, zero filesystem, zero network sockets, zero Bun-only runtime APIs, zero UI. **Place the executable Unix echo driver in `bench/` and any optional Bun native codec adapter outside the pure package entry (`CR3a B1`).**
- **Differential Parity Exit Gate:**
  - All 98 protocol modules + 63 manifest subpaths + 529 literal/enum/discriminator sites + 70 object-policy sites + 148 project refusal codes in exact order + 15 SSP error behaviors + all process exit codes pass differential encode & decode (`BP01` §4, `N2` closed `args()` + `__proto__`-safe `stored()`).
  - Protocol byte corpora (`old→old`, `old→new`, `new→old`, `new→new`) across SSP/1 (offset-parameterized framed + unframed), RP/1, BP/1, Noise_IK, HPKE, DPoP, Keeper, and Arbiter pass with identical signed canonical bytes and unknown-field retention.
  - Incrementally byte-bounded portable decompression (`CR3a B3`) passes negotiated `16 MiB` encoded / `64 MiB` decoded limit & zip-bomb cancellation tests across Bun, browser, and `workerd` targets.
  - Exact model-facing byte equivalence for `DECISION_SYSTEM_FRAMING`, `buildDecisionBatchMessages`, `ui-catalog`, and suggested replies (`M01`).
- **Profiling & Optimization Gate:**
  - Run `bench/` Unix framing microbench (`64 B × 1`, `10 KiB × 1`, `10 KiB × 16`, plus fresh `64 B × 16` baseline), `groupedTranscriptPage` earlier-sizing vs. final-writer bench (preserving exact non-ASCII page boundaries & tool-group atomicity), `VerifiedNoiseHistory` versioned-checkpoint suffix bench (`H4`), and `ByteBoundedRing` unique-backing-store accounting test.
  - **Targets to Lock:** `64 B × 1 >=63,144/s` (`p95 <=40.5 µs`), `10 KiB × 1 >=21,860/s` (`p95 <=100 µs`), `10 KiB × 16 >=17,842/s` (`p95 <=1.50 ms`), plus `64 B × 16` per-cell gate; zero redundant transcript page encoding pass; zero unbounded decompression allocation.

---

### Ring 1 — Audited SQLite Store (`R6`/`R7`), Policy (`AD-36`–`38`/`45`), Pure Events (`R9`) & Telemetry (`R13`)
- **Intra-Ring Build Order:** (**`@hudson/store`** + **`@hudson/policy`** + **`@hudson/events`** in parallel, each `→ protocol, shared`) → **`@hudson/telemetry`** (`→ protocol, shared, store`).
- **Inward Fence:** Imports ONLY Ring 0 + intra-ring `store` for `telemetry` + `bun:sqlite`/`bun:ffi` strictly inside Bun adapters. Zero inference, agent, project, channels, daemon, or UI.
- **Differential Parity Exit Gate:**
  - Open every released SQLite fixture (`v1`/`v2`/`v3`, Pi v2, Chord v2, policy v1–10); assert **version-specific expected schema** (columns, `STRICT`, `WITHOUT ROWID`, triggers, FTS5 `unicode61`, cleanly accommodating Ring 3's intentional additive outbox migration `B4`!).
  - Prove **3-layer writer fencing** (`flock` + `writerEpoch` + `placementEpoch`) and **Linux two-OS-process `sqlite-reader` lock survival** (`ADR-E07`) on `dev`, plus required `TRUNCATE` checkpoints at export/close (`N6`).
  - Pass crash/fault cuts: dirty open, `busy BEGIN` vs `CommitOutcomeUnknownError`, disk full, quarantine/salvage, audit hash-chain + rotation + signed prefix purge + crash-recoverable replay proof before RAM eviction, planted-credential redaction property, `GUARD_BRIEF` 6-message byte identity, held-call CAS double-answer across crash, `withEffect` barrier, R9 civil-time/DST/FNV-1a jitter schedule & event-fold parity.
  - **Journey Slices Qualified Here (`H6`):** `UJ-19` (policy/access/stop core), **`UJ-20`** (store failure/corruption/quarantine recovery), **`UJ-22`** (store export/backup/restore/erasure receipts), `UJ-24` (policy guard & fast-path half).
- **Profiling & Optimization Gate (Component Gates):**
  - Run **W4 (Component):** standalone `HostStoreWorkerLive` 1,000-delivery burst + 4 concurrent fenced writers + Linux `sqlite-reader` `quick_check`/`VACUUM INTO`.
  - Run **W6 (Both Fixtures):** **(a)** original 5,000-call fast-path fixture (`<=1.292 µs` tool / target `<=15 µs` shell — **zero regression vs checked-in `1.292 / 30.666 µs`!**) and **(b)** 2,000-call `UJ-24` day policy bench (`<25 µs` tool / `<75 µs` shell p99).
  - **Targets to Lock:** `host.worker.burst.commits <=16` (`<17` gate) + physical sync evidence; `H0.2` standalone 64-insert & burst medians tracked cleanly for Ring 4 daemon integration; zero DB/fiber allocations per unflagged policy call.

---

### Ring 2 — Subscription Inference, Native Agent Core, Pinned Pi Durable Runner & External Harnesses
- **Intra-Ring Build Order:** **`@hudson/inference`** (`→ protocol, shared, store`) → **`@hudson/agent`** (`→ protocol, shared, store, inference, policy`) → **`@hudson/runner`** (`→ protocol, shared, agent, inference, store, policy, telemetry`).
- **Legacy-Edge Retirement & Coexistence:** Retire `runner → project/events/channels` (`§1.1`); qualify the compiled Ring 2 `runner` binary against the **pinned legacy `host` daemon peer**!
- **Differential Parity Exit Gate:**
  - **Byte-for-Byte Model-Input Proof:** Strict replay cassettes across EVERY role, overlay, compaction ceiling (`N4`: `min(modelWindow, zstdConfirmed ? 272k : 200k)` + `200k/217k` calibrated hard), and all **93 fixed tools** produce 100% identical provider requests and declarations.
  - **SSE & Cache Parity (`H2`, `H4`):** Differential replay at 1-byte / 7-byte / random chunk splits proving LF/CR/CRLF, split UTF-8, BOM, final pending CR, SHA-256 entry-digest chain (`prefix.ts#L61`), joined-catalogue skill widths, and deterministic governor ordering (`service.ts#L301`).
  - **All 9 Pi SIGKILL Crash Cuts** + external harness crash/interrupt cuts (`N3` drain-on-interrupt + bootstrap-owned `run_end`) pass in real OS runner processes!
  - **Journey Slices Qualified Here (`H6`):** `UJ-01` (SIWC replay), `UJ-02` (runner half), `UJ-08` (runner shadow-Git rewind/fork), `UJ-16` (runner pinned skills), `UJ-20` (9 Pi SIGKILL cuts), `UJ-23` (300 keyed Code Mode appends keeping `G-01` `UJ-23.4` disposition visible; keep `G-02` `steerActiveInference` protocol export), `UJ-25`, `UJ-26`, `UJ-27`.
- **Profiling & Optimization Gate (GO / NO-GO CHECKPOINT #1):**
  - Execute **W1 (`S0`–`S5` Runner Startup Waterfall)** on quiet Darwin arm64 AND fresh-rebaselined Linux `dev` x64 (40 fenced reopens, reporting `p50/p95/max, N=40`; observable `S0` sleep; separate `S3` hello & `S5` post-turn idle; 0/1/4 concurrent writers).
  - **Targets to Lock (`G-13`):** `runner.idle.rss.bytes`: `181.0 MB` → **`<90 MB` Mac / `<93.5 MB` Linux** (recalibrated to `<=0.5×` fresh Linux baseline); `runner.ready.cpu.ms`: `388.3 ms` → **`<165 ms` CPU Mac** (`<115 ms` wall) / **`<225 ms` CPU Linux** (`<=0.5×` fresh Linux CPU); `runner.static.modules`: `249` → **`<150`** (`<=149`) + separate dynamic-eval-to-hello & WASM mapped-page/linear-memory receipts; first-turn `S4` latency reported honestly; QuickJS/Photon WASM = 0 bytes loaded before use!
- **Decision Gate #1:** Any `S3` or `S5` reading `>90 MB` Mac / `>93.5 MB` Linux immediately triggers paired `Bun.generateHeapSnapshot("v8")` + `vmmap`/`footprint` dissection before advancing to Ring 3 (never waiving `ADR-E07` per-thread process isolation!).

---

### Ring 3 — Capability Broker, Channels Gateway & Deterministic Project/Chief Homes *(Buildable Before Host & Hub!)*
- **Intra-Ring Build Order:** All three packages depend strictly on Rings 0–2 (`CR3a B1` fixed — ZERO outward edges!):
  - **`@hudson/broker`** (`→ protocol, shared, store, telemetry, policy`) + Rust `hudson-browse` (`browser-frame-bytes.v1` `N8`) + macOS `codex-cu` helper + 1Password composite `SecretProvider` + commerce `PurchaseEnvelope` + website jobs.
  - **`@hudson/channels`** (`→ protocol, shared, events`) — cloud & Bun carrier adapters on separate entry points, `N9` outbox persisted states (`queued`/`sending`/`sent`/`abandoned` + `(may be a duplicate)`), card CAS, localized reply classifier, 32 KiB streaming media.
  - **`@hudson/project`** (`→ protocol, shared, events, store, telemetry`) — `ProjectHome` & `AccountHome` synchronous savepoints, all **148 refusals**, 17 authored roles, Design 15 Plans `059`–`066`, AD-29 4-layer memory/salience/dreaming/undo/hard-forget/mirror, Spaces SQL, additive `projectEffectSelection` migration (`CR3a B4`).
- **Legacy-Edge Retirement & Coexistence:** Retire `broker → agent/events`, `channels → policy`, and `project → agent/policy` (`§1.1`). Candidate `broker` qualifies against legacy `host`/`runner`; `channels` and `project` qualify in isolated homes before wiring into Ring 4 `host` & `hub`.
- **Differential Parity Exit Gate:**
  - All **60 BP/1 entries** (`hello` + 59 ops), all **28 Rust browser tools** + MV3 v3, `G-03` `profile:<name>` at-rest ciphertext & killed-holder lease race qualification, 18 broker migrations, kill-at-checkpoint broker recovery.
  - All 562 fingerprinted `M14`/`M15`/`M17` contracts, all 148 refusals in order, all 17 roles, all 8 Design 15 Plans (`059` 5-step dual-key cutover & backup reopen through `066` unified room roster), `projectEffectSelection` populated-legacy-DB parity (`B4`) covering NULL-safe JSON predicates, `(op_seq, rowid)` ordering, cross-table hooks, legacy-writer coexistence, and WAL recovery.
  - **Journey Slices Qualified Here (`H6`):** `UJ-11` (3-CSV minor-unit reconciliation + keyed post), `UJ-13` (broker commerce half), `UJ-14` (ProjectHome/EventIngress 10,000-event flood core), `UJ-15` (broker MCP 400 tools/tasks/OAuth), `UJ-16` (broker/skill draft/publish), `UJ-17` (Rust `hudson-browse`/1P/helper), `UJ-24` (project half — exact 5 cards).
- **Profiling & Optimization Gate (Component Gates):**
  - **W5 (Component):** Standalone `ProjectHome` 10,000-event flood → 1 bounded wake (accounting separately for 10,000 durable IDs vs zero pending growth) + logical 12-hour overnight quiet soak at equal live occupancy + revision-changing standing-memory cache & **hard-forget / scope-revocation invalidation** check!
  - **W7 (Backend Broker/Browse Component):** 60 s 10 fps `browser-frame-bytes.v1` AND legacy inline/blob fallback (`N=600`, report `p50/p95/max`) + paired `samply` / separate `dhat-rs` run verifying `Arc<Bytes>` refcount drops to 0 on disconnect.
  - **Targets to Lock:** 10k-event ingest→wake CPU >=50% faster; `projectEffectSelection` verified both functionally AND via `EXPLAIN QUERY PLAN`; zero pending/memory slope across logical overnight soak; bounded 1-slot `Arc<Bytes>` live view.

---

### Ring 4 — Host Daemon, Unified `ExecutionEnvironment`, Teleport (`M0`–`M9`), Cloudflare Hub & Edge Workers
- **Intra-Ring Build Order:** Every prerequisite is now closed in Rings 0–3!
  - **`@hudson/host`** (`→ protocol, shared, events, store, policy, telemetry, inference, channels, project`; spawns Ring 2 `runner` & Ring 3 `broker` as compiled executables!).
  - **`@hudson/hub`** (`→ protocol, shared, events, channels`; ZERO Bun/host/store/project imports!) → **`apps/control`** (`→ hub`).
  - **`apps/update`** (`→ protocol`) & **`apps/telemetry`** (`→ telemetry`) in parallel.
- **Legacy-Edge Retirement:** Retire `host → broker, runner` (`§1.1`); verify daemon cold startup graph evaluates zero `runner`/`broker` runtime code.
- **Differential Parity & Integrated Backend Gate:**
  - Wire **real Ring 2 runner + Ring 3 broker/channels/project + Ring 4 host/hub/workers** end-to-end!
  - Verify `apps/update` (invalid signed envelope → `503` vs absent → detached fallback, ranges, D1 cohort), `apps/telemetry` (10 event kinds, pinned-key verification, symbolication, D1 `0001`–`0003`, midnight prune), Hub `DATA` exclusive-lifetime / nonzero-offset framing (`B2`), atomic R2 media streaming (`H4`), and DO hibernation `<=16 KiB` + single R10 alarm.
  - **End-to-End Backend Journeys Qualified Here (`H6`):** `UJ-03` (SSH Linux), `UJ-04` (SSH Mac launchd wake `<150 ms` p95), `UJ-05` (Docker/Apple containers), `UJ-06` & `UJ-18` (host-kept & self-kept multi-day sandboxes), **`UJ-07`** (Hub/DO/E2EE backend half), `UJ-09` (Teleport `M0`–`M8`/`M9` across SSH/direct/R2 + `G-10` two-ended kill controller!), **`UJ-10`** (host+project), **`UJ-12`** (host+channels+project 6-channel Chief + `N9` ambiguous-POST reconciliation), `UJ-13` (integrated commerce), `UJ-14` (integrated Hub R11 + Host + Project W5), `UJ-15` (integrated MCP), **`UJ-16`** (host-to-host skill hash/install!), `UJ-17` (integrated browse/1P/helper), `UJ-19` (3-host stop + Telegram), `UJ-20` (host failure recovery), `UJ-21` (live daemon swap keeping runners alive + `G-11` broken-thread-file recovery), `UJ-22` (host export/restore/offline erasure + `G-12` receipt proofs).
- **Profiling & Optimization Gate (GO / NO-GO CHECKPOINT #2 — Full Backend Integration):**
  - Run **W1** (daemon cold/idle), **W2 (Backend):** original marginal-RSS driver (`10` threads, `1→65` subscribers) + `1/10/50` series with stalled `8 MiB` slow peer + max in-flight bounded decode bytes, **W4 (Integrated):** daemon + 4 real runners + live `sqlite-reader`, **W5 (Integrated):** Hub R11 + Host + Project flood + logical overnight soak, and **W7 (Backend):** Host SSP binary vs legacy relay.
  - **Targets to Lock (`G-14` + `H1`):**
    - `host.subscriber.rss.bytes`: `67,072 / 94,976 B` → **`<32 KiB` median** on original 1→65 driver + bounded post-disconnect retention at equal live counts!
    - `host.idle.rss.bytes` *(passing baseline `251.3 / 274.0 MB`)* → **`<125 MB` Mac / `<137 MB` Linux** on matched builds.
    - `host.loaded-thread.rss.bytes` → **`<1,177,600 B` Mac / `<915,200 B` Linux** (daemon-only delta; runner PIDs in whole-tree `footprint`/`PSS`).
    - `host.delivery.ack.p99.ms` → serial **`<=2.322 ms` Mac / `<=5.673 ms` Linux** (`<4 / <7.5 ms` ceiling) & burst **`<=24.655 ms` median** (`<25 ms` ceiling) with `host.worker.burst.commits <=16`.
    - `host.idle.cpu.fraction` → **`<=0.0015` Mac / `<=0.0020` Linux** (`<0.0025` ceiling) across repeated cycles.
    - Fast-peer p99 shifts `<10%` while sibling stalls at `8 MiB`; Workerd isolate CPU profiled directly (not Miniflare launcher) with zero idle timers!

---

### Ring 5 — Pure Effect Client, Platform Facade, Host-Neutral Logic & 100% Effect UI Workbench
- **Intra-Ring Build Order (`CR3a B1`):**
  1. **`@hudson/client`** (`→ protocol, shared`) AND **`@hudson/ui`** (`→ protocol, shared`, external `@effect/ui-kit` + `@effect/ui/html`) in parallel.
  2. **`@hudson/platform`** (`→ protocol, shared, client` link port), **`@hudson/ui-logic`** (`→ protocol, shared, client`, host-neutral `@effect/ui` ONLY), AND **`@hudson/elements`** (`→ protocol, shared, ui`) in parallel once Step 1 closes.
  3. **`@hudson/app`** (`→ protocol, shared, client, platform, ui-logic, ui, elements`; retires `app → telemetry`) + **`apps/workbench`** (consuming `@hudson/app` + `@hudson/fixtures` + `@hudson/testkit`).
- **Differential Parity & Adversarial Gate:**
  - **Scoped Zero-React Closure:** 0 bytes of `react`, `react-dom`, `@base-ui/react`, `@shadcn/react`, `streamdown`, `@tanstack/*`, `lucide-react`, `@pierre/diffs/react` across every `@hudson/app`, `@hudson/elements`, `@hudson/ui`, `@hudson/ui-logic`, `@hudson/client`, and `apps/workbench` entry, lazy chunk, and worker (`ADR-E02`).
  - **Migration-Safe Client Outbox (`B4`):** `hudson-user` v3→v4 upgrade covering optional `threadId`, global `order`, duplicate review acceptance, `requestId` observation, host/state reconnect, `onblocked`, old-tab reopen, rollback, two-window takeover, and identical SQLite & volatile adapter tests.
  - **Planted-String Privacy Audit (`B1`):** Zero private transcript/draft/secret leakage in SSR HTML, serialized page state, or `history.state` on early nav, Back, reload, and account switch.
  - **`TwoSidedDepIndex` Full-History Oracle (`B3`, `CR2b`):** Byte-for-byte row, key, left/right tool-join, `hudson.run_end`, orphan, reset, day, and unread equivalence between paged window and full-history projection.
  - Shared M3.34 rendered-list table, `DESIGN.md` visual/motion/a11y + `break-ui` workbench fixtures, `@effect/ui` `Story.check` & `Story.explore` (with recorded depth/truncation), and all 7 adversarial acceptance suites in [BP05 §7.3](../03-effect-architecture/05-effect-ui-client-and-multi-frontend.md#73-adversarial-cross-cutting-acceptance-suite-m5--cr2).
  - **Journeys Qualified Here (`H6`):** `UJ-02`, `UJ-05`, `UJ-07` (phone-browser web surface), `UJ-08`, `UJ-10`, `UJ-15`, `UJ-17`, `UJ-19`, `UJ-22` (UI flows), `UJ-25`, `UJ-28` (real Chromium desktop & mobile viewports), `UJ-29`.
- **Profiling & Optimization Gate (GO / NO-GO CHECKPOINT #3):**
  - Run **W2 (UI):** publish→`rAF` callback + compositor presentation evidence + `Renderer.slowPhases` (`update`/`view`/`flush`), **W3:** 2,500-row mixed-height transcript sweeping `80/120/200` rows × `1/2/4 MiB` payloads (tracking `TwoSidedDepIndex`, parser states, and warm leases separately) against a freshly measured React baseline, and **W7 (UI):** negotiated AND legacy browser live view (with `createImageBitmap`/`OffscreenCanvas` feature-probe + fallback), 50-file Pierre diff, 50-page PDF, xterm PTY flood, and 50× viewer open/slot-swap/close teardown check!
  - **Targets to Lock:** Streaming token appends execute **0 DOM mutations / 0 `view` calls on settled rows** *(explicitly exempting legitimate width/font resize, retroactive reference links, selection changes, and right-side tool-result/`run_end` invalidations!)*; streaming presentation latency `<8.33 ms` (120 Hz) / zero dropped 60 Hz frames; verified memory reduction vs. matched React baseline on W3; ~0 retained-bytes/op slope and zero leaked `ResizeObserver`s, workers, `ImageBitmap`s, or `ObjectURL`s across 1,000 thread switches & 50 viewer cycles!

---

### Ring 6A — Production Shells, Scriptable CLI, OpenTUI (`hudson tui`) & Docs Site
- **Intra-Ring Build Order:**
  - **`@hudson/ui-tui`** (`→ protocol, shared, client, platform, ui-logic`; lazy `@effect/ui-opentui` over SQLite `election_generation`-fenced lease) closes **before** packaged **`apps/cli`** acceptance!
  - **`apps/desktop`** (Thin Electron + compiled Bun daemon sidecar: all 101 IPC channels, V1 fuses, utility connector + wired **`G-07`** `restore` branch, multi-window Web-Lock outbox + `BroadcastChannel` `B5`, offline signed update & rollback, remediating **`G-04`/`G-05`/`G-06`** packaging gaps for `hudson-browse`, Darwin x64, and vendored `rg`!).
  - **`apps/web`** (100% Effect UI PWA + `worker/{main,push,share-target}.ts` + `DeploymentNotice` drain + tightened `shell-budget`).
  - **`apps/mobile`** (Swift/Capacitor iOS shell hosting React-free mobile Effect UI bundle: 34 bridge methods, 3 cold-start events, `NotificationService` & `SignInShare` extensions, preserving **`G-08`** whole-file save & **`G-09`** separate physical-device iOS APNs/Keychain/VoiceOver ledger!).
  - **`apps/site`** (Effect v4 Astro/Starlight pipeline, signed `SHA256SUMS`, `reference.ts` + `check-links.py`, `--check` cleanup).
- **Differential Parity & Global Closure Gate:**
  - **Global Zero-React Closure:** 0 bytes of React/TanStack/Zustand/Base UI/Streamdown across **every** production app, lazy chunk, and worker in the entire repository!
  - Differential CLI suite (42 root verbs + 3 switches, `hudson version` = exit 64, 13 `runner --maint` ops, child pipes) + `hudson tui` interactive resize, PTY takeover, SIGINT restoration, and shared Tier 2 logic check.
  - Packaged offline install test on `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64` **outside repo checkout with empty `PATH`** proving installed `grep` (`G-06`), `hudson-browse` + MV3 (`G-04`/`G-05`), QuickJS/Photon WASM, signed upgrade & rollback, and daemon/runner survival across Electron quit & relaunch. *(Windows is a **remote shell** per `ADR-E08`; POSIX host artifacts do NOT qualify its Windows installer or WebView2!)*
  - **Packaged Journeys Qualified Here (`H6`):** `UJ-01`, `UJ-02` (2 installed windows + CLI), **`UJ-03`** (packaged SSH Linux install/partition), **`UJ-04`** (packaged Mac wake), **`UJ-06`** (packaged Desktop + Phone sandbox steering), **`UJ-07`** (native iOS/APNs/Keychain/VoiceOver physical-device ledger), `UJ-21` (packaged live swap & rollback), `UJ-28`, `UJ-29`.
- **Profiling & Optimization Gate (Retained Official 6A Baseline for 6B!):**
  - Run **W1** (repeated *visible* packaged cold/warm desktop launches + `hudson --version <30 ms p50 / <40 ms p95`), **W2**, **W7**, and **W8 (6A Scope):** 2 concurrent Electron windows + `hudson tui` on the same live streaming thread!
  - Archive the **Ring 6A packaged binary, exact `footprint`/`PSS` process-tree receipts, and W1/W2/W7/W8 datasets** as the immutable official release baseline for Ring 6B (preserving Ring 6A's release approval completely independent of any Ring 6B experiment!).

---

### Ring 6B — ADR-E08 Electron Qualification (`[DIR-01]` Trial Shells Retired)
- **Status (`[DIR-01]`):** The experimental Ring 6B trial shells (`apps/desktop-tauri`, `apps/desktop-appkit`, and `packages/ui-swift-bridge`) failed to qualify over Thin Electron and were removed under `[DIR-01]`, resolving `ADR-E08` on `ring6a-thin-electron` (`apps/desktop`).
- **Retained Qualification Gate (`bench/ring6b/*`):**
  - **3-Surface W8** (2 concurrent Electron desktop windows + `hudson tui` sharing SQLite WAL with generation-fenced leases and `BroadcastChannel` receipts).
  - **Electron `W1`, `W2`, `W7`, `W8` & 10-Target Closure:** Verify matched Electron `W1`/`W2`/`W7`/`W8` qualification and the 10-target zero-React closure (`GLOBAL_RING6A_CLOSURE_TARGETS` + `apps/desktop/{main,preload,utility}`) per OS (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, and remote-shell `win32-x64`).

---

## 3. Complete 29-UJ & 10-ADR Closure Matrix (`CR3a H6`)

### 3.1 All 29 User Journeys Mapped to Exact Buildable Ring Gates
*(Aligned with [BP06 §5.2](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md#52-complete-29-user-journeys-uj-01uj-29-owner-driver--surface-matrix) & §5.3 gaps `G-01`–`G-14`.)*

| Journeys | Required Buildable Ring Gates | Explicit Seam / Gap Binding |
| --- | --- | --- |
| `UJ-01`, `UJ-02` | `2 / 6A`, `2 / 5 / 6A` | Sign-in replay (2), UI thread/diff/terminal (5), installed 2-window + CLI recovery (6A). |
| `UJ-03`, `UJ-04`, `UJ-06` | `4 / 6A` each | Backend SSH/launchd/sandbox (4) + packaged SSH Linux install/partition, Mac wake, and phone sandbox steering (6A). |
| `UJ-05`, `UJ-09`, `UJ-18` | `4 / 5`, `4`, `4` | Containers + UI (4/5), Teleport two-ended M0–M9 controller **`G-10`** (4), multi-day self-kept sandbox (4). |
| `UJ-07`, `UJ-08` | `4 / 5 / 6A`, `2 / 5` | Hub/DO/E2EE backend (4) + phone web browser (5) + separate physical native iOS/APNs/VoiceOver ledger **`G-09`** (6A); Rewind/fork runner+UI (2/5). |
| `UJ-10`, `UJ-11`, `UJ-12`, `UJ-13`, `UJ-14` | `3 / 4 / 5`, `3`, `3 / 4`, `3 / 4`, `3 / 4` | Standalone project/channel/broker contracts in Ring 3, wired end-to-end with Host & Hub in Ring 4 (incl. `N9` ambiguous-send reconciliation), UI proof in Ring 5 (`UJ-10`). |
| `UJ-15`, `UJ-16`, `UJ-17` | `3 / 4 / 5`, `2 / 3 / 4`, `3 / 4 / 5` | Broker MCP/browse in Ring 3, host-to-host skill hash/install (`UJ-16`) & integrated host paths in Ring 4, iframe/live-view UI in Ring 5 (`UJ-15`/`17`). |
| `UJ-19`, `UJ-20`, `UJ-21`, `UJ-22` | `1 / 4 / 5`, `1 / 2 / 4`, `4 / 6A`, `1 / 4 / 5` | Explicit Ring 1 store/policy (`UJ-19`/`20`/`22`), Ring 2 9 Pi cuts (`UJ-20`), Ring 4 host integration (`G-11` broken-file swap, `G-12` full backup/offline erase receipts), Ring 5/6A UI & packaged release. |
| `UJ-23`, `UJ-24` | `2`, `1 / 3 / 4` | `UJ-23` preserves **`G-01`** (`UJ-23.4` disposition) & **`G-02`** (`steerActiveInference` export); `UJ-24` distinguishes W6 fast-path fixture (1) from 5 owner-facing prompted cards (3/4). |
| `UJ-25`, `UJ-26`, `UJ-27`, `UJ-28`, `UJ-29` | `2 / 5`, `2`, `2`, `5 / 6A`, `5 / 6A` | Fake CLI/replay boundaries in real surfaces; `UJ-28`/`29` real Chromium & QuickJS end-to-end across workbench (5) and packaged shells (6A). |

### 3.2 All 10 Ratified ADRs (`ADR-E01`–`ADR-E10`) Closure Obligations
- **`ADR-E01` (Effect v4 Core):** Ring 0 onward — reproducible pinned `effect@4.1.7` build, mixed-wire corpora, scoped dependency cutover (`B1`/`B5`).
- **`ADR-E02` (100% Effect UI):** Rings 5 & 6A — all 66 UI entries + consumers, zero-React bundle closure, real-shell focus/IME/a11y, M3.34.
- **`ADR-E03` (Pure Effect Client):** Rings 5 & 6A — one replica/dispatcher per identity, `hudson-user` v3→v4 migration (`B4`), reload/offline & multi-window takeover yielding 1 receipt.
- **`ADR-E04` (Multi-Frontend HTML/OpenTUI/SwiftUI):** Rings 5, 6A & 6B — identical difficult semantic replay across HTML/OpenTUI/SwiftUI, patch sizes, `Resync`, `ResourceHandle` teardown; SwiftUI remains an unblocking trial in 6B.
- **`ADR-E05` (Windowed Transcript):** Ring 5 — W3 full-history `TwoSidedDepIndex` oracle under append/prepend, focus/search, spill, cross-window selection, eviction, and reflow.
- **`ADR-E06` (Role-Minimal Bun AOT):** Rings 2, 4 & 6A — role import graphs, signed offline empty-`PATH` assets (`G-04`/`G-05`/`G-06`), executable/transfer bytes, `S4` first-use latency, 0/1/4-writer process accounting.
- **`ADR-E07` (3-Layer Fencing & Separate `sqlite-reader`):** Rings 1, 2 & 4 — real Linux `sqlite-reader` process close, kill/reopen, stale epochs after move, 1 receipt, unaffected sibling writer.
- **`ADR-E08` (Thin Electron 6A, Resolved by `[DIR-01]`):** Retain packaged **`W1`, `W2`, `W7`, and `W8`** Electron receipts per OS; trial shells (`desktop-tauri`, `desktop-appkit`, `ui-swift-bridge`) retired in `[DIR-01]`; qualify Windows remote shell separately from the 4 POSIX host targets!
- **`ADR-E09` (Bounded Backpressure & Encode-Once):** Rings 0, 4, 5 & 6A — mixed-version corpora, incrementally bounded decompression (`B3`), stalled slow peer & disconnect during delivery, cursor replay, revocation, split durable-ACK vs presentation latency.
- **`ADR-E10` (Scoped Disposal vs. Durable Commands):** Rings 5 & 6A — Back, cover, reload, account switch/revocation, close/reopen asserting retained draft/anchor & durable turn alongside released workers, viewers, and query bindings.

---

## 4. Cross-Ring Risk Matrix & Stop/Go Governance (`CR3a` Medium/Low)

| Risk | Affected Ring(s) | Per-Cell Quantitative Early Warning Trigger | Concrete Mitigation / Fallback |
| --- | --- | --- | --- |
| **Runner RSS stays above ceiling despite lazy boot** | Ring 2 | Stage `S3` or `S5` `>90 MB` Mac or `>93.5 MB` Linux (`W1`) | Profile `Bun.generateHeapSnapshot("v8")` + `vmmap`/`footprint`; split static catalogs/regexes into lazy binary blobs; verify 0 WASM pages mapped before use. |
| **Schema decode or bounded decode slows SSP hot path** | Ring 0, Ring 4 | Unix framing `<45k/s` on `64 B × 1` OR `<15k/s` on `10 KiB × 1` OR `<12k/s` on `10 KiB × 16` | Keep offset-parameterized R8 framing + fast-path validated header bypass (`BP01`, `BP05` §2.1); keep incrementally bounded portable decode (`B3`) and qualify native adapter only with enforceable output/workspace caps. |
| **Dual-bounded window breaks complex `buildRows` joins** | Ring 5 | Any diff vs. full-history oracle on orphan, reset, rewind, later tool result, or `hudson.run_end` | Extend `TwoSidedDepIndex` summary/reverse entries rather than weakening byte caps; zero row/key drift permitted. |
| **`hudson-user` v3→v4 or `projectEffectSelection` migration strands work** | Ring 3, Ring 5 | Any missing thread-create row, wrong `(op_seq, rowid)` order, or blocked-upgrade failure | Retain compatible lookup + synthetic `threadKey` backfill (`B4`); validate populated legacy DBs, rollback, and SQLite/volatile parity before merging. |
| **Bun `bun:sqlite` or FFI symbol drift across OS targets** | Ring 1, Ring 6A | Compiled binary fails offline empty-`PATH` smoke on `dev` or Intel Mac | Keep `bun:sqlite` behind audited `StoreLive` opener (`ADR-E07`) and test all 4 POSIX targets (`darwin-arm64/x64`, `linux-arm64/x64`) + separate Windows remote-shell packaging. |
| **Ring 6B trial shells retired (`[DIR-01]`)** | Ring 6B | Unqualified WKWebView/Tauri/SwiftUI trial shells removed | Resolved `ADR-E08` on `ring6a-thin-electron` (`apps/desktop`) and verified Electron `W1`/`W2`/`W7`/`W8` + 10-target zero-React closure. |
| **Silent prompt or tool schema drift breaks agent behavior** | Ring 2, Ring 3 | Any single strict-replay cassette hash mismatch | Block merge immediately; inspect raw byte diff at inference boundary (`BP02`). Prompts, tools, steers, and compaction are zero-tolerance byte-parity invariants. |

---

## 5. Execution Parallelism & Dual-Model Batch Governance

Once the owner approves moving to implementation:
1. **Strict Sequential Ring Backbone:** `Ring 0 → Ring 1 → Ring 2 → Ring 3 → Ring 4 → Ring 5 → Ring 6A → Ring 6B` (each ring unlocks only after its 5-step exit gate passes and Ring 6A ships independently of Ring 6B).
2. **Safe Acyclic Intra-Ring Parallelism:**
   - *Ring 0:* `protocol` → `shared`.
   - *Ring 1:* (`store`, `policy`, `events`) in parallel → `telemetry`.
   - *Ring 2:* `inference` → `agent` → `runner`.
   - *Ring 3:* `broker` (+ Rust `hudson-browse`), `channels`, and `project` develop in parallel against locked Rings 0–2!
   - *Ring 4:* `host`, `hub` → `apps/control`, `apps/update`, and `apps/telemetry` develop in parallel against locked Rings 0–3!
   - *Ring 5:* (`client`, `ui`) in parallel → (`platform`, `ui-logic`, `elements`) in parallel → `app` + `apps/workbench`.
   - *Ring 6A:* `ui-tui` → `apps/cli`; `apps/desktop`, `apps/web`, `apps/mobile`, and `apps/site` in parallel against locked Ring 5.
   - *Ring 6B (`[DIR-01]`):* Electron qualification & 10-target zero-React closure (`bench/ring6b/*`; trial shells retired).
3. **Batch Review & Evidence Retention:** Every ring exit PR/batch runs dual-model adversarial parity + flame-graph + leak-diff review through the repository's batch review workflow, attaching raw observation counts, binary hashes, and compiler/symbol flags to any `config/budgets.json` update.
