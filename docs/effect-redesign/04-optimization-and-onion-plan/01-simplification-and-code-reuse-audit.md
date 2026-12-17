# Ruthless simplification, code reuse and god-file decomposition audit

## 1. Executive empirical baseline and reduction ledger

**The current tree contains 732,216 lines of product source under the counting rule below.** Another 69,380 lines belong to verification/build support and 42,122 to separately counted generated or vendored files. The first places to simplify are the app's form and screen coordination, the host's resource lifetimes and request adapters, and the runner's bootstrap. Splitting the 3,993-line work runner earns **zero** savings by itself.

**A 40–55% whole-product reduction would require removing 292,886–402,719 net lines. This audit cannot substantiate that target.** The file-level screen below identifies 353,498 lines in candidate files, including their essential behavior. Even 40% would require removing about 83% of *everything in those files*, before paying for the replacement. The planning scenarios yield **33,483–106,361 net lines**, or **4.6–14.5% of product source**. A narrower experiment worth testing is 40–55% less implementation in a repeated form or primitive-wrapper cohort, measured through the new owner and all adapters. No port has yet established even that local yield. LOC, startup, memory and speed are independent outcomes.

### What was measured

Working tree on 1 December 2026, HEAD `ee847b2dd45fa25a217b95d572878b5c93648827`, including unstaged sources. SHA-256 of the ordered paths and their file digests is `af5b5be1cfc0ef74a8dc5c10f5deb7bcc4024dbbf028c8c42d31c08c326462f0`. The 4,629 regular files were read from disk. The atlas's 3,838 is its indexed production-file inventory, with a different scope. This census includes styles, native custody declarations, prompt assets and contributor tooling. It excludes separate checkouts, dependencies, ignored outputs, test files, Rust test modules, symlink aliases, binaries, archives, data cassettes, manifests and most prose. Physical lines include blank lines, declarations and comments. No dependency gets counted as a deletion. The Python at the end reproduces the file selection, candidate assignment and arithmetic.

**Read the ledger by original owner.** All is non-test LOC within the counting rule. Product is All less the two separately booked columns, support (S) and generated/vendor (G). U, L and C are measured sizes of *files containing* UI framework bindings, repeated resource-lifetime constructs, or candidate shared contracts respectively. A file enters at most one pool. Its whole body is never presumed removable. The target is a **net range for All**. Subtract unchanged S and G to recover each row's product target. This is an origin-based ledger, so it charges new shared/UI code to the originating slices. Moving a component out of app into ui-logic, a CLI command into ui-tui, or receipt handling into shared does not by itself improve the total.

| Original owner | All | Product | S | G | U | L | C | Projected All | Specific driver or retained cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `packages/agent` | 45,793 | 44,349 | 1,407 | 37 | 0 | 4,284 | 5,762 | 43,356–45,077 | Pi registration/Code Mode workers and broker adapters. Preserve prompt bytes, tool order and compaction. |
| `packages/app` | 81,322 | 80,516 | 18 | 788 | 63,485 | 5,957 | 1,926 | 47,408–64,759 | Form state, observers, launch subscriptions and route adapters move into shared presentation. Charge ui-logic replacement here. |
| `packages/broker` | 44,751 | 43,919 | 832 | 0 | 0 | 12,254 | 9,517 | 39,172–43,050 | Scope MCP sessions and browser leases. Reuse call ledgers while retaining payment and website recovery. |
| `packages/channels` | 15,565 | 15,565 | 0 | 0 | 0 | 3,175 | 4,241 | 13,765–15,036 | Share polling lifetime and send/receipt machinery. Six carrier semantics remain. |
| `packages/client` | 20,355 | 20,355 | 0 | 0 | 285 | 6,564 | 3,286 | 17,587–19,464 | Replace query-core and Zustand adapters, unify session waits and outbox receipts. Keep replica and cursors. |
| `packages/config` | 30 | 30 | 0 | 0 | 12 | 0 | 0 | 24–27 | Remove React compiler/router Vite wiring during cutover. Keep neutral configs. |
| `packages/elements` | 18,445 | 18,445 | 0 | 0 | 13,026 | 513 | 0 | 11,779–15,138 | Replace React rendering and viewer lease glue. Budget incremental Markdown and imperative mounts inside the replacement. |
| `packages/events` | 4,801 | 4,733 | 68 | 0 | 0 | 0 | 107 | 4,780–4,796 | Pure scheduling/triage rules stay. Reuse event identity at ingress. |
| `packages/fixtures` | 3,714 | 0 | 3,714 | 0 | 0 | 0 | 0 | 3,714 | Keep independent conformance inputs and contributor fixtures. Data assets outside LOC survive. |
| `packages/host` | 130,323 | 130,185 | 138 | 0 | 0 | 38,651 | 40,162 | 110,696–124,450 | Unify mount adapters, readiness, socket and child teardown, worker requests and transaction wiring. |
| `packages/hub` | 46,550 | 31,686 | 0 | 14,864 | 0 | 2,760 | 15,577 | 42,607–45,496 | Reuse admission and receipts per DO event. Hibernation, alarms and generated ABI stay. |
| `packages/inference` | 25,823 | 24,373 | 1,450 | 0 | 0 | 7,427 | 5,682 | 22,459–24,797 | Share single-flight and attempt lifetimes. Preserve separate governor, usage and refresh decisions. |
| `packages/platform` | 1,938 | 1,938 | 0 | 0 | 0 | 832 | 161 | 1,657–1,847 | Narrow capability ports and replace listener ownership. Preserve OS adapters. |
| `packages/policy` | 15,261 | 14,277 | 984 | 0 | 0 | 2,015 | 3,736 | 13,910–14,873 | Share request and scope mechanics. Keep held-call CAS, spend reserves and guard outcomes. |
| `packages/project` | 75,055 | 74,754 | 301 | 0 | 0 | 2,099 | 31,962 | 68,033–73,247 | Centralize home transaction, receipt, outbox and view folds. Keep memory, room and seat behavior. |
| `packages/protocol` | 42,319 | 38,413 | 2,256 | 1,650 | 0 | 0 | 0 | 42,703–43,856 | Reserve growth for explicit per-node schemas and original wire fields. Freeze existing codecs for the comparator. |
| `packages/runner` | 58,745 | 57,650 | 1,095 | 0 | 0 | 18,371 | 14,737 | 50,287–56,172 | Move bootstrap lifetimes, serial RP waits, task/drivers and subscriptions to owning Layers. Pi unchanged. |
| `packages/shared` | 4,824 | 4,824 | 0 | 0 | 0 | 147 | 0 | 4,780–4,810 | Publish one Timing and Dispatch implementation. Shared implementation costs charged to originating slices. |
| `packages/store` | 13,493 | 12,672 | 821 | 0 | 0 | 2,792 | 3,441 | 11,968–13,042 | Share scoped opens, reader request lifecycle and receipt plumbing. Keep writer and file commit order. |
| `packages/telemetry` | 10,024 | 9,594 | 430 | 0 | 0 | 2,446 | 1,071 | 9,076–9,726 | Share batch/drain wiring. Keep audit chain, redaction carry and persisted diagnostics. |
| `packages/testkit` | 15,631 | 0 | 15,631 | 0 | 0 | 0 | 0 | 15,631 | Preserve replay players, fakes and verification sources. No deletion credit. |
| `packages/ui` | 16,698 | 16,344 | 354 | 0 | 9,415 | 0 | 0 | 11,991–14,345 | Replace Base UI wrappers and React bindings. Tokens, styles, focus and accessibility behavior stay. |
| `apps/cli` | 20,619 | 19,856 | 763 | 0 | 0 | 6,089 | 3,158 | 19,428–23,654 | One command grammar and scoped session adapter. Include incremental OpenTUI renderer allowance. |
| `apps/control` | 19,010 | 2,687 | 0 | 16,323 | 0 | 0 | 1,022 | 18,806–18,959 | Share ingress/Worker dispatch. Generated workerd types remain a separate cost. |
| `apps/desktop` | 11,462 | 10,807 | 655 | 0 | 78 | 4,743 | 274 | 9,946–10,955 | Derive IPC adapters from one contract. Keep main, preload, utility and renderer isolation. |
| `apps/mobile` | 2,348 | 2,339 | 9 | 0 | 0 | 0 | 0 | 3,079–4,541 | Keep Swift custody and extension behavior. Include incremental semantic bridge allowance. |
| `apps/site` | 687 | 433 | 254 | 0 | 0 | 0 | 0 | 687 | Installer/site remain independently buildable. No evidenced saving. |
| `apps/telemetry` | 373 | 373 | 0 | 0 | 0 | 0 | 0 | 373 | Keep bounded ingest, validation, SQL and response contract. |
| `apps/update` | 258 | 258 | 0 | 0 | 0 | 0 | 0 | 258 | Keep signed feed bytes, headers and release routes. |
| `apps/web` | 898 | 740 | 158 | 0 | 136 | 120 | 0 | 794–852 | Remove React shell bindings while keeping PWA service worker (main/push/share-target), DeploymentNotice drain and shell budgets. |
| `apps/workbench` | 34,419 | 0 | 34,419 | 0 | 0 | 0 | 0 | 34,419 | Retain fixtures and visual/interaction coverage across renderer cutover. No product LOC credit. |
| `native/browse` | 54,171 | 42,395 | 3,316 | 8,460 | 0 | 0 | 0 | 54,171 | Keep Rust drivers, sidecar, injected script and independent conformance driver. |
| `native/browse-extension` | 8,005 | 7,698 | 307 | 0 | 0 | 0 | 0 | 8,005 | Keep MV3 protocol and worker behavior. UI shell parity carries no assumed LOC saving. |
| `native/macos` | 8 | 8 | 0 | 0 | 0 | 0 | 0 | 8 | Keep entitlement source. Runtime helpers in other owners are already counted there. |
| **Total** | **843,718** | **732,216** | **69,380** | **42,122** | **86,437** | **121,239** | **145,822** | **737,357–810,235** | **625,855–698,733 product lines at the same boundary.** |

