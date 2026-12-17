# Adversarial Cross-Review of Blueprints 01–04 (Gemini XHigh → the reasoning model XHigh)

**Reviewer:** Gemini (XHigh) · **Date:** 1 December 2026  
**Reviewed Artifacts:**
- [Blueprint 01: Core, Layers, Protocol, Store, Telemetry & Policy](../01-effect-v4-core-layers-protocol-store.md) (`M01`–`M04`, 565 indexed files)
- [Blueprint 02: Agent Core, Runner/Pi, Inference & External Harnesses](../02-agent-runner-inference-and-harnesses.md) (`M05`–`M09`, `M26`, 93 fixed tools, 9 Pi crash cuts, 29 UJs)
- [Blueprint 03: Host Daemon, ExecutionEnvironment, Moves, Broker & Hub](../03-host-broker-sandboxes-moves-and-hub.md) (`M10`–`M13`, `M16`, `M23` Workers, `M24`, 60 BP/1 entries, 28 browser tools)
- [Blueprint 04: Project Home, Chief, Memory, Events & Channels](../04-project-chief-memory-events-and-channels.md) (`M14`, `M15`, `M17`, 562 fingerprinted files, 148 project refusals, Design 15 Plans 059–066)

**Verdict:** **Approve with 6 High-severity and 4 Medium/Low-severity cross-blueprint alignment resolutions required before implementation.** The individual technical depth, `effect@4.1.7` API verification, durable fencing discipline, and file-level parity inventories across `BP01`–`BP04` are exceptionally strong — zero silent feature cuts were found inside any single blueprint. Every finding below targets either a subtle runtime/type defect inside a code sketch or a cross-blueprint contract drift where `BP01`–`BP05` meet at shared seams. All 10 resolutions are locked canonically into [Blueprint 06: State Machines, Concurrency & 100% Parity Matrix](../06-state-machines-concurrency-and-parity-matrix.md) so implementers have a single conflict-free contract.

---

## High-Severity Findings (`N1`–`N6`)

