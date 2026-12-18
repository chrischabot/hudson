# Agent, runner, inference and external harness architecture

A loaded thread has one fenced OS process. Inside it, pinned Pi Durable owns the transcript, tasks, submissions and recovery. Effect owns the lifetimes of the sockets, workers, streams and services that implement Pi's ports. A provider request, a submitted steer and an interrupted tool must each leave the same evidence that Hudson leaves today.

This is a design against the M05–M09 and M26 atlas at Hudson `ee847b2dd45fa25a217b95d572878b5c93648827`. Equality means the same model-visible bytes for Hudson-owned input, the same vendor protocol messages for a CLI, and the same observable state after each durable boundary, including negative outcomes. The matrix below defines how to establish that equality on two builds. This document records source inspection and verification obligations. No replacement runner has been built or qualified here.

## Ownership and composition

| Owner / lifetime | Acquisition and data flow | Authority at recovery |
| --- | --- | --- |
| Host process | A daemon-only inference layer builds credential custody, catalogue, admission, governor and usage ingestion once. Runner-facing ports expose thread-bound grants, plan leases, model contexts and report cursors. External tool effects reach existing BP/1 and host services. | Host database, enrolled identity, protected session and authority/placement generations. A socket or fiber identifier grants no ownership. |
| Loaded thread | Minimal boot validates the record, claims the existing store through the audited opener, authenticates RP/1 hello and mounts view, work or maintenance. One mutation consumer serializes calls in daemon delivery order and holds an idle ticket through the reply. | Same thread directory, SQLite/Pi schema, extension requirements and migrations. Persisted unknown fields survive reading, mutation and forwarding. |
| Pi conversation / task | Install the native extension registry in its original order or select the external task from the persisted harness configuration. The Pi root signal controls task phases. Effect adapters enter once per operation at the Pi runtime boundary and bind cancellation to that phase. | Pi commits decide admission, yielding, settlement, retries and handover. Fiber state, queues and signals are reconstructible acceleration only. |
| Provider attempt / tool execution | Acquire a lease or use the enclosing valid lease, bind observation and journal identity, stream under a child scope, settle inside the existing owning transaction. Release the actual resources acquired, including on partial startup. | Pi intent, immutable response memo, provider usage receipt, command journal or keyed outbox as appropriate to the operation. |
| Device / UI | Effect UI panels attach to the one client replica via SSP/1. Subscribe to the selected window and separately to the streaming tail. Stable settled rows carry entry IDs and versions. The TUI, HTML/Electron and native projection consume the same changes. | Closing, backgrounding or switching a screen releases subscriptions and viewer resources. Durable work continues until the owner or its own lifecycle stops it. |

**Pinned API surface.** Use `effect@4.1.7` and the UI/core-kit revision `9a74c8278e18ceea2ef0aa153d1b78fb69a8694a`. The package declarations give `Context.Service`, `Layer.effect(Tag, acquire)` (excludes `Scope.Scope` from layer inputs), `Effect.acquireRelease`, `Effect.forkScoped`, `FiberSet.make`, `Schema.TaggedError`, `Schema.TaggedStruct` and `Schema.TaggedUnion`. The public exports at this version have no `Layer.scoped`, `ServiceMap.Service`, `Schema.TaggedEnum` or `effect/Supervisor` module. Use scoped child fibers or a scoped `FiberSet` for supervision. The fixed-capacity ring is Hudson's `RingQueue<T>(capacity, capacity)`. Import the Bun platform services only in a Bun role. The crypto, FFI lock, protected stores, process groups and SQLite open sequence still require their platform adapters. Recheck exports, consumer typecheck and reference compatibility on any pin advance. [Published package](https://registry.npmjs.org/effect/4.1.7) · [Pinned UI services](../00-references/effect-ui/src/Renderer.ts) · [Ring implementation](../../../packages/shared/src/ring.ts)

Model internal failures with tagged schemas and translate them at the existing SSP, RP, BP, tool and provider boundaries. Preserve original numeric/string codes, CTA, diagnostics, presence/absence of fields, fatal versus recoverable state and cancellation reason. Ingress uses the existing wire decoder where replacing it with a schema would discard unknown fields or change defaults. Keep the original serialized body for forwarding. Treat presentation and telemetry as post-commit consumers. Use `Ref` for process-local sequence/cursor state, `SynchronizedRef` for a serialized asynchronous claim, `SubscriptionRef` for latest derived views, `Deferred` for one reply and `Latch` for opening an admission boundary. Use `PubSub` for replaceable notifications with durable cursor recovery. A database transaction stays synchronous from fence check to COMMIT. Never suspend the fiber inside that interval. Interruption may cancel the wait for a reply after commit. Retrying the request then reads the same receipt.