Native totals 62,184 lines across the three native rows. The APNs, share and Keychain code lives under apps/mobile. The pinned Pi runtime is distributed here as archives and is absent from both sides of the source arithmetic. Its journal and run semantics remain part of the product. Protocol schemas, domain rules, authored roles, model-visible strings, CSS, Rust and OS behavior all have owners after cutover. The 378,718 unflagged product lines carry zero forecast savings. This is an accounting reserve, not a measurement of irreducible business logic. Conversely, flagged files also contain irreducible implementation.

### Arithmetic and uncertainty

| Change class | Eligible baseline | Low / high net removal assumption | Gross planning contribution |
| --- | ---: | --- | ---: |
| Structural elimination, view/framework glue (U) | 86,437 | 25% / 50% of direct-binding file bodies. Settings forms repeat edit/submit/probe code. The new view, validation, widgets and accessibility still need implementation. | ~21,609–43,219 |
| Structural elimination, resource plumbing (L) | 121,239 | 10% / 30% in files with at least three lifetime-marker occurrences. A scope replaces paired handlers and cleanup, while deadlines, retry decisions and outcome conversion stay. | ~12,124–36,372 |
| Cross-package consolidation (C) | 145,822 | 5% / 20% in remaining files with identity/version and receipt/dispatch vocabulary. Domain transitions and SQL dominate many of these files. Credit is net of implementing the shared owner once. | ~7,291–29,164 |
| Decomposition, compatibility, fixed and support | All other source | 0%. Count replacements and moved code in full, including exported bindings. | 0 |
| Incremental architecture beyond replacements | New code | **Add** 384–1,537 for explicit protocol schema contracts (1–4% of protocol product), 731–2,193 for Swift bridge (1–3× today's combined 486/245-line shell/device plugins), 1,267–3,801 for OpenTUI-specific binding (1–3× the launch coordinator). | **+2,382–7,531 cost** |

The rates and growth allowances are scenario assumptions, not observed rewrite ratios or confidence intervals. A file with three listeners can be mostly domain logic. The scanner can also miss duplication in pure functions. A full SwiftUI shell or a difficult Markdown/accessibility port could exceed the reserve. Conversely, the strongest UI slices may beat it. The two endpoints pair lower savings with higher new cost and vice versa. Rounding occurs per original owner. For example app has 63,485 U, 5,957 L and 1,926 C. At the optimistic end 31,742.5 + 1,787.1 + 385.2 gives 33,914 whole lines saved from 81,322. At the conservative end the target is 64,759. Measure representative ports from each pool before changing these rates. A missed savings target never justifies dropping a feature.

## 2. Cross-package duplication consolidation catalogue

Use the BP06 DAG and canonical service identifier `@hudson/<package>/<ServiceName>`. In particular the production client package is `@hudson/client` (BP05 Rev 3 retired the earlier `client-effect` tier label). Each row names the package and the implementation boundary to import. New module names below are proposals. Pure encoders, reducers and selectors can remain functions. A Layer provides an effectful owner at a process, writer, identity or view lifetime. Creating another instance in a caller can recreate the very duplicate state this plan removes. Pin Effect 4.1.7 and Effect UI revision `9a74c8278e18ceea2ef0aa153d1b78fb69a8694a`. [Core block owners](../03-effect-architecture/01-effect-v4-core-layers-protocol-store.md) · [Integrated DAG and resolutions](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md)

| Evidence from the atlas | Consolidate here | Boundary that determines correctness |
| --- | --- | --- |
| M01, M05, M08–13, M17–18, M22–25. Callback timers, AbortListeners, promise-tail retry, wait-for-ready, dispose-on-failure. | `shared/retry: TimingLive` (R4), injected Clock and Schedule; `shared/coalesce` (R21) for keyed final flush. Use scoped acquisition, Deferred and forkScoped at the actual owner. | One policy decision per attempt. Keep wall appointments, monotonic time, caller abort reason, persisted retry-after, exact jitter, clock jumps and distinct send/probe counts. R9 owns civil-time recurrence; R10 owns the sole DO alarm. |
| M01–04, M08, M11–13, M16, M18–20. Pending Maps, repeated snapshots, byte sizing and publication copies. | `shared/ring` (R29) owns reusable entry storage; `host/session` owns encoded immutable history, two flight slots and cursor recovery (R16). | Use one encoded body per authorized encoding class, retained until ACK/ownership transfer. Coalesce replaceable paint hints only. Preserve semantic boundaries, byte caps, private classes and ordered PTY/receipt streams. |
| M02–03, M10–13, M18, M22–24. Frame/header parse, method identity, read-page assembly, request correlation and validation repeated along SSP/RP/BP paths. | `protocol/frame` and `protocol/schema` own R8 byte codecs and R24 field policies. Protocol owns method tables per wire family; host remote adapter supplies SSH framing. Generate typed dispatch references from those tables. Session registries remain per authenticated peer. | SSP envelopes/credits, RP split writes/borrowed frames and BP/1 hello/operations retain distinct codecs, lifetimes and limits. Strict call inputs differ from forwarding signed bytes. Cache page/group encodings only when identity, view and paired-entry boundary match. |
| M02–04, M13, M16, M23–24. Repeated crypto/layout/manifest parsing and relay materialization. | `protocol/canonical`, `protocol/crypto`, `protocol/trust/seal` (R1–3), `protocol/release` (R20); callers supply key/IO adapters. | Verify original signed bytes. Keep membership suffix chain, rotation, direction, tag and associated data. A borrowed view ends at its owner; encrypted hops still allocate. Update serves the signed release, telemetry checks admissible target. |
| M01, M04–05, M10–17. Transaction helpers, request lookups, retries, outbox rows, receipts and migration orchestration. | `shared/sql` owns MigrationLedger/RequestLedger (R5); `shared/outbox: DispatchLive` owns head/claim/settle mechanics (R25); `store/sqlite` owns the opener (R6). Provide the SQL executor from the writer. | Cause, digest, receipt, mutation and follow-on intent commit under the original authority and transaction. Project/account homes, broker, runner, host and each DO remain distinct writers. Carrier unknown/reconcile and keyed project retries need different decisions. |
| M04, M08–13, M22–25. Disposables, child/socket startup, worker correlation, quick-check and snapshot process adapters. | `store/process: ProcessIdentityLive` and `store/fs: PrivateFsLive` (R7); `host/supervise: ChildSupervisorLive` (R12); `shared/worker-entry` (R26) resolves embedded assets. Scoped ports implement worker request/reply once per ABI. | Revalidate PID, boot ID and start evidence before signaling. Keep fsync/rename order, OS process group, boot and drain phases. Bun Worker IPC, sqlite-reader child pipes, vendor CLIs and interruptible SDK calls retain their specific protocols. No host dependency in runner. |
| M04–07, M14–15, M17. Repeated guard context, utility prompts/score parsing, memory rendering, provider payload sizing and request hashing. | `shared/decisions` owns common framing, `inference/decisions` owns subscription transport (R28). `agent` owns the pinned composer/tool index; `project/memory` owns authorized selection and full/compact rendering; `policy` owns the guard decision. | Reuse stable encoded inputs keyed by revision, model, context and audience. Retain independent utility/cache gates, ordering, decision purpose, byte budgets, redaction and evidence at each decision. |
| M05. SIWC, renewals, model catalogue, usage ingestion and governor maintain similar flights. | Daemon-only `inference/credential-service` composes per-credential refresh and lease Layers; one governor owns queue selection; one ledger owns usage ingestion. | SynchronizedRef serializes local work; durable grant generation, urgency order, account caps and begin-before-send remain visible. Bun/Node callbacks share parsing but own distinct listeners. |
| M06–09. Tool registration/strict decode repeats across native, browser, SCM, scripts and external MCP. Command journal logic has physical and archived branches. | `agent/ToolRegistry` owns ordered immutable declaration descriptors; runner mounts adapt Pi and AD-46. `runner/commands/journal` owns command identity and read/follow/stop contracts; R15 replay classification is interpreted at the durable effect owner. | Tool policy also depends on arguments, e.g. stdin read vs nonempty write. Preserve prompt, result shape, precedence, visibility recheck, pinning and original output offsets. Share immutable timeline metadata for adapters; keep independent vendor decoders. |
| M09–10, M24. Sidecar spawn/endpoint/lease code, duplicated browser descriptors, credential expansion and MCP session setup. | `broker/BrowserEngine` owns a scoped UDS/WS sidecar adapter. Broker MCP session Layer owns source/thread sessions; broker secrets adapter owns placeholder traversal within approved custody boundaries. | Keep distinct profile lease, remote/local acquisition, tab ownership, bearer generation, reconnection, encrypted secret path and descriptor narrowing. Compare both extension parsers including tabs.windows divergence. Native 28-tool and extension corpora stay independent witnesses. |
| M11–13, M23. Thin mount wrappers, repeated CLI/daemon/broker session acquisition, caller and generation checks. | `apps/cli` owns effect/cli grammar and its SSP session adapter; `host/daemon` owns the declarative mount list and principal-specific dispatcher; `broker` owns BP dispatch. All import the protocol table and R14 error catalogue. | Register each method once per role; check removal-owner vs paired/ordinary device, runner mode, admissible body and fence at that role. CLI help, streaming pipes, human/JSON output and exit mapping remain adapter responsibilities. |
| M12–13. Container/sandbox enrollment, ready/reconnect, local/remote launch, moves and recovery copy. | `host` ExecutionEnvironment adapters consume the same staged readiness API; `host/orchestration` owns R31 target preparation. Move coordinator owns M0–M8; store owns copy primitives. | Keep engine-specific volume/clone, SSH identity, host-kept vs self-kept epoch, death proof, endpoint-specific cancellation and M6 CAS. A filesystem utility cannot decide when a move or restore has committed. |
| M14–17. Recomputed standing/recall views, wake groups, ingress identity, queues, schedule slots, channel inbox/mirror and sender receipts. | `events` owns deterministic ingress/folds and schedule math; `project` ProjectHome/AccountHome owns mutation and wake batch; `channels` owns carrier adapters and `hub` the DO event/alarm. Reuse R5/R25 through each owner's storage port. | Keep privacy predicates before ranking, separate historical/use/read counts, batch freeze before steer, durable slot identity, ACK only after seal/commit. Persist sending + digest before a non-idempotent HTTP POST and reconcile ambiguous delivery. |
| M03, M11, M13–16, M18, M20–22. Directory/head projection, routing facts, full-table compares and repeated project/client reconciliation. | `protocol/version` (R23) and domain folds produce versioned facts. `project/directory` owns project publication, host publishes its authority and `client/DirectoryService` plus `ProjectAndChiefClient` own accepted/visible replicas. | Share comparison/fold logic across consumers; retain tombstones, quiet reveals, same-version keeper-loss exception, stale displays, grant filtering, revoke, restore, gap repair and workspace placement fences. |
| M18. Observer cleanup, preference stores, session races and durable outbox double as view state. | `client/HostQueries`, `DevicePrefsService`, `HostLinkRegistry`, `ThreadReplicaRegistry`, `DurableOutbox` own their distinct state. `ui-logic` binds Effect UI queries to these ports. | Disconnect cancels reads, zero implicit focus refetch/retry. Keep wrong-epoch rejection, first-success/terminal-refusal and all-SID cutover. IndexedDB/platform persistence and multi-window dispatcher election survive view teardown. |
| M01, M19–21. Fetch-on-mount, abort/revision refs, submit/disable, field conversion, client/server errors, modal close/restore across feeds, Spaces, settings and project controls. | `ui-logic` screen modules own host-neutral update, Validation.make and keyed probes. Root durable intent service hands committed writes to `client/DurableOutbox`; `ui` owns kit dialog/focus and primitive presentation; `app` binds HTML. | Reuse policy for async read/write lifecycle. Keep field-specific blanks vs clears, read-before-write, uncertain SQL mutation fingerprint, currency minor units, drafts and post-receipt navigation. A dismissed dialog releases its probe while committed mutations continue. |
| M18–20. Repeated row projection, React-node Markdown cache, scroller geometry, per-panel viewer registries and broad invalidation. | `client` owns window/`TwoSidedDepIndex` and row semantics; `ui-logic` owns logical selection and messages; `elements` owns incremental Markdown and scoped viewer mounts; `ui` owns layout primitives. | Fence windows by host/epoch/conversation/history generation. Preserve selection and anchor through prepends, isolate streaming tail, handle retroactive Markdown and right-side tool-result/`run_end` dependencies, and perform final parse. Release worker/GPU/view resources by lease. |
| M01, M19, M22, M24. Capability facades, privileged IPC and file/auth adapters repeated across shells. | `platform` owns the typed capability contract. Desktop main/preload/utility, web runtime and Swift plugins provide separate Layers/adapters; `ui-swift-bridge` owns Snapshot/Patch/Event, ResourceHandle and resnapshot. | Check both endpoints against 101 channels and 34 registered calls. Keep web share explanation, Keychain/App Group custody, per-shell asset writer behavior, active account/placement identity and exact advertised capabilities. |
| M23, M25–26. Repeated fake-vendor handshake, cassette wire/Pi timelines, soak cleanup, route fixtures and evidence transforms. | `testkit` R19 owns replay metadata and scoped external doubles. `bench/lib` R22 owns samplers/percentiles. Workbench supplies shared fixture identities to Story/Scene/Play and real shell measurements. | Preserve independent observed wire vs model outputs, fake-clock tie/microtask ordering and negative fixtures. M26 has **four sections**; its §§1–4 are the UJ/AD/block/behavior oracle. It supplies no separate smell claims or LOC savings. |

The Phase 3 sources for runner/agent, infrastructure, project and presentation specify the actual transaction boundaries and exception cases behind these rows. [Agent and harness](../03-effect-architecture/02-agent-runner-inference-and-harnesses.md) · [Host, broker and hub](../03-effect-architecture/03-host-broker-sandboxes-moves-and-hub.md) · [Project and channels](../03-effect-architecture/04-project-chief-memory-events-and-channels.md) · [Client and frontends](../03-effect-architecture/05-effect-ui-client-and-multi-frontend.md)

## 3. God-file decomposition plan

Start with the runner boot path, broker call/engine writers, host composition and the app's feed editor. They combine different change reasons and have observable cut points. Each destination below is a proposed internal module in its named owner. Keep a narrow public subpath for existing callers while migrating. Build one Layer at the original lifetime and inject ports into slices. A separate Layer for every file would multiply state owners. Drive these modules through the existing CLI, protocol, replay and UI scenarios.

| Measured source and non-test LOC per file | Responsibilities currently coupled | Proposed modules and the handoff to preserve |
| --- | --- | --- |
| [runner/work-runner.ts](../../../packages/runner/src/work-runner.ts) **3,993** | Pi boot, mount binding, recovery, subscriptions and RP dispatch share runWork state. | runner/work/{bootstrap,admission,mount-tools,recovery,subscriptions,rp-dispatch}. One root Layer acquires the writer, then opens the admission latch; the mutation consumer serializes only the original reserved/serialized method sets. |
| [runner/commands/journal.ts](../../../packages/runner/src/commands/journal.ts) **1,139** | Process identity, output, stdin and crash reconciliation. | runner/commands/{identity,input-receipt,output-range,reconcile}. Keep physical/archived offset semantics and write-once stdin. The journal alone settles command state. |
| [runner/external/task.ts](../../../packages/runner/src/external/task.ts) **989**<br>[runner/external/hudson-mcp-browser.ts](../../../packages/runner/src/external/hudson-mcp-browser.ts) **1,135**<br>[runner/external/mcp-bridge.ts](../../../packages/runner/src/external/mcp-bridge.ts) **802** | Vendor task lifecycle, projection, browser adapter and static tool bridge. | runner/external/{task-admission,turn-drain,terminal-commit,bridge-registry,browser-projection}. CodexLive, ClaudeLive and AntigravityLive provide distinct protocol decoders; bootstrap alone commits run_end. |
| [broker/browser/engine.ts](../../../packages/broker/src/browser/engine.ts) **2,366**<br>[broker/calls.ts](../../../packages/broker/src/calls.ts) **2,331** | Sidecar boot, tab/profile ownership, frames, device auth, private fill and BP receipts. | broker/browser/{sidecar,profiles,tabs,frames,private-fill}; broker/calls/{admit,dispatch,reconcile,settle}. BP writer commits before external effects; release private handles at the owning scope. |
| [broker/mcp/registrations.ts](../../../packages/broker/src/mcp/registrations.ts) **2,068**<br>[broker/mcp/tasks.ts](../../../packages/broker/src/mcp/tasks.ts) **1,372** | Source folding, session acquisition, discovery, OAuth, execution and task restart. | broker/mcp/{source-fold,session-layer,catalogue-change,auth-events,invoke,task-reconcile}. Reuse one session per original source/thread key; restart using the stored task ID. |
| [broker/process.ts](../../../packages/broker/src/process.ts) **1,599**<br>[broker/website/operations.ts](../../../packages/broker/src/website/operations.ts) **1,531** | Process graph and privileged dispatch; website compilation, leases, recovery and purchase decisions. | broker/process/{boot,bp-dispatch,shutdown}; broker/website/{compile,publish,claim,reconcile,settle}. Payment mandate and settlement remain under commerce ownership. |
| [app/events/feeds.tsx](../../../packages/app/src/events/feeds.tsx) **2,038**<br>[app/events/schedules.tsx](../../../packages/app/src/events/schedules.tsx) **1,128** | Raw form values, provider defaults, payload serialization, read lists and mutation attempts. | ui-logic/events/{source-draft,source-command,schedule-draft,schedule-command}; app/events/{source-list,source-editor,schedule-list}. A keyed probe owns its inputs. Add/edit retain distinct defaults and request identity. |
| [app/spaces/space-board.tsx](../../../packages/app/src/spaces/space-board.tsx) **1,718** | Host selection, SQL/schema discovery, editing and retries, HTML preview and Chief prompt. | ui-logic/spaces/{selection,table-schema,sql-draft,mutation,chief-command}; app/spaces/{table,query-editor,board-preview}. Replay an uncertain SQL mutation with its original fingerprint. |
| [store/export-thread.ts](../../../packages/store/src/export-thread.ts) **1,807**<br>[store/thread-storage.ts](../../../packages/store/src/thread-storage.ts) **1,349** | Archive assembly, verification, file publication and copy; Pi writer open, documents and read projections. | store/export/{manifest,staging,verify,publish}; store/thread/{fenced-open,pi-transaction,read-view,maintenance}. Keep snapshot generation, blobs and manifest aligned through interruption and restore. |
| [host/daemon/services.ts](../../../packages/host/src/daemon/services.ts) **1,454**<br>[host/daemon/runtime.ts](../../../packages/host/src/daemon/runtime.ts) **910** | Supervisor, boot dependencies, fork/delete and two protocol mounts coexist with hot dispatch. | host/daemon/{acquire,repair,admit,rp-mounts,ssp-mounts,shutdown}. Bind sockets and restore placement in BP03 boot order; ordinary shutdown and release swap remain separate. |
| [host/ssh/master.ts](../../../packages/host/src/ssh/master.ts) **1,161**<br>[host/containers/controller.ts](../../../packages/host/src/containers/controller.ts) **1,121**<br>[host/sandboxes/lifecycle/controller.ts](../../../packages/host/src/sandboxes/lifecycle/controller.ts) **996** | Engine provisioning, SSH control sockets, observation, enrollment and custody. | host/ssh/{master-lease,readiness,carrier}; host/containers/{intent,observe,enrol}; host/sandboxes/lifecycle/{intent,provider,custody,recover}. Keep native vs hosted proof and generation before state transition. |
| [host/store/server.ts](../../../packages/host/src/store/server.ts) **978**<br>[host/store/index.ts](../../../packages/host/src/store/index.ts) **948** | Worker RPC transport, transaction/write lanes, read projections and notifications. | host/store/{worker-port,priority-dispatch,project-adapter,read-views,after-commit}. Each file writer retains its synchronous fence-to-commit interval; publish only afterward. |
| [shared/ui-catalog/index.ts](../../../packages/shared/src/ui-catalog/index.ts) **1,223**<br>[elements/viewers/ui-spec/index.tsx](../../../packages/elements/src/viewers/ui-spec/index.tsx) **829**<br>[elements/viewers/ui-spec/registry.tsx](../../../packages/elements/src/viewers/ui-spec/registry.tsx) **841** | Definitions, action metadata, model guide, validation/costs and two render dispatches. | shared/ui-catalog/{definitions,actions,guide,validate,cost}; elements/viewers/ui-spec/{nodes,actions,render}. Shared catalog drives the bindings. Preserve semantic quotas, guide bytes, order, accessibility and unsupported cases. |
| [protocol/bp1/methods.ts](../../../packages/protocol/src/bp1/methods.ts) **1,116**<br>[protocol/harness-models.ts](../../../packages/protocol/src/harness-models.ts) **1,105** | Operation families and registry; model tables, matching and model-facing render rules. | protocol/bp1/{browser,commerce,mcp,registry} plus remaining families registered in original order; protocol/harness-models/{catalogue,resolve,presentation}. Audit all 60 entries and every declaration/default against the frozen corpus. |
| [inference/credential-service/service.ts](../../../packages/inference/src/credential-service/service.ts) **1,283**<br>[inference/models/hudson.ts](../../../packages/inference/src/models/hudson.ts) **791** | Lifecycle combines sign-in, transfer, jobs, governor/catalogue and usage with model dispatch. | inference/credential-service/{bootstrap,signin,custody,profile-publication,shutdown}; inference/models/{pin,lease,dispatch,usage}. A single protected refresh owner serializes rotation; provider-attempt accounting remains at send. |
| [agent/tools/discovery/index.ts](../../../packages/agent/src/tools/discovery/index.ts) **1,113**<br>[agent/tools/discovery/overlay.ts](../../../packages/agent/src/tools/discovery/overlay.ts) **1,075**<br>[agent/runtime.ts](../../../packages/agent/src/runtime.ts) **1,070** | Catalogue refresh, schema pin, overlay, extension binding and mutable call hooks. | agent/tools/discovery/{index-build,pin,visible-declarations,selection}; agent/runtime/{mount-order,bind,dispatch}. Keep installed/pinned version separate from the latest catalog. Compare model-facing declaration and prompt bytes. |
| [agent/scm/git-publish.ts](../../../packages/agent/src/scm/git-publish.ts) **1,076**<br>[agent/codemode/progress.ts](../../../packages/agent/src/codemode/progress.ts) **980** | Git preparation/staging/subprocess publication; worker lifecycle, nested tools, progress and replay. | agent/scm/publish/{prepare,stage,execute,receipt}; agent/codemode/{worker-lease,nested-dispatch,progress,terminal}. Recovery distinguishes an applied write from an ambiguous outcome. |
| [project/spaces/index.ts](../../../packages/project/src/spaces/index.ts) **1,071**<br>[project/memory/mirror.ts](../../../packages/project/src/memory/mirror.ts) **942** | Guarded SQL and metadata; mirror file fingerprinting, rendering, importing and reconciliation. | project/spaces/{identifier,schema,read,write-receipt}; project/memory/mirror/{fingerprint,render,reconcile,publish}. Keep the home savepoint, source privacy and owner edits. |
| [project/events/ingest/source-ops.ts](../../../packages/project/src/events/ingest/source-ops.ts) **848**<br>[project/events/chief/proactive-dial.ts](../../../packages/project/src/events/chief/proactive-dial.ts) **915** | Source changes and storage; Chief policy choice, scheduling and delivery. | project/events/ingest/{source-command,source-store}; project/events/chief/{eligibility,appointment,dispatch}. Derive effect identity at admission and preserve local time, snooze and reasons. |
| [hub/push/index.ts](../../../packages/hub/src/push/index.ts) **1,142**<br>[hub/mailbox.ts](../../../packages/hub/src/mailbox.ts) **1,080**<br>[hub/sockets.ts](../../../packages/hub/src/sockets.ts) **1,045**<br>[hub/hub.ts](../../../packages/hub/src/hub.ts) **1,048** | Fan-out and target selection, mailbox retention, hibernating peer state and account routing. | hub/{push/targets,push/dispatch,mailbox/append,mailbox/retire,sockets/attachments,sockets/forward,account-dispatch}. Keep DO event and single alarm ownership, bounded attachments and ACK after durable admission. |
| [channels/chat.ts](../../../packages/channels/src/chat.ts) **839**<br>[channels/streams.ts](../../../packages/channels/src/streams.ts) **804** | SDK callback normalization, roster, carrier dispatch, sealed edits and final receipts. | channels/{roster,adapter-registry,inbound-normalize,stream-project,stream-settle}. Keep native carrier behavior and ambiguous-POST reconciliation. |
| [client/thread/build-rows.ts](../../../packages/client/src/thread/build-rows.ts) **1,438**<br>[client/thread/replica.ts](../../../packages/client/src/thread/replica.ts) **1,116**<br>[client/session.ts](../../../packages/client/src/session.ts) **922** | Evidence indexing, status, pairing and grouping; history/window retention; handshake, SID cutover and RPC. | client/thread/{boundary-index,row-window,response-tail,replica}; client/session/{handshake,interests,cutover,rpc}. The original replica owns the cursor. Preserve joins spanning pages, stale history fences and all-SID activation. |
| [ui/components/message-scroller-primitive.tsx](../../../packages/ui/src/components/message-scroller-primitive.tsx) **1,352**<br>[app/conversation/transcript-pane.tsx](../../../packages/app/src/conversation/transcript-pane.tsx) **943** | Geometry, scroll intent, anchor restore and transcript rendering. | ui/scroller/{measure,anchor,gesture}; ui-logic/transcript/{logical-selection,window-request}; app/conversation/transcript-view. Use bounded slices and separate tail subscription. Restore the same logical position after prepend. |
| [app/launch.ts](../../../packages/app/src/launch.ts) **1,267**<br>[app/settings/personal-mail-setup.tsx](../../../packages/app/src/settings/personal-mail-setup.tsx) **1,023** | Shell lifecycle, route activation and transport; provider account forms, probe and auth. | ui-logic/shell/{launch,activation,history}; ui-logic/mail/{draft,probe,auth}; app/settings/mail-view. Keep committed work above shell and dialog scopes. |
| [telemetry/audit.ts](../../../packages/telemetry/src/audit.ts) **882**<br>[policy/held.ts](../../../packages/policy/src/held.ts) **856** | Audit append, recovery and inspection; durable held interaction and response policy. | telemetry/audit/{append,recover,inspect}; policy/held/{admit,answer,expire}. Audit sealing, CAS winner, grant creation and evidence stay under the original writers. |
| [cli/commands/project-memory.ts](../../../apps/cli/src/commands/project-memory.ts) **812**<br>[cli/commands/daemon-uplink.ts](../../../apps/cli/src/commands/daemon-uplink.ts) **791** | Grammar, file tree, transport, authentication, chain refresh and formatting. | cli/project-memory/{grammar,files,session,render}; cli/uplink/{auth,epoch,routes,serve}. Direct CLI invocation and child pipe transcript provide the comparator. |
| [desktop/main/main.ts](../../../apps/desktop/src/main/main.ts) **861**<br>[apps/mobile/ios/App/App/HudsonShellPlugin.swift](../../../apps/mobile/ios/App/App/HudsonShellPlugin.swift) **486** | Window lifecycle, native events, IPC setup; Swift auth, share, haptics, exports and scene links. | desktop/main/{bootstrap,window,ipc-registry,native-events}; Swift ShellPlugin forwards to AuthRelay, ShareInbox, ExportWriter, SceneLinks. Preserve main/utility ownership and original registration names. |
| [browse-page/src/tools.rs](../../../native/browse/crates/browse-page/src/tools.rs) **2,463**<br>[browse-relay/src/serve.rs](../../../native/browse/crates/browse-relay/src/serve.rs) **1,370**<br>[browse-relay/src/tabs.rs](../../../native/browse/crates/browse-relay/src/tabs.rs) **1,426** | Tool descriptions/dispatch, private HTTP/WS lifecycle and tab inventory. | Rust browse-page/tools/{spec,dispatch,guarded}; browse-relay/{http,stream-upgrade,tab-lifecycle,inventory}. First keep the native binary intact and place the Effect adapter in broker. An optional later Rust split carries zero savings and needs the native corpus. |
| [browse-cdp/src/lib.rs](../../../native/browse/crates/browse-cdp/src/lib.rs) **2,051**<br>[browse-cdp/src/network.rs](../../../native/browse/crates/browse-cdp/src/network.rs) **1,053**<br>[browse-bidi/src/tab.rs](../../../native/browse/crates/browse-bidi/src/tab.rs) **1,350** | Capture, events, chooser, redirects and per-driver ordering. | Retain native backend ownership. Candidate Rust siblings cdp/{events,input,capture,network-correlation} and bidi/{navigation,input,capture}. Qualify OOPIF, out-of-order ExtraInfo, flush and cancellation per driver. |
| [workbench/normal-sidebar-fixture.tsx](../../../apps/workbench/src/normal-sidebar-fixture.tsx) **2,511**<br>[packages/testkit/bench/soak/world.ts](../../../packages/testkit/bench/soak/world.ts) **806** | Fixture provisioning, rendering and side effects; mixed-world lifecycle and evidence retention. | workbench/sidebar/{fixture-data,fixture-host,view}; testkit/bench/soak/{world-lifecycle,workload,evidence}. Preserve independently generated expected output and comparable sampling windows. |

The largest counted declaration files (16,323 and 14,864 lines) are generated. The 8,460-line injected browser script has upstream provenance. The 1,941-line workspace stylesheet is mostly styling, and the 788-line generated route tree is compiler output. None is a case for dividing a runtime authority. The repository-wide scan also found the 2,526-line move-recovery and 1,985-line document-history scenarios outside the product denominator. Split their setup, kill-point driver and evidence capture only if they remain the same independently observable scenarios. [Move recovery](../../../bench/runner/move-recovery/scenario.ts) · [Document history](../../../bench/runner/document-history/scenario.ts)

## 4. Dead code, legacy shims and redundant abstraction pruning

**Current deletion credit for dead code is zero.** An import scan identifies reachability questions. A public subpath, a dynamically selected role, a worker URL, a persisted task name or an old peer can still call something with no static caller. The following dispositions distinguish active code slated for replacement, conditional retirements and documented gaps.

| Evidence | Disposition and deletion evidence |
| --- | --- |
| M05's WS steering seam. A fresh search finds `steerActiveInference` and `closeActiveInferenceTransport` definitions in `inference/src/models/hudson.ts` and consumers in the WebSocket compatibility test. The underlying transport lives in `models/websocket.ts`. | Unwired in deployed native steering. Preserve the protocol-tested helper/transport contract and native Pi queue semantics per BP06 N10. Count neither an unused exported API nor an imagined second native steer implementation as savings. |
| Client query-core in `client/src/queries.ts` and vanilla Zustand in `client/src/prefs.ts`. | Remove each library binding once HostQueries passes disabled/disconnected/invalidation cases and DevicePrefsService passes coalesced cross-window edits, departure and migration. Keep behavior-facing subpaths until callers migrate. |
| Base UI guard relabeling in `ui/src/components/focus-guard-labels.tsx`, React-hook-form settings, React/TanStack Router and virtualization hooks, portals/providers, React-specific viewer wrappers. | Replace after the relevant Effect UI primitives own focus trapping, roving keys, restore, inert background, IME, reduced motion, nested overlays and logical scrolling. Replace legacy compiler/route generation and React-only build imports only after closure checks include workbench and lazy workers. |
| Streamdown renderer, CJK plugin bindings, React node cache, React diff bindings and icon components. | Retire React-specific surfaces after streaming/static Markdown, internal links, math, citations, exact copy, Unicode, selection and diff review pass. Keep framework-neutral engines and licensed assets. Shared public CSS/data-lifecycle symlinks already have one owner. |
| Four M11 mounts total 26 physical lines: project-steering 7, project-artifacts 7, project-peer 11, record-hook-controls 1. | Move pure forwarding into the declarative subsystem installation list. Project-peer also acquires three registrations, including an asynchronous grant renewal. Retain acquisition order, partial startup release and replacement of uplinks. Gross file deletion of 26 would overstate net savings. |
| M20's `app/src/conversation/pane.tsx` re-exports thread, checkout, plan, inbox, outbox and step surfaces. A lazy viewer import through a single all-viewers dispatcher has a similar loading cost. M13's host store index is also an active writer facade. | Import from the narrow owner at runtime; preserve type-only and documented public APIs. Make viewer code lazy by family. Split worker dispatch from read/view adapters without moving transactions into consumers. Track reachable runtime imports by role before/after. |
| Runner, host, broker and shell entry graphs affect cold startup. The CLI already uses role-specific dynamic imports. | Keep argv dispatch before heavy imports. Importing all Layers to merge a root graph can eagerly load every harness, QuickJS or provider SDK. Test daemon, view runner, work runner, broker and sqlite-reader independently from the compiled bundle. R3 measured **181.0 MB idle and 388.3 ms CPU** for the runner vs 160 MB and 330 ms; those numbers alone attribute no fraction to barrels. Measure the specific import-edge removal before claiming an RSS saving. [R3 measurement](../02-research/03-desktop-runtime-and-bun-aot.md) |
| Desktop utility restore without a matching renderer branch, optional JS mobile streaming file writers with no Swift registrations, packaging omissions. | These are BP06 N10 gaps. Wire and qualify restore, preserve the supported whole-file save path, and verify packaged assets from a clean installation. They are not removable features. |

**A measurable pilot.** Dialog, alert-dialog, dropdown-menu, context-menu and the Base UI focus helper total 980 current lines (160 + 207 + 284 + 251 + 78). The local 40–55% hypothesis requires **441–588 replacement lines** for equivalent behavior. Charge shared primitives, focus logic and adapters once, including any code moved from those files to app. First compare actual menu/dialog semantics and focus restoration across keyboard, touch, assistive technology and nested overlays. This is an experiment with a falsifiable budget, not an additional line in the ledger.

### Design 15 / Plan 059 deletion order

1. Inventory discoverable and dynamically installed native/external tools, internal reducer calls, pinned prompts, CLI/UI inputs, workers, backed-up records, queued/remote/uncertain effects and online/offline producer generations. Keep the golden checkpoint and retention floor for 063. The plan names historical candidates; their names alone are insufficient evidence that today's tree implements them.
2. Persist the per-home cutover watermark and generation before new admission. Use the store's migration owner for constrained tables, FTS, indexes and journaled file/mirror moves. Preserve original IDs, private status before relabeling, aliases/tags, frozen prompts, old timestamps, undo/forget, owner edits and aggregate counts. Mark historical citations with missing evidence unknown.
3. Route native and MCP through canonical `memory_read` and `memory_write` with the same caller, digest and evidence. Retain the privileged internal operation reducer used by owner UI and extraction. Migrate historical six external search/get/save/edit/delete/list wrappers and standalone cite registrations where present. Keep retrieval receipts per read/item separate from explicit eligible current-run citations. Retain extraction, consolidation, review deadline, content-home and account-notice behaviors until their replacement executes through their real callers.
4. The current project operation engine and thread client still call `previousToolKey`. Reconcile both key forms and caller/digest. Atomically copy the exact matching outcome under the canonical key, hold an irreconcilable cause, refuse conflicts. An offline producer remains outstanding. Restore runs admission migration first. Delete the secondary lookup **only after durable closure receipts cover every inventoried producer and effect**.
5. Remove duplicate writers, re-exports, discovery aliases and obsolete fixtures only after interrupted upgrade, two reopens, old-backup restore, fork, move and offline reconnect reproduce original outcomes. Retire old category paths, legacy empty IDs, checkpoint memo keys, inherited settings and spawn/admission shapes only with record-by-record disposition. Historical status card decoding (“oldCard” in the plan) belongs to 064 with a golden old report on both surfaces. Keep forwarded-rewind RPC/view negotiation through the supported peer window. Preserve independent golden input bytes as evidence. [BP04 cutover contract](../03-effect-architecture/04-project-chief-memory-events-and-channels.md)

## 5. What must survive simplification

| Invariant | Observable comparison required |
| --- | --- |
| **Three writer fences and two SQLite execution topologies.** The kernel flock, SQLite writerEpoch and Arbiter placementEpoch cover different loss modes. HostStoreWorkerLive serializes host/project/account writes with per-file waiting priority (cannot preempt an already executing synchronous SQL op), while `policy.sqlite` uses `policy.sqlite.writer.lock` and attached transactions (BP06 `N6`). ThreadStoreLive commits synchronously on the runner, keeping required `TRUNCATE` checkpoints at export/close. Linux sqlite-reader stays a separate OS process; closing a second descriptor in the runner can drop the process's fcntl locks. | Kill at all nine Pi cuts, race old and new owners, read/snapshot during writes, detach on daemon swap, then reopen. Check a single writer, original entries/receipts and watchdog progress. Move M6 CAS is the handover; M9 is a post-cleanup observation. |
| **Five-layer prompt identity plus gated overlay.** Retain ordered emitted sections, interpolation, omission, trims, newlines, hashes, roles/skills, current model pin and edition. 138 producers and 33 raw SHA-256 digests are tracked. Role/mount changes and restarts preserve existing pins. | Compare exact finalized provider request bytes, declarations and strict cassette inputs, including steers/follow-ups and UI-produced Spaces/memory prompts. Include the 17 role profiles and utility/guard framing. A digest of the raw asset alone misses rendering drift. |
| **Tools, steers, context and compaction.** Keep the ordered 93 fixed names, dynamic visibility, BM25 ranking, hook order, tool repair and effect classification, helper limits and output boundaries. Preserve the balanced Pi cut, checkpoint format, pinned tail, recovery memo and the distinct native working window, calibrated cap and per-role thresholds (BP06 N4). | Compare native replay, side effects, held/uncertain states, byte-identical compaction input, usage and placement after crash. Native steering uses Pi's queue. External interrupt signals the vendor, drains its terminal event, flushes thinking then text, and bootstrap commits exactly one run_end (N3). Preserve Codex, Claude and Antigravity protocol differences, interactive-only admission, handoff and orphan proof. |
| **Wire and persisted records.** R24 stored/openEnum nodes preserve unknowns through nesting, modification and forwarding. Closed args reject extra own keys and expose strict types. Preserve omission/defaults, prototype-safe merge, opaque bodies, additivity, exact signatures, 148 ordered project refusals, 60 BP/1 entries (hello plus 59) and published exit codes. | Replay old and new peers and golden DB fixtures, mutate known fields and compare all retained bytes/fields. Malformed args keep their refusal and remedy. Framing retains ordering, borrow duration, credits, gap/reset and two-flight-slot ACK rules. The negotiated binary browser extension requires both peers and retains both fallback paths. |
| **Native, platform and capability boundaries.** Keep 28 browser tools, MV3 v3, its 20 commands and 16 events, sidecar/extension/driver differences and model-blind fill. Preserve subscription sign-in/custody, OS adapters, 101 Electron channel literals, 34 iOS calls (20 shell + 14 device), three native events and two extensions. | Differential corpus at both ends, full IPC sender/receiver registration, installed-binary startup, per-tab handback/revocation, Swift/plugin calls and real-device APNs/extensions/VoiceOver. Phone web replay covers a different surface. |
| **Durable writes vs ephemeral notifications.** Keep one record writer, original request and cause, persisted retry identity, fence/receipt before publication. Carrier sends and payments that may have succeeded require recovery evidence. Web Locks or SQLite lease elects one account dispatcher across windows. | Close modal/window, kill between admission/send/receipt, race two responders, evict a DO, and reopen offline. Outcomes are settled once or visibly uncertain; no blind repeat. Keep six-connected-attempt handling, draft revisions, cache/user identity separation and old backups. |
| **Windowed transcript fidelity.** `TwoSidedDepIndex` retains left-boundary context (active opener, last reset, open tools/payment origin/last plan step, compaction, prior day and sticky first-unread) AND right-side reverse dependencies (later tool results and `hudson.run_end` affecting earlier calls). True gaps clear known calls. Preserve logical selection, grapheme offsets, stable row keys, ARIA and copy across cache eviction. | Compare each window with the same slice of full-history rows on resets, orphan tools, later tool results/`run_end`, moves, rewind, old fetch replies, prepends, giant Markdown and idle tail. Fence source host, placement, conversation and history generation. |
| **Three iframe policies and lossless viewers.** Artifact owns opaque sandboxed srcdoc and stale-load handoff; HtmlRenderFrame requires dedicated origin plus event.source AND event.origin; McpApp owns its surviving revocable session, tool/model callbacks, inline/panel slot and permission/download policy. Terminal has ordered PTY bytes independent of the mounted view. | Exercise stale/revoked loads, inline-to-panel moves, denied capability, downloads, page/background transitions and terminal reattach. A focused diff/terminal/PDF/viewer releases only resources whose lease has ended. |
| **Two history policies.** Desktop Settings holds the background mounted, traverses a visit depth on close and restores trigger focus. Compact panels push once on first open, replace on tab change, and back only with a matching marker/depth. | Direct deep links, cold start, Back/Forward, modal over panel, query/hash preservation, disappeared triggers, reduced motion and screen reader. Preserve 99 bindings/98 labels and shell-specific native/quick composer routes. |
| **Six destructive operation paths.** Cache clear preserves unsent drafts/outbox. Host thread deletion, member revocation with last-admin check, signed account erasure with 2 s/accessible confirmation, reachable vs unreachable host removal, and direct binding removal each have independent authorization and persistence. | Exercise all six, compare deletion scope, surviving data, signed audit and pending-offline vs confirmed state. No generic “clear everything” call. |
| **Parity inventory is larger than these examples.** Preserve 42 CLI root verbs, three switches, 13 maintenance operations and pipes. All 29 journeys, 54 AD dispositions, R1–R31, Design 15 plans 059–066 and 14 granular open baseline gaps and pending qualifications (`G-01`–`G-14`, BP06 §5.3) carry forward. | Use BP06 §5.2's individual UJ-01–29 mapping, BP01 refusal/process contracts, BP02's 93-row matrix, BP04's literal register and BP05's shell tables. All 14 granular items (`G-01`–`G-14`, including `UJ-23.4` detached Code Mode, `G-02` unused `steerActiveInference` export, `G-03` at-rest browser profile encryption, `G-04`–`G-09` desktop/mobile packaging & hardware gaps, `G-10`–`G-12` UJ-09/21/22 proofs, and `G-13`–`G-14` runner/subscriber budget breaches) retain their published status until qualified. |

## 6. Automated simplification and reuse verification gates

These are proposed redesign gates. Current main keeps its existing dependency checker until the migration adopts the new DAG. Introduce the gates in the ring that first has an actual consumer. Each blocking check must catch a planted violation through its real entry point.

| When | Check and evidence | Failure handling |
| --- | --- | --- |
| Baseline / each ring | Fingerprint sources, prompt assets, released schemas, registry order, entry graph and fixture revision. Repeat this census for old and new roots, including new ui-logic/ui-tui/ui-swift-bridge packages. Map moved paths to their original slice, sum replacement owners once, show additions/deletions, generated/support changes, gross and net. | Withhold numerical credit on unmatched inputs, changed classification or moved/hidden code. Keep split-only work at zero unless independent duplicate bodies actually disappear. |
| Each changed source | Warn on a newly authored file over 800 non-test physical lines; prioritize files above 1,500 or crossing writer/IO/view boundaries. Review responsibilities, dependency fan-in and named state owner. Baseline old files; classify generated, licensed, schema tables and fixture data explicitly. | Warning triggers review. Never split an atomic commit or pad an import tree merely to cross a line threshold. A compiler-generated file is handled at its generator. |
| Ring 0 onward | Extend the dependency/shared-block checks with BP01's R1–R31 owner table. Resolve actual imports, package exports, aliases and generated bindings. For a distributed block declare a unique implementation **per contract facet**, including R8 protocol/SSH, R15 replay/policy/outbox, R16 server/client, R18 scroller/upload, R20 release/adapters, R28 framing/transport, R30 policy/home/fence and R31 target preparation. | Reject an imported second owner, duplicate service identifier, forbidden dependency or new Layer instance for the same writer. A service tag alone cannot prove runtime uniqueness. Race two callers in replay and inspect their persisted receipts. |
| Rings 0–4 | AST rules flag local retry/backoff loops, unmanaged timer/listener pairs, duplicate worker URL/resolve, SQLite opener/BEGIN, request-key/receipt helpers, private framing or another outbox claim implementation outside the registered owner. Normalize cloned AST bodies to find copy/rename variants. Permit an explicitly catalogued OS or wire adapter and the in-process hot path. | Fail unambiguous ownership violations. Review similarity matches against semantics before consolidation. Prove checks with a duplicate retry, second opener, alternate framing helper and valid registered adapter. |
| Rings 2–4/6A | Forbid runtime star/barrel imports on cold paths when their transitive closure reaches sibling roles or heavy providers/viewers. Resolve emitted JS, dynamic imports, worker URLs and compiled Bun asset paths. Keep import type edges separate. Compare evaluated modules at daemon boot, authenticated runner hello, view open and first tool; verify delayed code is packaged and loadable. | Fail cold-role crossover or an absent runtime asset. Measure actual hello CPU/RSS, daemon RSS at 0/1/4 runners and memory per subscriber at matched build, host and fixture. R3 is the desktop-runtime study here; shared block R3 is crypto custody. |
| Rings 5–6 | Check all production bundles, workers and lazy chunks for React, react-dom, Base UI React, shadcn React, TanStack, React Hook Form, Zustand, Streamdown, Lucide React and React-only viewer entries. Check client has no DOM/React/Effect UI; ui-logic may depend on host-neutral Effect UI only. UI/elements never import client. Exercise route/kit commands, screen flyout, rich viewer and workbench on the production renderer; independently compare native extension/status assets. | Reject a single forbidden runtime edge, second replica/outbox or private HTML renderer. Verify source and emitted closure, including type-erased and bundler-aliased imports separately. |
| Every cutover | Freeze inventories and compare identity, order, shape, failed operation and recovery at the owner-facing surface. Use strict replay/fake CLI, protocol corpus, Pi crash matrix, old database restore and real UI input. Stage zero-live-effect scenario parity before deleting previous implementation. Keep independent witnesses for native and provider protocols. | Green typecheck, equal counts and lower LOC do not establish behavioral equivalence. A mismatch in one tool, prompt byte, unknown field, receipt, cursor or shell blocks the corresponding deletion. Carry open baseline gaps separately. |
| Representative ports / ring exit | Start with the 980-line UI cohort, one SSH/child lifetime and one home receipt/outbox path. For each count old, retained, replacement and net source, with any shared implementation, specialized adapters and code outside the original folder included. Record benchmark distributions for matched workloads and actual process RSS/CPU/latency. | Refit the U/L/C ranges from the port receipts before extrapolating. Publish an observed increase when a schema, bridge or accessibility implementation grows. Maintain the stronger behavior even when the portfolio target moves. |

[Integrated parity and qualification matrix](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md) · [Atlas inventory and shard links](../01-current-map/00-INDEX.md) · [Journey, architecture and prompt locators](../01-current-map/26-user-journeys-and-parity-baseline.md) · [Memory/speed profiling](02-memory-speed-and-profiling-architecture.md) · [Ring implementation sequence](03-onion-implementation-and-benchmark-roadmap.md)

### Reproduce the census and estimates

Run this Python 3 block from the Hudson root with Git and ast-grep on PATH. Git supplies paths, including non-ignored untracked files. The bytes come from the working tree. The test-only Rust declarations are removed using parsed module ranges and the remaining cfg(test) declaration forms in this revision. Reinspect that rule on a different source shape. The support classification uses file paths and is not a bundle reachability analysis. “Fixed” books the listed generated/vendor source separately; the remaining product estimate also protects native, schema, role and prompt paths. Compare the composite hash before using the printed figures as the same snapshot.

```python
from pathlib import Path
from collections import Counter, defaultdict
import re, subprocess, hashlib, json

paths = (
    subprocess.check_output(
        [
            "git",
            "ls-files",
            "-co",
            "--exclude-standard",
            "-z",
            "--",
            "packages",
            "apps",
            "native",
        ]
    )
    .decode()
    .split("\0")
)
suffix = set(
    "ts tsx js jsx mjs cjs swift rs c css html astro sql sh py lark entitlements plist".split()
)
drop = set(
    "node_modules .reference dist target coverage .astro .wrangler .build test tests __tests__ e2e".split()
)
rust_modules = defaultdict(dict)
matches = json.loads(
    subprocess.check_output(
        [
            "ast-grep",
            "run",
            "-l",
            "rust",
            "-p",
            "mod $A { $$$B }",
            "--json=compact",
            "native/browse/crates",
        ]
    )
)
for match in matches:
    r = match["range"]
    rust_modules[match["file"]][r["start"]["line"]] = r["end"]["line"]
counts = defaultdict(Counter)
rows = []
sha = hashlib.sha256()
for p in sorted(set(filter(None, paths))):
    f = Path(p)
    parts = f.parts
    if f.name in ("test-schedule.ts", "testing.rs", "tests.rs") or f.name.endswith(
        "_tests.rs"
    ):
        continue
    if (
        set(parts) & drop
        or re.search(r"\.(test|spec)\.", f.name)
        or not f.is_file()
        or f.is_symlink()
    ):
        continue
    prompt = (
        (
            p.startswith("packages/agent/prompt/")
            or p.startswith("packages/agent/skills/")
        )
        and f.suffix == ".md"
        and f.name != "CHANGELOG.md"
    )
    if (
        f.suffix[1:] not in suffix
        and f.name not in ("Dockerfile", "hudson-journal-shell")
        and not prompt
    ):
        continue
    data = f.read_bytes()
    n = data.count(b"\n") + int(bool(data) and not data.endswith(b"\n"))
    if f.suffix == ".rs":
        lines = data.decode().splitlines()
        for i, line in enumerate(lines):
            if line.strip() != "#[cfg(test)]":
                continue
            start = i + 1
            while lines[start].lstrip().startswith("#["):
                start += 1
            end = rust_modules[p].get(start, start)
            if end == start and lines[start].rstrip().endswith("{"):
                indent = line[: len(line) - len(line.lstrip())]
                end = next(
                    j for j in range(start + 1, len(lines)) if lines[j] == indent + "}"
                )
            n -= end - i + 1
    a = "/".join(parts[:2])
    g = "product"
    if (
        "browse-conformance" in parts
        or a in ("packages/testkit", "packages/fixtures", "apps/workbench")
        or set(parts[2:])
        & {"bench", "checks", "scripts", "fixtures", "__fixtures__", "examples"}
        or f.name in ("test-schedule.ts", "build.ts", "check-links.py")
        or ".config." in f.name
    ):
        g = "support"
    if (
        f.name == "worker-configuration.d.ts"
        or f.name == "route-tree.gen.ts"
        or f.name == "injected-script.js"
        or "vendor" in parts
        or ".min." in f.name
    ):
        g = "fixed"
    pool = "keep"
    if g == "product" and not (
        parts[0] == "native"
        or f.suffix
        in (
            ".swift",
            ".css",
            ".html",
            ".sql",
            ".md",
            ".plist",
            ".entitlements",
            ".lark",
        )
        or a == "packages/protocol"
        or set(parts) & {"roles", "prompt", "prompts", "compaction"}
    ):
        if re.search(
            rb'from ["\'](?:react(?:/[^"\']*)?|react-dom[^"\']*|@tanstack/[^"\']+|@base-ui/[^"\']+|zustand[^"\']*|streamdown|react-hook-form)["\']',
            data,
        ):
            pool = "ui"
        elif (
            len(
                re.findall(
                    rb"\b(?:new Promise|AbortController|addEventListener|removeEventListener|setTimeout|clearTimeout|AsyncDisposableStack|DisposableStack|Symbol\.asyncDispose|Symbol\.dispose)\b",
                    data,
                )
            )
            >= 3
        ):
            pool = "scope"
        elif re.search(
            rb"\b(?:requestId|placementEpoch|writerEpoch|generation|cursor)\b", data
        ) and re.search(
            rb"\b(?:transaction|outbox|ledger|subscribe|dispatch|register|prepare|receipt)\b",
            data,
            re.I,
        ):
            pool = "shared"
    if g == "product":
        g = pool
    counts[a][g] += n
    rows.append((n, p, g))
    sha.update(p.encode() + b"\0" + hashlib.sha256(data).digest())

units = sorted(
    counts, key=lambda x: (["packages", "apps", "native"].index(x.split("/")[0]), x)
)
base = Counter()
add = {
    "packages/protocol": (384, 1537),
    "apps/mobile": (731, 2193),
    "apps/cli": (1267, 3801),
}


def target(a):
    c = counts[a]
    n = sum(c.values())
    small = (25 * c["ui"] + 10 * c["scope"] + 5 * c["shared"]) // 100
    large = (50 * c["ui"] + 30 * c["scope"] + 20 * c["shared"]) // 100
    lo, hi = add.get(a, (0, 0))
    return (n - large + lo, n - small + hi)


for a in units:
    c = counts[a]
    lo, hi = target(a)
    n = sum(c.values())
    print(
        a,
        n,
        n - c["fixed"] - c["support"],
        c["ui"],
        c["scope"],
        c["shared"],
        c["support"],
        c["fixed"],
        lo,
        hi,
    )
    base.update(c)
print(
    "TOTAL",
    base,
    sum(base.values()),
    len(rows),
    sha.hexdigest(),
    tuple(map(sum, zip(*(target(a) for a in units)))),
)
```