### N1 · `BP01` `Timing.monotonicMs()` Loses Precision After 104.25 Days of Host Uptime
- **Location:** [Blueprint 01 L104](../01-effect-v4-core-layers-protocol-store.md#L104)
- **Defect:** `monotonicMs: () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000` converts a 64-bit nanosecond `bigint` directly to IEEE-754 `number` before dividing. `Number.MAX_SAFE_INTEGER` is `9,007,199,254,740,991` ns = **104.25 days**. Long-lived Linux/macOS host servers routinely exceed 104 days of uptime, causing nanosecond rounding jitter and breaking strict monotonic delta assumptions on fast timers.
- **Required Fix:** Compute `const ns = clock.monotonicTimeNanosUnsafe(); return Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1_000_000` (exact sub-millisecond monotonic resolution for >285,000 years, zero overflow).

### N2 · `BP01` `args()`/`stored()` Schema Sketch Leaks Index Signatures, Clones on Strict Calls, and Leaves `__proto__` Unchecked on `stored()`
- **Location:** [Blueprint 01 L223–247](../01-effect-v4-core-layers-protocol-store.md#L223-L247)
- **Defect:**
  1. Constructing `args(fields)` by wrapping `stored(fields)` (`Schema.StructWithRest(..., [Schema.Record(Schema.String, Schema.Unknown)])`) + `makeFilter` leaves the TypeScript type polluted with `& { readonly [x: string]: unknown }` unless explicitly erased via a closed `Schema.Codec` wrapper (and forces `StructWithRest` to iterate/clone excess keys before rejecting them on hot-path strict RPCs!).
  2. In `stored(fields)`, untrusted `JSON.parse` input carrying an own `"__proto__"` key passes `Schema.Record(Schema.String, Schema.Unknown)` unless decoded via null-prototype / explicit `__proto__`-rejecting parsing, creating a prototype-pollution vector when stored records are later spread or mutated.
- **Required Fix:** (a) Wrap `args()` with explicit closed TypeScript type erasure (`Schema.Codec<ClosedFields, ClosedEncoded>`) AND validate strict excess-key rejection without intermediate `Record` cloning on the fast path while preserving mixed strict-inside-loose and loose-inside-strict nesting. (b) Enforce `__proto__`-safe JSON decoding (rejecting or stripping own `__proto__` / `constructor` / `prototype` pollution keys unless explicitly allowlisted by a wire fixture) inside the `R24` codec layer.

### N3 · `BP02` `ExternalSession.runTurn` Stream Interruption Races with `interruptTurn()` and Can Drop Final Partial Text / `run_end`
- **Location:** [Blueprint 02 L154–160, L181](../02-agent-runner-inference-and-harnesses.md#L154-L160)
- **Defect:** `ExternalSession` exposes `runTurn: (req) => Stream.Stream<DriverEvent, DriverFault>` alongside a separate `interruptTurn: () => Effect.Effect<void, DriverFault>`. If a supervisor or abort signal interrupts the fiber consuming `runTurn` directly, Effect tears down the stream scope immediately — racing against `deferredCommit` (4,096 UTF-16 units / 40 ms coalesced thinking+text flush) and preventing the runner from observing the vendor CLI's aborted terminal event or writing the single bootstrap-owned `hudson.run_end` entry!
- **Required Fix:** Lock the cancellation protocol: **owner/user turn interrupts call `interruptTurn()` WITHOUT interrupting the `runTurn` stream fiber.** The `runTurn` consumer continues draining vendor frames until the vendor emits its terminal/cancelled event OR the explicit shutdown grace timer fires (`SIGTERM` → grace → `SIGKILL`), flushes `deferredCommit` (thinking then text), persists `hudson.run_end`, and only THEN exits its `Scope`. Direct stream-fiber interruption is reserved strictly for process-wide fatal teardown after shutdown grace expires.

### N4 · Cross-Blueprint Drift on Context Compaction Calibrated Caps (`200,000` vs `217,000` vs `272,000`)
- **Location:** [BP01 L271](../01-effect-v4-core-layers-protocol-store.md#L271), [BP02 L68 & L80](../02-agent-runner-inference-and-harnesses.md#L68), [BP03 L232](../03-host-broker-sandboxes-moves-and-hub.md#L232), [BP04 L119](../04-project-chief-memory-events-and-channels.md#L119)
- **Defect:** `BP02` accurately captures all three distinct ceilings:
  - Model working window: `min(modelCeiling, 272_000)` when compression-qualified, else `200_000`;
  - Calibrated hard admission cap: `200_000` normally, **`217,000`** on the confirmed-compressed path;
  - Per-role target / soft / hard / tail table (`staff 35k/115k/180k/15k`, `reader 35k/150k/200k/15k`, `manager 20k/60k/100k/8k`, `chief 15k/45k/80k/6k`, `errand 10k/30k/60k/4k`).
  However, `BP03` cites only `272,000`, while `BP01` and `BP04` cite `200,000` without the `217,000` confirmed-compressed calibrated cap. An implementer reading `BP04` could hard-code `200_000` and fail `compaction-strict-thresholds.test`.
- **Required Fix:** Lock `BP02`'s exact three-tier threshold specification as the sole authoritative table in [Blueprint 06](../06-state-machines-concurrency-and-parity-matrix.md) and forbid duplicating truncated copies.

### N5 · Cross-Blueprint Workspace DAG Divergence (`BP01` vs `BP05`)
- **Location:** [BP01 L13–32](../01-effect-v4-core-layers-protocol-store.md#L13-L32) vs [BP05 §1.2](../05-effect-ui-client-and-multi-frontend.md#12-hard-package--dependency-boundaries-m3-n5-adr-e01)
- **Defect:** `BP01`'s dependency table preserves `ui → elements → app` without listing the multi-frontend split (`@hudson/ui-logic`, `@hudson/ui-tui`, `@hudson/ui-swift-bridge`) that `ADR-E04` and `BP05` require to keep host-neutral `@effect/ui` logic free of DOM/HTML imports! Conversely, `BP05` names `@hudson/client-effect`, `@hudson/ui-html`, and `@hudson/elements-html`, which diverge from `BP01`'s package names (`client`, `ui`, `elements`).
- **Required Fix:** Unify ONE canonical workspace DAG in [Blueprint 06](../06-state-machines-concurrency-and-parity-matrix.md) (preserving existing workspace package slugs where practical and adding the three clean multi-frontend packages):
  - `packages/client` (`@hudson/client` — pure Effect v4, zero React/DOM/TanStack/`@effect/ui`)
  - `packages/ui-logic` (`@hudson/ui-logic` — host-neutral `@effect/ui` core only; imports `protocol`, `shared`, `client`)
  - `packages/ui` (`@hudson/ui` — `@effect/ui/html` + `@effect/ui-kit` + Tailwind v4 tokens; zero `client`, zero React)
  - `packages/elements` (`@hudson/elements` — `@effect/ui/html` + `ui` + scoped imperative mounts; zero `client`, zero React)
  - `packages/app` (`@hudson/app` — binds `client` + `platform` + `ui-logic` + `ui` + `elements` for HTML shells)
  - `packages/ui-tui` (`@hudson/ui-tui` — binds `ui-logic` + `@effect/ui-opentui` for lazy `hudson tui`)
  - `packages/ui-swift-bridge` (`@hudson/ui-swift-bridge` — binds `ui-logic` to versioned `Snapshot`/`Patch`/`Event` + `ResourceHandle` protocol)

### N6 · `BP01` vs `BP03` SQLite Concurrency Topology: Host Store Worker vs Runner Single-Thread Writer
- **Location:** [BP01 L283, L352–364](../01-effect-v4-core-layers-protocol-store.md#L283) vs [BP03 L29](../03-host-broker-sandboxes-moves-and-hub.md#L29)
- **Defect:** `BP01` accurately notes that synchronous `bun:sqlite` calls occupy their owning OS thread, and `BP03` preserves the host daemon's dedicated **store Worker thread** (`host.sqlite`) so synchronous fsyncs never block the daemon's SSP/1 socket event loop. `BP01` does not explicitly specify that TWO distinct SQLite execution topologies exist under `StoreLive` — (1) `HostStoreWorkerLive` (dedicated Bun `Worker` owning `host.sqlite` + `policy.sqlite` / `project.sqlite` off the daemon event loop) and (2) `ThreadStoreLive` (main-thread fenced writer in each dedicated `runner` OS process + out-of-process `IsolatedReaderLive` `sqlite-reader`) — nor how runner synchronous WAL checkpoints bound worst-case pause time relative to the 10 s runner heartbeat and 32 s daemon watchdog!
- **Required Fix:** Explicitly split `StoreLive` into `HostStoreWorkerLive` (dedicated Worker thread for daemon/project/policy DBs, FIFO priority queue with starvation promotion) and `ThreadStoreLive` (runner-local synchronous fenced writer with bounded incremental auto-vacuum & `PASSIVE` checkpoint cadence + out-of-process `sqlite-reader` for `quick_check`/`VACUUM INTO`), ensuring synchronous commits never starve the 10 s RP heartbeat!

---

## Medium & Low-Severity Findings (`N7`–`N10`)

### N7 · Inconsistent `Context.Service` Tag Identifiers Across Blueprints (`hudson/...` vs `@hudson/...`)
- **Location:** `BP01` (`"hudson/shared/Timing"`, `"hudson/store/Store"`), `BP03` (`"hudson/host/ExecutionEnvironment"`), vs `BP02` (`"@hudson/runner/ExternalHarnessDriver"`), `BP04` (`"@hudson/project/ProjectHome"`, `"@hudson/channels/ChannelAdapter"`).
- **Required Fix:** Standardize ALL Effect v4 `Context.Service` identifiers across the monorepo to **`@hudson/<package>/<ServiceName>`** so tracing, layer diagnostics, and automated lint rules remain uniform.

### N8 · Canonicalize `browser-frame-bytes.v1` Feature Negotiation & Ownership Across `BP01`, `BP03`, and `BP05`
- **Location:** [BP01 L267](../01-effect-v4-core-layers-protocol-store.md#L267), [BP03 L173](../03-host-broker-sandboxes-moves-and-hub.md#L173), [BP05 §4.2](../05-effect-ui-client-and-multi-frontend.md#distinct-scoped-imperative-viewers-h16-m4).
- **Required Fix:** Lock ONE canonical negotiated extension contract (`browser-frame-bytes.v1`) in [Blueprint 06](../06-state-machines-concurrency-and-parity-matrix.md): negotiated strictly on both SSP peers during `hello`; carries header metadata + raw immutable JPEG/WebP byte body (avoiding base64 inflation); falls back seamlessly to existing inline `dataBase64` + hash/size blob-read for legacy peers; never claims zero-copy across boundaries that must encrypt (Noise) or copy across Electron `MessagePort` unless ownership transfer (`transferList`) is verified.

### N9 · `BP04` `ChannelAdapter.perform` Non-Idempotent Carrier Cancellation Guard
- **Location:** [BP04 L189–196](../04-project-chief-memory-events-and-channels.md#L189-L196).
- **Required Fix:** Explicitly bind `ChannelAdapter.perform` to the same outbox barrier rule as `BP01` `DispatchLive`: persist `sending` intent + canonical content digest BEFORE calling carrier HTTP APIs; mask interruption during post-call receipt persistence; on Worker eviction or mid-POST timeout, transition to `unknown` and run `ChannelAdapter.reconcile` (NEVER blindly retry a non-idempotent carrier post via an outer `Schedule`).

### N10 · Document Uncalled Baseline Helpers Explicitly (`websocket.ts` Steer Helper & `profile:<name>` Encryption)
- **Location:** [BP02 L40](../02-agent-runner-inference-and-harnesses.md#L40) (`packages/inference/src/models/websocket.ts` steer helper) and [BP03 L176](../03-host-broker-sandboxes-moves-and-hub.md#L176) (`profile:<name>` at-rest encryption).
- **Required Fix:** Track all pre-existing baseline gaps in ONE consolidated Baseline Dispositions table in [Blueprint 06](../06-state-machines-concurrency-and-parity-matrix.md) (`UJ-23.4` QuickJS `yield_unsupported`, `websocket.ts` uncalled WS steer helper, `profile:<name>` unverified at-rest encryption, `UJ-09` two-ended controller gap, `UJ-21` broken-thread-file pending proof, `UJ-22` full backup/deletion pending proof, desktop utility `restore` consumer gap, iOS streaming file-writer absence, `R3` `rg`/`hudson-browse`/Darwin x64 packaging defects) so parity teams distinguish baseline defects from rewrite regressions cleanly.