**Ratified decisions.** E01 governs package pins and additive codecs. E02 and E08 govern the React-free view, scoped rich renderers and first thin Electron shell. E03–E05 govern a single replica/outbox, shared screen transitions and bounded transcript presentation. E06 and E07 govern compiled role loading, daemon independence, one fenced writer process and the separate reader. E09 keeps four-byte local framing, cursors, IDs and recoverable slow-peer gaps. E10 assigns screen and task lifetimes independently. M26 §2 is normative for AD-01 through AD-54: AD-24/25 change the renderer, AD-52 changes the Effect import ruling in the *redesign*. The existing checkout retains its present dependency rules. The multi-harness charter, retained access levels, local-only operation and cross-package project/account/channel/commerce obligations still apply. [Ratification table](../02-research/04-phase1-cross-review-and-decisions.md#L148-L159) · Decision-by-decision disposition and charter

## Subscription inference

**Service graph.** Construct the daemon's credential, catalogue, admission, governor and usage services from the host store, enrolled identity and clock. The runner graph receives RPC clients for those ports plus its thread store. Native model dispatch requires the runner grant port, governor port, immutable pin view, transport and request journal. The utility client also needs its purpose/consent scope; the decision service depends on utility and optional qualified typed transport. The agent graph consumes a scoped tool registry, workspace, current context, model and Pi extension ports. The external graph selects a driver from the stored kind and supplies its process, credential/bridge, projection and interaction ports. Assemble alternatives at boot with `Layer.provide` and independent services with `Layer.mergeAll`. Memoize shared host instances within the host layer scope. Never provide that layer afresh per thread, peer or HTTP request; doing so would permit two refreshers and lose shared capacity accounting. In test composition, provide recorded transport/process boundaries below the same governor, pin, registry and writer.

**Credential boundary.** Build separate role entry points for authority, lessee, runner, transfer client and replay. Native Pi, utility, checkpoint, sampling and admission all use the subscription route. The exact issuer is `https://auth.openai.com`; resource `https://api.openai.com/v1`; scope `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`. Only the protected owner handles refresh material. Pi's temporary OAuth field retains its upstream name and exists only for the call. The startup guard treats even an empty ambient `OPENAI_API_KEY` as a configuration error (78). No metered fallback. Official Codex credential-command sharing is the distinct AD-07 amendment.

| Transition | Effect boundary and preserved outcome |
| --- | --- |
| Sign in | Serialize per attempt slot, persist request digest, install loopback listener with `acquireRelease`, maintain pending → exchanging → completed/failed or cancelled/expired/interrupted. Use discovery, S256 PKCE, independent nonce/state/verifier, exact callback Host and path, constant-time state check, JWT issuer/audience/subject/nonce and skew checks. Only the first invalid grant gets fresh authorization once. Preserve first registration, returning identity, reconsent, mobile client listener, web refusal and public attempt projection. Forward remote callbacks on the same port or via the existing relay. Enrolled sealed transfer is specific to issuer-unreachable fallback and requires signed storage acknowledgement. |
| Store and serve | Per reference, serialize replacement in `Bun.secrets`/Keychain, private staged files with fsync or process memory according to the existing selection. Preserve process lock, mode, link count, owner, identity, size and crash quarantine rules. Expose `Redacted` at the internal token boundary and separately register/unregister exact values in existing redactors. Verify caller, profile, thread, placement, role, admission and limit both before asynchronous grant work and before return. Return access only, token ID, expiry, generation and short-grant status. Desired validity 10 minutes, usable minimum 60 seconds. |
| Rotate and transfer custody | One refresh flight per session inside its sole owning durable host or self-kept remote sandbox. Crash cuts are request, receipt, durable pending successor and promotion. Validate identity and compare generation before promote. Keep recoverable pending state, refresh floors, refused digests and terminal outcomes. Freeze drains operations and captures generations and ≥20 minutes' readiness. Successor's first rotation commits turnover under the external epoch. Retire or unfreeze only after proving successor state. Signed sign-out fences before stream drain, revoke, erase, tombstone delivery and recovery. |
| Host-kept sandbox / container | Custodian checks enrolled recipient, placement/membership and generation, seals access-only HPKE grant with bound associated data under `hudson/cred-lease/v1`, rechecks authority after crypto and commits lease plus usage window. Lessee installs strictly newer generation, checks local admission, measures ≤3,600 seconds on monotonic clock. Renew at expiry minus 12 minutes ±1 minute, watchdog 30 seconds, one immediate rejected-token challenge. Fence scoped or account revocation durably before delivery. Borrowed and self-kept custody follow separate paths. No credential in the control plane. |
| Allocate plan capacity | One governor per host, indexed priority queues per profile and a scheduler fiber. Use bounded `Queue` for incoming work/wakeups and `Semaphore` for capacity at the grant boundary; an ordinary FIFO semaphore cannot decide winners. Rank interactive, principal, background/compaction/utility, age one rank at ten minutes, rotate eligible rank-2 projects then use arrival order. Preserve origin/consent, allocation across peers, pacing, budget exclusivity, nested utility/compaction and request-boundary preemption. A blocked producer backpressures or remains in the existing demand store. No new denial on queue saturation. Release on request completion or deferred release, idle expiry two minutes outside active requests. |
| Limits, probes, budgets | Inject `Clock.Clock` and derive `Schedule` from the existing per-reason delay table, persisted reset/deadline and jitter. Pacing checks 95%, 85% and 70% with velocity >1.2 and the existing interactive/utility exceptions. Apply caps in thread/staff/project/chief/account order. Keep total, UTC windows, run/no-progress caps, peer allocations and acknowledged plus pending project totals. Limit phases ok/limited/unavailable, three matching nonaborted answers and generation checks, 1/2/4/8/15-minute backoff, reset+5s and manual cooldown all survive restart. An in-memory schedule only arms the next due action. |

**Model and wire.** Fetch authenticated `GET /models`. Preserve shipped fallback, ten-minute picker refresh, six-hour loaded refresh, consecutive missing-model threshold (two successful fetches), ordered preferences, family/effort fallback and project/profile selection. Pin model, profile, effort, tier, release, cache lineage and prefix epoch. Probe admission/optional fields with their literal payloads. Distinguish owner evidence, positive probe, learned restriction with 14-day expiry and replay-only observations across all 16 qualification questions. Keep `yes/no/hold/try` semantics, WS capability and owner-directed profile switches. A pinned epoch continues to use its accepted prefix field decisions. Readiness probes in scenario runs use recorded responses.

Pi converts the transcript and tools. Hudson finalizes a fresh allowlisted request, strips unauthorized headers and async tool fields, forces streaming and `store:false`, applies qualified cache markers, reasoning include, supported effort/verbosity, hosted search and tool choice. Preserve exact payload and zstd decisions, strict field rejection/learning, HTTP rejection of caller-supplied previous response ID, and qualified socket continuation only on the same socket, stream, epoch and byte-identical prior prefix. The exported WS steer helper has separate capability and identity requirements. Normal native queue steering uses Pi placement.

Use `Stream.fromReadableStream({ evaluate, onError })` around the provider body and a pull-driven `Channel.fromTransform` for framing. Carry CR and partial UTF-8 across reads, support LF/CR/CRLF, multiline data, blank events, several frames per chunk, pending-read abort, missing/malformed terminal and existing idle/total limits. Slice complete fields within the current input. Copy a split event or data that must outlive the input buffer once. Retain the existing network/body bounds and cancel/close the reader on scope release. Tee the logical event to Pi's decoder and to the terminal/usage observer with a single traversal; a `Sink` consumes in arrival order. Use the existing 60-second header and five-minute event-idle timers, qualified level-3 zstd above 262,144 bytes, 943,718-byte uncompressed refusal and the existing large-503 proxy classifier. Pi performs each attempt with zero internal retries. A first terminal wins at the observer, and successful completion also requires Pi to accept the response. Suppress attempt-local termination while classifying and preserve partial discard. Maintain HTTP, proxy, provider, reasoning rejection, lost-stream and abort distinctions. `InferenceSuspend`, `InferenceRetryDeferred` and `InferenceFailure` retain their original payloads and retry owners. Never retry an entire tool or provider stream via an outer generic schedule.

**R28 and accounting.** `decide()` accepts 1–400 questions, validates purpose and inputs, uses chunks of 64 by default, resolves the profile and cache key, preserves order and normalizes by question name. Use the actual `buildDecisionBatchMessages` and `buildDecisionBatchSchema`. The first system message uses the literal `DECISION_SYSTEM_FRAMING`, then two newlines and optional system instructions. Evidence and JSON questions are separate user messages. Utility maps system to developer, preserves multipart user and assistant data, issues the lowest eligible effort, no tools, strict schema, validates stop/JSON/shape and reports invalid output. The future `/v1/decisions` port is selectable only when typed capability is yes **and** an implementation is supplied; it returns one typed batch. Preserve independent title, memory, policy, event, probe and MCP sampling prompts, their scope/demand and stop handling. [Shared framing](../../../packages/shared/src/decisions.ts#L131) · [Route selection](../../../packages/inference/src/decisions/index.ts)

Begin a usage row before each measured send. Finish once, link retries to the original receipt, recover an unfinished attempt as the original stream-lost outcome, acknowledge highest contiguous sequence and retain per-host/job forwarding identity. Preserve model/epoch/route, input including cached counts, output/reasoning, unknown measurements, coverage, estimated credits/rate version, cache observations and raw-to-rollup boundary. Replay credits are zero. Tool/compaction/wake companion rows remain separate from native usage. No telemetry flush sits on the commit path. The strict replay Layer supplies the existing cassette reader, fake clock/authority and packet traces; it verifies mode, header, digest, restored manifest and expected request before yielding recorded events. Its graph has no live provider fallback. Native protocol fixtures can use the distinct test SIWC double. The compiled suite runs through AD-39 egress enforcement.

## Native agent

**Prompt identity (AD-30).** Compose five logical layers, plus the gated overlay. The emitted keys are, in order, `hudson.overlay`, `hudson.base`, `hudson.kind`, `hudson.role`, `hudson.capabilities`, `hudson.skills`, `hudson.memory`, `hudson.context`, `codemode`. Omit falsy sections. Base uses the imported bytes, overlays trim the end. Pin release, model identity, epoch, effort, ordered mounts, exact text and SHA-256 per section. Hash the ordered concatenation of section hashes. Preserve immutable stored pins through reopen, fork and role/config changes; recomposition changes only the sections the current rule changes. The hashes below identify raw files, **before** interpolation, trimming or conditional removal.

| Raw prompt-directory asset | SHA-256 | Role in replay |
| --- | --- | --- |
| [CHANGELOG.md](../../../packages/agent/prompt/CHANGELOG.md) | `5b94f0dffac345c611bd6b08aaaf0376cce75ec1cf5b8c261ba64387770778e8` | Release history; exclude from model input. |
| Deep-reasoning overlay prompt | `56317c017ffc109f2c5b01520c9df441cb44d3870f2ce63ddfa4eee7d7437c90` | Default for the primary reasoning model family unless explicitly disabled; retain forced selection. |
| [base.md](../../../packages/agent/prompt/base.md) | `5d33bfdc8606236c8e89f1a8cf182934474357dbdd56928d934be81a2930b8f8` | Raw standing identity, authority, completion and communication. |
| [helper.md](../../../packages/agent/prompt/helper.md) | `6352b1729522e3bb4d3bb96bca1c5a07b61db64c466d81dbe0ec3085fb4655ab` | Helper assignment, limits, result wording and optional exec batching. |
| [reviewer.md](../../../packages/agent/prompt/reviewer.md) | `700f3826f06aa96f33ea67b48aa974f11ad6f72bbe3aefeeb95093c2eb0f1722` | Reviewer suffix after the helper text. |
| [skills.md](../../../packages/agent/prompt/skills.md) | `802a5ddc11e9db84051d5ab2d8008a9ff6b7bb0b59c2905d161ad924bd4a08c6` | Instruction preamble when the visible skill catalogue is nonempty. |
| [thread.md](../../../packages/agent/prompt/thread.md) | `019fac1425fc4092881e3e4a7728746b94b4d23ca45414853beb8d20c8537b98` | Owner substitution, mounted-tool conditionals and literal patch grammar. |
| [utility.md](../../../packages/agent/prompt/utility.md) | `313bddaca5cb4bf9f38ce2f416c7da3a939cd60249d289d7c6e8bca4ab8f7eb7` | Opt-in for the utility family. |
| [vision.md](../../../packages/agent/prompt/vision.md) | `43a4e62b700355a6430fcc48db4a970910a713d0ba0c03519de9a10d3d35c70e` | Opt-in for the vision family. |

Use the existing template grammar, reserved-tag escapes, identifiers, word caps (150 overlay, 1,400 base, 900 kind, 450 manager wake, 800 role/reporting plus 800 handbook), role selection, helper/reviewer mount gate and two-newline joins. There are two catalogue budgets. For capabilities, sanitize and byte-sort namespaces/tools, reduce the largest list first to fit 4,096 bytes, then clip MCP summaries as specified. For skills use min(10,000 tokens, 2% of window); fit by usage cohorts or use core plus top five. Persist unclipped identities even when model-visible listings are shortened. Mount-dependent compiled templates and model-specific overlays are compared at provider dispatch. Project supplies staff/manager, Chief and errand kinds, manager/Chief wake protocols, hire pins and owner settings. The prompt also depends on policy, shared decisions, event wakes, runtime notices, channels, broker sampling, CLI handoff and the authored skill resource bytes. The M26 locator matrix includes these producers.

**Prefix and privacy (AD-09).** Build the leading developer snapshots in order thread/environment/directory/workspace/policy/mode/channel. Instructions/charter/memory/persona travel as leading user fragments. An independent standing memory section has its own key. Preserve the first-empty-conversation pin exception, fragment revisions, exact replacement and delta wrappers, author/role mapping, origin and escaped attributes. Scan repository instructions root-to-cwd under the original file precedence, 32,768 bytes per file and 64,000 JS characters total. Stage/coalesce by kind. Flush moved environment immediately and remaining changes at their run/generation boundary. Keep bus authority, attachments, owner skill invocations, app notes and versioned memory notices in their original order and trust scope. Carry v2 private-input provenance through assistant/tool/reset/checkpoint/fork. A successful private read narrows the permitted audience; conservative legacy unknown remains unknown. A seal or restricted audience prevents standing data from leaking to a broader projection.

AD-54 assigns affiliation and effective-context audience to the fenced thread, work and decision state to project home. R30 coordinates the refresh across those two owners. The working window is min(model ceiling, 272,000 when qualified for compression, otherwise 200,000). Hash the *actual serialized* post-layout fields and immutable groups of 32 items; estimates can use previous usage plus byte delta only on a compatible stable prefix. Calibration clamps to 1–2.5. Retain resident namespace order, append newly discovered tool declarations at the appropriate position, scope publisher instructions by call/server and emit them once, escaped, at their original boundary. Preserve cache lead/part placement, 30m/12h qualifications, omission of mid-marker TTL and comparison ID reset. A history edit withholds invalidated encrypted reasoning; an unchanged compatible epoch retains allowed encrypted reasoning in its original order. Keep checkpoint suffix relocation conditions and retained-tail behavior. Observe native usage once per task/receipt; classify breaks in original precedence. Do not apply a generic cache transform to utility, external or legacy providers.

### Compaction and context refresh

| Profile | Target | Soft | Hard | Retained tail |
| --- | ---: | ---: | ---: | ---: |
| staff | 35,000 | 115,000 | 180,000 | 15,000 |
| reader | 35,000 | 150,000 | 200,000 | 15,000 |
| manager | 20,000 | 60,000 | 100,000 | 8,000 |
| chief | 15,000 | 45,000 | 80,000 | 6,000 |
| errand | 10,000 | 30,000 | 60,000 | 4,000 |

1. Load the saved profile, kind/parent/event override and model-specific settings. Preserve Pi's reserve/background/keepRecent calculation and calibrated request admission as separate decisions. Soft is strictly greater and schedules background work. Hard is strictly greater than profile hard or at the absolute ceiling; the calibrated cap is 200,000 normally and 217,000 on its confirmed compressed path. The 272k model window is a separate limit. Hard waits. Dedup request/task IDs. Keep manual, threshold, overflow, discovery, idle and wake admissions and their different holds. [Admission predicate](../../../packages/agent/src/context/watch.ts) · [Profile settings](../../../packages/agent/src/compaction/profile.ts)
2. Pi selects a nonempty cut with balanced call/result pairs including prior summaries. Hudson's `beforeCompact` uses the live, immutable prefix, a balanced inference range and the first 80 code points of visible kept content. Use the numbered checkpoint template with the exact seven sections, eighth for manager/Chief, optional owner instructions and quoted boundary. Ride the warm session with its model, layout and effort; allow one corrective reminder. Eligible utility fallback uses its separate tool-free transcript; only the original first matching pinned block is removed. On overflow reduce oldest tool results only, preserving calls and other roles, with fractions 1/.85/.70/.50/.35 and five attempts total. Preserve exhaustion hold, recovery-required decline, no-cut and incomplete-output paths. Intentional Pi builtin fallback uses its own pinned system/user strings and folds prior summary into the next. [Hudson checkpoint](../../../packages/agent/src/compaction/checkpoint.ts) · [Pi cut and builtin fallback](../../../.reference/pi/packages/durable/src/harness/compaction.ts)
3. Persist send intent/barrier and response memo/barrier under deterministic checkpoint/attempt keys. On recovery reuse the receipt, resend only confirmed-unsent, hold ambiguous outcome. Pin the base epoch, firstKept and summary. Advance script mount and prompt pin by one in the matching writer transaction. Stage placement by cut/task; verify marker at the current head before reporting. Preserve queued overlay until the restoration edit lands; a superseded marker cannot evict a newly loaded tool or settle the wrong receipt. Keep bounded owner assignment/corrections and notes, outstanding interactions, plan, commands, helpers, files, tail images and task-loaded skills. Use last 20 runs and loaded identities for retention. Preserve deterministic usage receipt, tail blob/cmd handles and actual versus estimated size.
4. Idle timer is keyed by conversation and revision, cancelled on accepted input. Evaluate at expiry minus five minutes bounded by now/last request; use the learned strict cost comparison, else strictly >2.5× target. At cold wake keep a warm cache and ≤1.5× target; apply per-profile keep/reset/utility rules. Project coordinator reset separately requires idle ≥cache lifetime and live >1.25× cold estimate on the cold-ratio branch. Warm refresh precedence is explicit request, four compactions, then new quiet boundary with ≥1 compaction or >2× comparable baseline. Preserve local civil-time boundary and estimator/version. Re-read held calls, unresolved questions, active run, last entry and epoch under the writer fence. Defer and revisit eligible explicit refresh. External harnesses skip native refresh. Commit epoch, script mount/pin, reset head, provenance, receipt and notice in their owning atomic boundary, leaving earlier rows readable. [Agent policy](../../../packages/agent/src/compaction/lifecycle.ts) · [Project cold comparison](../../../packages/project/src/memory/render.ts)

### Tools, discovery, skills and Code Mode

Expose a runner-scoped `ToolRegistry` service with an immutable declaration index per release/catalogue epoch. Its operations produce Pi extensions, resolve effective policy from name **and arguments**, return ordered provider definitions for the current pin and invoke through the existing result/settlement hooks. Keep per-conversation pins and visibility in their existing durable docs. The 13 core names in order are `exec_command`, `write_stdin`, `apply_patch`, `read`, `grep`, `tool_search`, `load_skill`, `update_plan`, `request_user_input`, `await`, `spawn_agent`, `send_input`, `close_agent`. Up to seven kind/role additions, 20 ordinary resident functions; retain the explicitly budgeted broker fallback and custom-grammar exec counting exception. Preserve helper-parent intersection, release floor, rollback on extension install failure, 5,000-byte schemas, 300-character signatures and exclusive 6,500-token ceiling. Hash the existing provider declaration bytes including schema keywords, labels, order, strictness and grammar. Effect Schema may validate a parsed internal value; it must not regenerate different provider bytes.

Build the fielded BM25 index once per catalogue revision and filter by authorized view. Name 3× IDF, local-name full-coverage bonus, namespace 0.5 or exact token 2, tags 1.5, text k1=1.2/b=.75. Retain tokenizer, query-only synonyms, 2,000-character external description cap, rarest-term/half-of-four filter and exact-name/coverage/score/sortKey order. Pin the selected declaration/revision before exposure, append `additional_tools`, preserve exact selectors, published instructions and 8/20 search bounds, 64 functions/40k epoch pressure. Keep existing discovery compaction. Visibility is checked again on invocation/resume. Dynamic MCP, desktop, native deferred, script and fallback proxies carry their original namespaces, collisions, grants and revision identity. The fixed-name matrix below covers a different set from the actual declarations available to any one turn. [Ranking contract](../../../design/07-agent-core.md#L631) · Registry and live families

| Effective replay class | Kill between intent and result |
| --- | --- |
| read | Re-read with the same scope and request semantics. A mutable outside world may now give a different observation. |
| idempotent | Reapply the same operation/identity or return the committed result. |
| keyed | Recover or settle using the original cause-derived key, remote idempotency/lookup and outbox evidence. No newly minted request for an uncertain effect. |
| re-attachable | Locate original command/session/job by durable evidence, attach from saved offset, report loss where ownership cannot be verified. |
| unrepeatable | Reconcile when positive evidence exists; otherwise expose interrupted/unknown with partial output and next action. Suppress blind replay. |

Preserve before/after-tool hook order, argument repair and validation, effect evidence, source labelling, redaction, result bounding and failure guidance. Normal inline budget min(requested/default 8k, model limit, round share of 30k) with per-shape caps, 20k lines and first four fitted images inline. Retain full content-addressed output, command handles, references, moved/unavailable and structured details. Compare head, tail, omitted counts, source wrappers and world-state/next-step lines after interruption. The replay entry on a descriptor is the default: `write_stdin` with bytes uses write-once, empty reads and terminate use their separate semantics.

**Skills.** Preserve bundled asset bytes, checkout discovery precedence, scope/role/requirements, frontmatter repair and strict authoring diagnostics, implicit versus exact lookup and catalogue budgets. The revision hashes sorted UTF-8 paths, NUL separators, lengths and normalized file bytes. Stage immutable 0444/0555 trees, verify identity and manifest, fsync and atomically publish; validate a racing winner. Load by pinned name/revision, preserve command expansion memo order, continuation offsets, escaped source envelopes, optional files and output schema. Thread-only edit/publish/undo use receipt and generation CAS. The same revision must survive move, restored checkpoint and owner-scope reuse. Skill storage and load contracts

**Code Mode.** Keep both direct declarations and default-on `exec`, resident deferral selection, emitted cheatsheet/signatures and custom Lark versus object argument form. Lazily acquire one scoped QuickJS WASM worker on use. Preserve first-line pragma parse, TS transform, 8k default visible output, interrupt budget, one warm idle worker, worker stop/recycle policy and visible globals. Pi owns seed, clock, source/fingerprint, absolute deadline, issued nested `cN` calls and order of *delivery*. Journal acknowledgement before dispatch, each result before VM delivery, terminal result and store changes together. Recreate VM on restart; replay settled calls in delivery order and resume unresolved ones under their own replay classes. Preserve wait:false, held return, parked and interrupted states, progress, aliases, discovery, structured results, source taint, stable per-conversation privacy tokens, scratch-to-authoritative token reconciliation and terminal output/blob formatting. Script tools bind frozen arguments and the pinned skill revision. UJ-23.4 remains an acceptance gap: foreground `yield_time_ms` emits `yield_unsupported` at terminal completion; detached *shell commands* have an independent working journal. A test of shell reattachment cannot establish a detached QuickJS session. Code Mode contracts · Journey gap

## Runner and the Pi journal

Boot the role with a minimal dispatcher and literal, role-specific dynamic imports. Split runner boot records, handshake codecs, storage/lock and summary projection from native agent assembly. Select view, maintenance or work before importing the role. Inside work, read persisted provider/config first. Only native creation/resume brings in native Pi model binding, selected kind and enabled extension implementations; both paths retain the Pi storage/task engine. Build lightweight *descriptors* for optional mounts where metadata is needed at hello; resolve the implementation on first eligible operation. Preserve registry version checks, installation rollback and hooks that must run at boot. Load QuickJS, Photon/image worker, LSP, SCM, optional vendor drivers, broker catalogues, transfer/export and project tools at their actual boundaries. External-only work loads one adapter plus its bridge. Neither runner graph imports UI, hub, daemon entrypoints or the CLI command registry. Use type-only imports and subpath entries to prevent barrel evaluation. Unloaded threads own no process.

Acquire the original thread lock and audited SQLite opener, retaining WAL/FULL or the specified store profile, correct close ordering and the separate `sqlite-reader` process. Before each mutation check writer epoch, matching placement generation, writable state and move owner **inside** the transaction. The placement arbiter owns the CAS; an expired timer cannot acquire ownership. After hello, join boot repairs before prepared work escapes the admission latch. The original spool is the source for input arrivals, interrupted compactions, held deadlines, pending interrupts, external watchdog, command exits, usage and outboxes. The release order is stop admission, drain observers and admitted mutations, close Pi with a usable cleanup signal, finish maintenance, refresh final read view if commits advanced, send close summary and relinquish ownership at the specified point. Reader close, reconnect and UI stop cannot close a writer descriptor.

**Turn transitions.** The mutation queue is a single consumer per writer. Each envelope contains request ID, digest where applicable, caller/target, input or opaque frame and a reply `Deferred`. Resolve after the original commit. The consumer schedules Pi work and releases the delivery ticket according to RP semantics; it never blocks the mailbox waiting for a model turn. Each Pi phase may run scoped effectful work. Never reconstruct the conversation FSM from the number or status of live fibers.

| Event | Commit, subsequent effect and result |
| --- | --- |
| SSP `thread.submit` / RP `thread.deliver` | Decode inline or framed batch in order. Resolve conversation, active branch, source, owner skill and attachments; store refs before input. Return one result per item, including closed/duplicate/held. Dedup by request and validate type/digest at owning boundary. Idle creates user entry, placed submission and generation together. Targeted command steer must match thread and exact active first-entry/task ID; preserve wrong_target/stale_target. |
| Busy steer or followUp | Queue original submission in Pi inbox. Default device input withdraws on abort, service message/wake keeps. During afterRun a requested steer becomes followUp. At post-tools place writes first, then eligible steers in original order; a queued self-head write upgrades to final boundary. At final consider follow-ups also, preserve one-at-a-time/all for each category, stale heads and reset handling. A normal steer joins the active run after tool results. Provider call and already planned tools proceed. Wake eligible input waiters exactly once and cancel idle alarm. |
| Send now | Client persists withdraw/apply stage and both stable IDs. Remove unsent outbox atomically or wait for confirmed withdrawal. Already placed stops promotion. Resubmit words and attachments with new ID and queue position as steer, or followUp when any attachment is an image. Replay after lost ack cannot place twice. |
| Generate | Pi `prepare → request` captures agent, model/effort, positional system entries, cutoff and attempt. Preserve no-model/nothing-to-answer and blocking/background compaction. `request/poll/retry` retains provider partial, deferred handle, deadline and attempt state. Store assistant, usage, ordered slots, child task IDs and wait checkpoint in the original commit. Sequential pending suffix, parallel joins and nested tools survive reopen. |
| After tools / yield / finish / drain | Preserve original add-tool and control order, last handoff, terminate voting and maxTurns. A continuation may retain the run after valid all-settled hooks. Settle against the answer before afterRun children drain. Preserve done or unanswered model_error/no_model/aborted/reset/faulted/orphaned/interrupted/restart_limit/nothing_to_answer/turn_limit, as well as keep/withdraw/continue after failure. Project activity from distinct queue, generation, retry, nested tools, interactions and compaction flags. |
| Owner question / guarded call | `request_user_input` and every five-kind interaction use the existing durable record, payload digest, source, deadline and answer CAS. Reuse prior answer; one surface wins; late/duplicate/closed signals keep their responses. Persist held task/call and interaction atomically, park that call, allow eligible siblings to finish. Reopen, move, resolve/decline/expire and signal replay preserve the effect key and one owner answer. |
| Interrupt / stop | An explicit abort commits the actor, queue policy, scoped tasks/commands and interrupt receipt before marking abort or signaling. Keep current-run queue items only where onAbort is keep under keep policy; withdraw across conversations when requested. Preserve queued writes. Reconcile pending stops after death. Per-tool stop targets an identified task and returns its own receipt; external unsupported cases retain their existing response. Graceful process/daemon drain waits at the existing safe phase boundary; SIGINT/TERM, link cancellation and Pi root abort have different owners. |
| RP/1 publish | Send authenticated hello including spawn secret, daemon identity, epochs, mode and capabilities. Negotiate versions and adoption, restore held state and subscriptions. Correlate replies/cancel by peer, keep per-peer cursor, binary body and scoped forwarded receipts. Durable commit precedes cursor/summary/receipt publication. Disconnect detaches observer; reconnect from committed head with gap/snapshot fallback. Preserve every route-specific wire fault. |

**Nine Pi SIGKILL cuts.** Run each cut in an actual writer process, reopen through the daemon, resubmit the same request ID and compare the original submission and the following transcript. The provider-finish cut permits a duplicated model request. No promised exactly-once provider call can cover that interval. [Recovery specification](../../../design/02-runner-harness-persistence.md#L768-L786)

| Cut | Recovery witness |
| --- | --- |
| Before request | Failed attempt accounted, backoff, one new-process request. |
| Early stream | No committed partial; retry. |
| Mid-stream | Committed partial becomes an aborted assistant entry, then fresh answer. Volatile tail may be lost. |
| Provider finished, before commit | Reissue request and account for duplicate attempt. |
| beforeTool | Re-enter hook or resume committed execute intent. Reuse verdict, held record and keyed authorization. |
| Inside unrepeatable execute | Interrupted result with stored partial; no second execution. |
| Inside replay-safe execute | Re-enter using original identity/memo. |
| afterTool | Unrepeatable may report interrupted after its effect; replay-safe reruns with evidence. |
| afterTools | Finish round and generate next answer. |

**Commands, repository and shadow history.** Pre-run capture uses deterministic workspaceRequestId outside the writer, then validates the observed head inside admission. Pre-action checkpoint and durable command start precede spawn. Journal keys bind thread/conversation/task/call to PID, boot and start signature, prepare lock, script, FIFO/PTY, offsets and exit record. Pipe commands may reattach. A lost claimed PTY is reported lost. Record interrupted-before-write for `writeOnce`, stop intent before signaling, respect TTL and verify identity before every group signal. Hash/spill full redacted output before collecting journal files. Post-run checkpoint is a durable afterRun task with stable request ID, previous tree and monotonic sequence. Late exits and resume wake the original task.

Repo binding names checkout, base, head, isolation and branch, publish policy, credential scope and forge identity. Preserve direct versus managed worktree, dirty/clean rules, path proof, status/diff, generated branch identity, watches, retention and keyed cleanup. After-edit and after-turn checks select configured globs/actions in order, use 900-second journal timeout and 40-line/32,000-byte report tail. Before publish verifies exact tree and review policy (off/advise/require); preserve `/review` literal trigger, error text, findings, tree mismatch and owner dismissal. LSP is scoped by root/server/command/policy revision; preserve position conversion, versions, multiset diagnostic differences, cancellation and preview. Workspace handoff adopts verified destination receipt before predecessor registration. Pi context handoff is a reset entry and has different ordering. Rewind forks a conversation inside its existing storage. Resolve visible anchor/branch, overlay edits, retained effects and separate safe-file restore from shadow Git outside the user repo; report skipped owner edits, restored/removed paths and irreversible actions. Cross-thread fork copies and sanitizes ownership/ephemeral state and carries lineage/pins. Compare edited rewind, regenerate, continue, restore, empty fork, transfer and stale-source fork separately. Runtime contracts

## External harnesses and native mounts

Resolve `harness.v1` from negotiated features. Keep plain Pi usable without external document requirements. Preserve strict input enums/open stored enums, older-peer extension blocker, required inference profile, nullable patches and import behavior. Use `hudson.harness` v1 (rewindable/as-of), latest/initial-on-fork session, external inbox and `hudson.bus.review` documents, and the full `pi.live` v3 shape. Pi schedules `hudson.external_run` task v1, phase `run`, for the external task; a task ID can outlive its driver handle. One static driver service definition is shared by three lazy, per-run layers. This is a proposed internal port; all domain argument and event shapes are the current adapter contract.

```ts
import { Context, Effect, Scope, Stream } from "effect"

interface ExternalSession {
  readonly kind: ExternalHarnessKind
  readonly autonomy: HarnessAutonomyClass
  readonly capabilities: ExternalHarnessCapabilities
  readonly processIdentity: () => ExternalProcessIdentity | undefined
  readonly runTurn: (request: DriverTurnRequest) => Stream.Stream<DriverEvent, DriverFault>
  readonly steerTurn?: (request: DriverSteerRequest) => Effect.Effect<void, DriverFault>
  readonly interruptTurn: () => Effect.Effect<void, DriverFault>
  readonly stopTool?: (callId: string) => Effect.Effect<boolean, DriverFault>
  readonly injectHistory?: (text: string) => Effect.Effect<boolean, DriverFault>
  readonly revertTurn?: (entry: number) => Effect.Effect<boolean, DriverFault>
  readonly configure?: (change: DriverConfigChange) => Effect.Effect<void, DriverFault>
}

class ExternalHarnessDriver extends Context.Service<ExternalHarnessDriver, {
  readonly open: (options: DriverStartOptions) =>
    Effect.Effect<ExternalSession, DriverFault, Scope.Scope>
}>()("@hudson/runner/ExternalHarnessDriver") {}
```

`CodexLive`, `ClaudeLive` and `AntigravityLive` provide this key with `Layer.effect`. Supply host-authenticated ports at construction. `open` acquires temp paths, token helper/bridge where eligible, process group and stream readers incrementally under the task scope with reverse-order release. Keep turn cancellation and reverse-call cancellation separate from driver shutdown. Preserve driver capabilities including absent optional methods. Map failure back to the original StoredHarnessError: code auth_expired / overage_blocked / quota_exhausted / incompatible_version / cli_crashed / sandbox_denied / unknown, recoverable flag, original message and timestamp, and CTA reauthenticate / switch_to_pi / resume / terminal_login / none / unknown. Supervise parser, stderr-tail drain, deadlines and reverse answer waiters with child fibers. Persist active process identity before consuming selected inbox inputs according to the existing startup sequence. Handle empty-inbox fallback and ordered commits. Reject stale unregisters by task ID. The vendor receives its native prompt, tools and configuration. Owner words, allowed handoff, standing memory and attachment references occupy only the existing user-input slots.

| Driver | Start / authenticate | Turn, steer and recovery |
| --- | --- | --- |
| Codex app-server | `hudson_broker` uses a private home (0700), temporary 0600 credential-command config and a scoped Unix socket. Official `hudson codex-token --socket` returns a single current grant through the vendor-supported helper, with UID/process boundary, cached token invalidation, 300s refresh/5s command timeout and cleanup. Local login requires positive ChatGPT account and human origin. Initialize/initialized, then resume > fork > start. Preserve distinct thread/turn sandbox and approval vocabularies. | `turn/start` with native text/data URLs; `turn/steer` with expected turn ID, interrupt, optional idle history injection and native revert. Correlated IDs, MCP elicitation, file/command approvals, permission reverse calls, reasoning/text/tool/usage/terminal events, auth recovery and safe errors retain shape/order. Broker mode alone acquires governed lease, renews at 60s, reports usage before delivery and releases with independent 3s deadline. |
| Claude Code | Verify `auth status --json` within 5s, loggedIn and claude.ai; explicitly true overage blocks. Use profile-local config, stream-json verbose partial output with stdio permission/replay support; preserve mode/bypass/root/container restrictions. Always interactive-only. Resume/fork via vendor flags. | Hold frames until init, interpret partial text/thinking, real tool start/end, diffs and explicit/cache usage. MCP set_servers response and timeout have different consequences. User/steer frames use replayed UUIDs; hold success pending steer echo and continue in the same session. Preserve reverse control request/cancel, elicitation, per-call abort, configure/interrupt and exit with pending result. |
| Antigravity | `agy acp --stdio`, truthful Hudson client, ACP v1/read capability, version ≥1.5.1, profile-local env and tmp owner marker. Personal OAuth via interactive login flow; regular startup has no auth URL callback. Try resume then new on eligible failure, configure model, include static MCP HTTP server. Always interactive-only. | `session/prompt` with native text/image parts, ordered ACP events. Busy becomes follow-up; native fork, history injection and mid-turn steer unavailable. Preserve permission and read callbacks, scoped file restrictions and advisory workspace/desktop limitations. Cancel session on interrupt. Sweep only attested stale temp/process state, including startup-marker case. |

**Admission, bridge and transcript.** Pi and brokered Codex can take eligible autonomous triggers. Verify actual owner device/paired device/permitted channel on interactive-only paths at host and runner, including timer, carry, app, bus and resume. Nonhuman work becomes a passive review item with causal ID, original sender/body, optional receipt and notice. Dispatch/edit uses original request identity; dismiss routes the outcome. Apply owner-proof checks on sensitive orchestration and retain core seat restrictions. Preserve scoped origins for external memory reads/writes/citations. Omit standing memory when sealed/disconnected, omit an unchanged warm prefix, render the exact delta or full block when eligible. Join prefixes/inputs/file references with two newlines. Preserve images per vendor and skip unavailable image on the same path as today.

Bind one loopback `/mcp` per bridge scope; validate Host/Origin/bearer, method and negotiated version. Static ordered catalogue for the run, dynamic availability at list/call, sealed subset, modern/legacy envelopes, 202 notifications and current JSON-RPC errors. Retain paged skill resources, typed broker calls, secret handles, guarded payments, reversible/unknown states, presentation and orchestration. Keep reverse stdio permissions distinct from HTTP calls. Run-level MCP tasks outlive their originating HTTP requests (64 cap, 5-minute TTL, 500ms poll). Dispose/await tasks before stopping server. No installed vendor prompt or built-in tool is modified.

Start the serialized steer drain only after the first nonterminal/nonerror event. Remove only accepted steers in order; failed steer leaves the remainder durable. Successful follow-ups use the same driver. Write thinking/text via `deferredCommit` at 4,096 UTF-16 units or 40 ms, flush thinking then text, on quiet timer, before structural events and on final exit. The 500-delta scenario measures coalescing, **not** a 500-event flush threshold. Preserve Chord appends, timestamps, alias mapping, real assistant tool round before result, bounded nested live slots, attribution and provider/API stamps. Spill >32 KiB text; preserve full command output references, ordered diffs, search sources/results, inline raster size/type and bounded HTML/UI blobs. Distinct terminal task/run state, one run_end through bootstrap owner, and channel mirror of the real answer survive disconnect.

**Switch, stop and crash.** Only an idle harness can switch. Clear applicable host-local config, fork/native session and error state. Build the deterministic capsule from latest 64 entries, up to 24,000 UTF-8 bytes, 4,000 per entry/plan, 2,000 todos. Retain title, chronology, role text, digest and blocked Antigravity replay. Record prepared/pending before injection, injected or inline afterward. Uncertain pending cannot be silently resent. Return to Pi with configured native model. Preserve branch session handling on fork, rewind and move, and the actual external continue input. Manual/idle native compaction remains unavailable to external runs even when a vendor advertises a compact capability. At shutdown/crash, validate boot ID, start identity, pid/pgid, run tag and binary according to the respective live/recovery checks. Send group SIGTERM, observe exit, then SIGKILL after the existing grace. Never recover a missing identity from PID alone. Watchdog settles only the matching task/run, interrupts orphans, retains keep-inputs, clears generation/tool slots and stale process state. Startup sweep is host-owned; never delete a live vendor's temporary directory.

**Native mount assembly.** The work-mode manifest must preserve the exact selection predicate, ordering, document/extension versions, RP schema, mutation flag, tool metadata, before-work/before-request/after-run/on-close contribution and missing-port behavior for each mount in the matrix. A project/seat-dependent mount supplies its actual scoped implementation. External bridge exposure is independently defined. Reusing a native tool's name in both paths does not make their grants or schemas interchangeable.


The native manifest has these concrete responsibilities. Each source row in M09 §3.6 is a separate installation and replay obligation.

| Mount group | Witness at its owning surface |
| --- | --- |
| activationHead, branchSelection, workspacePreparation, worktreeHousekeeping, sandboxTools, runToolsCommand | Match migration/epoch and selection receipt, first eligible user's setup report, managed root cleanup stage, guest cwd and pipe/PTY resize/EOF/exit. |
| postRunCheckpoints, idleCompaction, inferenceSuspension, titleRegeneration, placedTimers | Match durable afterRun capture, alarm revision, refusal-specific sleep and boot re-registration, title attempt reset and timer control receipt. |
| diagnosticBundleReader, guardHistory, otlpContent, agentNotice, releaseAdvisories | Compare binary bundle versus safe diagnostic projection, per-peer content scope and the exact release notice on first relevant request. Unavailable advisory lookup leaves that request intact. |
| agentRuleEvidence, agentPreauthEvidence, cardGrantEvidence, paymentEvidence | Compare owner/source binding, canonical argument and terms digests, positive and missing grant evidence through their own RP proof readers. |
| projectPrompts, projectTools, projectLifecycle, projectBinding, errandFinish, standaloneMemory | Compare role registration and bus/status prompts, detached project versus seat grants, Manager/Staff pause checkpoint, stable errand cause and per-kind memory exposure. |
| browserSecrets, webTools, mcpServerAuth, mcpElicitation, mcpPromptReads, mcpAppActions | Compare secret handles, prepared browser payment, scoped prompt result, 10 MB app action bound and digest conflict, staged 4,000-code-point app context and app-origin message. |
| channelTools, channelPostTool, channelMirror | Compare contact and destination, unknown delivery state, origin-scoped reply/handoff, channel update ordering, final answer after intervening tool use, NO_REPLY suppression and retained file/card receipts. |
| merchantTools, personalMail, mailSendTool, googleMailSendTool, microsoftMailSendTool | Compare signer, cart/undo, checkout and grant reservation; preserve account, recipients, body, attachments, provider-specific confirmation and keyed settlement. |
| applePersonal, spacesTools | Compare each method's action, authorization and effect class, SQL preview, ordering and output envelope. |
| skillLibrary, skillBinding, harnessOrchestration | Compare draft CAS/undo, broker invocation, origin and timing of skill notice, and exact harness directory, launch/message/inspect/control schemas and authorized host/workspace selection. |

The raw adapter vocabulary stays in the protocol owner. For native Responses, enumerate all cases of `classifyResponse` and the provider-code alias table with the current status/field; compare code, detail, user text, hold/retry reason and request count. Include terminal-with-decode-failure, absent usage and token rejection followed by epoch change. For external adapters, preserve the source union and its actual produced variants independently. Wire tests must compare both the vendor-side envelope and the resulting Pi/SSP object; checking only the renderer would miss a protocol regression. [Response classifier](../../../packages/inference/src/responses/classification.ts) · [Driver event and capabilities](../../../packages/runner/src/external/types.ts) · [External document schemas](../../../packages/runner/src/external/documents.ts)

## Memory, latency and qualification

Keep a preallocated power-of-two ring per active byte stream, with a byte budget in addition to the slot count. Shared immutable payloads carry offset/length and release when the last consumer advances. Copy a small long-lived slice if keeping its parent would retain a large slab. Use a pull cursor or writable-drain wakeup for a lossless producer. A saturated display subscription can replace obsolete partials and send a gap/snapshot cursor for that subscriber; a terminal, structural frame, tool receipt, interaction, or usage row must remain recoverable. Do not let a slow phone stop the writer or another peer. Preserve the independent 33ms focused, 50ms relayed and 100ms tool-output presentation cadences, Pi's native partial persistence and external 40ms/4,096-unit flush. Encode a durable/frame body once, route by header and reuse the opaque bytes. Reserve JSON decoding and encoding for the existing provider/vendor/legacy protocol boundaries.

Instrument role launch/load, authenticated hello, time to first useful turn, lease wait, request begin/first event/terminal, tool issue/settle, fsync, cursor gap/recovery and shutdown with scoped spans. Aggregate counters/histograms after commit. Record ring high water **in bytes and slots**, live fibers/handles, retained slabs/worker RSS, time to consumer drain and duplicate effect counts. Use bounded dimensions (role, transport, phase, outcome). Keep prompts, credentials, owner text and raw provider events out of default tracing. Existing opt-in OTLP content capture has its own grants/redaction and remains scoped to the peer.

The historical 46.78 MB median came from 40 fenced reopens on an earlier compiled Mac build. R3 measured 181.0 MB and 388.3 ms CPU (238.4 ms wall) to authenticated hello on a different build. Ring 2 first re-runs the same compiled executable and workload before changing a graph edge. Measure sleeping role, then +Effect, +store/locks, +hello, +first strict replay turn and return-to-idle. Repeat with daemon alone and one/four concurrent writers, window closed. Compare per-process RSS, Linux aggregate PSS or Mac physical footprint with shared-page accounting, CPU and wall time, peak and cold/warm latency. Compare role import graphs, evaluated bytes and touched WASM before/after; distribution weight alone does not explain RSS. The current Mac limits are 160 MB/330 ms CPU. Sub-80 MB is an experiment and 46.78 MB a historical comparison, not a verified production target. Qualify signed assets offline, particularly rg, browser helper, QuickJS and image workers. Discard any density result obtained by sharing writer VMs, suppressing mounts or moving work past hello without reporting first-turn cost. [Ratified measurement protocol](../02-research/04-phase1-cross-review-and-decisions.md#L96-L107)

## Differential parity matrix

For each row, run the existing build and candidate through the same **public entry point**, with the same restored database and cassette or fake CLI, deterministic clock/entropy fixtures, environment, provenance and starting epochs. Compare (1) raw post-layout provider request or vendor stdin, (2) ordered RP/SSP results and complete cursor replay, (3) transcript, documents, effects, usage and workspace after reopening and (4) rendered/accessible projections where applicable. Collect bytes in the fixture boundary before redaction only for synthetic data. Validate real generated identifiers by their format and cross-record relationships when a source cannot be injected. Never drop a field to make traces match. Compare logical durable records and existing raw opaque payloads; SQLite file layout and OS scheduler interleavings are not stable evidence. Hold clocks constant when comparing timing or derived strings.

Apply each linked predicate to all positive, negative, legacy, retry and cancellation cases in its source row, including exact error code/detail/CTA, role, payload ordering, unknown-field survival and side-effect count. An equality witness identifies baseline and candidate revision, case, fixture digest, first differing boundary (if any) and both outcomes. An existing baseline defect has a separate result. The test suite is offline and uses the real Pi engine; UJ-28 and UJ-29 require the real app wired to loopback doubles. A mock transcript or a checklist tick cannot certify the new runtime.

### Fixed-tool matrix

Each row covers the entire linked declaration, policy and execution entry. On direct call, discovery, nested call where eligible, and reopen, compare exact description, input/output schema, mounted name, source/revision, concurrency, replay classification including argument overrides, repairs, result text/details, progress, recovery and receipt. The last column identifies a discriminating case to include. Cases use the existing inventory and fixture capabilities. Rows for fixture tools are confined to the replay/registry world.

| Fixed name and canonical contract | Differential case |
| --- | --- |
| `exec_command` | Pipe reattach versus a lost PTY. |
| `write_stdin` | Read versus uncertain write versus duplicate terminate. |
| `grep` | Partial pattern success, capped match and saved output. |
| `read` | Numbered continuation, missing path and moved blob. |
| `view_image` | Fitted image bytes and unsupported file. |
| `apply_patch` | Interrupted multi-file patch and recovered proof. |
| `await` | Command exit, helper completion and owner-input wake. |
| `update_plan` | Persist and reopen plan revision. |
| `request_user_input` | Simultaneous answers from two devices. |
| `submit_plan` | Proposed, approved and declined plan. |
| `send_input` | Active versus terminal helper. |
| `close_agent` | Terminal helper report on duplicate close. |
| `spawn_agent` | Parent mount intersection and helper depth. |
| `access_set` | Fixed versus owner-changeable access. |
| `preauth_set` | Standing grant bound to original owner words. |
| `rules_set` | Rule digest and settings revision. |
| `action_run` | Named action handle after reconnect. |
| `action_stop` | Repeat stop on the same handle. |
| `action_logs` | Read action log from saved cursor. |
| `code_intel` | No server, new diagnostics and rename preview. |
| `workspace_handoff` | Destination receipt before adoption. |
| `workspace_status` | Dirty, clean and unavailable checkout. |
| `workspace_diff` | Baseline selection and clipped diff. |
| `publish` | Stale reviewed tree at publish. |
| `change_request_read` | Unavailable change request and forge scope. |
| `change_request_comment` | Retry comment with same cause. |
| `change_request_update` | Update an obsolete change request. |
| `change_request_merge` | Merge prerequisites and terminal receipt. |
| `workspace_sync` | Diverged checkout with owner edits. |
| `watch_change_request` | Restart a watch during a change. |
| `history_search` | Search at a historical cutoff. |
| `history_read` | Read a saved result through a paged handle. |
| `context_checkpoint` | Same-generation handoff receipt. |
| `list_files` | Page under scope and ignore filters. |
| `compare_paths` | Missing path versus binary difference. |
| `call_tool` | Invoke saved declaration after revision change. |
| `tool_search` | Exact match, ties, scoped namespace and appended declarations. |
| `load_skill` | Pinned revision, supporting-file continuation and duplicate load. |
| `html_render` | Valid, oversized and invalid HTML render. |
| `ui_render` | Valid versus rejected UI spec. |
| `suggest_replies` | Empty and populated replies through channel mirroring. |
| `browser_pay` | Hold, approve, lose reply and reconcile one payment. |
| `browser_login` | Handoff during browser sign-in. |
| `browser_code` | Resolve scoped code request. |
| `browser_sessions` | Scoped sessions after a target switch. |
| `browser_close` | Repeat close after session loss. |
| `browser_execute` | Partial script and parked nested action. |
| `browser_navigate` | Redirect and preserved page source. |
| `browser_snapshot` | Snapshot after navigation and stale element references. |
| `browser_click` | Click a stale locator. |
| `browser_fill` | Fill with a secret handle. |
| `browser_type` | Target loss during text entry. |
| `browser_press` | Press on current versus unavailable target. |
| `browser_select` | Select present versus missing options. |
| `browser_hover` | Snapshot after hover reveals content. |
| `browser_drag` | Drag with a missing endpoint. |
| `browser_scroll` | Scroll at the page boundary. |
| `browser_wait_for` | Timeout versus condition reached. |
| `browser_dialog` | Accept, dismiss and no pending dialog. |
| `browser_upload` | Upload existing versus unavailable artifact. |
| `browser_eval` | Structured result versus evaluation failure. |
| `browser_screenshot` | Viewport and bounded region captures. |
| `browser_screenshot_diff` | Diff with incompatible capture dimensions. |
| `browser_pdf` | Resolve returned PDF bytes. |
| `browser_network` | Filtered and clipped network observations. |
| `browser_console` | Ordered and clipped console output. |
| `browser_recording` | Recording stop and artifact metadata. |
| `browser_emulate` | Rejected emulation settings. |
| `browser_webmcp` | Declared WebMCP capability after it disappears. |
| `browser_tabs` | Open, select and close scoped tabs. |
| `browser_status` | Connected and disconnected target. |
| `browser_settings` | Read and change a scoped setting. |
| `browser_demonstrate` | Demonstration evidence and owner state. |
| `browser` | Batch target selection and ordered results. |
| `browser_handoff` | Handoff and resume same session. |
| `browser_extract` | Sourced page facts and empty extraction. |
| `server_auth` | Pending, successful and expired auth. |
| `server_add` | Catalogue revision after add. |
| `server_remove` | Formerly loaded tool after removal. |
| `secrets_request` | Answer missing-secret interaction on a second device. |
| `secrets_list` | Empty versus populated public metadata. |
| `web_fetch` | Redirected/clipped source text. |
| `web_search` | Qualified hosted versus local search. |
| `web_structured` | Structured output schema mismatch. |
| `website_build` | Replay a demonstration with an invalid designation and a valid deterministic operation draft. |
| `website_publish` | Publish the validated draft and compare signed operation name, version and digest. |
| `website_run` | Run operation with saved input binding. |
| `website_jobs` | Compare newest-first active and terminal jobs, effects, outputs and evidence. |
| `website_cancel` | Repeat cancellation after terminal state. |
| `website_reconcile` | Reconcile without duplicating the effect. |
| `website_search` | Search and sort scoped website operations. |
| `fixture_echo` | Verbatim fixture output. |
| `fixture_revision` | Read pinned prompt epoch after reopen. |

### Contract lines and verification surfaces

Each numbered link selects one baseline line. Its full set of clauses, literals, cases and source anchors is part of the row. The named driver is an entry point for comparison; broader rows require the companion scenarios in the linked atlas and the journey matrix. The source indexes in each shard remain the authority for the exact code paths and constants.

#### M05 · inference

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| Credential authority · 591 592 593 594 595 596 597 | Race two starts, reuse a callback, interrupt exchange and restore pending registration; compare all public attempt states, grant/identity and audit. | [native-local-consent.scenario](../../../packages/inference/test/native-local-consent.scenario.ts) |
| Enrollment and sign-out · 601 602 603 | Break forwarding and signed transfer at each acknowledgement; retire a replaced session, revoke everywhere and inspect scoped grants. | [native-signout-everywhere.scenario](../../../packages/inference/test/native-signout-everywhere.scenario.ts) |
| Custodian, lessee and generation · 609 610 611 612 613 614 615 616 618 | Rotate around each durable cut, deliver out-of-order grants, challenge a token, suspend or lose authority at turnover; check successor and no stale service. | [native-custody-interruption.scenario](../../../packages/inference/test/native-custody-interruption.scenario.ts) |
| Governor · 622 623 624 625 626 | Replay simultaneous interactive/principal/background, nested utility, withdrawn profile, pace, limits and shared budget at expiry and reopen. Compare grant order and wake reasons. | [native-governor-capacity.test](../../../packages/inference/test/native-governor-capacity.test.ts) |
| Model pin and qualification · 630 631 632 633 | Compare catalogue revisions, withdrawal, owner/live/learned evidence and expiry, effort/role table, fork/rebind/cache epoch and all probe cases. | [native-fork-cache-qualification.scenario](../../../packages/inference/test/native-fork-cache-qualification.scenario.ts) |
| Responses · 637 638 639 640 641 642 644 | Split every framing boundary, lose socket before/after terminal, reject individual fields and force deadline/abort. Diff outbound bodies, progression and retry journal. | [native-response-errors.test](../../../packages/inference/test/native-response-errors.test.ts) |
| Decision, utility, replay · 648 649 650 | Use mixed question types over a chunk boundary, invalid model output, absent typed capability, sampling stop and corrupted/moved cassette. Diff exact input, result and usage. | [native-guard-utility.scenario](../../../packages/inference/test/native-guard-utility.scenario.ts) |
| Usage and job custody · 654 655 656 | Lose acknowledgement, restart a forwarder, change sandbox custody and inspect highest contiguous sequence, rollup and job linkage. | [native-job-usage-release.scenario](../../../packages/inference/test/native-job-usage-release.scenario.ts) |
| Route and custody contract · 664 665 666 667 668 670 | Plant sentinel values in synthetic grants and stripped headers, exercise revoked caller and rotation race, then inspect all public evidence and process exits. | [scenario](../../../packages/inference/test/credential-boundary/scenario.ts) |
| Wire defaults · 674 675 676 677 678 | Run same pin across all qualified/held/rejected option views, then edit history. Diff serialized items, grammar, markers and retained reasoning. | [request-profiles-wire.test](../../../packages/inference/test/request-profiles-wire.test.ts) |
| Terminal and accounting · 684 685 686 687 688 689 690 | Cross parser/decoder disagreement, continuation miss, quota generation and absent usage; compare faults, costs and acknowledged sequences. | [native-error-shapes.scenario](../../../packages/inference/test/native-error-shapes.scenario.ts) |

#### M06 · agent prompts context compaction

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| Prompt composer · 21 22 23 24 25 26 27 28 29 30 31 33 34 35 36 37 38 39 | Compare raw asset hashes and ordered pin/section/provider bytes for each overlay, kind, hire revision, helper variant and empty/overflow catalogue. | [prompt-corpus.test](../../../packages/agent/test/prompt-corpus.test.ts) |
| Context and cache · 43 44 45 46 47 48 49 50 51 52 53 54 55 56 | Replay initial snapshots, move/edit, publisher content, private read, sealed view, TTL, incompatible epoch and unchanged prefix; diff effective requests and cache receipts. | [context-strict.test](../../../packages/agent/test/context-strict.test.ts) |
| Threshold, checkpoint, idle/wake · 62 63 64 65 66 68 69 70 71 72 73 74 75 76 77 78 79 80 | Test below/equal/above each line and ratio, unresolved pairs, ordered reminders, overflow fractions, repeated wakes and reloaded tail/skills. Compare cut, receipts and active prefix. | [compaction-strict-thresholds.test](../../../packages/agent/test/compaction-strict-thresholds.test.ts) |
| Pi fallback and pin CAS · 84 85 | Kill around send intent, response, firstKept, epoch advance and marker. Resume with older summary and compare requests and usage after reopen. | [compaction-pin-recovery](../../../packages/runner/test/compaction-pin-recovery.ts) |
| Skill revision · 89 90 91 92 93 94 95 | Run duplicate names, revised checkout, malformed metadata, immutable publication and undo with stale revision. Compare returned bytes and persisted origin. | [bundled-skills.test](../../../packages/agent/test/bundled-skills.test.ts) |
| QuickJS and nested dispatch · 99 100 101 102 103 104 105 106 | Replay delivery reordered relative to issue, VM restart, privacy/taint, parked versus terminal and script revision lookup. Check nested effects, outputs and globals. | [UJ-29.journey](../../../e2e/journeys/UJ-29.journey.ts) |
| Tool/result runtime · 110 111 112 113 114 115 116 117 118 | Cross hook and extension combinations, round sizes, truncated resources and worker move. Diff role/text, error layout, image and full-output handles and usage. | [output-bounds.test](../../../packages/agent/test/output-bounds.test.ts) |
| Native ingress / provider / VM seams · 122 123 124 125 | Submit multisource attachment/skill input while busy, edit reasoning history and restart nested calls. Compare committed and provider-visible order. | [attachment-admission](../../../packages/runner/test/attachment-admission.ts) |
| Agent acceptance predicates · 129 130 131 132 133 134 135 136 137 138 139 140 141 142 143 | Apply each checklist assertion to its owning public scenario. Compare positive, negative and recovery traces including explicit unavailable/unknown states. | [pinned-thread.test](../../../packages/agent/test/pinned-thread.test.ts) |

#### M07 · agent tools registry scm

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| Generated tool families · 1451 1452 1453 1454 1455 1456 | Capture advertisements on two revisions and under narrower scope, reopen each loaded declaration and invoke after availability changes. | [native-discovery.test](../../../packages/agent/test/native-discovery.test.ts) |
| Registry and effect pipeline · 1463 1464 1465 1466 1467 | Check mount budget, rollback, schemas and hook ordering; replay argument-specific class and partial output after kill. | [registry-inventory.test](../../../packages/agent/test/registry-inventory.test.ts) |
| Discovery and epochs · 1471 1472 1473 1474 1475 1476 | Load, disable, re-enable, refresh and compact changed tool schemas. Compare scoped ranking, cache append and pinned bodies. | [discovery-wire.test](../../../packages/agent/test/discovery-wire.test.ts) |
| BP/1 and MCP · 1480 1481 1482 1483 1484 | Interrupt at effect issue versus result receipt; check live authorization, reconnect, evidence and safe unknown in direct and nested calls. | [UJ-15.journey](../../../e2e/journeys/UJ-15.journey.ts) |
| Tool journals · 1488 1489 1490 1491 | Interrupt command spawn/stdin, patch, reviewer, question and child work at durable boundaries. Compare filesystem, observations and recipients. | [command-journey.test](../../../packages/agent/test/command-journey.test.ts) |
| SCM ownership · 1495 1496 1497 1498 1499 1500 1501 1502 | Use direct and managed roots, stale workspace binding, review/publish/watch/undo paths and setup failures; compare exact tree, receipts and notices. | [repository-binding.test](../../../packages/agent/test/repository-binding.test.ts) |
| Inventory closure · 1509 1510 1511 1512 | Compare full fixed and dynamic declaration sets and serialized exposure across stock, bound, helper and role-specific cases. | [registry-closure.test](../../../packages/agent/test/registry-closure.test.ts) |

#### M08 · runner core and pi

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| Boot, hello and admission · 1999 2000 2001 2002 2003 2004 | Reconnect, promote view to work, run maintenance, supersede writer and close during delivery. Compare identity, epoch, ordered per-item replies and exit. | [view-process](../../../packages/runner/test/view-process.ts) |
| Pi phase machine · 2008 2012 2013 2014 2015 2016 2017 2018 2019 2020 2022 | Drive every persisted phase and terminal reason, including handover, sequential pending tools, parallel joins, yielding, deferred polls and afterRun. | [crash-round](../../../packages/runner/test/crash-round.ts) |
| Delivery, promotion and abort · 2026 2027 2028 2029 2030 2031 2032 | Race competing steer/followUp/send-now/interrupt operations across tool/final boundaries; retry both stage IDs, compare placement, keep policy and receipt. | [submission-races](../../../packages/host/test/runner-socket/submission-races.ts) |
| Pi wire, checkpoint and pin · 2036 2037 2038 2039 2040 2041 2042 | Compare exact request, inference holds and segment usage on reset/manual/overflow with saved response before and after reboot. | [compaction-prefix](../../../packages/runner/test/compaction-prefix.ts) |
| Model and signal producers · 2046 2050 2051 2052 2053 2054 2055 2056 | Capture attributed bus, skill/media, six agent kinds, title/review/policy/tool/release notices and task signals where each actually reaches Pi. | [entry-origins.test](../../../packages/runner/test/entry-origins.test.ts) |
| Branch, fork and restore · 2060 2061 2062 2063 2064 | Drive each branch/anchor/fork mode, reject stale restore, compare irreversible effect list, shadow tree, eligibility and later conversation. | [UJ-08.journey](../../../e2e/journeys/UJ-08.journey.ts) |
| Workspace and evidence · 2068 2069 2070 2071 2072 2073 2074 | Exercise journal, checks, review, LSP and two handoffs across rebind. Compare exact results, tree and after-run evidence. | [pre-run-checkpoint](../../../packages/runner/test/pre-run-checkpoint.ts) |
| Command/build entries · 2078 2079 2080 2081 | Run compiled role dispatch and maintenance modes plus exact /review trigger. Compare supported capabilities, exit/diagnostics and retained offline assets. | [UJ-02.journey](../../../e2e/journeys/UJ-02.journey.ts) |
| Recovery boundaries · 2087 2088 2089 2090 2091 2092 2093 2094 2095 | Kill at the nine Pi cuts and Hudson-specific write/interaction/compaction/move cuts; reopen under contention and inspect receipt, CLI process and transcript. | [UJ-20.journey](../../../e2e/journeys/UJ-20.journey.ts) |
| Runner contract · 2099 2103 2104 2105 2106 2107 2108 2109 2110 | Diff RP, opaque view, durable effect, status and close order for each route after reconnect, slow peer and stale epoch. | [single-writer.property.test](../../../packages/host/test/runner-socket/single-writer.property.test.ts) |

#### M09 · runner mounts and external harnesses

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| External task and review · 21 22 23 24 25 26 27 28 30 32 | Cross owner/nonhuman origin, busy/aborted and keep/withdraw. Compare reviews, notices, attachment/memory prefixes, recorded task, accepted inputs and audit. | [external-harness-replay.e2e.test](../../../packages/runner/test/external-harness-replay.e2e.test.ts) |
| Driver capability matrix · 38 39 40 41 42 43 | Invoke each advertised control including unsupported control, compare effective RPC and user outcome across vendors and auth modes. | [UJ-27.journey](../../../e2e/journeys/UJ-27.journey.ts) |
| Codex · 47 49 50 51 52 53 | Replay auth, configured command, thread/start/resume/fork, reverse calls, staged options, steer expectedTurnId, usage and exit. | [UJ-27.journey](../../../e2e/journeys/UJ-27.journey.ts) |
| Claude · 57 59 60 61 | Exercise overage gate, MCP init timeout/refusal, root frames before init, outstanding steer echo/result and cancelled control. | [UJ-27.journey](../../../e2e/journeys/UJ-27.journey.ts) |
| Antigravity · 65 67 68 | Replay discovery/login, ACP initialize/resume failure, prompt and queued follow-up, reverse request, denied replay and orphan cleanup. | [UJ-26.journey](../../../e2e/journeys/UJ-26.journey.ts) |
| Handoff and child custody · 72 74 76 | Crash before/after send and binding, replace a registered task, reuse a PID, move and switch harnesses. Compare capsule state, surviving group and next real turn. | [external-crash-recovery.e2e.test](../../../packages/runner/test/external-crash-recovery.e2e.test.ts) |
| Projection and spill · 80 82 84 | Stream 500 deltas across structural events; compare canonical rounds, timestamps, HTML/UI/media blobs, nested slots, settled usage and channel mirror. | [UJ-28.journey](../../../e2e/journeys/UJ-28.journey.ts) |
| MCP bridge · 88 90 91 92 93 94 95 96 97 98 100 | Exercise each negotiated version, task expiry, permission and availability change, sealed resources, orchestration, payment hold and outcome. Compare replies and external effect receipts. | [hudson-mcp-orchestration.e2e.test](../../../packages/runner/test/hudson-mcp-orchestration.e2e.test.ts) |
| Native mounts · 104 108 109 110 111 112 113 114 115 116 117 118 119 120 121 122 123 124 125 126 127 128 129 130 | Boot with and without each prerequisite, including role, seat, workspace, stock tools and daemon; compare registrations, hook order, model content, RP flags and cleanup. | [registry-inventory.test](../../../packages/agent/test/registry-inventory.test.ts) |
| Harness qualification · 136 137 138 139 140 141 142 143 145 147 148 149 150 | Run UJ-25–28 through fake CLI to actual app and process teardown. Record each proposed budget independently of evidence of correctness. | [UJ-25.journey](../../../e2e/journeys/UJ-25.journey.ts) |

#### M26 · user journeys and parity baseline

| Boundary and atlas clauses | Differential witness | Scenario entry |
| --- | --- | --- |
| Charter, payments and project · 250 251 252 253 257 258 264 265 266 267 268 269 271 277 278 279 280 281 282 283 284 285 286 288 | Cross all authenticated origins, access modes, role/seat/affiliation, evidence scope and versioned report acceptance; compare project-home and thread-owned effects independently. | [UJ-10.journey](../../../e2e/journeys/UJ-10.journey.ts) |
| All cross-package prompt locators · 334 338 339 340 341 342 343 344 345 346 347 349 | Capture each linked producer at the consuming model/vendor boundary; include typed decisions, guard, triage, dreaming, UI-origin input, release advisories, MCP and nonnative skills. | [organisation-prompts.test](../../../packages/project/test/organisation-prompts.test.ts) |
| Cross-package steer and durability · 355 356 357 358 359 360 361 362 364 | From client, host and project bus compare typed delivery, grant, sender, queue promotion, compaction/reset and renderer after fork, move and restart. | [UJ-20.journey](../../../e2e/journeys/UJ-20.journey.ts) |

### Owner journeys

Each linked M26 section supplies the exact setup, fixture, bounds, visible outcomes and live-only limitations. The driver link selects the existing campaign. Preserve those denominators, thresholds and intervention counts on the redesigned system.

| Journey | Agent or runner witness | Driver |
| --- | --- | --- |
| UJ-01 · First install and sign-in | Native sign-in, first admission/response, no credential canary in diagnostics. | [Drive](../../../e2e/journeys/UJ-01.journey.ts) |
| UJ-02 · A coding thread on the local machine | Input order and one recovered submission in both windows, same test output and diff. | [Drive](../../../e2e/journeys/UJ-02.journey.ts) |
| UJ-03 · A thread on a Linux server over SSH | SSH disconnect, continuing remote turn and ordered catch-up under independent custody. | [Drive](../../../e2e/journeys/UJ-03.journey.ts) |
| UJ-04 · A thread on another Mac | Remote Mac wake and computer result on the designated host. | [Drive](../../../e2e/journeys/UJ-04.journey.ts) |
| UJ-05 · Threads in local containers | Local-engine grant renewal, restart, tools-only execution and mounted-workspace move. | [Drive](../../../e2e/journeys/UJ-05.journey.ts) |
| UJ-06 · A thread in a remote sandbox | Self-kept remote generation survives parent shutdown, then releases with portable history. | [Drive](../../../e2e/journeys/UJ-06.journey.ts) |
| UJ-07 · Close the laptop and follow from the phone | One answer CAS across devices and ordered ciphertext catch-up from the phone. | [Drive](../../../e2e/journeys/UJ-07.journey.ts) |
| UJ-08 · Rewind and fork | Restore exact workspace tree, retain remote effects, fork independent history. | [Drive](../../../e2e/journeys/UJ-08.journey.ts) |
| UJ-09 · Teleport a thread between hosts | Move through the arbiter commit; no stale writer or duplicate carried input. | [Drive](../../../e2e/journeys/UJ-09.journey.ts) |
| UJ-10 · A project with a Manager and staff | Manager wakes once per batch, routes to incumbent and carries evidence across weeks. | [Drive](../../../e2e/journeys/UJ-10.journey.ts) |
| UJ-11 · What the staff produce | Compare exact reconciliation and keyed outbound posting after duplicate callback. | [Drive](../../../e2e/journeys/UJ-11.journey.ts) |
| UJ-12 · The Chief across channels | Answer across channels once and deliver the completion to the originating channel. | [Drive](../../../e2e/journeys/UJ-12.journey.ts) |
| UJ-13 · Errands for finding, booking and buying | Preserve recipient/terms and checkout receipts across inquiry, interruption and booking. | [Drive](../../../e2e/journeys/UJ-13.journey.ts) |
| UJ-14 · Events and integrations | Fold events, preserve owner bypass and occurrence identity, respect replayed delivery. | [Drive](../../../e2e/journeys/UJ-14.journey.ts) |
| UJ-15 · MCP servers and MCP Apps | Compare connector ranking, pinned schemas, app frames, OAuth and receiver effects. | [Drive](../../../e2e/journeys/UJ-15.journey.ts) |
| UJ-16 · Skills | Load only matching skill and preserve published content revision on another host. | [Drive](../../../e2e/journeys/UJ-16.journey.ts) |
| UJ-17 · Browsing and computer use | Keep runtime script bytes, observed site/app state, browser authority and artifact. | [Drive](../../../e2e/journeys/UJ-17.journey.ts) |
| UJ-18 · A multi-day sandbox job | Turn over at the existing thresholds, one active self-kept epoch and bounded repeated work. | [Drive](../../../e2e/journeys/UJ-18.journey.ts) |
| UJ-19 · Access levels and stopping everything | Compare access changes, temporary restoration, full-stop and child-process disposition. | [Drive](../../../e2e/journeys/UJ-19.journey.ts) |
| UJ-20 · Failure and recovery | Exercise each crash cut and distinguish storage, credential, quota and crash-loop outcomes. | [Drive](../../../e2e/journeys/UJ-20.journey.ts) |
| UJ-21 · Updating Hudson without losing a thread | Reopen running and parked work and return existing submissions after upgrade/rollback. | [Drive](../../../e2e/journeys/UJ-21.journey.ts) |
| UJ-22 · Export, backup and deletion | Export, backup, restore and delete with expected history/blobs, custody and secret exclusion. | [Drive](../../../e2e/journeys/UJ-22.journey.ts) |
| UJ-23 · Code mode across every tool | Exactly 300 keyed appends across restart; separately record the UJ-23.4 detached-script gap. | [Drive](../../../e2e/journeys/UJ-23.journey.ts) |
| UJ-24 · A day without prompts | Five expected cards, one CAS winner, no send on deny; other work remains runnable. | [Drive](../../../e2e/journeys/UJ-24.journey.ts) |
| UJ-25 · Multi-harness coding threads | Two turns per vendor, native resume and all ten visible families; plain Pi has no external dependency. | [Drive](../../../e2e/journeys/UJ-25.journey.ts) |
| UJ-26 · Harness safety, handoff and recovery | Zero unattended interactive starts, correct capsule direction, no orphan CLI or temp paths. | [Drive](../../../e2e/journeys/UJ-26.journey.ts) |
| UJ-27 · Harness control, durability, portability and budgets | Drive active steer, interrupt and review, SIGKILL then second turn, real token helper, 500 deltas and ten-turn soak. | [Drive](../../../e2e/journeys/UJ-27.journey.ts) |
| UJ-28 · Multi-harness real browser verification | Use real app over loopback: model settings, review dispatch/dismiss, Switch to Pi, isolated HTML at desktop/mobile sizes. | [Drive](../../../e2e/journeys/UJ-28.journey.ts) |
| UJ-29 · Code mode real-app verification | Real QuickJS/loopback MCP: 250 invoices, 12 parallel reads, pinned script args, published skill in fresh thread and measured compression. | [Drive](../../../e2e/journeys/UJ-29.journey.ts) |

### Source identity and qualification evidence

The release manifest below pins static inputs separately from runtime observations. SHA-256 covers the exact file bytes. A changed atlas digest requires rechecking the line anchors and resolving any changed behavior at the implementation owner. A matching digest identifies the comparison input only. For a runtime-generated prompt, identity includes contributing entries, attachments, audience, role, model, mount catalogue, section order, epoch and effective wire bytes.

| Baseline input | SHA-256 |
| --- | --- |
| 05-inference.md | `7c4c4077cf032b07ae41a2f73484856d004c56d09002f9dae4057414ffb95d2a` |
| 06-agent-prompts-context-compaction.md | `84d0c78caad321b6df2e58870077b35af3c422efc2e2929ab492b0d173ef145d` |
| 07-agent-tools-registry-scm.md | `1de4ae0b911178511d8d081a209260e1f92ca9e1574324ea92f7bb99da2526fc` |
| 08-runner-core-and-pi.md | `ddd5b6236e57844aed52e0c65a427cd1f303e2de2154d5a285bb1599d7fc351c` |
| 09-runner-mounts-and-external-harnesses.md | `6e5b0da6bcdc6e4b5d9ef5222a9564cd8d61e80724d98229783be39d8440588c` |
| 26-user-journeys-and-parity-baseline.md | `6f217ed00bb849ba198811be39256af8b842e1e534c9033db341a4ba10aa2e9e` |
| [04-phase1-cross-review-and-decisions.md](../../../docs/effect-redesign/02-research/04-phase1-cross-review-and-decisions.md) | `e27a6b7ea554c20ee0dad74541b97e8a260d036096282fcea4960ab0a45ed49d` |
| [agent/skills/booking-and-travel/SKILL.md](../../../packages/agent/skills/booking-and-travel/SKILL.md) | `136240bacaaef1bdda281122a26ae8701f8fe0db49ceae0575aca49f40975fd1` |
| [agent/skills/browser-commands/SKILL.md](../../../packages/agent/skills/browser-commands/SKILL.md) | `4830cd9f987ff9072f2fe6104077df6accd972474ade3e5004e4515fc7b98304` |
| [agent/skills/deliverable-verification/SKILL.md](../../../packages/agent/skills/deliverable-verification/SKILL.md) | `39e56f2905c747d6035a242ce5743eb7d6f5c0daae57eafbf6d4b7e917b33aa3` |
| [agent/skills/forget-and-privacy/SKILL.md](../../../packages/agent/skills/forget-and-privacy/SKILL.md) | `f8f7c5820abf75f0eee22edda6ff71377d3a9679558a0b78826113d99650e057` |
| [agent/skills/hudson-guide/SKILL.md](../../../packages/agent/skills/hudson-guide/SKILL.md) | `674ed7ab2eeede3eac45a3bc3dd7d9782c497f55a6ccef2c9e28a56dbd9e90fa` |
| [agent/skills/hudson-spaces/SKILL.md](../../../packages/agent/skills/hudson-spaces/SKILL.md) | `1a2a0e461b35ab8bbe229d2102493c5a15fc6c7ff2b472d707e661dcfd4198a4` |
| [agent/skills/personal-cards-and-briefings/SKILL.md](../../../packages/agent/skills/personal-cards-and-briefings/SKILL.md) | `fd0d9b6455d6cff9dcd1704fafc8ca682ec2f423658a709811252df28071bfb5` |
| [agent/skills/personal-goals-and-tracking/SKILL.md](../../../packages/agent/skills/personal-goals-and-tracking/SKILL.md) | `adb9b01594db108c72f81c87a8f8747976967310eae4068d948dd0e7182d0db9` |
| [agent/skills/self-awareness/SKILL.md](../../../packages/agent/skills/self-awareness/SKILL.md) | `ec97a001d78f3750949e36e2859536287426182a9f2ccfbd8c5324141d363106` |
| [agent/skills/shopping-and-compare/SKILL.md](../../../packages/agent/skills/shopping-and-compare/SKILL.md) | `4807ae5ab599568b4ef3e9f1dafa677263bf0cca287bd44e75e46d23b8388914` |
| [agent/skills/skill-creator/SKILL.md](../../../packages/agent/skills/skill-creator/SKILL.md) | `3423c6ea1f530c8088944e5bb53480b0e52f0f5e14bee6ee412c439565a25366` |
| [agent/skills/wide-research/SKILL.md](../../../packages/agent/skills/wide-research/SKILL.md) | `1dde70ad307e0eb308b9efeb880095fdd92dc6213819e00c225bac5cd63d8033` |
| [runner/src/external/skills/hudson-environment.md](../../../packages/runner/src/external/skills/hudson-environment.md) | `3b460d96399deb347eb62fc495043e8fe59e78eb313a815407dd38937e47929c` |
| [agent/vendor/codex/exec.lark](../../../packages/agent/vendor/codex/exec.lark) | `2df1409251514c0207fb0b5a9e0b0b0ad0602432dd8381fc4b4d4c0978dbf28d` |
| [shared/src/decisions.ts](../../../packages/shared/src/decisions.ts) | `8e2ccdcd9c2c922f72b3403d7bf6ab1b698f6f8dc8da0887157109541e68e1fc` |
| [agent/src/prompt/composer.ts](../../../packages/agent/src/prompt/composer.ts) | `1496a59388ec04f2a9b128c306f81df0dfa5fefa4f667027b95734f8677322e6` |
| [agent/src/compaction/checkpoint.ts](../../../packages/agent/src/compaction/checkpoint.ts) | `a8f2fda6cc2443ce224becec3d37893f722bae561f172ec7a5d33cd371002729` |

Compare release inventories in both directions. A baseline item needs its expected exposure and outcome, and each candidate declaration needs a baseline owner. Include generated names and unavailable items. Cross-check the 93 fixed names (91 nonfixture and two fixture), eight model prompt assets, 12 bundled skills and external environment skill, **all** external and mount source entries including auxiliary transports/loaders, and M26's additional authored and relayed inputs. Run the strict corpus at the consuming boundary. Pin the Pi upstream reference `e56d35ce5eceedfa16eaf13a5f01a1f7b7271253` and compare the installed 1.5.2 source-map/archive paths actually executed. The reference, source and built executable are distinct evidence. External and mount symbol index · Cross-package scan and existing evidence

For R30 additionally drive unavailable home, outstanding effect, maintenance, invalid estimator baseline, absent quiet hours and skipped/repeated civil time. Prior epoch remains usable on failure. Join project-home work/decision state to the same fenced worker affiliation and audience. Preserve the same Manager conversation, exact assignment/corrections and reason/counters/consumed intent at commit. For R28 include 64/65/400 questions and each predicate/choice/score/refusal branch. Compare JSON field order, answers, probabilities, transport, chunks and usage. Byte equality of `DECISION_SYSTEM_FRAMING` alone cannot detect a reordered evidence item or a changed utility role. Shared building blocks R28 and R30

Promote the redesign only with paired replay evidence and retained failure traces. Report unresolved source/charter differences, baseline failures, prospective budget targets, unavailable hardware and owner-only observations separately. A replay pass can qualify behavior under the recorded provider and fake CLI; signed-in vendor behavior, plan eligibility in use, reference-device latency and long-running custody require their own existing owner qualification.

**Checks performed for this blueprint.** A strict, no-emit TypeScript check with exact optional properties accepted the service port above, its scoped layer acquisition and 20 referenced Effect APIs against the integrity-verified 4.1.7 declarations. Hudson domain types in that check were opaque stand-ins. A separate source check found each of the 93 atlas tool headings exactly once in the fixed-tool matrix, all 29 journey IDs in order, 33 matching asset/source digests and 653 resolving local link occurrences. The tracked package inputs in the digest tables also matched the baseline Git objects. Runtime trace equality, process crash recovery on the redesign and the proposed memory improvement remain implementation qualification work.
