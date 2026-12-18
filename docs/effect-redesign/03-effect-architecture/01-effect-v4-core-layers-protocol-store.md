# Hudson core on Effect 4.1.7

A thread has one writable OS process. That process holds its kernel lock and its SQLite connection for the same ownership interval. A daemon, browser, mobile view or telemetry exporter may disappear during a turn. None owns the turn. Effect scopes implement the lifetime of an open resource. The Pi log, placement receipt, effect journal and request ledger determine what survives the next process.

This is a redesign specification. The four inventory registers at the end assign every M01–M04 file and its indexed contracts to an owner. They incorporate the linked atlas rows down to field, literal, SQL object, timing, error and source symbol. The ordered inputs to the model remain release artifacts, including whitespace, omission, role, attachment order and tool schema. Migration acceptance requires differential replay and crash evidence. Coverage of the design alone cannot establish equivalence in a running port.

## Workspace and runtime composition

Pin `effect` and `@effect/platform-bun` at **4.1.7** for qualification, and pin UI core and kit at **9a74c8278e18ceea2ef0aa153d1b78fb69a8694a** from the same source build. Later 4.x versions repeat qualification. The reference used here is the published Effect tarball with npm SHA-1 `170cc710f4c194142bb610fb6ffeb310cf0a0597`. It exports `Context.Service`, `Schema.TaggedError`, `Schema.TaggedStruct` and `Layer.effect`. The last builds in the layer scope. For the supervisory role use scoped children, `FiberSet.make/run/join` and an OS process supervisor. Importing `effect/Supervisor`, `ServiceMap` or `Layer.scoped` would give the wrong API at this pin. Use the platform adapter at Bun role entry points. Web, OpenTUI, workerd and native have distinct hosts. [Published source](https://registry.npmjs.org/effect/-/effect-4.1.7.tgz) · [UI service construction](../00-references/effect-ui/src/Command.ts) · [Ratified decisions §4.7](../02-research/04-phase1-cross-review-and-decisions.md#47-final-ratified-phase-1-adr-table)

The table specifies the proposed production import direction. Each row may import the named lower-level packages or subpaths. Siblings exchange protocols or receive implementations of ports declared by their consumer. Barrels never load an entire role graph. Type-only contracts must also obey the DAG. Test-only imports live in a separate graph.

| Package or build target | Dependencies and ownership |
| --- | --- |
| config | Build tooling, six TS targets, text assets, Tailwind and fixture configuration. Strict, exactOptionalPropertyTypes, no implicit ambient type packages, isolated modules. Replace the React compiler/router plugin only for the redesigned bundles. |
| protocol | Effect Schema, pure wire byte codecs, crypto interfaces and audited primitives. Zero workspace dependencies. Separate neutral subpaths for wire, records, schemas, fixtures, trust, release, Keeper and Arbiter. |
| shared | Protocol. Timing policy, SQL ports, canonical IDs, collection and coalescer, outbox algorithm, decision framing, presentation data and platform-neutral catalog. |
| events, client | Protocol and shared only. Events owns civil schedule data and folds. Client owns the identity-scoped replica, transport/session, cursors, durable commands and persistence ports. No renderer dependencies. |
| store | Protocol and shared. Owns SQLite, file/OS identity and Pi storage adapter. Physical store implementations stay on Bun. Accept inference and policy data through typed ports. |
| policy | Protocol and shared. Owns guard, classifications, spending and halt transitions. SQL, audit, sandbox, decide and runtime delivery are ports provided at composition. |
| telemetry, inference | Protocol/shared and necessary store subpaths. Redaction/audit/observations and subscription-only inference respectively. Supply policy with a narrow decide or append port. Inference obtains credentials through host custody. |
| channels | Protocol/shared and neutral events contracts. Owns channel adapter and gateway behavior. Cloud and Bun adapters have independent entry points. |
| project | Protocol/shared/events, store and telemetry; receives runner launch, policy and delivery capabilities as ports. Owns project/home state, staff, private evidence, outbox and receipts. |
| agent | Protocol/shared/store/inference/policy. Owns the prompt composer, tools, memory and compaction policies. |
| broker | Protocol/shared/store/telemetry/policy as needed. Adapters for MCP, browser, sandbox, instruments and native helpers. Consume authenticated BP requests. |
| runner | Protocol/shared/agent/inference/store/policy/telemetry. Project/channel/event interactions through ports/wire. Owns the pinned Pi session, journal and RP peer per thread. |
| host | Composes role-specific local services for the daemon, sessions and project home. Runner and broker are executable peers. Import their protocol declarations or launch descriptors; never import their process main into a daemon startup path. |
| hub | Protocol/shared/events/channels; workerd platform adapters, DO storage and one alarm. Host, runner and project remain remote peers. |
| platform | Protocol/shared and client link port. Capability façade supplied by web, Electron and mobile adapters. The web-local subpath keeps the sandbox-free entry independently loadable. |
| ui → elements → app | UI imports Effect UI/kit and primitive implementations. Elements imports UI and shared props. App composes client/platform, elements and UI into presentation sessions. Core and elements keep client-independent contracts. |
| fixtures, testkit, e2e | Fixtures own scenario data. Testkit owns replay, physical fault injection and platform doubles. The e2e workspace composes real role entry points and test-only Layers. Production code has zero edges to testkit or e2e. |
| apps | cli selects roles; desktop/web/mobile/workbench host app; control and telemetry bind their service endpoints; update and site own distribution and documentation. A terminal role binds shared screen logic to OpenTUI. Optional SwiftUI binds the versioned semantic projection. Launcher keeps its built-ins-only verification path. |

Platform adapters receive clock, entropy, crypto keys, filesystem, process identity, transport, browser storage, DOM/window or native handle explicitly. Only role roots obtain host facilities. Ban ambient time, timers, environment, default fetch and default runtime invocation in domain modules. Keep source/target types separate, especially missing, explicit null, false, zero and empty byte arrays. Native addons, workers, embedded JS and platform-specific WASM resolve only in their roles. Reproduce offline source and bytecode-compiled startup with unrelated cwd and empty PATH, including ripgrep, Browse extension/helper, workers and updates. Validate the production graph through dependency and built-chunk inspection. The proposed manifest allowlist replaces AD-52 only when the redesign is adopted.

| Runtime scope | Layer construction and exit order |
| --- | --- |
| Executable | A tiny argv switch imports one of cli, daemon, runner, broker, sqlite-reader, proxy, TUI or the specific helper. Build only the selected root with BunRuntime. OS service manager owns the daemon, independent of Electron. |
| Daemon/DO | Compose platform → identity/clock → DBs → home/ledger/policy → transports. DO mutations complete in platform transactions and use one persisted alarm per object. No Bun process layers in workerd. |
| Runner | Identity, private paths and lock → isolated preflight → fenced DB → Pi → guard/inference/tools → RP and heartbeat. Begin admission only after checks succeed. Close RP admission, join admitted work, settle or leave durable evidence, close/checkpoint DB, release retained copy and lock. |
| Connection | Acquire transport and optional Noise state, negotiate, create call table and per-subscriber delivery state. Close rejects admissions, cancels connection work, joins senders and releases leased frames/keys. Receipt-backed work already committed has its own owner. |
| Client identity/window | One replica/outbox above windows, route-specific read projections below. Rebind on identity change. Per-view scopes release queries, listeners and heavy viewer handles. Persist route/draft/selection identity for resume. |
| Test | Provide strict replay, fake clock/entropy/hub/merchant/provider and scripted CLI or native fixtures at external boundaries. Run real SQLite and multiple OS processes for fencing. Never call live models. |

Effect `Layer.provide` supplies a consumer's requirements, `Layer.mergeAll` combines independent services. Build a shared service once per intended identity and scope; a second layer build for a component must never reopen the same thread database. Use `Ref` for in-process counters, `SynchronizedRef` for asynchronous transitions within one owner, `SubscriptionRef` for latest projections, `Deferred` for one completion, `Latch` for admission state, and `Semaphore` for bounded concurrent work. `Queue` carries work and `PubSub` fans out transient wakeups. Each wakeup consumer recovers from an authoritative row or cursor. A grant, payment, placement, sequence or receipt across processes requires durable compare-and-swap. An Effect interruption is an observation by a caller and cannot undo a committed transaction.

**Governing decisions.** ADR-E01 fixes the pins and compiler. ADR-E02 confines all production DOM UI to one React-free Effect UI tree. ADR-E03 places the replica/outbox above query lifetimes. ADR-E04 sends revisioned Snapshot/Patch/Event across a native boundary and compares a direct presentation session with a semantic view/host. ADR-E05 bounds both rows and bytes, preserves stable keys/anchor and subscribes the tail separately. 120 rows is an experiment. ADR-E06 prescribes lazy bytecode-compiled roles. ADR-E07 fixes OS writer ownership. ADR-E08 starts on thin Electron; alternative shells qualify on identical workloads. ADR-E09 keeps framed bytes, durable IDs and gap recovery. ADR-E10 disposes route resources, pauses hidden subscriptions and reopens from handles. Every preserved AD and its exceptions are assigned below.

## Shared mechanisms and Effect interfaces

The names ending in Live below are proposed Hudson layers. Each exposes the corresponding atlas exports through the same public subpaths. Pure codecs, folds, selectors and clock arithmetic stay ordinary typed functions within Effect programs. Use effectful boundaries at acquisition, cancellation, scheduling and I/O.

| Block | Single owner and service contract |
| --- | --- |
| R1 | protocol/canonical, SignatureKeys port. RFC 8785, exact tag/NUL/canonical bytes and raw/DER ES256 adapters; verify original signed fields. |
| R2 | protocol/crypto, Entropy/Crypto ports. SHA-256, HMAC, constant-time equality, base32 and length-prefixed deterministic derivation. Keep each ID supplier, random/monotone lane and domain separator. |
| R3 | protocol/trust/seal, CustodyLive. HPKE, addressed object/stream keys, chunk index/final bit and key disposal, described below. |
| R4 | shared/retry, TimingLive. One decision per attempt and clock-driven sleep. Return the same next delay to durable-alarm consumers. |
| R5 | shared/sql, MigrationLedger and RequestLedger at the owner's transaction; inject SqlExec. Component version, evidence, canonical digest, stored/pending/conflict and duplicate result. |
| R6 | store/sqlite, StoreLive. One database opener per file/process, checked pragmas, fences, serial transactions and isolated reads. |
| R7 | store/fs and process, PrivateFsLive/ProcessIdentityLive. Atomic same-directory replacement and identity-checked signaling. |
| R8 | protocol/frame and host/remote, FramedLinkLive. Message bytes, outer stream prefix, SSH markers and bounded helper-line exceptions. |
| R9 | events/schedule, pure next occurrence for in/at/every/cron/rrule; preserve zone, DST, missed fires and deterministic jitter. Persist next appointment. |
| R10 | hub/alarm, AlarmLive. One timers table, registered job kinds, earliest due platform alarm; wake, transact, compute next due. |
| R11 | hub ingress. Authenticate hook and apply per-hook limit before object admission, seal and commit before successful HTTP response. |
| R12 | host/supervise, ChildSupervisorLive. Empty starting environment plus allowlisted entries, readiness, 4 KiB stderr tail, idle stop, crash window, R4 restart and verified R7 identity before signals. |
| R13 | telemetry/log, redact and doctor. Bounded diagnostic writer, registered patterns, audit recovery and common doctor results. |
| R14 | protocol/errors and process-exits. Translate internal failures once, preserving published code, behavior, docs anchor and exit integer. |
| R15 | runner replay compiler, policy/withEffect and project service outbox. Intent, barrier, effect, reconciliation, settlement and replay. |
| R16 | host/session and client/link. One subscriber state per SID, two flight slots, cursor replay/reset; SspSession owns resubscription. |
| R17 | client/persist and outbox. Persist before send; debounced IndexedDB/platform.storage, visibilitychange/pagehide flush and BroadcastChannel synchronization. |
| R18 | elements virtual list, client blob.put. Keyed prepends and persisted heights; resumable part acknowledgements and upload progress/error independent of mounted view. |
| R19 | testkit, external doubles from M26 R19, strict replay and original invariant runner. Real daemon replaces temporary RP double after stage 2. |
| R20 | protocol/release, launcher, desktop and npm shim share the signer/verifier bytes, key rotation, staging, install exits and rollback. |
| R21 | shared/coalesce, Clock-provided latest-per-key writer with a final flush. |
| R22 | bench/lib, unchanged sampler, percentile, budget/baseline and result JSON. Compare identical visible workload and hardware. |
| R23 | protocol/version. Compare epoch then revision. Only strictly newer replaces a derived row. |
| R24 | protocol/schema, per-node stored/openEnum/args metadata, validation, wire projection and frozen schema/fixture exports. |
| R25 | shared/outbox, DispatchLive. The owning SQLite/DO transaction inserts cause and row; one unsettled head per target, settled by revision and receipt. |
| R26 | shared/worker-entry. Resolve the importer's source path or the embedded workspace path; the scoped caller owns worker or child. |
| R27 | shared/control-plane. Normalize an origin then discover with a credential-free, cancelable request. |
| R28 | shared/decisions owns exact framing and score parsing; inference/decisions owns decide and subscription utility transport. Keep predicate/choice/score, cached inputs, chunking, normalization, lowest-effort the utility model utility fallback and purpose accounting. Native decisions only with advertised support. |
| R29 | shared/ring. Synchronous fixed or growable circular storage. Each subscriber has an explicit entry and byte policy. |
| R30 | agent/compaction and project home own quiet-time and baseline computation; runner rechecks held state at commit. Explicit refresh, four successful compactions, qualifying quiet boundary and cold ratio retain precedence and DST behavior. |
| R31 | host/orchestration and thread-create. Resolve inventory, binary, model/profile, subscription and pinned native role at target before durable reservation. Keep request and cause on retries. |

### Timing, queues and outbox ownership

These interface sketches use Effect imports from the qualified release and domain types from the named atlas owners. `Timing` is acquired once per retry sequence. Capture the Clock service to use its synchronous readers inside atomic hot paths. Distinguish wall milliseconds used in persisted rows from monotonic elapsed time used for local deadlines.

```ts
import { Clock, Context, Duration, Effect, Layer, Schedule } from "effect"

class Timing extends Context.Service<Timing, {
  readonly wallMs: () => number
  readonly monotonicMs: () => number
  readonly sleep: (ms: number) => Effect.Effect<void>
}>()("hudson/shared/Timing") {}

const timingLayer = Layer.effect(Timing, Effect.gen(function* () {
  const clock = yield* Clock.Clock
  return {
    wallMs: () => clock.currentTimeMillisUnsafe(),
    monotonicMs: () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000,
    sleep: (ms: number) => clock.sleep(Duration.millis(ms))
  }
}))

type RetryObservation = {
  readonly attempt: number
  readonly healthyForMs?: number
  readonly retryAfterMs?: number
}
function delaySchedule(delayFor: (input: RetryObservation) => number) {
  return Schedule.fromStep(Effect.succeed((_now: number, input: RetryObservation) => {
    const ms = delayFor(input)
    return Effect.succeed<[number, Duration.Duration]>([ms, Duration.millis(ms)])
  }))
}
```

The retry driver owns validation, admission, stop-on-error and both attempt bounds. Only an admitted delay goes through the schedule. With one-based step index or capped exponential base, the exact delay is min(cap, max(floor(min(cap, base) × sample), retryAfterMs)); no jitter uses 1. Reset index on the configured healthy interval. Preserve the global attempt number, Object.is change of observation and a ceiling of five attempts without fresh evidence. Preserve the possible wait before a denied attempt when observing state. DOs calculate nextDelay without starting a fiber timer. At the timer adapter, validate finite nonnegative waits, ceil native segments at 2,147,483,647 ms or less, and recompute against the original monotonic deadline. Preserve the caller's abort reason at Promise/AbortSignal ports. Test wall jumps separately from monotonic time.

```ts
import { Context, Effect, Scope } from "effect"
import { RingQueue } from "@hudson/shared/ring"
import { CoalescingWriter, type FlushScheduler } from "@hudson/shared/coalesce"
import { Layer } from "effect"
import { isNewer, nextRev, type RecordVersion } from "@hudson/protocol/version"
import { workerEntryUrl } from "@hudson/shared/worker-entry"

interface Buffers {
  readonly ring: <A>(initial: number, limit: number) => RingQueue<A>
  readonly coalescer: <K, V>(
    intervalMs: number, maxKeys: number,
    write: (batch: ReadonlyMap<K, V>) => void,
    equal?: (a: V, b: V) => boolean
  ) => Effect.Effect<Coalescer<K, V>, Error, Scope.Scope>
}
interface Coalescer<K, V> {
  readonly set: (key: K, value: V) => boolean
  readonly flush: () => Effect.Effect<void, Error>
  readonly close: () => Effect.Effect<void, Error>
}
class BufferFactory extends Context.Service<BufferFactory, Buffers>()("hudson/shared/Buffers") {}
function buffersLayer(scheduler: FlushScheduler, report: (error: Error) => Effect.Effect<void>) {
  const errorOf = (cause: unknown) => cause instanceof Error ? cause : new Error(String(cause))
  const service: Buffers = {
    ring: <A>(initial: number, limit: number) => new RingQueue<A>(initial, limit),
    coalescer: <K, V>(intervalMs: number, maxKeys: number, write: (batch: ReadonlyMap<K, V>) => void,
      equal?: (a: V, b: V) => boolean) => Effect.gen(function* () {
      const writer = yield* Effect.acquireRelease(
        Effect.try({ try: () => new CoalescingWriter({ intervalMs, maxKeys, scheduler, write, ...(equal && { equal }) }), catch: errorOf }),
        (writer) => Effect.try({ try: () => writer.close(), catch: errorOf }).pipe(Effect.catch(report))
      )
      return {
        set: (key: K, value: V) => writer.set(key, value),
        flush: () => Effect.try({ try: () => writer.flush(), catch: errorOf }),
        close: () => Effect.try({ try: () => writer.close(), catch: errorOf })
      }
    })
  }
  return Layer.succeed(BufferFactory, service)
}
function replace<V extends RecordVersion>(held: V, incoming: V): V {
  return isNewer(held, incoming) ? incoming : held
}
const revision = (prior: number, wallMs: () => number) => nextRev(prior, { now: wallMs })
const readerEntry = (moduleUrl: string) =>
  workerEntryUrl(moduleUrl, "./sqlite/reader.worker.js", "packages/store/src/sqlite/reader.worker.js")
```

BufferFactoryLive builds factories with the role's scheduler. Preallocate hot R29 rings at the intended ceiling. Logical cap can be smaller than backing power-of-two length. General ring starts at 16 by default and grows by doubling when allowed. Full push returns false, shift clears the slot, drain appends into the caller's array, filter compacts stably in place. No Promise, fiber, slice or array shift per token. Count bytes as well as entries, including borrowed backing stores retained by slow peers. A subscriber chooses stall, stale/resnapshot or latest-frame replacement according to its channel contract. A full ring never silently consumes a durable command or receipt.

R21 keeps pending and last-successful maps, one timer, validated maxKeys and equality (Object.is by default). Setting back to last published removes pending work unless a flush is in progress. Full pending map rejects a new key. Snapshot the batch, run the writer in insertion order, remove only equal pending values, keep reentrant sets, evict oldest last-successful key at capacity. A failed flush keeps pending and schedules again. The scheduler belongs to the containing scope and cancels its timer after the final flush attempt, including a failed final close. Reentrant close fails; failed close reopens and reschedules. Explicit effectful close surfaces failures; finalization also attempts close and reports failures to the owner. Durable writes bypass R21. R23 rejects unsafe or non-increasing max(rev + 1, wallMs). R26 resolves source relative to the caller, and any file:///$bunfs/ caller against file:///$bunfs/root/ plus workspaceEntry. A worker URL alone grants no permission to open a writable thread inode.

```ts
import { Context, Effect, Layer } from "effect"
type OutboxRow<P> = {
  readonly key: string; readonly target: string; readonly effect: string; readonly payload: P
  readonly createdAt: number; readonly attempts: number; readonly probes: number
  readonly revision: number; readonly state: "pending" | "sent" | "unknown"
}
type Settlement<R> = { kind: "done"; receipt: R } | { kind: "failed"; reason: string } | { kind: "unknown" }
interface DispatchTarget<P, R> {
  readonly send: (row: OutboxRow<P>) => Effect.Effect<Settlement<R>, Error>
  readonly reconcile: (row: OutboxRow<P>) =>
    Effect.Effect<Settlement<R> | { kind: "absent" }, Error>
}
class Dispatcher extends Context.Service<Dispatcher, {
  readonly dispatchDue: Effect.Effect<number, Error>
}>()("hudson/shared/Dispatcher") {}
const dispatcherLayer = (dispatchDue: Effect.Effect<number, Error>) =>
  Layer.succeed(Dispatcher, { dispatchDue })

class Discovery extends Context.Service<Discovery, {
  readonly check: (address: string | { address: string; mode: "cors" }) =>
    Effect.Effect<VersionDescriptor, DiscoveryFailure>
}>()("hudson/shared/Discovery") {}
```

DispatchLive binds an owner's SqlExec, target registry, clock, batch, lease and R4 schedule. Insert canonical payload, target, effect and key derived from hudson/outbox/v1 in the causing transaction. Existing key with different bytes/target/effect conflicts. At startup and every due wake select the earliest unsettled row for each target, claim by expected revision/expiry, persist sent and increment attempts **before** calling the target with that identity. For sent/unknown, or when send rights have expired, reconcile first. Only an explicit absent result and valid rights permit a new send. Keep separate send/probe counts, five-attempt bound, 13-day resend horizon, nextAt and revision-checked finish. Pre-send abort releases through expiry; ambiguous send records unknown. A permanent unknown head blocks its target even when nextAt is null. Other targets can progress. Late replies to superseded leases cannot settle newer work.

DiscoveryLive binds the platform fetch port, caller cancellation and the versionDescriptor codec. Accept bare HTTPS origins or HTTP localhost/127.0.0.1/[::1], after trim and root-path validation; reject userinfo, query and fragment. GET /v1/version with Accept application/json, mode same-origin or explicitly cors, credentials omit, redirect error, cache no-store and no-referrer. Recheck cancellation during JSON error and after read. Preserve distinct invalid-address, status-bearing ControlPlaneHttpError, descriptor and abort outcomes.

### Model-visible shared data and platform boundaries

Conversation contracts carry rich rows (tool, nested operation, payment, interrupted/unknown, orphan, unsupported, gap, earlier, compaction/reset and handoff), author, source, unread and selection identity and preview/body handles. Preserve 120,000 composer characters, 100 attachments, 10 MiB per image, 80 MiB total images, 50 MiB per file, minimum 1 byte, 255 filename characters and 20 model images; advertised host maxima can only lower them. A skill, reference, user-authored text and a generated suggestion keep different provenance. Suggested replies preserve 1–3 trimmed choices of at most 80 UTF-16 units, order, case-insensitive deduplication, generic-choice filter and optional 160-unit prompt.

DecisionCompiler validates 1–400 questions (utility batches of 64), four purposes and four roles; choices retain unique raw values and scores ordered 2–10 levels. Reuse the authored DECISION_SYSTEM_FRAMING and system/user/user message assembler, unchanged property insertion order, role/newline boundaries, JSON.stringify for evidence, image URL truncation and per-question schema. Keep refusal handling, last duplicate weight, zero-total uniform normalization, first valid reported choice and score/confidence fallback. Declarative UI keeps its flat root/element/state graph and ordered component/action catalog, original parameter-description bytes and structural/autofix order. Preserve limits of 512 KiB, 250 elements, depth 12, 100 children, 200 repeated items, 1500 rendered nodes, 512 KiB rendered text, 64 placeholders and eight chained actions. Feed the validated spec to a renderer adapter. A UI implementation change cannot change the model's advertised tool. Shared prompt and catalog contracts

PlatformLive version 1 preserves optional ports and independent flags, synchronous null-on-missing storage, UTF-16 link semantics and generation-bound native custody. On browser pairing capture the original fragment and scrub browser history at construction, consume on first subscription; in native shells attach live listeners before draining buffered callbacks. Preserve same-site restrictions using private registrable domains, null sandbox in web-local, ordering and lifetime of share, push and notification handlers, and distinct save-picker/OPFS/native cancellation and close outcomes. Keep raw HTML frame and MCP sandbox frame on their separate source CSP, message validation and theme/resize paths. Platform lifecycle and route matrix

## Schemas, framed links and cryptographic custody

### Schema definitions and forward compatibility

Keep a single protocol catalogue indexed by subpath, method, role, minor and feature. Register typed codecs and an explicit object policy at each node when defining them. Check closure through arrays, unions, lazy definitions, nested records and forwarded schemas during build. Preserve the 70 direct strict/strip/loose sites independently. Mark optional wire keys with `Schema.optionalKey`, encode null only where the original accepts it, and preserve own-property checks, defaults, numeric ranges, case handling and field paths. Internal `_tag` values may identify typed failures. Retain the published discriminator (`t`, `kind`, `state`, literal opcode, etc.) on the wire. A generic tagged serializer would change signed records and model tool schemas.

```ts
import { Schema, SchemaGetter } from "effect"

function stored<const F extends Schema.Struct.Fields>(fields: F) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])
}

function args<const F extends Schema.Struct.Fields>(fields: F) {
  return stored(fields).check(Schema.makeFilter((record) =>
    Object.keys(record).every((key) => Object.hasOwn(fields, key))
  ))
}

function openEnum<const V extends readonly [string, ...string[]]>(values: V, fallback: NoInfer<V[number]>) {
  const known = Schema.Literals(values)
  Schema.decodeUnknownSync(known)(fallback)
  const interpret = (raw: string): V[number] => values.find((v) => v === raw) ?? fallback
  const projected = Schema.Struct({ value: known, raw: Schema.String }).check(
    Schema.makeFilter(({ value, raw }) => value === interpret(raw))
  )
  return Schema.String.pipe(Schema.decodeTo(projected, {
    decode: SchemaGetter.transform((raw: string) => ({ value: interpret(raw), raw })),
    encode: SchemaGetter.transform(({ raw }) => raw)
  }))
}
```

Each args node retains extra fields until its own check rejects them. This makes a strict child stay strict under a loose parent and a stored child stay loose under a strict parent. Historical stripping sites use plain Struct explicitly. At the compatibility boundary, project errors back to the original field paths, accumulation order and user-facing validation details. For registered args, export additionalProperties=false and the original closed TypeScript field shape; the index signature in the parser is local to validation. Record args/stored role and open-enum metadata when constructing each node, and reject a bare unregistered object or closed enum in a method declaration. Publish the exact former JSON schema (including x-hudson-open-enum, x-hudson-fallback, ordering, descriptions and original exception sites) from a checked contract artifact. Compare generated schemas to the baseline consumed by models and integrations; a generic Effect JSON Schema export is insufficient. Schema parse/encode can change object member order. Raw-forward and signed-original paths keep their original input alongside the typed view.

### Framing takes place at three different boundaries

| Boundary | Read, validate and emit |
| --- | --- |
| Byte stream | Channel/Stream adapter feeds the original incremental frame decoder. Read 4-byte unsigned big-endian length excluding prefix. Reject zero/over-budget, nonclean EOF and partial prefix. Preserve pushFirst remainder during handshake. Unix SSP, SSH proxy, RP and BP share this path. Message transports supply their own boundary. Keep bounded LF JSON with optional CR for the prescribed helper/launcher paths and the remote-shell marker parser. |
| Plaintext envelope | Flag 0/plain, 1/deflate-raw, 2/zstd; minimally encoded unsigned base-128 little-group-first header length (≤5 bytes, fifth ≤15); exact UTF-8 JSON object header; body is the remaining bytes. Validate flag, length, type, encoded and decoded budgets. Decompress the body only for a consumer requiring it. Hello/handshake restrictions take precedence. |
| Relay | A Hub relay routes the outer binary tag/addresses and opaque Noise ciphertext. An endpoint or trusted protocol bridge can inspect a bounded plaintext envelope header and route a borrowed body. Header consume projects known negotiated fields; forward retains original bytes and unknown fields. On the Hub JSON control path validate the complete public-field contract, including nested fields and the routed tag, and retain the *exact* raw text. No parse/stringify forwarding. Keep revalidation for untrusted constructed forwarded values; a validated immutable representation can reuse its proof within its scope. |

Use immutable-by-ownership byte slices. A contiguous frame is a subarray; fragmented arrivals assemble once in decoder storage. A synchronous callback borrows. An async spool, encryption job or slow connection takes a retained lease before yielding and releases on send completion, disconnect or scope exit. Charge backing allocation when a tiny view pins a large chunk; copy at that boundary if cheaper. Serialize gather writes per socket to prevent interleaving. Compression, encryption with distinct keys/counters and fragmentation necessarily produce distinct buffers. Share one encoded plaintext only among peers with identical payload, header and codec; keep SID/n/cursor metadata per subscriber. Secret inline results are cleared only after the transport takes ownership. Keep canonical signing, ordinary JSON encoding and byte-exact forwarding as separate operations.

| Link service | State transitions and limits |
| --- | --- |
| SspSessionLive | Select unix/ssh/lan/rtc/hub using the current direct-first route policy. Accept plain, bodyless opposite-role hello. Major 1, current minor 2 with 0–2 compatibility, canonical daemon epoch, local Unix token in constant time, feature intersection, zstd only if codec and feature agree, then shared deflate. Negotiate positive minima (defaults 64 calls, 16 MiB encoded, 64 MiB decoded); preserve skew warning >60 s, issuance cap at 300 s. Keep close 4400/4401/4403/4408/4409/4426/4429 and reason/retry. Direct heartbeat 15/30 s, Hub 60/120 s, outer paid/free ping 25/45 s. |
| CallRouterLive | Handle hello, sub, snap, upd, ack, unsub, end, call, res, cancel, part, pack, ping, pong and bye with published headers. Connection ID binds one in-flight call and survives cancel until finish. Full window returns overloaded/250 ms. Mutations key on caller and requestId; bind method, canonical parameters and body digest. Preserve guard order and special cases for project grants, mailbox, local-only, signed halt, migration proofs, replicated credentials, usage, feature/minor, caller and head age. |
| PublisherLive | Capture cursor/snapshot coherently. At most two outstanding update numbers; release ack by number and generation, keep live-only notices out of replay. Continue only with covered epoch/live, foreign conversation resets, restored hints and freshFromHead retain precedence. Tail ≤100 entries, otherwise newest 50 plus gap. Keep 256 updates/256 KiB/five minutes retained. Apply 1 MiB stale/8 MiB maximum, 30 s drain. Resynchronize only the lagging subscriber. Cadences interactive/relayed/visible/warm/metered 33/50/100/500/250 ms retain plan overrides. |
| Bulk and channels | Separate four part credits, zero-based sequence, exact pack; local 1 MiB/network 60 KiB, adaptive 250 ms window and 4 KiB slow-part target. Preserve opaque PTY byte order and 64 KiB terminal snapshot, trace identity, account/host authorization, credential and inference leases, Chord ops and all channel cursor unions. Receipts and keystrokes never pass through a latest-value cell. |
| RunnerPeerLive | 64 MiB RP/1 frame and decoded budget, JSON-RPC 2.0 safe numeric IDs, notifications and method-specific bodies. First plain bodyless runner.hello binds OS PID/boot/start, secret hash, thread reservation, instance, version 1.0, writer/placement, summary, custody/work/view/maintenance and hold. Distinguish superseded/drain/unload/unloading and acknowledgment; heartbeat 10 s, host watchdog independent of queued writer. Inline or header+payload delivery, ≤8 KiB contiguous write otherwise serialized parts; bound queued work at 128 and retained request bytes. Keep RP page max 200/1 MiB and numeric cursors distinct from SSP. Reject as -32700/-32600/-32601/-32602/-32000 with existing detail and retry semantics. |
| BrokerPeerLive | BP/1 plain 16 MiB, bodyless request. First hello checks peer and constant-time ticket, negotiates 1.0, returns epoch and catalogueRev; bad credentials audit/close, second hello conflicts. String/safe-int correlation ID, nullable error ID, validated task/trace, thread and result. Preserve phase per callId, pending and replay receipts. Allowlisted content inline ≤256 KiB, otherwise stage private path/hash/size atomically. Secret methods inline-only and wipe after write; keep optional bodyless payment.linkToken. Preserve unknown computer-script outcome and its exact user instruction. |
| BrowserViewLive | Existing browser snapshot/delta, tab list, viewport, URL, activeTabId, frame metadata/digest/optional dataBase64 and agent/handoff/owner are the fallback. Proposed negotiated feature browser-frame-bytes.v1 gives `browser/<tabId>` a JPEG byte body with the sequence, tab, size, timestamp, URL/title and control metadata. Negotiate on both peers before emitting the new form, validate declared size/dimensions and cap; permit opaque relays. Send current control and metadata reliably, coalesce only replaceable images to the latest acked-window successor. Preserve desktop 10 fps/q65/1280, mobile 4 fps/q55/960, first/last subscriber capture lifetime, stop within one second of disconnect, ordered owner input outside recording/transcript, lease release after grace and fresh observation after hand-back. Mixed-version peers retain today's complete behavior. |

**Domain schemas.** A neutral DomainCodecs module tree owns all 98 indexed source modules plus the manifest. Thread entries, submissions, activity, task graph, wake/message/answer, branch, workspace diff, capabilities, releases, inference records, harness, discovery, mail, personal integrations, spaces, channel files, payments, signed records and website jobs keep their exact public subpaths. ProjectDomain owns staff/work/area/duty/charter, project and account snapshots, memory/privacy, messages, evidence/reviews, decisions, typed refusal/action and operations with known and unknown variants. HubDomain owns account life cycle, binary frame tag and encoding map (24), owned controls (39) and raw forwarded controls (35), mailbox sealing, placement, notification, directory and ingress limits. Matched known tags still validate even when future operations can pass through. Ordered unions must retain fallbacks and rejection precedence. Preserve all 807 exports, 218 re-export entries, 529 literal/enum/discriminator sites, 70 object policy sites, 63 manifest subpaths and every field-level rule under their mapped source in the register. Use differential decoding **and encoding** against old schemas, with malformed known tags, future tags, null/absent, reordered keys, invalid own fields and extra signed members.

**Tool and conversation identity.** SSP submit carries ordered text/image/skill, attachments and UTF-16 reference ranges into joined text. RP input retains numeric conversation, stored vault handles, busy and onAbort, run/steer/followUp placement, optional review identity, duplicate and acted. Keep external harness-specific steering rules, withdrawal before/after placement, interrupt keep/withdraw, configure now/next_compaction, requested/deferred/applied compaction, nested tool IDs, sampling roles/system/options and image references. Model rebind drops encrypted reasoning at the same boundary. Store preserves the immutable Pi entry, ordered context edits, live docs/Chord replacement, compaction kind/profile/method/reason and actual durable submission. The runner owns prefix, thresholds, model, steer placement and extension/tool order. Preserve AD-10 soft lines of 115,000/60,000/45,000 and hard lines of 180,000/100,000/80,000 tokens for staff/Manager/Chief respectively, the 200,000 ceiling until compression is confirmed, the full role table for reader/errand and R30 freshness rules. Persist the resulting checkpoint and branch at the same Pi cut. Provider and compaction locators

### Noise, trust, Keeper and Arbiter

1. **NoiseLinkLive.** Scope each IK transcript, directional cipher pair and packer to one route. Keep Noise_IK_25519_AESGCM_SHA256, account/initiator/responder length-framed prologue hudson-ssp/1, responder static, es/ss then ee/se, canonical greetings and transcript-hash AAD. Resolve against verified log/delegate, compare static keys/initiator thumbprint, catch up and re-resolve on newer head, reject forks with notice. Initiator confirms on finish, responder on first authenticated transport record. Separate serialized directions start at counter 0, nonce four zero bytes + big-endian u64, 16-byte tag, 65,519-byte plaintext. Cap at 24 h or 2³² records each direction. Keep complete/first/middle/last/padding opcodes, one fragment accumulator, exact totals, RTC binding and route replacement. Interruption after consuming crypto state retires the route, and shutdown clears pending secrets.
2. **MembershipLive.** Keep pinned genesis, canonical signing bytes and original signed record bytes, full previous-entry hash, monotone sequence, capability/expiry/revocation, observed firstSeen and fork detection. Serialize history sync, verify against expected head and durably commit suffix before publishing. Passkey pending/witness/veto and 24 h observation, last-admin and recovery rules remain in the transition table. Preserve DPoP original compact JWS, URI/method/thumbprint/ath, nonce/replay atomicity, 300 s skew, 15-minute ES256 access and ≤60 s HS256 Hub ticket; preserve WWW challenges and exact error codes.
3. **PairingLive/CustodyLive.** Keep fragment fields v/a/p/g/d/k, single-use commitment, nonce, desktop/join/welcome MAC, displayed code, cancel/expire and arrival races. Device pairing deadline 120 s with ≤8 s between polls; typed offer 600 s/7 s. Authenticate posted welcome, pinned genesis, admitted index/key, current membership and directory epoch before installing. Preserve dependent/host enrollment, local-first attach and proof/receipt before cutover, delegate renewal and removal. Custody retains nonextractable keys; release acquired handles on abort and clear owned plaintext. HPKE uses DHKEM P-256, HKDF-SHA256 and AES-256-GCM, 65-byte uncompressed encapsulation, caller-specific info/AAD. Objects use 12-byte nonce then ciphertext/tag. Streams authenticate seven-byte prefix, u32be index, final byte including full-final and empty input. Preserve per-recipient key wrap/passkey PRF, epoch/identity, sealed directory padding and relay manifests/hashes, old key availability and published limits.
4. **KeeperLive.** Schema module keeps all routes arm/beat/checkpoint/appoint/mail/status/resume/destroy/disarm/renew/pause/capture/create, their signed subsets and provider observations distinct from sandbox state. Verify exact POST path/body hash/timestamp signature and ±300 s bound, current and legacy provider-grant open domains, enrollment and deposit keys. Transition takes original recipe, epoch, authenticated caller and requestId; commit receipt and next appointment before side effects. Generation query binds exact account/host/sandbox/Keeper/epoch/operation, boot thumbprint and query; verify signature and exact request for active/successor/committed/confirmed/pending/fenced. Preserve all state overlays and every Keeper refusal.
5. **ArbiterLive.** Keep the existing pure transition/replay function. Local or DO owner loads old placement/dependent and matching canonical receipt; classify identical command replay, differing fingerprint conflict or proposed mutation. Atomically compare expected old snapshot, persist new snapshot, receipt, deadlines and ordered effect rows. Register starts at 1 or authenticated dependent epoch. Begin creates intent, verified records proof, commit advances epoch/ownership once, activated authorizes export deletion. Intent timeout cancels with fence, verified timeout queries source then waits a further 24 h before overdue notice. Silence never transfers ownership. Preserve stored custodian/self-kept evidence, cancel, adopt, reclaim, dependent resume/loss and their identity/epoch rules; stable effects recover on restart. Sender and receiver persist source quiescence and destination activation as distinct states. Transition and state matrices

## Store, durable writes and recovery

StoreLive has an outer thread lifetime and inner operation lifetimes. Its scope owns an already fenced handle to the audited opener and Pi adapter. Keep `bun:sqlite` beneath that adapter; a second SQL pool cannot uphold inode ownership. Workerd uses the same neutral R5 API with Durable Object SQL, never the Bun opener. Expensive synchronous I/O occupies its owning process. Wrapping it in a fiber creates no independent I/O thread.

```ts
import { Context, Effect, Layer, Schema } from "effect"

class Superseded extends Schema.TaggedError<Superseded>()("Superseded", {
  writerEpoch: Schema.Number, placementEpoch: Schema.Number
}) {}

interface FencedWriter {
  readonly mutate: <A>(request: Mutation<A>) => Effect.Effect<A, StorageFailure>
  readonly checkpointBeforeEffect: Effect.Effect<void, StorageFailure>
  readonly finish: Effect.Effect<void, StorageFailure>
  readonly page: (request: TranscriptWindow) => Effect.Effect<TranscriptPage, StorageFailure>
}
class Store extends Context.Service<Store, FencedWriter>()("hudson/store/Store") {}

interface OpenedStore {
  readonly writer: FencedWriter
  readonly discard: Effect.Effect<void>
}
interface Opener {
  readonly open: Effect.Effect<OpenedStore, StorageFailure>
}
function storeLayer(opener: Opener) {
  return Layer.effect(Store, Effect.gen(function* () {
    const opened = yield* Effect.acquireRelease(opener.open, (handle) => handle.discard)
    return opened.writer
  }))
}
```

`Mutation<A>` is a typed writer command carrying caller/request identity, operation payload/digest and the writer's captured epochs. It cannot supply another connection. The normal owner invokes an explicit checked clean close (`finish`) after draining; only the owning runner receives that lifecycle capability. The finalizer releases a partially constructed or abandoned handle without claiming clean close, and becomes a no-op after successful close. The concrete implementation registers cleanup immediately after each fd/lease/child acquisition, serializes clean-close/discard, reports a close error before returning and withholds a clean receipt on failure. `Superseded` illustrates internal typing; preserve ThreadSupersededError and existing wire errors at compatibility ports.

The reader process adapter below owns the child for the full read. Its non-failing finalizer means the adapter must contain a real OS handle and join process exit. Sending a signal or canceling an IPC read is insufficient. A snapshot request reads the size frame, checks headroom, returns the staging path to the child and requires its verified length/digest frame and successful exit before publication. The child may start its SQLite worker inside its own PID.

```ts
import { Context, Effect, Layer } from "effect"

interface ReaderRequest {
  readonly operation: "snapshot" | "quick_check" | "memory_health"
  readonly databasePath: string
  readonly durable?: boolean
  readonly immutable?: boolean
  readonly stuckCutoff?: number
}
interface ReaderChild<A> {
  readonly result: Effect.Effect<A, Error>
  readonly stopAndReap: Effect.Effect<void>
}
function isolatedRead<A>(launch: Effect.Effect<ReaderChild<A>, Error>) {
  return Effect.scoped(Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(launch, (child) => child.stopAndReap)
    return yield* child.result
  }))
}
class IsolatedReader extends Context.Service<IsolatedReader, {
  readonly run: (request: ReaderRequest) => Effect.Effect<ReaderReply, Error>
}>()("hudson/store/IsolatedReader") {}
const readerLayer = (launch: (request: ReaderRequest) => Effect.Effect<ReaderChild<ReaderReply>, Error>) =>
  Layer.succeed(IsolatedReader, { run: (request) => isolatedRead(launch(request)) })
```

### Fenced open and commit

1. Validate a private 0700 directory/0600 files, no symlink, owner, permitted volume, canonical parent, path/inode registry and service lease link count. Acquire nonblocking exclusive BSD flock via bun:ffi on **thread.lock**. Retry EINTR, distinguish EWOULDBLOCK, and reread unreadable owner once after 10 ms. Store kernel identity plus host, runner/version and acquiredMs. Process identity is {pid, bootId, processStart}; a JSON PID alone cannot establish ownership or authorize signals.
2. Require permitted placement, generation and run/create/fork/verify/activate/recover/recover-source proof. On dirty open close any provisional writer before isolated preflight. Run sqlite-reader in another **OS process** for quick_check, live snapshots and independent inspection of a writer's DB; its internal worker can run inside that child. In-process query-only transactions use only the existing owner connection. Never open/read/hash/copy and close an independent fd to thread.sqlite in the writer PID, even through a Worker. Linux POSIX record locks on that inode can be lost. On timeout/cancel kill and reap the reader before opening/reopening, keep damaged vs unavailable vs deferred distinct. At idle run the deferred unbounded isolated check. Prove the invariant on Linux with two actual processes.
3. Run the original ordered PRAGMA sequence and compare each read-back. Validate thread triggers/views under trusted_schema=0 and cell_size_check=1 first. Set busy_timeout=5000. For fresh thread DBs set page_size=4096, auto_vacuum=INCREMENTAL (2), application_id=1398036292; verify existing values without converting existing DBs. Set journal mode, synchronous, foreign_keys=1 and checkpoint_fullfsync=1 on Darwin or any thread profile. For threads set fullfsync per profile, wal_autocheckpoint=1000 pages, journal_size_limit=16777216, temp_store=MEMORY (2), mmap_size=0. Any mismatch or PRAGMA failure exposes PragmaMismatchError with name, expected, actual and cause as available. No writable handle escapes a failed setup.
4. Atomically increment st_runtime.open_count for the new writer, stamp clean_close=0, bind st_placement.generation and publish the open mirror after commit. Service DBs use shared maintenance leases, exclusive replacement leases and hudson_service_open registration. Preserve unknown liveness and retire only proven-dead registrations after check.
5. FIFO admission on the owner retains ordering and returns a Deferred result. Bound memory with upstream backpressure and bounded queued bytes; retain existing overload behavior per ingress. Before enqueue run the external gate. At head use BEGIN IMMEDIATE; compare captured writerEpoch with open_count and captured placementEpoch with current generation and allowed here/migrating_out state **inside** this transaction. Enforce the extra recover-source, peer, migration and provisional reservation checks. Checkpoint rechecks writer. Arbiter compare-and-swap is a third, cross-host fence. The source-release and target-activation protocol prevents simultaneous ownership; neither a cached remote epoch nor a local flock alone is sufficient.
6. Run mutation, Pi write, projection, request receipt, cause-derived outbox and related events in the same transaction where defined. Hold exclusive executor use until commit outcome, invalidate the executor on exit. No network calls inside the new writer command abstraction. Preserve existing transactional callbacks and signing points. A busy BEGIN alone can retry after 100 then 200 ms following SQLite's busy timeout. Failed callback rolls back. Failed COMMIT returns CommitOutcomeUnknownError with rollback failure if applicable. Reopen/read receipt to learn outcome. Never replay the callback solely because a Promise or fiber was interrupted. Interruptible waits precede admission; once work starts, mask interruption through commit/rollback and receipt recording. Observe cancellation before subsequent outside effects.
7. On close join snapshots, close Pi, flush reference repairs, finish deferred checks; persist context/floors/wake/busy/clean in the declared transaction, keep release floor monotonic. Finalize statements, run service close maintenance, optimize, truncate/verify checkpoint, sync and publish final mirrors/pristine witness. Discard retains dirty recovery. Hold lock across retained closed-file copies until last release. Canonical parent and inode checks survive rename/replacement.

| Profile | Journal and synchronous | Additional behavior |
| --- | --- | --- |
| service | WAL / FULL (2) | Service tables may use triggers, leases and idle/close maintenance. |
| safe (thread default) | WAL / FULL (2) | fullfsync=0, checkpoint_fullfsync=1. |
| fast | WAL / NORMAL (1) | Before an external effect require the queued fenced complete PASSIVE checkpoint. Observe busy/partial results. In restart-log mode recheck and rewrite page 1 through user_version only after complete checkpoint, paying header sync before next commit. |
| strict | WAL / FULL (2) | fullfsync=1. |
| rollback | DELETE / EXTRA (3) | Only on permitted network filesystem fallback, clean rollback companions. |

Prepare once per connection/SQL string. Cache at most 256 statements, move a hit to MRU only above 128, finalize oldest upon eviction and all at close. Query-only reads bracket the existing connection and restore its prior writable use. Queued wait, BEGIN/busy time, SQL execution, fsync, checkpoint and acknowledgement each have a distinct measurement.

### Durable history, migrations and exports

| Service | Persisted contract and recovery |
| --- | --- |
| MigrationLedgerLive | Numbered, consecutive forward-only steps inside owner transactions. Check current/future schema and previous-release evidence before mutations. Preserve service release metadata/additive SQL rules. Thread st_schema(hudson.thread) v1 objects, v2 indexes, v3 membership_event; remove legacy version table only on exact normalized DDL/sole row/no dependents. Pi durable_schema has its own owner. Immutable Pi reader's TEMP version does not mutate main. Keep old Pi, search and memory fingerprints, transcript-text v2 16-entry backfill and historical search projection. Keep every DDL, index, trigger, partial predicate and migration in M04's SQL register. |
| RequestLedgerLive | Inside transaction read key/digest. Same pending returns pending; stored returns decoded original value; unequal digest returns idempotency_conflict. First occurrence inserts pending, applies transaction callback, then conditionally stores the canonical result; settlement checks key/digest/pending. Distinguish service operation receipts and caller/request pairs from transport correlation. Preserve malformed stored-result failure. |
| PrivateFsLive | Atomic publish in same directory: private temp, full write, fsync file, rename, fsync parent and cleanup on failure. Preserve version and unknown keys on patches, one writer per file, digest-addressed content, owner/mode/link/inode checks. Stage content before DB references; on post-commit repair failure retain the entry and a repair warning. |
| ThreadStoreLive | Pi writes and durable projection use the same native transaction and SQL-shape intercepts: task and generation transitions, submissions, context prefixes, search/FTS, run_end, command start binding, uploads, mirror and activity. Preserve undefined-vs-null in upserts, monotone prefix_epoch, index/history repair, source timestamps and private interaction elision. Preserve all event payloads in M04 §4 and clean marker/floor. |
| BlobStoreLive | Validate source, media, size/hash/path; stage content-addressed bytes, publish, attach owner/reference rows and retain command output/full-output digests. Keep active refs, expiry and command running/left-behind handling. Serialize idle collection with adoption/input; repair durable reference work at reopen. |
| TranscriptLive | Pi schema 2 uses indexed ancestry/difference bounds; another schema needs matching runner. Validate conversation, cycle/missing ancestor, exclusive before/after, inclusive visible head. Read lengths before materializing ordered qualifying IDs; preserve oversizedEntryId/continuation, nextBefore prior to reverse and independent hasMore. SSP pages group tool call/results across batches, oldest-to-newest, default 50/max 200/256 KiB, too_large if first entire group cannot fit. RP cap 1 MiB. Preserve light/full views, restored heads and cursor reset. FTS5 unicode61, six-object footprint, source DDL/repair, 8192 UTF-8 bytes for tool text, query escaping, scope/ancestors, 24-token snippets, ≤50 results. |
| CopyLive | Creation/fork retry binds requestId, payload hash, copied digest, original parent and inherited floor. Preserve worker membership, active branch, worktree/cwd, original privacy and compaction profile; pristine classification requires schema/data/counters/mirror and clean-close witness. Rewind preserves checkpoint and user edit decisions. Metadata uses payload digest, title precedence, ordering and revision. |
| MoveExportLive | Quiesce and gather parked tasks/left-behind commands, durable/outstanding effects, capability/version floors, assignment, workspace, blobs. Live copy is verified VACUUM INTO in isolated reader; immutable/cold copy requires clean, pinned identity and WAL state. Check space, sync, hash, close and verify work copy before admission. Preserve STWDSNAP1 followed by NUL and HUDSON-THREAD-ARCHIVE/1 followed by LF, manifest u32be length, exact ordered members, sizes, digests, wrapped keys, old receipt and source/status signatures. Owner-direct export retains request and output paths plus 8 MiB/100,000 parts/1 TiB limits. |
| RecoveryLive | Persist and recheck source reservation, migration ID/peer/epoch/expected digest and restored head; verify before installation, one activation/resume, release formerly owned placement. Preserve lost/turnover/released/arrive/activate events and source recovery checks. On corruption quarantine DB and companions, inspect bounded recovery copy, salvage eligible data with evidence, never open quarantined original writable. Independent siblings continue. |

## Audit, observability and policy

**DiagnosticLogLive** uses a bounded dropping queue and a scoped Stream/Sink that writes complete redacted newline-delimited records into 64 KiB pages on the existing one-second flush. Surface dropped counts and recover from partial append. Default 10,000 records, 4 MiB debug rings for runner/daemon, whole-record eviction, total 500 MiB/14 days, runner files 5 MiB × 2 retained, daemon 10 MiB × 5, broker 10 MiB × 3 and service 10 MiB × 5. Fatal flush registers once, respects existing signal handlers and exits/re-raises on flush or deadline.

**AuditLedgerLive** serializes allowlisted safeAuditDrafts into the durable SQLite ledger. Bind host/seq/previous hash, SHA-256 of binary prev hash + UTF-8 canonical record, starting at 32 zero bytes. Dedupe by request or action(thread,entry) even across segments. Run projection/cursor/spend callback in the same transaction including duplicates. Buffer 10,000 by cloned identity, 1 s/500 at a time. Overflow evicts oldest *and requests replay* from persisted history; detect further overflow by replay generation. On failure retain rows and health transition; recover on new free-space evidence or explicit retry. Reconnect from the lesser of audit's newest action and daemon cursor, or replay from start. Repair attached WAL DBs after crash. Preserve kinds/outcomes, human explanation and private-field omissions. Sign every 100 records, at seal/purge or after 600,000 ms pending; 30 s signer deadline. Default rotate at 256 MiB including WAL, seal then rename/sync/link active ledger, resume interrupted seal, purge or damage. Signed contiguous prefix purge only, independent checkpoint witnesses, bounded query ≤500, damage directory read-only. Dropping an unrecoverable audit action would change the owner's evidence.

**RedactorLive** registers secrets/patterns before emit. Use Redacted.Redacted for internal secret values; Schema.Redacted(schema) describes values already wrapped, Schema.RedactedFromValue adapts an accepted raw input at its custody boundary. Their diagnostic representation provides no substitution inside arbitrary strings or raw bytes. Keep the registered text/byte automata, latest-registration generation, exact original/hex/base64/base64url/URI/form forms, overlap and same-start choice, replacement of keys as well as values and exact {{secret:<handle>}} placeholder. Carry partial suffix between frames, retain retiring matcher for existing starts, zero released buffers, preserve identity fast path without registrations. Pi model/output fields and thread display use their original field-specific transformations. Diagnostic bundles additionally apply owner/default patterns, mail/path/key and transcript/minidump opt-ins; action preview is 512 code points. Use dedicated scrubbers before writing logs, local traces, collector requests and product events. Exclude prompt, argv secrets and unprojected model/tool data from generic span attributes.

**ObservabilityLive** binds Effect.withSpan to Pi trace parentage, sampling and time units. Persist recorder v2 μs spans (v1 ms rounded ×1000), ten-second metric windows, seven-day local retention, one-second flush and failure latch. Expose existing trace-tail/timeline filters, local metrics and consent-gated product event schema. Enabled OTLP signals each have a bounded 16-payload queue; retain HTTP/JSON, no redirects, response codes 429/502/503/504, Retry-After and four attempts/1 s initial ×2/30 s cap/full jitter. Release on scope exit. DoctorLive emits {code, status: ok | warn | fail | unknown, detail, command?} and registers original row/check identities for native, policy, telemetry, ledger, storage, migrations, custody and hooks, preserving ordering, status, advice, machine output and exit/readback. R22 instruments publish→paint separately from commit→durable ack, plus ring bytes, stale recovery, allocations and store/sandbox/judge latency. The recorder and exporter consume scrubbed measurements off the unflagged tool path. Observation/diagnostic inventory

### Access, actions and the stop path

PolicyLive runs in two places. The runner owns a versioned immutable snapshot and pure local preflight; the settled account/host daemon owns settings, deduped audit, money and halt state. Provide classify, judge, spend, hold, effect and halt ports independently at those roots. Consumers read one coherent snapshot per decision; prepared execution revalidates current facts and identity. Stage publication and result filtering at the same Pi beforeTool/beforeRequest/afterResponse/afterTools hooks. Preserve hook closure and model-visible outcomes. AD-36, AD-37, AD-38 and AD-45 govern this decision order.

1. **Resolve working environment.** Explicit thread setting wins, otherwise role then project then host then account then coding workspace/other full. Preserve entire host setting where eligible, profile/additions, ordered missing desktop parts, selfChange allow/fixed and command/run/thread revision binding. Sealed/workspace/desktop have their original filesystem/network/desktop parts. Full or externally enforced yields no extra managed profile. Compile the same @anthropic-ai/sandbox-runtime profile including protected roots, allowed toolchain, socket, credential, seccomp, custom profile, skill revision and journal exceptions. Started/reconfigured work follows the current access contract immediately, with no added owner approval or restart gate. Preserve conflict/unrepresentable profile errors.
2. **Build policy input.** Keep system/owner/owner_channel/agent/schedule/event/web/tool/skill/memory origin and exact event/web boundary, source blocks, owner evidence and receipt digest. Insert the original policyFragment, ordered rules, preauthorisations and organization instructions at its existing composition hook. Canonicalize tool/args (path, host, recipient, shell, amount, caller) once per matching call identity. Internal/descriptor/unclassified/computer JS routes retain original output. Read unflagged fast-path facts using a local snapshot only; no transport, DB, model, new fiber or serialized policy queue per call. Measure p99 <50 µs/tool and <150 µs/shell ≤4 KiB on the reference Mac. Preserve workspace preimage where required.
3. **Select outcome.** The existing never-match ordering and alert, owner rules (deny → ask → notify, first equal priority), cheap shell/tool pattern table, payment/checkout, named/public contacts, irreversible/production/bulk (>20) determine the next step. Keep money cap/preauthorisation, zero/unknown/wrong-quote cases; known contact/standing grants, first uncovered recipient and public messages. For wording screening keep exact message_wording_check, 4000 characters, ≥0.65 and optional-failure behavior. Do not add a model call or an ask for an unflagged action.
4. **Judge.** Preserve GUARD_BRIEF bytes, standing, owner/owner_channel evidence suffix limited to 4000 tokens by canonical JSON, task, environment, action: six messages with roles system/system/user/system/system/user. Structured decide uses the same double-newline system assembly, names, question strings, labels/score buckets and fallback parsing. Legacy completion uses the same strict guard_verdict schema. Keep utility subscription acquisition, two attempts, six-second timeout and parent abort. Thresholds asked .8, scope_fit .7, regret 1, message regret .6, as-written .8. Stage streamed review, match digest/environment/prepared args and memoize `hudson.guard.verdict.<digest>` only for the actual call. An unavailable judge follows each pattern's documented prompt or unjudged/preimage fallback; preserve ordinary hook failure, parent abort, never-list fault and money/owner opt-in fallback separately. [Brief](../../../packages/policy/src/guard/brief.ts) · [Judge](../../../packages/policy/src/guard/judge.ts) · [Boundaries](../../../packages/policy/src/guard/boundaries.ts)
5. **Resolve a held call (AD-23).** Pi hudson.held document and held SQL update share a transaction. Canonical card/caller/digest, effect key, revision 1, one-week expiry and durable deadline/notify/task define an open hold. Answer CAS binds row rev + authenticated actor + requestId + resolution; duplicate, stale, declined, lapsed, answered and invalid differ. On allow_always require stored grant with matching provenance. Validate original saved call and digest; commit approval observation and dispatch task before execution. Reattach from saved identity and preserve later browser-batch boundary rules. Deny/expire clears saved call and enqueues the exact notice; submit with `answer:<id>`, followUp, keep. Queue scope exit cannot resolve an approval. Restore waits and due deadlines from bounded pages.
6. **Apply once.** policy.withEffect first reads the result by thread/task/digest. If absent claim intent nonce durably, cross the fenced durability barrier, then run the identified tool. Concurrent same-key invocations share completion locally. After restart reconcile prior intent; read/idempotent/keyed use only their replay rights, reattachable/unrepeatable become unknown without sufficient evidence. Journal unknown on operation uncertainty, result before publication; stable settlement identity and durable cursor recover missed notifications. Recover interrupted/over-restart-limit Pi tasks before open. Reserve spend in minor units with exact currency/terms, approval or scoped grant, compare overlapping caps, record started before payment; settle/failed/unknown and bounded upgrade retain audit trail. Preserve project/account totals, UTC windows, credit/token/wake/money/progress caps, pause vs notify, grant provenance and undo.
7. **Stop everything (UJ-19/UJ-24).** Authenticate the initiating surface, validate scope and request ledger before planning. Owner stop binds active run, descendants, parked tasks and command groups; manager may resume only its eligible hold. Commit halt/cascade revision, audit and stable ordered delivery rows together. Issue owner abort(queue keep), await named-run ack, signal groups with five-second grace, and deliver parked-task stop. Host pause sets host_paused before draining starts/runners. Account halt uses signed owner setting and durable acknowledgments from enrolled hosts, including offline catch-up. Reconcile custody revocation or record lease-expiry fallback. Distinguish stopped run, persistent suspension, inherited pause and separately authorized resume. Undo requires original delivered evidence and run/entry/effect. Never mark runtime failures as delivered. Keep unflagged day-long work free of additional prompts. Stop runtime and authority

## Acceptance and parity checklist

Use the four current-map documents as the frozen field-level baseline at the mapped checkout, including its recorded working-tree state. A file link in the register assigns **all** exports, internal semantic anchors, migrations, fixtures, validations, fallbacks, errors and observable sequences in that atlas entry to the named owner. Non-source package files retain their build, license, provenance, tooling or fixture obligations under that same owner. The following checks specify what to compare before changing an entry's status from designed to demonstrated.

| Map and owner | Required comparison at a product boundary |
| --- | --- |
| M01 shared/identities, conversation and decisions | Replay ID mint lanes, deterministic causes, genesis/content hashes, request UUIDv7 and ULID rollback/overflow. Compare full row/interaction vocabulary, composer UTF-16 ranges, host-lowered limits, suggested replies and attribution, search scores, release labels, OAuth group defaults/selection. Strictly compare model input bytes for each typed question purpose, schemas, order, cache keys, empty optionals, score normalization/ties and UI tool descriptions. Render accepted UI specs and compare validation error/fix order, graph/expansion budgets, CSP/postMessage ordering, permissions and both isolated iframe protocols. |
| M01 platform and config | Exercise web/local/desktop/mobile capability flags and optional ports, deep-link grammar, sync storage missing=null, same-site rejection, callback relay, native nonextractable custody/generation, notification actions/push, share capture, canceled/unsupported picker, OPFS and native streaming save. Compare listener attach/drain/unsubscribe/abort, start/quit/update and platform double behavior. Rebuild host-specific entry graphs and verify pins, six TS targets, utilities, bundled workers, Tailwind and fixture semantics. |
| M01 shared/recovery | Drive R4/R5/R21/R23/R25/R29 across backwards wall time, full/wrapped ring, reentry or failed close, old/new epoch, lease expiry mid-send, pending receipt and shutdown. Compare exact events, ID, retry delay, calls and receipts across restart; include metadata version preservation and owner repair. |
| M02 protocols and R8/R16 | Execute official byte corpora old→old, old→new, new→old, new→new at compatible minor/feature intersections. Fragment every prefix/body boundary, coalesce frames, hold retained leases over asynchronous writes, disconnect at hello/part/ack, feed invalid UTF-8/varints/compression/size and unknown tags. Observe error, close, reason, released resources and unchanged peer progress. Validate signed/forwarded inputs with extra members, whitespace, numeric spelling and escape sequences. |
| M02 trust/Keeper/Arbiter | Deterministic crypto vectors with fixture keys; compare exact prologue, AAD, ciphertext/signature inputs and verification outcomes. Test key epochs, counter limits, revoked peer/changed head, conflicting receipt, legacy grant, duplicate/out-of-order storage/activation and deadline. Kill both sides around every transition; at most one writer, identical proofs, no second outward effect, sibling unaffected. |
| M03 domain schema registries | Compare public subpath inventory, metadata, JSON schema including descriptions/order, default/nullable/optional fields, known+malformed and unknown variants at all 529 discriminator/literal sites and 70 direct object-policy sites. Test all Hub tag/control inventories and M03 §3 taxonomy rows at their actual call/subscription surface; compare byte forwarding vs canonical bytes as applicable. Validate all 148 project blockers, 15 SSP behaviors, docs anchors and exit codes. |
| M04 Store | Open every released SQLite fixture, compare sqlite_schema including constraints/indexes/triggers, canonical version and artifact readback. Drive dirty-open timeout/damage, all profiles, storage full, busy BEGIN vs ambiguous COMMIT, lost close/copy, source release/destination activation, concurrent reader close in Linux OS processes, stale writer and duplicate/different digest. Compare resulting Pi journal/receipts, row/projection/mirrors, restored head and limits after reopen. |
| M04 telemetry | Drive append/duplicate/rotation/damage/purge, independent witnesses and disk-full recovery. Compare verified chain, pending checkpoint and cursor repair. Submit secrets split across chunk and registration boundaries, check thread projection, local logs/bundle/trace/OTLP exports and private exclusions. Assert exact doctor rows and exit, log drop and fatal behavior, product consent. |
| M04 policy | Compare complete preflight result and action digest, exact guard brief/decide ABI, old prepared review vs changed args, fallback, hold/replay and spending thresholds, revisioned owner settings, account halt after disconnect, ordered stop and undo. Drive each held CAS twice across crash including late answer after deadline. Match owner/agent-visible card, notice and tool-result bytes, count each external effect and read final audit. |
| M01–M04 workloads | Match build, fixture, hardware, concurrency, profile, subscribers and cache state. Compare sleeping role, Effect base, store+lock, authenticated hello, replay turn, idle; daemon alone and with 1/4 runners; cold/warm separate. Record process RSS plus aggregate Linux PSS/Mac footprint, CPU/wall, peak, allocation, retained bytes/subscriber and per-thread cost. For 1 and 16 outstanding frames measure slow and fast peers together, fixed and mixed-height transcript, image and PTY loads, p50/p95/p99 from publication to paint and from submit to durable ack. Archive bench/lib JSON, original budgets and failed cases. No speed or memory improvement is established by this design. |

### Ownership of contracts that span files

The register below the decision table covers file-local obligations. These atlas sections additionally define behavior that cannot be qualified one file at a time.

| Boundary | Source of the full case set | Owner and comparison |
| --- | --- | --- |
| Timers, SQL, presentation and shell | M01 mechanisms, M01 observable contracts | TimingLive, DispatchLive, RequestLedgerLive, DecisionCompiler and PlatformLive carry each timing/order/result through its real caller. |
| Admission, resumption, encrypted custody and move | M02 state machines, M02 invariants | Session/Peer layers, MembershipLive, KeeperLive and ArbiterLive compare each row as a sequence of frames plus the lasting receipt or refusal. |
| Threads, project events and Hub messages | M03 entity/event taxonomy | DomainCodecs, ProjectDomain and HubDomain own each discriminator, allowed field and fold; Runner/Project/Hub own the corresponding transition. |
| Context, signed bytes, local tools and errors | M03 contract inventory | Schema, Trust, Domain and error registries reproduce original stored/wire/tool output on the M03 examples, including fallback and own-property cases. |
| Per-site schema exceptions | M03 literal sites, M03 object-policy sites | For each declared site in those two lists use the owner of its file in the M03 register. Its original literal ordering/fallback and exact accepted, rejected, preserved and stripped fields form the expected output. |
| Hudson SQL and FTS objects | M04 Hudson DDL | ThreadStoreLive, MigrationLedgerLive and TranscriptLive own all columns, STRICT and WITHOUT ROWID properties, triggers, indexes, predicates, contents and repaired FTS footprint. |
| Unprefixed Pi durable v2 | M04 Pi DDL | Pi owns its storage schema/read-write behavior, Store supplies its single fenced connection. Compare persisted entries/tasks/submissions, doc transitions and version-open behavior in both directions across supported releases. |
| Chord telemetry v2 | M04 recorder DDL | ObservabilityLive and the pinned recorder read the same times, aggregates, IDs and retention after migration. |
| Audit, policy and outbox SQL | M04 policy/audit DDL | AuditLedgerLive owns chain and checkpoints; PolicyHomeLive owns policy.sqlite.writer.lock, WAL/FULL attach and v1–10 policy migrations. BudgetLive, HaltLive, SpendLive and DispatchLive retain each receipt, unique index and retry state in the named owning transaction. |
| Lifecycle and negative branches | M04 parity matrix | Store, audit, redaction, guard, hold, effect and stop services own all rows in their respective sections, including named source scenarios and fault cuts. |

### Published refusal and process contracts

ProjectDomain registers each following spelling in order with behavior show-blocker-and-next-action and docsAnchor `project/refusals#<code>`. Wire adapters preserve the original refusal payload/next action. An unknown future code remains visible according to its enclosing schema. The source table and the atlas are independent comparison inputs. [Refusal contracts](../../../packages/protocol/src/project/refusals.ts) · Atlas error vocabulary

```text
account_scope ambiguous_project area_conflict area_unclaimed cannot_wait cascade_depth
channel_exists channel_unavailable closed_work_item conflict consultation_closed consultation_operation
consultation_pending consultation_round contribute_without_owner decision_changed decision_closed duplicate_finding
duty_evidence_mismatch fails_hiring_test forgotten_source goal_required handover_closed host_unavailable
idempotency_conflict imperative inactive_area inactive_assignee inactive_command inactive_staff
incomplete_handover invalid_area invalid_area_lease invalid_args invalid_deadline invalid_decision
invalid_domain invalid_expected invalid_goal invalid_grant invalid_handover invalid_handover_recipient
invalid_headline invalid_incident_key invalid_interaction invalid_memory invalid_option invalid_origin
invalid_patch invalid_replacement invalid_repo_path invalid_review invalid_role invalid_scope
invalid_sequence invalid_time invalid_transition maintenance_only manager_recipient message_too_long
missing_charter missing_decision missing_evidence missing_goal missing_handover missing_handover_artifact
missing_lineage missing_repository missing_thread not_asker not_consulted not_due
not_found not_retired not_reviewing notes_too_long one_recipient out_of_scope
owner_constraint owner_limit peer_request_only position_already_posted positions_pending post_too_long
project_deleted quote_mismatch reinstate_expired review_pending role_never_store role_path_taken
run_identity_mismatch run_required scope_unavailable seat_closed secret_rejected sensitive_preference
setup_applied setup_closed source_required source_unavailable staff_thread_unavailable stale_acceptance
stale_context stale_duty_evidence stale_evidence stale_grant stale_handover stale_review
stale_revision stale_source stale_state stale_version subject_exists target_required
text_too_long unassigned_work unknown_acceptance unknown_area_claim unknown_board_thread unknown_command
unknown_decision unknown_duty unknown_evidence unknown_finding unknown_message unknown_message_cause
unknown_operation unknown_owner_decision unknown_project unknown_recommendation unknown_run_thread unknown_seat
unknown_setup_plan unknown_staff unknown_template unknown_work_item unobserved_head unresolved_caveat
update_too_detailed update_too_long use_operation work_not_delivered working_state wrong_assignee
wrong_command_target wrong_home wrong_message_type wrong_seat
```

SSP preserves unknown_thread→refresh-directory-and-route, unknown_entry→discard-cache-and-subscribe, unknown_blob→show-unavailable, not_authorised→show-without-retry, invalid→report-client-fault, too_large→show-limit, overloaded/busy→retry-after, unavailable→retry-keep-subscription, unsupported→offer-host-update, stale_owner/fenced/moved→follow-directory, shutting_down→reconnect-and-retry and aborted→none, with `protocol/errors#<code>`. Process exits remain clean 0, failed 1, usage 64, releaseInvalid 65, serviceUnavailable 69, storageFailure 70, threadLocked 73, cannotWrite 74, temporaryFailure 75, handshakeRefused 76, incompatible 78, executableUnusable 126 and signal 128+n. Preserve installer aliases/messages and the dedicated RP/BP/SSP mappings.

### Architecture decisions and journey owners

Each range below includes every intervening decision. AD-24, AD-25 and AD-52 are the three implementation replacements. Their product behaviors remain constraints. Every architectural decision's complete ruling and disposition are indexed in M26 §2.

| Decisions | Accountable role and continuity requirement |
| --- | --- |
| AD-01–AD-06 | Pi/Runner/Store and OS service manager own durable execution, physical thread, dedicated processes, backend lifetime, three fences and SQLite. |
| AD-07–AD-12 | Inference/Agent/Runner and Policy preserve sign-in, token and prefix ownership, live-prefix compaction, parallel tools and code mode, every replay class. |
| AD-13–AD-19 | Hub, Session, Crypto, Trust and Host own DO relay, carrier ordering, cursor, E2EE, membership, OpenSSH bridge and sandbox custody. |
| AD-20–AD-23 | Store/Arbiter, Client and Policy preserve fork and workspace restore, nine-step move, condition derivation and durable revisioned interactions. |
| AD-24, AD-25 | Effect UI client and shells port interaction/appearance and accessibility under E02–E05/E08/E10. |
| AD-26–AD-32 | Project/Agent/Events/Channels preserve deterministic home, replaceable staff thread, Chief, memory provenance, five prompt layers, event folding and channel identity. |
| AD-33–AD-35 | Broker/Runner/Agent preserve MCP, deferred discovery/additional tools and immutable skill revision. |
| AD-36–AD-40 | Policy, Telemetry, Testkit and release owners preserve authority, access, money/messages, host-local observation, zero-spend evidence, licensing and clean-room provenance. |
| AD-41–AD-46 | Distribution/Host/Broker/Policy/Runner preserve compiled roles, browser, repository isolation and bindings, ACP in both directions, existing guards and subscription-only harnesses. |
| AD-47–AD-51 | Testkit, static checker, Keeper, container Host and shared catalogue preserve journey-level evidence, repository checks, self-kept and local execution, single module owner. |
| AD-52 | New redesign-only dependency allowlist and strict typecheck replace the old Effect import rule under E01. |
| AD-53, AD-54 | Store/Arbiter/Project retain single-writer records and durable authority, managed launch, affiliation intervals and manager coordination. |

| Journeys | Core acceptance owner and observable |
| --- | --- |
| UJ-01, UJ-02, UJ-03, UJ-04, UJ-05, UJ-06, UJ-07 | Release/Trust/Session/Store/Keeper. Install and sign-in, local run, SSH Linux, another Mac, container, remote sandbox and mobile resume each reach the correct durable thread after reconnect. |
| UJ-08, UJ-09 | Store/Arbiter. Rewind/fork, transfer proof and activation preserve the old branch, workspace, pin, journal, receipt and new placement. |
| UJ-10, UJ-11, UJ-12, UJ-13, UJ-14 | ProjectDomain, Dispatch, Events, Channels and Policy preserve staff/evidence, Chief, spending/card and inbound wake with one durable cause. |
| UJ-15, UJ-16, UJ-17, UJ-18 | BrokerPeer, Agent, BrowserView and Keeper preserve MCP/view callbacks, pinned skill, control handoff and multi-day host generation. |
| UJ-19, UJ-20, UJ-21, UJ-22, UJ-23, UJ-24 | Policy/Store/Audit/Custody/Release and Runner preserve immediate access and stop, failure recovery, upgrade, export/backup/delete, code mode and unprompted work. |
| UJ-25, UJ-26, UJ-27, UJ-28, UJ-29 | Runner, Protocol, Broker and Store preserve external harness admission, steer/interrupt, recovery/journal, portability/budgets, browser and code-mode behavior. Use recorded vendor traffic and real user surfaces. |

Keep each journey's actors, surfaces, required states, adverse branches and current proof status in M26 §1. A required case that lacks a baseline receipt remains open. Combine this core design with the [agent and harness blueprint](02-agent-runner-inference-and-harnesses.md), [host and hub blueprint](03-host-broker-sandboxes-moves-and-hub.md), [project and channels blueprint](04-project-chief-memory-events-and-channels.md) and [frontend blueprint](05-effect-ui-client-and-multi-frontend.md) at those seams.

### File-level ownership register

Each path below links to the original file's atlas row. The row's paths, fields and symbols retain their original package-relative identity. Grouping assigns a consumer for design and qualification; it does not require creating a Layer per file. A pure protocol module has one code owner even when several roles instantiate its effectful ports.

#### M01 · 42 indexed paths

| Owning layer or module | Atlas entries |
| --- | --- |
| Conversation presentation contracts | brand.ts · conversation/effects.ts · conversation/index.ts · conversation/interactions.ts · conversation/limits.ts · conversation/references.ts · preview.ts · search.ts |
| TimingLive | clock.ts · retry.ts |
| BufferFactoryLive | coalesce.ts · ring.ts |
| DiscoveryLive | control-plane.ts |
| RedactorLive / credential patterns | credentials.ts |
| Decision compiler | decisions.ts |
| Integration configuration | google-cloud.ts · google-workspace.ts |
| Isolated frame adapters | html-frame.ts · sandbox-frame.ts |
| IdentityFactoryLive | ids.ts |
| DispatchLive | outbox.ts |
| Shared Result boundary | result.ts |
| MigrationLedgerLive and RequestLedgerLive | sql.ts |
| Pinned build toolchain | toolchain.ts |
| Declarative UI catalog and renderer port | ui-catalog/index.ts |
| Role asset resolver | worker-entry.ts |
| Config build targets | tailwind.ts · vite.ts · vitest.ts · tsconfig/text-assets.d.ts |
| PlatformLive and target adapters | capabilities.ts · control-plane.ts · deep-link.ts · mobile-device.ts · mobile-runtime.ts · platform.ts · registration.ts · testing.ts |
| PlatformLive and target adapters | web-local.ts · web-notify.ts · web-runtime.ts · web.ts |

#### M02 · 201 indexed paths

| Owning layer or module | Atlas entries |
| --- | --- |
| SspSessionLive / SSP contracts | ssp/audit-checkpoint.ts · ssp/budget.ts · ssp/calls.ts · ssp/channel-call.ts · ssp/compression.ts · ssp/dependent.ts · ssp/directory-class.ts · ssp/directory-publisher.ts |
| SspSessionLive / SSP contracts | ssp/directory-shell.ts · ssp/dispatch.ts · ssp/handshake.ts · ssp/index.ts · ssp/limits.ts · ssp/mail-methods.ts · ssp/method-table.ts · ssp/migration-upload.ts |
| SspSessionLive / SSP contracts | ssp/names.ts · ssp/output.ts · ssp/owner-skill-install.ts · ssp/project-home-mail.ts · ssp/resume.ts · ssp/session.ts · ssp/thread-summary.ts · ssp/timing.ts |
| SspSessionLive / SSP contracts | ssp/transcript-page.ts |
| ChannelRegistry / PublisherLive | ssp/channels/dependents.ts · ssp/channels/host.ts · ssp/channels/index.ts · ssp/channels/runner.ts · ssp/channels/trace.ts |
| EventContracts | ssp/events/channel-read.ts · ssp/events/hook-request.ts · ssp/events/index.ts · ssp/events/notifications.ts · ssp/events/schedules.ts · ssp/events/source-health.ts · ssp/events/source-list.ts · ssp/events/fixtures/held-group-wire.ts |
| SSP corpus | ssp/fixtures/browser-input.ts · ssp/fixtures/capability-methods.ts · ssp/fixtures/channel-methods.ts · ssp/fixtures/commerce-and-export.ts · ssp/fixtures/coordination.ts · ssp/fixtures/errors.ts · ssp/fixtures/event-methods.ts · ssp/fixtures/fake-method-peer.ts |
| SSP corpus | ssp/fixtures/harness-methods.ts · ssp/fixtures/headers.ts · ssp/fixtures/host-operations.ts · ssp/fixtures/index.ts · ssp/fixtures/inference-methods.ts · ssp/fixtures/move.ts · ssp/fixtures/project-account.ts · ssp/fixtures/quality-methods.ts |
| SSP corpus | ssp/fixtures/session-calls.ts · ssp/fixtures/session.ts · ssp/fixtures/staff-lifecycle.ts · ssp/fixtures/thread-management.ts · ssp/fixtures/thread-summary.ts |
| CallRouterLive / route guards | ssp/guards/thread-summary.grit |
| CallRouterLive / method registry | ssp/methods/account.ts · ssp/methods/browser-input.ts · ssp/methods/capabilities.ts · ssp/methods/channels.ts · ssp/methods/containers.ts · ssp/methods/coordination.ts · ssp/methods/credential.ts · ssp/methods/events.ts |
| CallRouterLive / method registry | ssp/methods/export-receipt.ts · ssp/methods/guard-history.ts · ssp/methods/harness.ts · ssp/methods/host-operations.ts · ssp/methods/inference.ts · ssp/methods/move.ts · ssp/methods/project-move.ts · ssp/methods/project-staff.ts |
| CallRouterLive / method registry | ssp/methods/project.ts · ssp/methods/quality.ts · ssp/methods/schedule-rows.ts · ssp/methods/session-calls.ts · ssp/methods/staff-lifecycle.ts · ssp/methods/thread-management.ts |
| RunnerPeerLive / RP contracts | rp1/account-questions.ts · rp1/advisories.ts · rp1/blobs.ts · rp1/change-watch.ts · rp1/configure.ts · rp1/deliveries.ts · rp1/diagnostics.ts · rp1/errors.ts |
| RunnerPeerLive / RP contracts | rp1/event-source-tool.ts · rp1/forwarded-methods.ts · rp1/harness-orchestration.ts · rp1/hosted-search.ts · rp1/index.ts · rp1/inference.ts · rp1/limits.ts · rp1/memory-child.ts |
| RunnerPeerLive / RP contracts | rp1/method-table.ts · rp1/move.ts · rp1/mutation-params.ts · rp1/named-shapes.ts · rp1/otlp.ts · rp1/pin.ts · rp1/placed-timers.ts · rp1/policy.ts |
| RunnerPeerLive / RP contracts | rp1/progress.ts · rp1/project.ts · rp1/reads.ts · rp1/records.ts · rp1/runner.ts · rp1/subscriptions.ts · rp1/thread-notify.ts · rp1/tool-output.ts |
| RunnerPeerLive / RP contracts | rp1/usage.ts · rp1/workspace.ts |
| BrokerPeerLive / BP contracts | bp1/browser-control.ts · bp1/cards.ts · bp1/config-record.ts · bp1/daemon-event-source.ts · bp1/daemon-speech.ts · bp1/daemon-watch.ts · bp1/index.ts · bp1/mcp-callback.ts |
| BrokerPeerLive / BP contracts | bp1/mcp-named-secret.ts · bp1/mcp-observation.ts · bp1/mcp-owner-server.ts · bp1/mcp-sampling.ts · bp1/method-table.ts · bp1/methods.ts · bp1/organisation-snapshot.ts · bp1/owner-secret.ts |
| BrokerPeerLive / BP contracts | bp1/secrets.ts · bp1/skill-binding.ts · bp1/vendor.ts · bp1/webhook-connector.ts · bp1/wire.ts |
| NoiseLinkLive | noise/browser-rtc.ts · noise/dependent.ts · noise/handshake.ts · noise/history.ts · noise/hub-route.ts · noise/ik.ts · noise/inbound-hub-routes.ts · noise/index.ts |
| NoiseLinkLive | noise/lan.ts · noise/link.ts · noise/membership.ts · noise/records.ts · noise/route-discovery.ts · noise/rtc.ts |
| MembershipLive / PairingLive / CustodyLive | trust/account-halt.ts · trust/account-keys.ts · trust/blob-relay.ts · trust/chain-operations.ts · trust/chain-passkey.ts · trust/chain.ts · trust/delegation-renewal.ts · trust/dependent-pairing.ts |
| MembershipLive / PairingLive / CustodyLive | trust/desktop-signin.ts · trust/device-access.ts · trust/device-keys.ts · trust/device-pairing.ts · trust/entry.ts · trust/first-attach.ts · trust/head-attestation.ts · trust/host-join.ts |
| MembershipLive / PairingLive / CustodyLive | trust/identity.ts · trust/index.ts · trust/kept-client.ts · trust/keys.ts · trust/local-account.ts · trust/local-placement.ts · trust/passkey-discovery.ts · trust/recovery-passkey.ts |
| MembershipLive / PairingLive / CustodyLive | trust/recovery.ts · trust/sandbox-boot.ts · trust/seal.ts · trust/snapshot-key.ts · trust/tokens-delegation.ts · trust/tokens-jws.ts · trust/tokens-pairing.ts · trust/tokens.ts |
| KeeperLive | keeper/authorization.ts · keeper/checkpoint.ts · keeper/deposit.ts · keeper/enrollment.ts · keeper/generation.ts · keeper/grant.ts · keeper/index.ts |
| ArbiterLive | arbiter/index.ts · arbiter/records.ts · arbiter/source-status.ts |
| Canonical bytes / HPKE provenance | vendor/canonicalize/LICENSE · vendor/canonicalize/canonicalize.d.ts · vendor/canonicalize/canonicalize.js · vendor/canonicalize/source.json · vendor/hpke/LICENSE-common · vendor/hpke/LICENSE-core · vendor/hpke/suite.d.ts · vendor/hpke/suite.js |

#### M03 · 99 indexed paths

| Owning layer or module | Atlas entries |
| --- | --- |
| DomainCodecs and public exports | apple-personal.ts · capabilities.ts · channel-file.ts · channel-name.ts · classifier.ts · commerce.ts · compaction.ts · computer-setup.ts |
| DomainCodecs and public exports | conversation.ts · discovery.ts · export.ts · form-answer.ts · harness-models.ts · harness.ts · host.ts · index.ts |
| DomainCodecs and public exports | inference-records.ts · mcp-elicitation.ts · mcp-prompts.ts · personal-mail.ts · public-inference-fields.ts · release-symbols.ts · release.ts · runner-spawn.ts |
| DomainCodecs and public exports | spaces.ts · speech.ts · thread-export.ts · thread.ts · transport-proxy.ts · website.ts · workspace-diff.ts · package.json |
| Signature and crypto codecs | canonical.ts · crypto.ts · web-crypto.ts |
| Wire codecs and compatibility catalogue | codec.ts · errors.ts · forwarding.ts · frame.ts · header.ts · ids.ts · jsonrpc.ts · process-exits.ts |
| Wire codecs and compatibility catalogue | schema.ts · version.ts |
| ProjectDomain | project/areas.ts · project/bus.ts · project/charter.ts · project/chief.ts · project/consolidation.ts · project/consultation.ts · project/decision-form.ts · project/duties.ts |
| ProjectDomain | project/errand.ts · project/fold-event.ts · project/index.ts · project/inherited-settings.ts · project/memory-transfer.ts · project/memory.ts · project/operations.ts · project/preferences.ts |
| ProjectDomain | project/presentation.ts · project/read-rows.ts · project/records.ts · project/refusals.ts · project/report-proof.ts · project/report.ts · project/repository-policy.ts · project/roles.ts |
| ProjectDomain | project/segment.ts · project/staff-tools.ts · project/staff.ts · project/views.ts · project/work.ts · project/worker-binding.ts |
| HubDomain | hub/account-archive.ts · hub/account-erasure.ts · hub/account-notification.ts · hub/binary.ts · hub/channel-card.ts · hub/channel-output.ts · hub/channel-tools.ts · hub/connector-callback.ts |
| HubDomain | hub/connector-client.ts · hub/controls.ts · hub/delivered-push.ts · hub/documents.ts · hub/fields.ts · hub/first-attach.ts · hub/free-allowance.ts · hub/git-installation.ts |
| HubDomain | hub/host-departure.ts · hub/index.ts · hub/limits.ts · hub/mailbox-envelope.ts · hub/notification-seal.ts · hub/owner.ts · hub/placement-frame.ts · hub/request-usage.ts |

#### M04 · 223 indexed paths

| Owning layer or module | Atlas entries |
| --- | --- |
| Store qualification, package and fixtures | README.md · fixtures/schema-v1.pi.json · fixtures/schema-v1.ts · fixtures/search-history.ts · fixtures/search-schema-v2.json · fixtures/thread-memory-schema-v6.json · fixtures/thread-memory-schema.json · package.json |
| Store qualification, package and fixtures | scripts/check-db-access.ts · scripts/check-thread-identity.ts · tsconfig.json |
| ThreadStoreLive | activity-facts.ts · durable-updates.ts · patch-thread.ts · requirements.ts · store-metrics.ts · tables.ts · testkit.ts · thread-context.ts |
| ThreadStoreLive | thread-index.ts · thread-schema.ts · thread-storage.ts · thread-summary.ts · worker-membership.ts |
| BlobStoreLive | attachments.ts · blobs.ts · idle-blobs.ts · transcript-blobs.ts |
| RecoveryLive / IsolatedReaderLive | claim-epoch.ts · clean-thread-database.ts · creation-state.ts · quick-check.ts · recovery-notice.ts · salvage-thread.ts · service-recovery.ts · sqlite/reader-child.ts |
| RecoveryLive / IsolatedReaderLive | sqlite/reader-worker.ts · sqlite/reader.worker.d.ts · sqlite/reader.worker.js |
| CopyLive / MoveExportLive | closed-thread.ts · export-thread.ts · fork-thread.ts · import-activation.ts · placement.ts · snapshot-container.ts · snapshot.ts · thread-archive.ts |
| CopyLive / MoveExportLive | verify-thread.ts · workspace-binding.ts · workspace-handoff.ts |
| SQLite / PrivateFsLive / ProcessIdentityLive | errors.ts · file-lock.ts · fs.ts · process.ts · settings.ts · socket-peer.ts · sqlite.ts · thread-directory.ts |
| SQLite / PrivateFsLive / ProcessIdentityLive | thread-files.ts · thread-lock.ts · volume-inspection.ts · volume.ts |
| TranscriptLive | immutable-view-data.ts · submission-projection.ts · thread-search.ts · transcript-reader.ts |
| Telemetry qualification, package and fixtures | README.md · bench/audit-pressure/guest.ts · bench/audit-pressure/package.json · bench/audit-pressure/run.sh · package.json · scripts/product-doc.ts · scripts/schema-doc.ts · tsconfig.json |
| AuditLedgerLive | audit-explain.ts · audit-publication.ts · audit-purge.ts · audit-queue.ts · audit-read.ts · audit-record.ts · audit-schema.ts · audit-segments.ts |
| AuditLedgerLive | audit-ssp.ts · audit-update.ts · audit.ts |
| DiagnosticBundleLive | bundle-archive.ts · bundle-content.ts · bundle-download.ts · bundle-files.ts · bundle-sources.ts · bundle-ssp.ts · bundle-thread-source.ts · bundle-thread.ts |
| DiagnosticBundleLive | bundle.ts · crashes.ts · diagnostic-files.ts · diagnostic-text.ts |
| DoctorLive | doctor-local.ts · doctor-native.ts · doctor-policy.ts · doctor.ts |
| ObservabilityLive | event-spans.ts · local-measurement.ts · observations.ts · otlp-config.ts · otlp-content.ts · otlp-measurements.ts · otlp-wire.ts · otlp.ts |
| ObservabilityLive | pi-adapter.ts · recorder.ts · schema.ts · telemetry-read.ts · timeline.ts · tool-name.ts · trace-fields.ts · trace-tail.ts |
| ObservabilityLive | traces.ts |
| DiagnosticLogLive | log-fatal.ts · log-files.ts · log-ring.ts · log.ts · policy-log.ts |
| RedactorLive | mail-redaction.ts · redact-matcher.ts · redact-stream.ts · redact.ts · thread-redaction.ts |
| Consent-scoped ProductTelemetryLive | product-sender.ts · product/catalogue.json · product/channel-targets.ts · product/crash-report.ts · product/index.ts · product/schema.ts · product/wire.ts |
| Policy qualification, package and fixtures | README.md · bench/audit-syncs.py · bench/daemon-records.ts · checks/closure.ts · checks/hook-closure.ts · checks/observe-outcome.ts · checks/programme-pages.ts · package.json |
| Policy qualification, package and fixtures | scripts/closure.ts · scripts/hook-closure.ts · scripts/source.ts · tsconfig.json |
| AccessLive / ManagedSandboxLive | access.ts · custom-profile.ts · profile-domains.ts · profile-write-roots.ts · profile.ts |
| HaltLive | account-halt.ts · halt-audit.ts · halt-cascades.ts · halt-runtime.ts · halts.ts · stop-confirmation.ts · stop-ssp.ts · stop-undo.ts |
| GuardLive | action-digest.ts · checkpoint.ts · classify.ts · confirmation.ts · descriptor.ts · guard-stats.ts · guard/boundaries.ts · guard/brief.ts |
| GuardLive | guard/index.ts · guard/judge.ts · guard/patterns.ts · guard/preauth.ts · guard/shell.ts · guard/stream-memo.ts · guard/stream.ts · never.ts |
| GuardLive | preauth-list.ts |
| PolicyLive and Pi extension ports | activity.ts · agent-kind.ts · daemon-rp.ts · extension.ts · ingress-sources.ts · ingress.ts · origins.ts · recall.ts |
| PolicyLive and Pi extension ports | results.ts · service.ts · source-block.ts · types.ts |
| Policy records and audit bridge | audit-checkpoint.ts · daemon-history.ts · daemon-records.ts · hub-audit-checkpoint.ts |
| SpendLive / BudgetLive | budget-admission.ts · budget-counters.ts · budget-doctor.ts · budget-request.ts · budget-window.ts · budgets.ts · ledger-detail.ts · ledger-inference.ts |
| SpendLive / BudgetLive | ledger-windows.ts · ledger.ts · purchase-envelope.ts · spend-audit.ts · spend.ts |
| OwnerSettingsLive / PolicyHomeLive | daemon-service.ts · daemon-storage.ts · hire-preauth.ts · owner-rules.ts · owner-settings.ts · policy-distribution.ts · policy-schema.ts · rule-authority.ts |
| OwnerSettingsLive / PolicyHomeLive | settings-recovery.ts |
| HeldCallsLive / EffectJournalLive | effect-outbox.ts · effect.ts · guard-answer-record.ts · held-answer.ts · held-caller.ts · held-storage.ts · held.ts · settlement.ts |

## Design verification record

All six TypeScript sketches were compiled in memory against the integrity-verified 4.1.7 declarations using TypeScript 5.9.3 with strict and exactOptionalPropertyTypes. The checker supplied surrounding Hudson domain types at the sketch boundaries. Seven execution checks used the published schema runtime for a loose record containing strict args, strict args containing a loose record, unknown field retention, unknown-enum decode/re-encode, inconsistent projected value and invalid fallback. The register was compared to all 565 file rows in M01–M04, and the refusal list to the original 148 strings in order. These checks qualify the sketches and inventories. A compiled Hudson port, cross-release replay, OS crash matrix, product journeys and matched performance measurements are outstanding implementation evidence.
