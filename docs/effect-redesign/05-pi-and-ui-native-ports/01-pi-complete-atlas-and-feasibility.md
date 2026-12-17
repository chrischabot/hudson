# Native Pi port atlas and feasibility

**Decision proposed for review, 1 December 2026.** Port the journal, harness and Chord delta grammar in stages. Keep a pinned Pi reader and runner as independent compatibility oracles until the native system can resume a thread last written by Pi after a real process kill. Preserve the existing database and packet formats. This is feasible as a compatibility implementation. A production switchover still needs candidate binaries, crash results and owner approval of the architecture changes below.

The source tree is much larger than its contribution to the shipped graph. A controlled CLI build that externalized all seven packages dropped **451 inputs and 2,000,591 emitted JS bytes**. TypeBox, Zod and the QuickJS WASM asset survived. A working port will add back journal, tool, validation and provider code. No measurement here establishes its net binary size, startup CPU or resident memory.

Native production inference remains the owner’s ChatGPT subscription. OpenAI Responses has a production caller. Anthropic Messages and Google Generative AI can each have an independently lazy, pure wire codec qualified with recordings. The live consumer products for those vendors enter through their installed, unmodified CLIs under AD-46. A native network adapter to either vendor’s commercial API would require a different owner decision.

## Revision and source census

Hudson checkout `ee847b2dd45fa25a217b95d572878b5c93648827` included local edits. Bun reported `1.4.6-canary.1+dac8e3b0f` on macOS arm64. The extracted Pi reference passed the tree and lockfile digest checks for `e56d35ce5eceedfa16eaf13a5f01a1f7b7271253`. The package-pin check matched all seven 1.5.2 tarballs. A Git lookup from the extracted directory walks up to Hudson. The Pi identity comes from the verified tree hash. [Source pin](../../../config/pi-source.json) · [Reference verifier](../../../scripts/pi-reference.ts) · [Package manifest](../../../packages/runner/vendor/pi/manifest.json)

| Package | Tree files | src TS | TS LOC | Tar files | Tar bytes | Matched files / LOC | Unmatched files / LOC |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [chord](../../../.reference/pi/packages/chord/src) | 1054 | 315 | 66,984 | 1334 | 3,517,689 | 24 / 7,151 | 291 / 59,833 |
| [ai](../../../.reference/pi/packages/ai/src) | 478 | 211 | 29,110 | 886 | 889,179 | 64 / 12,488 | 147 / 16,622 |
| [codemode](../../../.reference/pi/packages/codemode/src) | 35 | 17 | 3,051 | 66 | 106,750 | 12 / 2,611 | 5 / 440 |
| [durable](../../../.reference/pi/packages/durable/src) | 299 | 103 | 35,802 | 411 | 1,102,518 | 76 / 27,336 | 27 / 8,466 |
| [env](../../../.reference/pi/packages/env/src) | 48 | 9 | 2,575 | 41 | 91,317 | 8 / 2,033 | 1 / 542 |
| [schema](../../../.reference/pi/packages/schema/src) | 260 | 43 | 4,852 | 176 | 144,582 | 41 / 4,715 | 2 / 137 |
| [telemetry](../../../.reference/pi/packages/telemetry/src) | 20 | 8 | 1,630 | 34 | 51,837 | 4 / 1,145 | 4 / 485 |

The seven package directories contain 2,194 regular files, including tests, docs and build inputs. **706 files / 144,004 LOC** is the narrower `src/**/*.ts` census, counting physical LF bytes including declarations, blank lines and comments. The archives contain 2,948 regular members, 5,903,872 compressed bytes and 23,155,200 uncompressed file bytes. The Rust sandbox peer sits outside the TS denominator.

A source path matches when its relative name with `.ts` replaced by `.js` occurs under that package’s `dist/` in any of the three baseline metafiles. This identified 229 matched files / 57,479 LOC and 477 unmatched / 86,525 LOC. Unmatched sources include erased types, other worker entries, oracle code and behavior explicitly requested for the new design. Matched barrels can pull in unused code. Use this census to locate work, then apply the semantic dispositions below.

## Bundle measurements

Each entry was built separately in memory, twice, with the actual Hudson Bun plugins, ESM, target Bun, default splitting, no minification and no compilation. The second build set `external: ["@earendil-works/*"]`. It leaves unresolved runtime package requirements. These three graphs overlap. Each row describes a single JS entry, excluding the Bun runtime and separate release worker entries. [Bundler and embedded worker checks](../../../scripts/binary-graph.ts)

| Entry | Metafile inputs, baseline → external | Static reachable¹ | Emitted JS bytes, baseline → external | Inputs removed | JS removed, bytes / MiB |
| --- | --- | --- | --- | --- | --- |
| [CLI](../../../apps/cli/src/main.ts) | 5324 → 4873 | 2 | 25,703,384 → 23,702,793 | 451 | 2,000,591 / 1.908 |
| [Work runner](../../../packages/runner/src/work-runner.ts) | 2588 → 2166 | 1784 | 8,559,166 → 6,781,671 | 422 | 1,777,495 / 1.695 |
| [Daemon](../../../packages/host/src/daemon/index.ts) | 3351 → 2998 | 3009 | 12,485,374 → 11,397,339 | 353 | 1,088,035 / 1.038 |

¹ Static reachability walks only non-external, non-dynamic import edges from the specified entry. CLI startup statically reaches just the dispatcher and argument parser. The separately bundled work-runner is a different root from the runner dispatch budget. CLI and work runner emitted a second 637,405-byte QuickJS WASM asset in both builds. The daemon entry emitted JS alone.

| Dependency | CLI removed inputs / source bytes | Work runner | Daemon |
| --- | --- | --- | --- |
| `@earendil-works/pi-durable` | 76 / 964,349 | 70 / 848,864 | 31 / 338,267 |
| `@earendil-works/chord` | 24 / 238,681 | 23 / 236,976 | 17 / 193,867 |
| `@earendil-works/pi-env` | 8 / 70,992 | 6 / 63,852 | 0 / 0 |
| `@earendil-works/pi-ai` | 66 / 432,285 | 46 / 293,604 | 38 / 277,477 |
| `@earendil-works/pi-schema` | 41 / 198,372 | 41 / 198,372 | 41 / 198,372 |
| `@earendil-works/pi-telemetry` | 4 / 16,893 | 4 / 16,893 | 4 / 16,893 |
| `openai` | 199 / 982,350 | 199 / 982,350 | 199 / 982,350 |
| `partial-json` | 2 / 11,225 | 2 / 11,225 | 2 / 11,225 |
| `@earendil-works/pi-codemode` | 12 / 91,405 | 12 / 91,405 | 2 / 15,327 |
| `@silvia-odwyer/photon` | 1 / 139,647 | 1 / 139,647 | 0 / 0 |
| `diff` | 14 / 52,124 | 14 / 52,124 | 19 / 78,584 |
| `quickjs-wasi` | 4 / 135,823 | 4 / 135,823 | 0 / 0 |

Per-package counts are the actual **difference between input key sets**. The OpenAI SDK’s 982,350 input bytes (959.33 KiB) contributed 619,613 attributed CLI output bytes. Photon’s entry here is JS glue. The image worker has a separate WASM requirement. Anthropic AI SDK, Google GenAI, AWS SDK and Smithy had zero inputs across all three baselines. Their removal from the supported inventory has zero measured module saving here. The Anthropic sandbox runtime has an independent consumer. Four QuickJS glue modules disappear in this experiment while the direct Hudson WASM asset survives.

| Independent schema dependency | CLI inputs / input bytes / attributed JS | Work runner | Daemon |
| --- | --- | --- | --- |
| typebox | 664 / 856,262 / 319,577 | 664 / 856,262 / 319,436 | 664 / 856,262 / 319,453 |
| zod | 41 / 657,945 / 415,222 | 38 / 619,246 / 345,916 | 40 / 619,774 / 351,461 |

TypeBox has a Hudson agent importer in each graph. Zod has direct protocol, application and third-party importers. R24 can replace first-party schemas. Eliminating the remaining third-party dependencies requires its own graph measurement. [TypeBox consumer](../../../packages/agent/src/scm/publish.ts) · [Protocol schema owner](../../../packages/protocol/src/schema.ts)

Reproduce the bundle pair from the checkout in Bun with `--no-env-file`. To reproduce the package attribution, group input keys present only in the first metafile by the package name after the last `node_modules/`, retaining scopes. Sum `inputs[path].bytes` for source weight. Use the entry output’s `inputs[path].bytesInOutput` for attributed JS, which excludes bundler overhead.

```ts
import { buildWithPinnedImports } from "./scripts/binary-graph.ts"
for (const entry of ["apps/cli/src/main.ts", "packages/runner/src/work-runner.ts", "packages/host/src/daemon/index.ts"]) {
  for (const external of [[], ["@earendil-works/*"]]) {
    const b = await buildWithPinnedImports({ entrypoints: [entry], target: "bun", format: "esm", metafile: true, external })
    if (!b.success) throw new Error(b.logs.map(log => log.message).join("\n"))
    console.log(entry, external, Object.keys(b.metafile.inputs).length, b.outputs.map(file => [file.path, file.size]))
  }
}
```


### Full per-package graph weights

Each cell lists baseline module inputs / source bytes / bytes attributed to the **primary JS output** by Bun. The WASM file loader can assign zero source bytes to an asset graph node while still emitting the separate file. `diff` illustrates why graph presence and actual removability require separate counts. The CLI contains 19 inputs from that package and the externalized build removes 14 of them.

| Package | CLI | Work runner | Daemon |
| --- | --- | --- | --- |
| `@earendil-works/chord` | 24 / 238,681 / 166,667 | 23 / 236,976 / 160,734 | 17 / 193,867 / 52,947 |
| `@earendil-works/pi-ai` | 66 / 432,285 / 302,316 | 46 / 293,604 / 182,365 | 38 / 277,477 / 139,139 |
| `@earendil-works/pi-codemode` | 12 / 91,405 / 46,410 | 12 / 91,405 / 46,397 | 2 / 15,327 / 242 |
| `@earendil-works/pi-durable` | 76 / 964,349 / 631,101 | 70 / 848,864 / 542,604 | 31 / 338,267 / 99,658 |
| `@earendil-works/pi-env` | 8 / 70,992 / 51,468 | 6 / 63,852 / 46,982 | 0 / 0 / 0 |
| `@earendil-works/pi-schema` | 41 / 198,372 / 104,954 | 41 / 198,372 / 104,892 | 41 / 198,372 / 104,825 |
| `@earendil-works/pi-telemetry` | 4 / 16,893 / 2,444 | 4 / 16,893 / 2,437 | 4 / 16,893 / 1,628 |
| `@silvia-odwyer/photon` | 1 / 139,647 / 20,162 | 1 / 139,647 / 20,117 | 0 / 0 / 0 |
| `diff` | 19 / 78,584 / 27,852 | 19 / 78,584 / 27,834 | 19 / 78,584 / 27,850 |
| `openai` | 199 / 982,350 / 619,613 | 199 / 982,350 / 619,539 | 199 / 982,350 / 618,534 |
| `partial-json` | 2 / 11,225 / 8,533 | 2 / 11,225 / 8,455 | 2 / 11,225 / 8,455 |
| `quickjs-wasi` | 5 / 135,823 / 2,248 | 5 / 135,823 / 2,245 | 0 / 0 / 0 |
| `typebox` | 664 / 856,262 / 319,577 | 664 / 856,262 / 319,436 | 664 / 856,262 / 319,453 |
| `zod` | 41 / 657,945 / 415,222 | 39 / 619,423 / 345,950 | 40 / 619,774 / 351,461 |

## What Hudson should own

| Package | Production disposition | What pays for retaining it |
| --- | --- | --- |
| Chord | Port the delta algorithm and absorb JSON, watch, output, SQL and telemetry semantics. | Existing readers and writers must exchange identical operations. Bounded output and observers are visible behavior. |
| Durable | Port the SQLite journal and execution state machine to store and runner. | Thread continuity, exact tool recovery, historical forks, signal delivery, projections and moves. |
| AI | Port three independently loaded wire families. Absorb estimation, overflow and replay; remove the generic vendor registry and SDKs. | SIWC Responses production inference, model-visible transcript parity and recorded protocol compatibility. |
| Schema | Elide the package. Absorb required validation and schema emission into R24. | Unknown-field retention, tool parameter semantics and strict replay bytes. |
| Codemode | Port the protocol, host and declaration renderer. Keep lazy QuickJS WASM. | Existing script grammar, nested tools, replay journal and interruption budget. |
| Env | Elide the package boundary. Absorb filesystem and process contracts in runner/host and keep a compatible sandbox peer. | Remote tools, PTY, leases and existing sandbox images. |
| Telemetry | Elide Pi implementation. Absorb its exported data contracts into Hudson telemetry. | Historical local traces and metrics, compatible exports and propagation. |

### Chord

Source groups (files/LOC) — (root) 5/1,694 · context 1/161 · contracts 13/2,432 · data 8/614 · delta 7/3,969 · documents 13/2,467 · host 45/14,311 · jobs 10/2,570 · link 12/2,235 · node 72/14,627 · react 3/213 · registries 7/901 · remote 10/4,000 · sqlite 6/520 · state 8/1,142 · store 45/9,403 · surfaces 18/1,886 · sync 8/1,283 · telemetry-ingest 5/744 · telemetry-sqlite 4/479 · tui 8/771 · web 7/562.

Retain delta tracking/diff, immutable apply, streamed text operations, bounded pending updates and stateful encoding/decoding. The pure codec must be importable by both runner and client under the protocol dependency rules. Define the JSON value, copy/validation and bounded UTF-8 output primitives once. Keep the semantics of detach/end, slow consumers, published changes and the background context. Effect Scope can own live subscriptions. Do not serialize an Effect stream or context.

The application framework can go. `node`, `host`, `remote`, `link`, `surfaces`, `sync`, `web`, `react`, `tui`, `data`, `state`, `registries`, `jobs`, `documents` and the generic `store` form 274 files / 56,985 LOC. Durable’s Chord-root symbols for series, documents and tables largely belong to its *alternative* StoreStorage. Its registry reader uses the Chord registry value type. Use native registry snapshot/notification, durable ownership and document address contracts. There is no need for a second Chord node, job scheduler or document database. The CLI graph matches 24 of 315 source paths. That supports a large reduction in scope; it cannot price an exact 90% net LOC cut.

`context` carries cancellation and telemetry. `sqlite` supplies low-level migrations, schema naming and executor types. `telemetry-ingest` and `telemetry-sqlite` have direct Hudson consumers. The CLI even reaches Chord contract modules. Remove these package exports only as the corresponding native SQL and telemetry readers take over. [Registry adapter](../../../.reference/pi/packages/durable/src/harness/registry-reader.ts) · [Alternative store](../../../.reference/pi/packages/durable/src/storage/store) · [Hudson trace store](../../../packages/telemetry/src/traces.ts)

### Durable

Source groups (files/LOC) — (root) 11/2,828 · codemode 5/1,698 · env 5/2,316 · harness 25/12,417 · images 7/530 · session 7/4,676 · storage 22/6,163 · testing 8/3,444 · tool-search 2/112 · tools 11/1,618.

| Upstream subsystem | Native owner and retained behavior |
| --- | --- |
| Top-level definitions | Store owns branded IDs, records, pagination, document versions and transaction outcomes. Runner owns entries, versioned tasks, signals, timers, discovery, truncation and extension contracts. Flatten barrels. |
| `session` | Preserve serialized writer, commit queue, cached reads and invalidation, transaction-local drafts, immutable conversation tails, as-of lookup and fork initialization. A scoped fiber can schedule work, while SQLite remains the authority after process death. |
| `harness` | Runner owns agent configuration, hook registry/snapshots, scheduler/task graph, prompt and context assembly, model resolution, generation, compaction, parked tools, inbox placement, submissions, live partial changes, usage, transcript, view and observer publication. Keep committed hook and signal order, cohort batching and historical entry visibility. Port only the extension APIs actually used in the import ledger. |
| `storage/sqlite` | Store owns migrations, schema rendering, row codecs, statements, commit validation/aggregation, reads, scans and transaction/fence hooks. Keep Bun adapter and immutable open. Remove generic Cloudflare and alternate driver construction. |
| Other storage | Elide IndexedDB and generic Chord Store. Keep JSONL and memory as migration/test oracles until their direct importers and trace/fixture workflows have equivalents. Elide their production backends where no product entry selects them. Preserve any interchange file readers separately from an execution backend. |
| `tools`, `env` | Absorb data contracts for filesystem reads/writes, edits, output truncation, process status, image handoff, streams/line scanning, watches and cancellation. Keep file mutation serialization and actual Hudson tool names, dispatch, workspace scope and result shaping. Drop generic stock registrations only after checking each caller. |
| `images` | Keep MIME/size selection, EXIF orientation, bounded pixels, fit limits, byte accounting and decoder behavior. Keep the existing lazy Photon path or qualify a byte/visual-equivalent image worker. The externalized CLI omits JS that a working image processor still needs. |
| `codemode`, `tool-search` | Absorb durable run/journal/store documents, provider-visible declarations and discovery, nested call sequencing and replay. The VM adapter is distinct from the durable tool task. |
| `testing` | Keep separate conformance, commit-write, env and benchmark drivers as independent oracles during qualification. These 3,444 LOC are outside the production replacement. |

[Session and transaction sources](../../../.reference/pi/packages/durable/src/session) · [Harness](../../../.reference/pi/packages/durable/src/harness) · [Image worker](../../../packages/runner/src/image-worker.ts) · [Store conformance](../../../packages/store/test/storage-conformance.test.ts)

### AI and the three protocol families

Source groups (files/LOC) — (root) 21/4,056 · api 44/14,070 · auth 19/3,820 · compat 1/49 · providers 98/4,027 · utils 28/3,088.

Use a closed vendor selection with three literal dynamic imports. Each adapter owns its wire request encoder and incremental event decoder. Keep the shared transcript types and parser independent of all adapters. The replay Layer accepts cassette streams with an injected clock. Only the SIWC Layer supplies native production HTTP or an eligible continuation socket. The external CLI drivers remain separate processes with their own sign-in, supported tool surfaces, event formats and admission rules. An SDK-free implementation can still violate AD-46 if it sends a raw request to a commercial vendor endpoint. The transport is the authorization boundary.

| Family and pinned source | Keep in a native codec | Elide or absorb |
| --- | --- | --- |
| [OpenAI Responses](../../../.reference/pi/packages/ai/src/api/openai-responses.ts), [shared conversion and stream](../../../.reference/pi/packages/ai/src/api/openai-responses-shared.ts) | Encode message roles/items, tool declarations/results and call IDs, instructions, reasoning, cache and strict tool fields. Consume indexed output item and content-part events, text/reasoning/argument fragments, completed, incomplete and failed responses. Preserve streamed partials, usage/cache detail, stop classification and terminal identity. Compare outbound bytes and parsed events against the real Hudson subscription adapter. | Replace the SDK object, auth conversion and stream wrapper. Keep Hudson’s model/epoch choice, field negotiation, request finalizer, admission, usage journal, suspension and retry ownership. The active factory uses `openai-responses.lazy`; `openai-codex-responses` is a different upstream adapter, and the external codex CLI is a different harness. No generic Completions, API-key Decisions or Azure path. |
| [Anthropic Messages](../../../.reference/pi/packages/ai/src/api/anthropic-messages.ts) | Map system blocks, model-visible role sequence, cache controls, thinking and tool use/result IDs. Replay message start/delta/stop, indexed content block start/delta/stop, partial tool JSON, thinking/signature fragments, stop reason, input/cache/output usage and error events. Preserve unknown data where records cross storage. | Elide SDK auth, key discovery, OAuth and its network client. Replay recordings through the pure codec; run a permitted live Claude session only via the external CLI and its own events. |
| [Google Generative AI](../../../.reference/pi/packages/ai/src/api/google-generative-ai.ts), [shared conversion](../../../.reference/pi/packages/ai/src/api/google-shared.ts) | Encode contents/parts, system instruction, function declarations, function responses, thinking config and tool choice. Decode streamed candidate parts, thought signatures, function calls/IDs, finish reason, usageMetadata including thought and cached tokens. Preserve deterministic recovery when IDs are absent. | Elide Google SDK, project discovery, ADC and Vertex. Qualify the wire codec with recordings. The Antigravity CLI remains responsible for the supported live consumer session. |

For all three, scope reader disposal and abort propagation to the attempt. Split UTF-8 characters, CRLF, multiline data, blank lines and multiple SSE events per chunk must survive arbitrary network chunking. Cover malformed/truncated finals, pending-read interruption, tools whose arguments cross chunks, missing usage versus zero usage, and a terminal event followed by trailing input. Reuse one incremental traversal. Avoid multiplying a request with both provider and harness retries. Keep response fields used by strict replay and usage accounting, including partial loss on restart. [Subscription adapter](../../../packages/inference/src/models/index.ts) · [Response observer](../../../packages/inference/src/responses/observer.ts) · [Harness and inference blueprint](../03-effect-architecture/02-agent-runner-inference-and-harnesses.md)

Keep the selected OpenAI template’s thinking levels, tool flags and compatibility fallback plus Hudson’s server-returned model catalog, model pins and cache/price facts. Model template choice affects a previously persisted pin. Retain transcript declarations, tool validation, argument JSON streaming, token estimates, overflow classification, retry classes, client identity and provider-session cleanup semantics as small native functions. Port `providers/faux` behavior into replay/testkit (including tool calls, partials, deferred polling, cancellation and zero cost). Keep selected Anthropic/Google model facts only where their codecs need them. Elide `providers/all`, unrelated generated catalogs, all other providers including Bedrock, Vertex, Mistral, Groq, xAI, OpenRouter, Azure and any generic local/Ollama-compatible route. Remove image-generation registries, generic auth stores, API-key environment discovery, OAuth loaders, CLI, proxy and retry wrappers after native consumers take over. Preserve Hudson SIWC sign-in and its supported transport/proxy behavior. [Model catalog consumer](../../../packages/inference/src/catalogue/model.ts) · [Estimation and overflow helpers](../../../.reference/pi/packages/ai/src/utils) · [Local replay](../../../packages/inference/src/replay.ts)

### Schema

Source groups (files/LOC) — (root) 12/3,170 · formats 31/1,682. Elide the general library and the TypeBox-compatibility typing facade. R24 owns authored Effect schemas, strict closed tool arguments, passthrough stored/forwarded records, open discriminants and deterministic emitted JSON Schema. Arbitrary incoming MCP schemas are data. Support their actual accepted JSON Schema dialect, local references, unions, formats and required/optional semantics. Preserve explicit coercion versus plain validation, invalid-schema handling and human-facing issue paths. A static TypeScript type or a generated schema emitter alone cannot check a schema supplied by a remote MCP at runtime. Run differential fixture inputs against Pi’s compiled validator and compare the emitted provider request bytes. [Pinned validator](../../../.reference/pi/packages/schema/src/validator.ts) · [MCP boundary](../../../packages/agent/src/discovery/mcp-schema.ts)

### Codemode

Source groups (files/LOC) — (root) 9/990 · runtime 8/2,061. Agent owns declaration rendering, identifiers, source grammar, prelude, output/store limits, VM setup and tool dispatch. Runner owns durable nested-call identity and journal ordering. Preserve host/worker exchange, per-run identity, interrupt budget, batch/reply correlation, interruption of pending calls, per-execution VM isolation and pooled-worker cleanup. Load QuickJS WASM only when a script runs. Keep the embedded asset available offline. Discard Cloudflare loader/declarations and unused alternate host paths after scripted worker parity. A source graph without the worker can look smaller while the compiled product no longer runs scripts. [Worker](../../../packages/agent/src/codemode-worker.ts) · [WASM loader](../../../packages/agent/src/codemode/wasm.ts) · [Pinned protocol](../../../.reference/pi/packages/codemode/src/runtime/protocol.ts)

### Env

Source groups (files/LOC) — (root) 9/2,575. The two src call sites use `Connection`, `RemoteExecutionEnv`, `openProcess` and `openTerminal`. Port the authenticated stdio framing, correlated replies, typed filesystem errors/listing/watch, bounded stream windows, process output, PTY resize, signal, exit status and disconnect cleanup exercised by the local tools proxy. Store owns durable workspace references, runner owns tool sessions, host owns sandbox placement and lifecycle. The host builds and launches the separate Rust `pi-env serve` binary (17 Rust files / 5,780 physical LOC, including build.rs) in its Docker tools image. Removing the npm tarball alone will leave that dependency in production. Keep the peer contract during rollout and replace or explicitly retain the licensed binary. Elide upstream SSH deployment/key-management convenience unless a product caller proves otherwise. [Runner mount](../../../packages/runner/src/mounts/sandbox-tools.ts) · [Process and terminal](../../../packages/runner/src/mounts/tools-command.ts) · [Image build](../../../packages/host/src/sandboxes/tools/image/build.sh) · [Host launch](../../../packages/host/src/sandbox/docker.ts)

### Telemetry

Source groups (files/LOC) — (root) 5/1,217 · testing 3/413. Replace Pi context/noop, typed span/metric starters, memory recorder and render/test facade. Carry stable schema names, units, counter versus up/down versus histogram, buckets, trace/span/parent identities, links, transient and retained attributes, propagation headers and observer disposal. Bridge `Effect.withSpan` and `Metric` to Hudson’s local storage and exporters once. Keep the historical telemetry DB reader and OTLP compatibility corpus. Flushing metrics cannot delay a durable commit or cause a retry of its effects. [Telemetry implementation](../../../packages/telemetry/src) · [OTLP compatibility](../../../packages/telemetry/test/otlp-pi-compatibility.test.ts)

### Gross source elision versus net savings

| Package | Explicit omit candidates, files / source LOC | Scope of the calculation |
| --- | --- | --- |
| chord | 274 / 56,985 | The fifteen whole framework directories enumerated above. |
| durable | 9 / 2,623 | storage/store, IndexedDB, Cloudflare SQLite and Cloudflare image support. |
| ai | 138 / 15,200 | All auth, nonselected provider descriptors and nonselected API files. Keep descriptor paths starting anthropic, google., openai., faux, model-schema, schema-builders, compat-schema for review. In api retain openai-responses*, openai-prompt-cache, anthropic-messages*, google-generative-ai*, google-shared, transform-messages, strict-tool-limits, simple-options and lazy.ts for review. |
| schema | 0 / 0 | All 4,852 LOC move out of runtime dependency scope. Required validation needs replacement, so none claimed here as pure elision. |
| codemode | 2 / 94 | Cloudflare loader and its declarations. |
| env | 1 / 542 | ssh.ts only. Peer and remote environment behavior need replacement. |
| telemetry | 0 / 0 | Required wire and measurement behavior moves to telemetry, so no pure elision claimed. |

These named omit candidates cover **424 files / 75,444 upstream TS LOC** under the proposed design. This is a gross source-scope decision, including out-of-graph code, and overlaps the unmatched-path census. It assumes any shared behavior in omitted provider files has been accounted for in a retained owner. Removing all seven npm packages would retire 144,004 upstream reference LOC from production dependency scope. Their archives, reference tests and replacement source have different accounting. Do not add importer LOC to either figure or subtract it from the current Hudson checkout.

## The cost of the external API

| Hudson package | All direct importers | src direct importers | Physical LOC in those src files | Static import/export declaration lines¹ | src Chord context importers |
| --- | --- | --- | --- | --- | --- |
| runner | 229 | 187 | 47,324 | 998 | 111 |
| agent | 244 | 138 | 31,335 | 644 | 53 |
| inference | 44 | 15 | 4,388 | 50 | 0 |
| store | 43 | 23 | 8,449 | 90 | 11 |
| protocol | 0 | 0 | 0 | 0 | 0 |
| telemetry | 27 | 18 | 3,884 | 50 | 0 |
| host | 2 | 0 | 0 | 0 | 0 |

¹ Count distinct physical lines spanned by top-level import and re-export declarations whose source starts with the Pi scope, once per file. This excludes dynamic and inline type expressions from the line measure but includes them in the importer count. In the seven requested packages this gives **1,832 lines of declaration syntax** in **381 src files**, containing **95,380 total lines**. The former measures syntax tied to the dependency. Neither figure measures the eventual diff. Native imports, typed schemas and interruption handling will still cost lines. Host’s indirect bundle cost is real even though its src directory had zero direct AST imports.

Static imported-binding references provide a second, narrower measure of the context seam. Babel scope analysis on the production files attributed the following references to the actual named Chord import, including local aliases. “Lines” counts distinct source lines containing those references within each file. Type annotations have incomplete binding coverage in this analysis and are excluded from the interpretation. A line can contain both `BACKGROUND_CONTEXT` and the call that wraps it. The counts overlap the source totals above.

| Package | withAbortSignal | withoutAbortSignal | withTelemetry | BACKGROUND_CONTEXT | Lines incl. other bound references |
| --- | --- | --- | --- | --- | --- |
| runner | 109 | 4 | 1 | 155 | 179 |
| agent | 25 | 6 | 0 | 17 | 37 |
| store | 2 | 1 | 0 | 27 | 28 |

| Measured seam | Work that can disappear | Contract the native owner must keep |
| --- | --- | --- |
| Store, [thread-storage.ts](../../../packages/store/src/thread-storage.ts), 1,349 LOC | Fourteen one-line bound method forwards from `mintId` through `close`. Store can directly own the read API. Two asynchronous contexts transport information across the external SQL interface. | Fenced transaction, grouped reads, search insert projection, branch and root-profile mirrors, repairable blob references after commit, immutable readers, close sequence and recovery. Preserve the outcome even when API indirection disappears. |
| Inference, [models/index.ts](../../../packages/inference/src/models/index.ts), 382 LOC and [observed-stream.ts](../../../packages/inference/src/models/observed-stream.ts), 331 | Adapting Pi’s provider/model/stream interfaces, translating a subscription bearer into an SDK field named `apiKey`, re-emitting model events to an observer. | Same-origin subscription request restriction, issued credential generation, field and identity checks, terminal classification, usage receipts, exact cache prefix and retry ownership. |
| Schema, [mcp-schema.ts](../../../packages/agent/src/discovery/mcp-schema.ts), 30 LOC | Adapter around `compile` and protocol JSON validation. | Bound schema depth, behavior on malformed schemas, dynamic JSON-schema support and tool-result diagnostics. |
| Telemetry, [pi-adapter.ts](../../../packages/telemetry/src/pi-adapter.ts), 94 LOC | Wrapping counters, up/down counters and histograms to observe Pi recorder calls. | Immutable snapshots of attributes, unit, description, bucket boundaries, optional trace carrier, finite values, scope-specific observer lifetime and existing failure isolation. |
| Agent code-mode, [catalog-bridge.ts](../../../packages/agent/src/codemode/catalog-bridge.ts), 557 LOC and [progress.ts](../../../packages/agent/src/codemode/progress.ts), 980 | Pi-specific definition and callback plumbing. | Catalog identity, qualified names and output signatures shown to the model, nested tool receipts, progress and restart behavior. |
| Runner, [external/documents.ts](../../../packages/runner/src/external/documents.ts), 215 LOC and [submission-watch.ts](../../../packages/runner/src/submission-watch.ts), 152 | External library’s token, watcher and transaction API ceremony. | Persisted external harness event identities, typed document scope, projection order, detach and observer semantics. |

Context adaptation is spread across agent (53), client (1), policy (9), project (15), runner (111), store (11), testkit (1). Slot in native Effect services at owner boundaries. Translate interruption only at foreign calls, preserve composed parent/child abort, and mask cancellation only for mandatory release. Wrapping every old Promise in Effect would retain most of this cost and add scheduling. The exact number of LOC that exists *only* because Pi is external is a counterfactual. The observed forwarding and import syntax above is identifiable today. A behavior-equivalent replacement diff is required to price the rest.

## Durable storage contract

**A port must first open an existing thread without changing its bytes.** The read-only oracle and a writable resume on a disposable copy are distinct tests. Today’s Pi SQLite schema is **2** and Hudson’s thread schema is **3**. The Pi migration creates v1, then rebuilds tasks and its indexes in v2 to support sleeping. Hudson v2 adds four indexes and v3 adds nullable `st_interaction.membership_event`. The current comparator also handles historical v1/v2, an optional search projection, and thread-memory schemas 5 and 6 with page/schema components at 1. Component versions in `st_schema` are independent of the Pi version in `durable_schema`. The older 45-object report describes an earlier schema population. [Pi migrations](../../../.reference/pi/packages/durable/src/storage/sqlite/migrations.ts) · [Hudson migrations](../../../packages/store/src/thread-schema.ts) · [Current audit](../../../packages/store/test/schema-compatibility.ts)

For this atlas the installed pinned `SqliteStorage.open` ran against an in-memory Bun SQLite database. All 26 catalog objects exactly matched the Pi fixture by type, name, owning table and stored SQL, including null SQL on implicit indexes. Separately, the Hudson v1 DDL and actual v2/v3 migration statements were materialized in memory. The optional FTS and historical memory-v6 objects were then materialized from their checked fixtures. This **fixture-defined combination** yielded 54 tables, 45 indexes, 2 views and zero persistent triggers. Many valid threads lack the optional objects. Implicit indexes, WHERE predicates, constraints, STRICT, WITHOUT ROWID and foreign keys participate in compatibility. Full definitions are in the linked fixtures. [Pi catalog](../../../packages/store/fixtures/schema-v1.pi.json) · [Hudson v1](../../../packages/store/fixtures/schema-v1.ts) · [FTS](../../../packages/store/fixtures/search-schema-v2.json) · [Memory](../../../packages/store/fixtures/thread-memory-schema.json) · [Memory v6 changes](../../../packages/store/fixtures/thread-memory-schema-v6.json)

### Tables and columns

Rows below came from `pragma_table_xinfo` on that in-memory catalog, in physical column order. An asterisk marks a hidden virtual-table column. A column without a declared type is shown by name alone. Memory v5 lacks the v6 `writer_origin` columns on `mem_journal` and `mem_source`. Optional engine statistics are outside the application count. This Bun engine created `sqlite_stat1(tbl,idx,stat)` after ANALYZE. The comparator derives `sqlite_stat4` from the running engine where supported.

| Family | Object | Columns |
| --- | --- | --- |
| Pi | `conversations` | `id INTEGER`, `owner_conversation_id INTEGER`, `owner_task_id INTEGER`, `record TEXT` |
| Pi | `document_revisions` | `document_id INTEGER`, `seq INTEGER`, `kind TEXT`, `version INTEGER`, `content TEXT` |
| Pi | `documents` | `id INTEGER`, `kind TEXT`, `family INTEGER`, `key_value TEXT`, `scope_kind TEXT`, `owner_id INTEGER`, `created_at INTEGER`, `retired_at INTEGER`, `record TEXT` |
| Pi | `durable_metadata` | `singleton INTEGER`, `next_id TEXT`, `next_seq INTEGER` |
| Pi | `durable_schema` | `singleton INTEGER`, `version INTEGER` |
| Pi | `entries` | `id INTEGER`, `conversation_id INTEGER`, `head INTEGER`, `commit_seq INTEGER`, `record TEXT` |
| Memory | `mem_coverage` | `version INTEGER`, `created_at INTEGER`, `scope TEXT`, `stream TEXT`, `through TEXT`, `updated_at INTEGER` |
| Memory | `mem_entry` | `version INTEGER`, `id TEXT`, `scope TEXT`, `category TEXT`, `subject TEXT`, `text TEXT`, `why TEXT`, `how_to_apply TEXT`, `applies_when TEXT`, `avoid TEXT`, `area TEXT`, `valid_from INTEGER`, `valid_until INTEGER`, `status TEXT`, `retired_reason TEXT`, `pinned INTEGER`, `privacy TEXT`, `authority TEXT`, `revision INTEGER`, `derived_from TEXT`, `page_id TEXT`, `use_count INTEGER`, `last_used_at INTEGER`, `created_at INTEGER`, `updated_at INTEGER` |
| Memory | `mem_exclusion` | `version INTEGER`, `created_at INTEGER`, `updated_at INTEGER`, `scope TEXT`, `source_ref TEXT`, `subject TEXT`, `reason TEXT`, `at INTEGER`, `job_id TEXT` |
| Memory | `mem_forget` | `job_id TEXT`, `entry_id TEXT`, `scope TEXT`, `subject_hash TEXT`, `source_hashes TEXT`, `state TEXT`, `at INTEGER`, `completed_at INTEGER`, `retry_at INTEGER`, `attempts INTEGER` |
| Memory | `mem_forget_ack` | `job_id TEXT`, `target TEXT` |
| Memory | `mem_forget_target` | `job_id TEXT`, `target TEXT` |
| Memory | `mem_fts` | `subject`, `text`, `why`, `mem_fts*`, `rank*` |
| Memory | `mem_fts_config` | `k`, `v` |
| Memory | `mem_fts_data` | `id INTEGER`, `block BLOB` |
| Memory | `mem_fts_docsize` | `id INTEGER`, `sz BLOB` |
| Memory | `mem_fts_idx` | `segid`, `term`, `pgno` |
| Memory | `mem_journal` | `id TEXT`, `scope TEXT`, `candidate TEXT`, `quote TEXT`, `source TEXT`, `state TEXT`, `created_at INTEGER`, `writer_origin TEXT` |
| Memory | `mem_meta` | `created_at INTEGER`, `updated_at INTEGER`, `scope TEXT`, `version INTEGER`, `standing_bytes INTEGER`, `last_consolidated_at INTEGER`, `consolidation_state TEXT`, `consolidation_note TEXT` |
| Memory | `mem_op` | `seq INTEGER`, `op_id TEXT`, `scope TEXT`, `kind TEXT`, `entry_id TEXT`, `writer TEXT`, `reason TEXT`, `preimage TEXT`, `postimage TEXT`, `at INTEGER` |
| Memory | `mem_page` | `version INTEGER`, `created_at INTEGER`, `id TEXT`, `scope TEXT`, `title TEXT`, `kind TEXT`, `compiled TEXT`, `updated_at INTEGER` |
| Memory | `mem_page_change` | `seq INTEGER`, `delta TEXT` |
| Memory | `mem_page_line` | `version INTEGER`, `created_at INTEGER`, `updated_at INTEGER`, `page_id TEXT`, `at INTEGER`, `text TEXT`, `source TEXT`, `line_key TEXT` |
| Memory | `mem_private_read` | `request_id TEXT`, `entry_id TEXT`, `scope TEXT`, `reader TEXT`, `at INTEGER` |
| Memory | `mem_source` | `version INTEGER`, `created_at INTEGER`, `updated_at INTEGER`, `entry_id TEXT`, `revision INTEGER`, `kind TEXT`, `ref TEXT`, `surface TEXT`, `quote TEXT`, `at INTEGER`, `authority TEXT`, `origin TEXT`, `writer_origin TEXT` |
| Memory | `mem_tri` | `subject`, `text`, `mem_tri*`, `rank*` |
| Memory | `mem_tri_config` | `k`, `v` |
| Memory | `mem_tri_data` | `id INTEGER`, `block BLOB` |
| Memory | `mem_tri_docsize` | `id INTEGER`, `sz BLOB` |
| Memory | `mem_tri_idx` | `segid`, `term`, `pgno` |
| Memory | `mem_watermark` | `scope TEXT`, `subject TEXT`, `at INTEGER`, `authority TEXT` |
| Pi | `record_ids` | `id INTEGER`, `record_type TEXT` |
| Pi | `sqlite_sequence` | `name`, `seq` |
| Hudson | `st_blob` | `sha256 TEXT`, `bytes INTEGER`, `media_type TEXT`, `name TEXT`, `origin TEXT`, `width INTEGER`, `height INTEGER`, `created_ms INTEGER`, `expires_ms INTEGER` |
| Hudson | `st_blob_ref` | `entry_id INTEGER`, `sha256 TEXT`, `role TEXT` |
| Hudson | `st_carry` | `seq INTEGER`, `delivery_id TEXT`, `kind TEXT`, `payload TEXT`, `received_ms INTEGER`, `migration_id TEXT`, `applied_ms INTEGER` |
| Hudson | `st_command` | `cmd_id TEXT`, `conversation_id INTEGER`, `task_id INTEGER`, `call_id TEXT`, `mode TEXT`, `background INTEGER`, `host_id TEXT`, `boot_id TEXT`, `started_ms INTEGER`, `deadline_ms INTEGER`, `state TEXT`, `exit_code INTEGER`, `ended_ms INTEGER`, `out_bytes INTEGER`, `out_sha256 TEXT` |
| Hudson | `st_context` | `conversation_id INTEGER`, `prefix_epoch INTEGER`, `last_request_ms INTEGER`, `last_input_tokens INTEGER`, `last_cached_tokens INTEGER`, `est_ratio REAL`, `compactions INTEGER`, `last_compaction_ms INTEGER`, `last_compaction_method TEXT` |
| Hudson | `st_event` | `id INTEGER`, `at_ms INTEGER`, `kind TEXT`, `host_id TEXT`, `generation INTEGER`, `writer_epoch INTEGER`, `pi_seq INTEGER`, `detail TEXT` |
| Search | `st_fts` | `text`, `st_fts*`, `rank*` |
| Search | `st_fts_config` | `k`, `v` |
| Search | `st_fts_data` | `id INTEGER`, `block BLOB` |
| Search | `st_fts_docsize` | `id INTEGER`, `sz BLOB` |
| Search | `st_fts_idx` | `segid`, `term`, `pgno` |
| Hudson | `st_interaction` | `id TEXT`, `conversation_id INTEGER`, `kind TEXT`, `audience TEXT`, `status TEXT`, `revision INTEGER`, `task_id INTEGER`, `tool_call_id TEXT`, `wait INTEGER`, `urgency TEXT`, `payload TEXT`, `payload_digest TEXT`, `question_digest TEXT`, `default_value TEXT`, `created_ms INTEGER`, `expires_ms INTEGER`, `remind_ms INTEGER`, `resolution TEXT`, `resolved_by TEXT`, `resolved_via TEXT`, `resolved_ms INTEGER`, `answer_id TEXT`, `delivered_ms INTEGER`, `membership_event INTEGER` |
| Hudson | `st_placement` | `singleton INTEGER`, `generation INTEGER`, `host_id TEXT`, `state TEXT`, `since_ms INTEGER`, `migration_id TEXT`, `peer_host_id TEXT`, `deadline_ms INTEGER`, `manifest_sha256 TEXT` |
| Hudson | `st_requires` | `name TEXT`, `min_version TEXT` |
| Hudson | `st_runtime` | `singleton INTEGER`, `open_count INTEGER`, `clean_close INTEGER`, `opened_ms INTEGER`, `closed_ms INTEGER`, `next_wake_ms INTEGER`, `busy INTEGER`, `runner_version TEXT`, `pi_durable_version TEXT`, `sqlite_version TEXT`, `platform TEXT`, `durability TEXT`, `last_quick_check_ms INTEGER` |
| Hudson | `st_schema` | `component TEXT`, `version INTEGER` |
| Hudson | `st_state` | `singleton INTEGER`, `lifecycle TEXT`, `title TEXT`, `title_source TEXT`, `active_conversation_id INTEGER`, `project_id TEXT`, `staff_id TEXT`, `role TEXT`, `inference_profile_id TEXT`, `compaction_profile TEXT`, `work_kind TEXT`, `access_json TEXT`, `pinned INTEGER`, `pinned_ms INTEGER`, `pin_order_key TEXT`, `last_input_ms INTEGER`, `latest_run TEXT`, `archived_ms INTEGER`, `last_visited_ms INTEGER`, `updated_ms INTEGER` |
| Hudson | `st_thread` | `singleton INTEGER`, `thread_id TEXT`, `account_id TEXT`, `kind TEXT`, `created_ms INTEGER`, `created_host_id TEXT`, `forked_from_thread_id TEXT`, `forked_from_conversation_id INTEGER`, `forked_from_entry_id INTEGER`, `forked_from_generation INTEGER`, `forked_from_sha256 TEXT`, `continues_thread_id TEXT`, `parent_thread_id TEXT` |
| Hudson | `st_workspace` | `conversation_id INTEGER`, `kind TEXT`, `host_path TEXT`, `repo_url TEXT`, `repo_commit TEXT`, `repo_branch TEXT`, `workspace_ref TEXT` |
| Pi | `submissions` | `id INTEGER`, `conversation_id INTEGER`, `request_id TEXT`, `status TEXT`, `record TEXT` |
| Pi | `tasks` | `id INTEGER`, `conversation_id INTEGER`, `kind TEXT`, `status TEXT`, `abort_requested INTEGER`, `background INTEGER`, `record TEXT` |
| Memory | `mem_active` (view) | `rid INTEGER`, `id TEXT`, `subject TEXT`, `text TEXT`, `why TEXT` |
| Search | `st_fts_source` (view) | `entry_id INTEGER`, `conversation_id INTEGER`, `kind`, `text` |

### Indexes and triggers

| Owner | Index | Indexed expression / predicate |
| --- | --- | --- |
| `conversations` | `conversations_by_owner_conversation` | `conversations (owner_conversation_id, id)` |
| `conversations` | `conversations_by_owner_task` | `conversations (owner_task_id, id)` |
| `document_revisions` | `document_revisions_by_kind` | `document_revisions (document_id, kind, seq DESC)` |
| `documents` | `documents_by_address` | `documents (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)` |
| `documents` | `documents_by_scope` | `documents (scope_kind, owner_id, id)` |
| `documents` | `documents_by_scope_kind` | `documents (scope_kind, owner_id, kind, id)` |
| `entries` | `entries_by_conversation` | `entries (conversation_id, id DESC)` |
| `entries` | `entry_heads_by_conversation` | `entries (conversation_id, id DESC) WHERE head IS NOT NULL` |
| `mem_entry` | `mem_active_retention_rank` | `mem_entry(scope,(CASE WHEN pinned THEN 99 WHEN category='recent' THEN 0 WHEN category='references' THEN 1 WHEN category='operations' THEN 2 WHEN category='lessons' THEN 3 WHEN category='people' THEN 4 ELSE 90 END) DESC,coalesce(last_used_at,0) DESC,id DESC) WHERE status='active'` |
| `mem_exclusion` | `mem_exclusion_job` | `mem_exclusion(job_id,scope) WHERE job_id IS NOT NULL` |
| `mem_exclusion` | `mem_exclusion_key` | `mem_exclusion(scope,source_ref,subject)` (unique) |
| `mem_forget` | `mem_forget_due` | `mem_forget(retry_at,at,job_id) WHERE state='pending'` |
| `mem_entry` | `mem_lineage` | `mem_entry(derived_from) WHERE derived_from IS NOT NULL` |
| `mem_op` | `mem_op_entry` | `mem_op(entry_id,seq)` |
| `mem_source` | `mem_source_ref` | `mem_source(ref,entry_id)` |
| `mem_entry` | `mem_subject` | `mem_entry(scope, subject) WHERE status = 'active'` (unique) |
| `mem_page_line` | `memory_page_line_key` | `mem_page_line(line_key) WHERE line_key IS NOT NULL` (unique) |
| `document_revisions` | `sqlite_autoindex_document_revisions_1` | Implicit index from table constraint. |
| `mem_coverage` | `sqlite_autoindex_mem_coverage_1` | Implicit index from table constraint. |
| `mem_entry` | `sqlite_autoindex_mem_entry_1` | Implicit index from table constraint. |
| `mem_forget` | `sqlite_autoindex_mem_forget_1` | Implicit index from table constraint. |
| `mem_forget_ack` | `sqlite_autoindex_mem_forget_ack_1` | Implicit index from table constraint. |
| `mem_journal` | `sqlite_autoindex_mem_journal_1` | Implicit index from table constraint. |
| `mem_meta` | `sqlite_autoindex_mem_meta_1` | Implicit index from table constraint. |
| `mem_op` | `sqlite_autoindex_mem_op_1` | Implicit index from table constraint. |
| `mem_page` | `sqlite_autoindex_mem_page_1` | Implicit index from table constraint. |
| `mem_private_read` | `sqlite_autoindex_mem_private_read_1` | Implicit index from table constraint. |
| `mem_watermark` | `sqlite_autoindex_mem_watermark_1` | Implicit index from table constraint. |
| `st_carry` | `sqlite_autoindex_st_carry_1` | Implicit index from table constraint. |
| `st_interaction` | `sqlite_autoindex_st_interaction_1` | Implicit index from table constraint. |
| `st_interaction` | `sqlite_autoindex_st_interaction_2` | Implicit index from table constraint. |
| `st_blob_ref` | `st_blob_ref_by_blob` | `st_blob_ref (sha256)` |
| `st_command` | `st_command_call` | `st_command (call_id)` |
| `st_command` | `st_command_state` | `st_command (state)` |
| `st_event` | `st_event_kind` | `st_event (kind, id)` |
| `st_interaction` | `st_interaction_conversation` | `st_interaction (conversation_id, created_ms)` |
| `st_interaction` | `st_interaction_open` | `st_interaction (status, expires_ms) WHERE status = 'open'` |
| `submissions` | `submissions_by_conversation` | `submissions (conversation_id, id)` |
| `submissions` | `submissions_by_request` | `submissions (conversation_id, request_id)` |
| `submissions` | `submissions_by_status` | `submissions (status, id)` |
| `tasks` | `tasks_by_abort_requested` | `tasks (abort_requested, id)` |
| `tasks` | `tasks_by_background` | `tasks (background, id)` |
| `tasks` | `tasks_by_conversation` | `tasks (conversation_id, id)` |
| `tasks` | `tasks_by_kind` | `tasks (kind, id)` |
| `tasks` | `tasks_by_status` | `tasks (status, id)` |

There is no persistent trigger on the Pi tables in the canonical schema. FTS is special: `withThreadSearchWrites` recognizes the exact `INSERT INTO entries (id, conversation_id, head, commit_seq, record) ` prefix and distinguishes SELECT-batched and VALUES inserts. A native writer that renames columns or changes whitespace could silently omit a search update while inserting a valid entry. Replace this coupling with an explicit projection in the same transaction and compare search results, snippets and retained source rows across old and new writers. The external-content view derives text from JSON, including bounded tool output. [FTS writer and source view](../../../packages/store/src/thread-search.ts)

### Current writer and fixture divergence

The schema comparator has a concrete coverage gap. The project-owned `installThreadMemory` runs memory migrations **through 11**, whereas the independent schema audit expects 5 or 6. A thread metadata patch with a request ID can also create `st_metadata_requests`. An ordered visit creates `st_visit_order`. These objects are outside the historical fixture catalogs above. Dropping them on import would lose request idempotency or visit ordering. [Live memory installer](../../../packages/project/src/memory/schema.ts) · [Memory version history](../../../packages/project/src/memory/store.ts) · [Metadata writer](../../../packages/store/src/patch-thread.ts) · [Request ledger DDL](../../../packages/shared/src/sql.ts)

I materialized the live installer and applied a dated visit patch with a valid UUIDv7 request ID to the same in-memory base/FTS schema. This combination has **129 objects** (71 tables, 55 indexes, 3 views, 0 persistent triggers). Relative to the 101-object v6 fixture combination it adds 28 names and changes six definitions. The following rows complete the table/column and index inventory for that combination. All other names and definitions in the preceding tables match. An upgraded writer must preserve partial installations and the intermediate v7–v10 migrations, including their FTS rebuilds and data updates. Reconcile the comparator with real writer-produced files before using it as a port release gate.

| Current object | Type | Full current columns or index definition |
| --- | --- | --- |
| `idx_mem_dream_briefing_undelivered` | index | `CREATE INDEX idx_mem_dream_briefing_undelivered ON mem_dream_briefing(scope,created_at) WHERE delivered_at IS NULL` |
| `idx_mem_page_link_backlink` | index | `CREATE INDEX idx_mem_page_link_backlink ON mem_page_link(scope,to_slug)` |
| `mem_active_retention_rank` | index | `CREATE INDEX mem_active_retention_rank ON mem_entry(scope,(CASE WHEN pinned THEN 99 WHEN category='recent' THEN 0 WHEN category='references' THEN 1 WHEN category='knowledge' THEN 2 WHEN category='operations' THEN 3 WHEN category='lessons' THEN 4 WHEN category='lesson' THEN 5 WHEN category='people' THEN 6 ELSE 90 END) DESC,coalesce(last_used_at,0) DESC,id DESC) WHERE status='active'` |
| `mem_dream_briefing_scope` | index | `CREATE INDEX mem_dream_briefing_scope ON mem_dream_briefing(scope,created_at DESC)` |
| `mem_entry_slug` | index | `CREATE INDEX mem_entry_slug ON mem_entry(scope,slug) WHERE slug IS NOT NULL` |
| `mem_page_slug` | index | `CREATE UNIQUE INDEX mem_page_slug ON mem_page(scope,slug) WHERE slug IS NOT NULL` |
| `mem_salience_pending` | index | `CREATE INDEX mem_salience_pending ON mem_salience(scope,state,created_at)` |
| `sqlite_autoindex_mem_dream_briefing_1` | index | Implicit primary-key index on `mem_dream_briefing` |
| `sqlite_autoindex_mem_mirror_state_1` | index | Implicit primary-key index on `mem_mirror_state` |
| `sqlite_autoindex_mem_salience_1` | index | Implicit primary-key index on `mem_salience` |
| `sqlite_autoindex_st_metadata_requests_1` | index | Implicit primary-key index on `st_metadata_requests` |
| `mem_activity` | table | `scope TEXT`, `entry_id TEXT`, `kind TEXT`, `cause TEXT`, `at INTEGER` |
| `mem_dream_briefing` | table | `id TEXT`, `scope TEXT`, `pass_id TEXT`, `kind TEXT`, `subject TEXT`, `summary TEXT`, `undo_after_sequence INTEGER`, `created_at INTEGER`, `delivered_at INTEGER`, `privacy TEXT` |
| `mem_entry` | table | `version INTEGER`, `id TEXT`, `scope TEXT`, `category TEXT`, `subject TEXT`, `text TEXT`, `why TEXT`, `how_to_apply TEXT`, `applies_when TEXT`, `avoid TEXT`, `area TEXT`, `valid_from INTEGER`, `valid_until INTEGER`, `status TEXT`, `retired_reason TEXT`, `pinned INTEGER`, `privacy TEXT`, `authority TEXT`, `revision INTEGER`, `derived_from TEXT`, `page_id TEXT`, `use_count INTEGER`, `last_used_at INTEGER`, `created_at INTEGER`, `updated_at INTEGER`, `tags TEXT`, `slug TEXT`, `conflict_note TEXT`, `history_json TEXT` |
| `mem_fts` | table | `subject`, `text`, `why`, `extra`, `mem_fts*`, `rank*` |
| `mem_mirror_state` | table | `scope TEXT`, `root_path TEXT`, `synced_version INTEGER`, `synced_at INTEGER`, `file_digests TEXT` |
| `mem_page` | table | `version INTEGER`, `created_at INTEGER`, `id TEXT`, `scope TEXT`, `title TEXT`, `kind TEXT`, `compiled TEXT`, `updated_at INTEGER`, `slug TEXT`, `summary TEXT`, `tags TEXT`, `privacy TEXT`, `conflict_note TEXT` |
| `mem_page_fts` | table | `slug`, `title`, `summary`, `compiled`, `tags`, `lines`, `mem_page_fts*`, `rank*` |
| `mem_page_fts_config` | table | `k`, `v` |
| `mem_page_fts_data` | table | `id INTEGER`, `block BLOB` |
| `mem_page_fts_docsize` | table | `id INTEGER`, `sz BLOB` |
| `mem_page_fts_idx` | table | `segid`, `term`, `pgno` |
| `mem_page_link` | table | `scope TEXT`, `from_page_id TEXT`, `to_slug TEXT` |
| `mem_page_tri` | table | `slug`, `title`, `compiled`, `lines`, `mem_page_tri*`, `rank*` |
| `mem_page_tri_config` | table | `k`, `v` |
| `mem_page_tri_data` | table | `id INTEGER`, `block BLOB` |
| `mem_page_tri_docsize` | table | `id INTEGER`, `sz BLOB` |
| `mem_page_tri_idx` | table | `segid`, `term`, `pgno` |
| `mem_salience` | table | `id TEXT`, `scope TEXT`, `thread_id TEXT`, `span_ref TEXT`, `score REAL`, `intent TEXT`, `target_scope TEXT`, `privacy TEXT`, `memory_type TEXT`, `may_contradict INTEGER`, `state TEXT`, `created_at INTEGER`, `excerpt TEXT`, `owner_verified INTEGER`, `owner_input_text TEXT`, `harness TEXT` |
| `mem_tri` | table | `subject`, `text`, `extra`, `mem_tri*`, `rank*` |
| `st_metadata_requests` | table | `key TEXT`, `digest TEXT`, `state TEXT`, `result TEXT` |
| `st_visit_order` | table | `singleton INTEGER`, `request_id TEXT` |
| `mem_active` | view | `rid INTEGER`, `id TEXT`, `subject TEXT`, `text TEXT`, `why TEXT`, `extra` |
| `mem_page_active` | view | `rid INTEGER`, `id TEXT`, `slug`, `title TEXT`, `summary`, `compiled TEXT`, `tags`, `lines` |

For the changed virtual tables and views, the column inventory cannot establish query semantics. The v11 installer rebuilds `mem_fts` and `mem_tri` over the updated searchable source and installs page search over `mem_page_active`. The exact view definitions, tokenizer settings and repair order are exercised by the implementation. Preserve the older projection until its canonical migration runs. A historical transitional ledger, `hudson_schema_version(family TEXT PRIMARY KEY,version INTEGER NOT NULL) STRICT`, carries its implicit primary-key index. The Hudson thread migrator checks the original SQL, dependent objects, family and version before dropping that specific legacy shape. Preserve and report an unrecognized shape. The service-open table belongs to service DBs, separate from a thread. [Index repair and view DDL](../../../packages/project/src/memory/index-repair.ts) · [Legacy ledger handling](../../../packages/store/src/thread-schema.ts)

### Golden files opened in this audit

All eight opened with SQLite URI `mode=ro&immutable=1`. Each had Pi schema 2, Hudson thread schema 1, 52 catalog objects and all 26 exact expected Pi objects. Their task rows include sleeping timers, pause gates, retained maintenance, receipts and outbox delivery, queued and terminal held actions, command follow, pending project questions and project delivery. This proves schema identity in the available old files. It does not exercise a future native reader, a resumption or a new-writer/old-reader round trip. [Golden grid and expected tasks](../../../bench/store/schema-grid/grid.json)

| Golden thread | Bytes | SHA-256 observed |
| --- | --- | --- |
| [command-follow/snapshot.sqlite](../../../bench/store/schema-grid/command-follow/snapshot.sqlite) | 237568 | `26385f379f2bb66e52bf928445507197d1fd74c9772abd62e20602850483fadc` |
| [held-action/queued.sqlite](../../../bench/store/schema-grid/held-action/queued.sqlite) | 229376 | `150a6e67746d37abac4548970d868a97ff9163e4a168980bd446a76b71de9c00` |
| [held-action/terminal.sqlite](../../../bench/store/schema-grid/held-action/terminal.sqlite) | 237568 | `6a262d8bf28440e2ff6fd29fc3e5264d99e5353f55e3b89b483b43f9a22617a4` |
| [hudson-v1-pi-1.5.2-pause.sqlite](../../../bench/store/schema-grid/hudson-v1-pi-1.5.2-pause.sqlite) | 229376 | `31d9d54c72d6e67d1077fe5fea39721c0d0cba413230fa992187713db38d9809` |
| [hudson-v1-pi-1.5.2-project-delivery.sqlite](../../../bench/store/schema-grid/hudson-v1-pi-1.5.2-project-delivery.sqlite) | 229376 | `ca4a7dfebb5b50bc332983bdbfa8d3271fcbfb9c0063a8e5566aa7418ba2194f` |
| [hudson-v1-pi-1.5.2-retained.sqlite](../../../bench/store/schema-grid/hudson-v1-pi-1.5.2-retained.sqlite) | 241664 | `f457184fd5c4ed0f180713bbacddaef350b822580e33bda0c8acf30f4f72fac5` |
| [hudson-v1-pi-1.5.2.sqlite](../../../bench/store/schema-grid/hudson-v1-pi-1.5.2.sqlite) | 229376 | `643d1d7b07a98edbb02de4cbd85b5c30c0e0a162d6d98fcb9df9e4a210023c74` |
| [project-question/pending.sqlite](../../../bench/store/schema-grid/project-question/pending.sqlite) | 237568 | `5b53666c96b0ff7f34141bd6109eb344b3c23798a59cb2a9527ab9390d3253ac` |

### IDs, row encoding and commit behavior

- `ConversationId`, `EntryId`, `TaskId`, `SubmissionId` and `DocumentId` are erased numeric brands sharing one session-global namespace. `Seq` is a separate numeric commit sequence. Root conversation ID is 1. Initial metadata is singleton 1, next_id text `"2"`, next_seq integer 1. Mint returns a safe integer candidate and increments the in-process counter; a claim in `record_ids` binds a stored ID to its record type. Preserve the high-water mark, exhaustion checks and scope across reopens. Never allocate one independent sequence per record table. [ID and record types](../../../.reference/pi/packages/durable/src/types.ts) · [SQLite storage](../../../.reference/pi/packages/durable/src/storage/sqlite/storage.ts)
- Record JSON uses JSON.stringify/parse. Several indexed strings also use JSON.stringify, including document kind/key; a stored task kind can literally contain JSON quotes. This protects lone UTF-16 surrogates against binding conversions. The SQL document address uses scope_kind, owner_id (session=0), family flag, and JSON-encoded key with empty fallback. The logical cache key is JSON of `[kind,scopeKind,ownerOrNull,keyOrNull]`. Empty family key and absent key are different addresses. Preserve raw and unknown JSON fields, numeric versus text affinity and nullable versus absent properties. [Row encoding](../../../.reference/pi/packages/durable/src/storage/sqlite/rows.ts) · [Addresses and versions](../../../.reference/pi/packages/durable/src/documents.ts)
- Pi accepts ordered commit batches inside one SQLite transaction, one seq per accepted batch. A logical refusal stores the accepted prefix, then stops. An I/O or SQL failure rolls the entire transaction back. Flush earlier writes before reading a copy source. Advance metadata inside the transaction. Invoke receive(index,seq), publish durable effects and notify observers only after COMMIT. A single generic retry of the whole logical operation can duplicate accepted work. Preserve original request IDs, tool call keys, cause-derived receipt identities and the writer and placement fences. [Commit implementation](../../../.reference/pi/packages/durable/src/storage/sqlite/commit.ts) · [Hudson write boundary](../../../packages/store/src/thread-storage.ts)
- Preserve WAL, configured synchronous level (FULL for safe operation), lock acquisition and writer checks, busy handling, checkpoint/close ordering and immutable readers. A local process lock protects a live writer; the placement epoch and release/custody transition protect copies across hosts. Preserve the same transactional boundaries for command launch intent, blob/reference repair, root pin, search, branch mirror, usage and summaries. Separate best-effort publication from already durable state. A reader encountering an unsupported requirement must leave the original intact. [Store and pragmas](../../../packages/store/src/sqlite.ts) · [Thread locking](../../../packages/store/src/thread-lock.ts) · [Capability inventory](../../../packages/runner/src/provides.ts)
- Pi storage scan cursors are JSON records. Built-in scans emit `{after,order}` and resume strictly after the last ID, validating safe integer and direction. Older cursors without order use the per-scan default; a conflicting explicit order rejects. Entries default descending; conversations, tasks and submissions default ascending. This cursor differs from an SSP conversation subscription cursor. [Scan rule](../../../.reference/pi/packages/durable/src/storage/scan.ts)
- A conversation record carries id, optional parent conversation/entry and optional owner conversation/task. Entry records include id, conversationId, kind and optional model messages, data, head, edits and byTaskId. Model context can omit or replace an earlier entry. Preserve head self-resolution, lineage and immutable tail lookup. Task records carry kind/version/input, owner/background/abort state, trace links, restart count, timestamps and discriminated state. Memos survive nonterminal active states and leave at completion. Submission records preserve the request identity, trace, notification target and queued/placed/settled outcomes. Treat absent optional fields in historical JSON as history, not grounds to rewrite every row on read. [Persisted records](../../../.reference/pi/packages/durable/src/types.ts)

### Versioned documents and task checkpoints

`defineDoc` returns a token containing its definition. Its version must be a positive safe integer. Singleton/family, scope (session, conversation, task), initial constructor, migration and checkpoint predicate define access. Conversation documents also specify history and fork behavior. The durable record adds id, kind, key if present, scope, createdAt and optional retiredAt. Revisions are keyed by document ID and seq with kind base/delta, version and JSON content. Resolve the incarnation at the requested seq, apply base plus later deltas in order and respect retirement. Reject incompatible scope/history/fork or newer version, and require a migration to access older versions. Preserve latest-only versus rewindable and current, initial and as-of forks. A watch may expose provisional progress before persistence. Never treat observing a callback as a durable kill boundary. [Definitions](../../../.reference/pi/packages/durable/src/documents.ts) · [SQL historical reads](../../../.reference/pi/packages/durable/src/storage/sqlite/storage.ts)

`pi.live` v3 is conversation scoped, latest, fork initial, initially `{}`. The optional fields are `run`, `generation`, `tools`, `nestedTools`, `compactions`, `compactionFailure` and `runFailure`. Run stores taskId, inputs, turns and optional first/afterRun/yield. Generation stores attempt plus optional assistant message, retry time/error and deferred poll time. Slots preserve call ID/name, ordered status, output truncation counters, details and diagnostics. Model slots may have taskId, unoffered or result entry. Nested slots add parent call/task, task ID, arguments and optional summary. V1 compaction reason becomes trigger; missing turns defaults to zero on migration. Base when no generation and no running top-level or nested tool slot. Deferred progress coalesces on a dependent commit or the configured persistence deadline. [Live document definition, migrations and predicate](../../../.reference/pi/packages/durable/src/harness/live.ts)

`pi.generation` v3 has empty input, initial `{phase:"prepare",attempt:1}`, result `{entryId}`. Older checkpoints are accepted unchanged by its migration. The phase tags and stored fields below are the recovery ABI. Bracketed fields are optional. A fiber suspended in RAM cannot replace any one of these records. [Generation task](../../../.reference/pi/packages/durable/src/harness/generation.ts)

| Phase | Checkpoint fields besides phase | Recovery obligation |
| --- | --- | --- |
| prepare | attempt, [compacted], [overflow], [threshold] | Check prior blocking compaction once and preserve preparation boundary. |
| request | attempt, [compacted], model, thinkingLevel, streamOptions, cutoff | Resend the committed settings and context through the same newest entry. |
| retry | attempt, [compacted], until, [poll {model, [thinkingLevel], cutoff, handle}] | Wait until due. Keep the job handle for a deferred poll. |
| poll | attempt, [compacted], model, [thinkingLevel], cutoff, handle, pollAt | Poll existing work. Earlier checkpoints can omit thinkingLevel. |
| tools | assistant entry ID, tools task IDs, pending call IDs | Resume in call order, including not-yet-started sequential calls. |
| finish | run summary | Answer and settlement already committed. Hooks may be asked again before child creation. |
| drain | answer entry ID, tasks | Wait for the owned afterRun tasks. |
| afterTools | assistant entry ID, tools, tasks | Wait for owned hook tasks without executing the completed round again. |
| yield | answer entry ID, tasks | Keep inputs open while the owned hook tasks decide continuation. |

`pi.tool` v4 starts in call. The durable execute intent carries final arguments, safe/unsafe replay and optional wake/checkpoint; parked retains arguments, replay and optional checkpoint. Commit intent before invoking the effect. Recover a safe call through its memo; synthesize interrupted output for an unsafe admitted call. Preserve legacy v1 model calls without a kind and older result records, v3 unoffered calls, v4 parked state, nested receipts and parent-child ownership. `pi.compaction` v1 and each installed Hudson task/doc/signal also have independent versions. Build the provided-capabilities inventory from the actual registry. A compatible SQL version cannot prove a parked tool or a required extension exists. Carry the advertised legacy `pi.durable` compatibility token while old clients/exports require it, and track the native implementation revision separately. [Tool task](../../../.reference/pi/packages/durable/src/harness/tool.ts) · [Compaction task](../../../.reference/pi/packages/durable/src/harness/compaction.ts) · [Provides](../../../packages/runner/src/provides.ts)

## Chord payloads and SSP/1

A runner view snapshot is UTF-8 JSON of `{v:1,pi:piDurableVersion,view}`. Document snapshots publish their value. Updates publish an encoded JSON tuple array, with separate encoders for the view and watched document streams. The host transports the body inside Hudson’s envelope. The legacy client keeps a stateful decoder per replica and applies decoded changes immutably. Preserve the advertised format/version, framing, opaque body bytes, negotiated features, sequence/ack semantics, paging and backpressure. SSP’s conversation cursor is `{epoch:string,live:nonnegative integer,head:nonnegative integer|null}`. RP’s runner-side writer epoch is numeric. Other SSP channels can instead use epoch/seq, rev, offset or seq forms. Preserve the actual carrier conversion and writer takeover reset. [Producer](../../../packages/runner/src/subscriptions.ts) · [Replication](../../../packages/client/src/thread/replica.ts) · [Cursor schemas](../../../packages/protocol/src/ssp/session.ts)

| Decoded tuple | Meaning and restrictions |
| --- | --- |
| `["r",value]` | Replace root. A base begins with this operation and can recover a reader with an empty path dictionary. |
| `["s",path,value]`, `["d",path]` | Set or delete at nonempty path. Array deletion splices one element. |
| `["a",path,text]`, `["t",path,n]` | Append text or remove its prefix via JS `slice(n)`. The latter uses UTF-16 string indexing. Both require a nonempty path and string target. |
| `["p",path,index,count,items]` | Array splice. Root array is a valid target. |
| `["m",path,permutation]` | Reorder so new[i] = old[permutation[i]]. Root array is valid. |

A path is a sequence of string or numeric segments. Wire encoding can substitute a numeric path ID or omit the path and distinguish shortened tuples by arity. A repeated, interned path is defined with `["#",id,path]`; an immediately repeated path can use omission first. Previous-path state resets on **each batch**. Dictionary state spans batches until replacement; replacement clears seen paths, IDs and the previous path and restarts ID allocation. Preserve checks for malformed shapes, unresolved path references, reserved segments, bad targets and permutations. A batch containing equivalent JSON Patch operations is incompatible with an existing Chord decoder. Preserve decoded history ops and encoded subscription ops as distinct representations. Do not insert a second replay log. [Grammar, encoder and decoder](../../../.reference/pi/packages/chord/src/delta/index.ts) · [Revision differ](../../../.reference/pi/packages/chord/src/delta/diff.ts)

The current protocol corpus returned **17,345 checks** in this audit, including SSP/RP/BP frame bytes and minor-version negotiation. It exercises today’s codecs. A candidate must also pass paired old/new producer-consumer tests in both directions, including a second delta after an interned path, an omitted path, a root replacement, a skipped batch followed by a base, visible-head changes, a moved/reconnected thread and a retained unknown field. A same-version encode/decode round trip cannot detect two implementations making the same backwards-incompatible change. [Wire corpus](../../../packages/protocol/test/wire-corpus.ts) · [Client decoder](../../../packages/client/src/thread/channel.ts)

## Recovery boundaries

There are **nine named stages and ten concrete SIGKILL cases**. The round driver submits a recording, kills the first OS process, reopens the same thread, resubmits the same request ID and reads the recovered transcript. Every case must retain one input, original submission identity and one completed assistant answer. A process crash can require another inference request. Exactly-once final settlement does not imply one network attempt. [Driver and assertions](../../../packages/runner/test/crash-round.ts) · [Historical native runs](../../../docs/facts/02-round-crashes.md)

| Driver boundary | Observable recovery |
| --- | --- |
| beforeRequest | No initial provider request. Recovery makes the request. |
| earlyStream | Unpublished fragment leaves no partial assistant entry. Recovery answers. |
| midStream | A durable live publication survives as one aborted partial plus one completed answer. |
| afterResponse | One request per process; only one final answer committed. |
| beforeTool | Hook re-enters. Durable verdict memo yields one decision, then recovery runs the tool once. This observed behavior differs from a literal claim that the hook runs only once. |
| unsafeExecute | Preserve published reservation output in the interrupted result. Recovery does not execute the tool. |
| safeExecute | Recovery re-enters, reads the original memo and completes the call. |
| afterUnsafeTool / afterSafeTool | Unsafe result becomes interrupted; safe execution can run again and complete. |
| afterTools | Next generation answers. The completed tool round does not execute again. |

### Rewind, fork and move E1–E7

| Experiment | Invariant to qualify with the native runner |
| --- | --- |
| E1 | A parked question and queued submission move together. Preserve IDs, outstanding signals, deduplication, provider affinity and result identity. Update destination cwd explicitly. |
| E2 | Divergent copies may allocate the same numeric IDs. Release source custody before arbiter CAS and destination activation. Fence stale writers; preserve a divergent stale copy as separate lineage. |
| E3 | Historical forks resolve the correct prior entries, agent settings and as-of documents. Regeneration starts at the user entry. Preserve the measured provider-session inheritance behavior. |
| E4 | Pause at the durable afterTools gate. A parked run can quiesce for handover without interrupting a completed external action or asking for another response. |
| E5 | Fork sanitation with no executable extensions aborts copied ownerless runs, queued work and parked calls without cancelling source resources. Preserve the difference between a fork and reopening the original. |
| E6 | Fork, initialization, branch index and active pointer publish atomically, with notices visible in context. Store each pre-input workspace checkpoint with the input; rollback on failed initialization and repair the SQL mirror from the authoritative document. |
| E7 | Verify immutable bytes without reconciling running tasks. Verify required task versions/migrations, tool names, extensions, models, head and counts. A missing definition may still inspect as sleeping. Activation is a separate write after custody changes. |

E1–E7 are behavior experiments, not seven consecutive crash points. The pin-suite runs nine steps, including provider inheritance and immutable export. The compiled crash suite also covers command memo/spawn/pid gaps, interaction commit/notification, compaction pin, source carry, destination activation and blob references. Move recovery includes transaction cuts `before`, `after`, `cwd`, `workspace`, `paths`, `admitted`, `marked`, `notice`, `parked-resume` plus other quiesce/kill/activation cuts. Historical Darwin and Linux results qualify pinned Pi only. The one-file constraint precludes running suites that create scratch databases or executables in this audit. [Pin suite](../../../bench/runner/move-recovery/pin-suite.sh) · [Move driver](../../../bench/runner/move-recovery/scenario.ts) · [Historical results](../../../docs/facts/02-pin-suite.md) · [Compiled crash matrix](../../../bench/runner/build/crash-matrix.sh)

## Governance, provenance and retirement

The pinned upstream root notice is MIT, copyright (c) 2025 Mario Zechner. Its permission and copyright notice accompany copies or substantial portions. The vendored copy is checked by SHA-256; the package checker checks each archive’s SHA-512, hash-bearing filename, manifest membership, shared version, direct file specifiers and workspace overrides. Preserve existing third-party notices for copied constituents, including Pi Schema’s TypeBox notice if copying its derived code. Independently written compatible behavior still needs evidence of the source of its contract. An MIT license on Pi does not grant permission to copy restricted internal implementations. [Upstream notice](../../../.reference/pi/LICENSE) · [Vendored notice](../../../packages/runner/vendor/pi/LICENSE) · [Bundled schema notice](../../../.reference/pi/packages/schema/THIRD_PARTY_NOTICES/typebox-LICENSE) · [Pin checker](../../../packages/runner/scripts/check-pi-pin.ts)

A copied/adapted file has three provenance lines before code. Give the GitHub blob URL including the actual pinned revision and upstream path, then `Licence: MIT. Copyright (c) 2025 Mario Zechner.`, then `Modified by the Hudson authors.` in the checker’s accepted comment form. Register copied/adapted sources in the applicable provenance inventory; multi-source entries also bind destination, revision, file digest and notice evidence. Keep the full notice accessible in distribution. For restricted sources, implement from permitted descriptions. The clean-room scanner compares candidate files with forbidden-tree fingerprints and can return unknown when evidence is missing. A pass is scoped to the compared trees and snapshot. No clean-room scan was run here because it writes evidence under Git. [Header syntax](../../../scripts/lint/comments.ts) · [Copied checker](../../../scripts/licenses/copied.ts) · [Registry checks](../../../scripts/licenses/provenance.ts) · [Clean-room scanner](../../../scripts/cleanroom/scan.ts)

| Decision | Proposed wording change and continuing obligation |
| --- | --- |
| AD-01 | Adopt one Hudson-owned, Pi-compatible runner and one durable journal. Pin Pi as a compatibility oracle and fixture producer. Replace the instruction to build production directly on its npm packages. |
| AD-06 | Give Hudson’s compatible writer ownership of the existing Pi SQLite v2 tables behind the fenced store. Retain WAL, configured synchronous durability, lock/pragma/close sequence, busy handling, migration ordering and compatibility admission. |
| AD-14 | Name the Pi-view/Chord-tuple grammar as an explicitly versioned Hudson compatibility contract, retaining SSP/1 envelopes, carriers, framing and opaque bodies unchanged on the wire. |
| AD-15 | Name the existing durable log as the source of truth after its implementation changes owner. Preserve cursor shapes, replay/resnapshot choice, scoped subscriptions and immutable history. |
| AD-39 | Bind the native telemetry adapter to Pi-compatible schemas, labels, export and retention semantics. Keep host-local traces, owner-only live evaluation and the replay-only zero-spend compiled suite with Linux egress enforcement. |
| AD-52 | Supersede the blanket Effect prohibition with an explicit approved v4 dependency boundary and measured per-process budget. Update the charter/plan and dependency checker together. Preserve detached runner/command lifetimes, injected clock, retry ownership and hub timer constraints. Requalify the actual compiled entrypoints. |
| AD-46 | Keep the existing decision. Native autonomous inference and utility calls use SIWC. External CLIs use their own approved subscription flows, feature/interactive-only and overage rules. A pure vendor wire codec cannot authorize a live route. |

The charter and plan §0 outrank this research. Update dependent specs, R24, pin-upgrade procedures, build policy and the Ring 2 blueprint that currently specifies a pinned Pi runner through the decision process. This atlas changes no decision. [Keystone decisions](../../../design/00-overview-and-architecture.md) · [Multi-harness charter](../../multi-harness-research/CANONICAL-CHARTER.md) · [Plan](../../../plan/README.md) · [Current dependency enforcement](../../../scripts/check-deps.ts)

**Today’s build glue.** `nativePiImports` in the Bun plugin tests the SHA-256 of two pi-ai dist files. At `5d0ea91a2fd2acf84e3b9717ce59e75006933c68d8efa91873894a9d963d41a0` it replaces the auth context’s indirect native module loader with literal import syntax. At `d91ed193afe81b53026b5e1afad659ee9771b3562b89842f1fdbb0251d5217df` it rewrites the indirect OAuth loader and literal TS specifiers to JS imports. The installed dist files matched both recorded digests. Unmatched text passes through unchanged. Runner initialization registers Bun OAuth flows today. Elide those rewrites and registration after proving the SIWC owner still signs in through its own lifecycle and no runtime needs the external loader. Keep unrelated tokenizer/sandbox plugins and embedded worker checks. [Binary graph](../../../scripts/binary-graph.ts) · [Runner initialization](../../../packages/runner/src/runtime.ts)

**Current baseline defect.** `check-pi-api.ts` calculates declaration shapes from actual imports and compares the snapshot by symbol. The reference and seven-package integrity checks passed. The API check failed on **11 additions** beyond its 280 recorded names, giving 291 observed pairs. Chord delta adds Draft and appendText. Durable adds NestedToolSlot, Task and ToolSlot. Codemode portable adds CodemodeRemoteMessage, CodemodeRemoteReply, DEFAULT_INTERRUPT_BUDGET, HostToWorkerMessage, VmStartData and serveCodemodeRemote. Keep this diff visible and review the uses before refreshing any baseline. New imports and a corrupt tarball are different failure modes. [API check](../../../packages/runner/scripts/check-pi-api.ts) · [Snapshot](../../../packages/runner/scripts/pi-api.json)

**Oracle lifetime.** `scripts/pi-upstream.ts` verifies/copies the pin, verifies tarballs, installs the pinned dependencies in a disposable location, overlays the matching dist builds and adapts known Bun test-display/GC differences. It compares collected tests and actual results for durable, disabled retention, storage, workers and telemetry, and checks partial-commit cost. Its probe rejects altered failure signatures, missing/skipped cases and unhandled failures. Keep this offline-controlled comparison and historical fixtures outside the eventual product dependency graph. Amend the pin check’s current requirement that all seven must be runtime dependencies only once the oracle has a new, independently verified home. The full upstream suite was not run during this document-only audit. [Upstream harness](../../../scripts/pi-upstream.ts) · [Upgrade checklist](../../../packages/runner/vendor/pi/README.md)

## Feasibility and acceptance

1. **Ring 0, wire and schemas.** Freeze packet and provider transcript bytes. Qualify the native R24 semantics, unknown-field policies, deterministic model schemas, delta dictionaries and old/new SSP combinations. Ship the codec separately from any fiber runtime needed only by execution.
2. **Ring 1, storage.** Start with immutable legacy reads and exact schema comparison. Exercise matrix copies in both directions: old writer → new reader → native resume, native writer → old reader/resume for representations still advertised compatible. Verify positive and intentionally incompatible cases, file hashes on refusal and original snapshots after fork. Compare snapshots, transcript, search, audit, counters and receipts through owner-visible surfaces.
3. **Ring 2, runner.** Use a native process per thread, no alternate workflow journal. Mount native store, registry, generation, tools and replay; run the full SIGKILL and E1–E7 suite on compiled Darwin and Linux against a legacy host peer. Compare prompt/tool bytes and error paths, including interrupted external CLI projections and capability admission. Enable the SIWC transport only under the existing rules. Keep recordings for the Anthropic and Google codecs independently loadable. The risk concentrates in partial publication, batched refusal, safe/unsafe tool intent, package-independent task identities, sandbox framing and old-reader compatibility.
4. **Measure the candidate.** Compare the same build flags, runtime revision and worker manifests before/after. Record per-entry static/dynamic modules, emitted and compiled bytes, WASM assets, warm/cold start CPU and wall time to ready, RSS/footprint at boot, idle-after-turn and after VM use. Separate mapped WASM from committed pages, benchmark several real workloads and report distributions on each reference host. Existing Ring 2 W1 targets include <150 static dispatch modules, <165 ms ready CPU on Mac and <225 ms on Linux, with S3/S5 RSS ceilings around 90 MB Mac and 93.5 MB Linux. These are roadmap gates, not results from these three bundle measurements. [Ring 2 roadmap](../04-optimization-and-onion-plan/03-onion-implementation-and-benchmark-roadmap.md)
5. **Retire the dependency.** After new/old qualification, drop runtime tarballs and the obsolete plugin rewrites, check the release’s complete worker graph and notice set, and retain a reproducible pin oracle. Assign a maintainer for interpreting upstream wire changes and reviewing changes to persisted checkpoint formats; a native port transfers that work to Hudson. Treat the Rust sandbox server and worker WASM as separately qualified release artifacts. A compatible implementation gains control over loading and ownership at the cost of maintaining this ABI.

**Measured versus remaining.** The source, import and SQL censuses, eight golden-file schemas, protocol baseline and three paired bundles are measured. Gross omit candidates are design choices. A native working implementation, net adapter LOC, final executable module/byte reduction, lower startup CPU, lower idle RSS and full crash parity remain unmeasured. Smaller imports may improve cold start; the allocator, retained models, initialized schemas, Effect scheduler and VM mappings determine how much. Ring 2 is where these become acceptance evidence.

## Direct Hudson import ledger

Scope follows the API checker. Parse tracked and nonignored untracked JS/TS under apps, packages, bench, e2e and scripts, exclude lint fixtures, and union imports, re-exports, TS import types, literal dynamic imports and require forms per file using Hudson’s parser. “src” here means `packages/*/src/**`, including testkit and test helpers shipped in src. Runtime reachability requires the separate metafiles above. The live scan found **946 distinct files**, **453** under package src, **563** context importers overall and **201** under src. The suggested 437 and 205 are not reproducible under these explicit definitions. One file can import several subpaths. The scan saw 291 subpath/name pairs. An asterisk records a namespace, dynamic object or star re-export as the scanner sees it. [Import extractor](../../../packages/runner/scripts/pi-api-imports.ts) · [Scope and snapshot comparison](../../../packages/runner/scripts/check-pi-api.ts)

The all-source direct importers break down by owner as follows. This locates callers outside the seven packages in the adapter-cost table, including verification and client surfaces.

| Owner | All direct files | Package src files |
| --- | --- | --- |
| apps/workbench | 6 | 0 |
| bench | 129 | 0 |
| e2e | 9 | 0 |
| packages/agent | 244 | 138 |
| packages/broker | 19 | 0 |
| packages/client | 5 | 5 |
| packages/events | 22 | 0 |
| packages/fixtures | 3 | 0 |
| packages/host | 2 | 0 |
| packages/inference | 44 | 15 |
| packages/policy | 32 | 17 |
| packages/project | 99 | 42 |
| packages/runner | 229 | 187 |
| packages/store | 43 | 23 |
| packages/telemetry | 27 | 18 |
| packages/testkit | 32 | 8 |
| scripts | 1 | 0 |

| Subpath under @earendil-works | Files, all / src | Imported or re-exported names (including type imports) |
| --- | --- | --- |
| `chord/context` | 563 / 201 | `BACKGROUND_CONTEXT`, `Context`, `withAbortSignal`, `withTelemetry`, `withoutAbortSignal` |
| `chord/delta` | 30 / 5 | `Draft`, `JsonValue`, `Op`, `appendText`, `applyImmutable`, `assertValidOp`, `assertValidWireOp`, `decoder`, `diffRevisions`, `encoder` |
| `chord/json` | 44 / 35 | `JsonValue`, `copyJson`, `isJsonValue` |
| `chord/output` | 4 / 4 | `OutputBuffer`, `boundOutput`, `utf8ByteLength` |
| `chord/sqlite` | 22 / 21 | `SqliteDatabase`, `SqliteExecutor`, `SqliteValue` |
| `chord/telemetry-ingest` | 8 / 3 | `TelemetryBatch`, `TelemetryRecorder`, `WORKER_BATCH_ROWS`, `WorkerBatch` |
| `chord/telemetry-sqlite` | 8 / 6 | `SqliteTelemetry`, `TelemetryBatch`, `createSqliteTelemetry` |
| `chord/watch` | 1 / 1 | `Watch`, `WatchEnd` |
| `pi-ai` | 129 / 43 | `Api`, `AssistantMessage`, `AssistantMessageEvent`, `AssistantMessageEventStream`, `AuthContext`, `Context`, `FetchFunction`, `ImageContent`, `InMemoryCredentialStore`, `JsonObject`, `Message`, `Model`, `ModelThinkingLevel`, `Models`, `ModelsRequestTransforms`, `OAuthAuth`, `OAuthCredential`, `ProviderHeaders`, `ProviderResponse`, `ProviderStreams`, `SimpleStreamOptions`, `StreamOptions`, `TextContent`, `Tool`, `ToolCall`, `ToolCallArgumentsStream`, `ToolResultMessage`, `TranscriptContext`, `Usage`, `UserMessage`, `createAssistantMessageEventStream`, `createModels`, `createProvider`, `fauxAssistantMessage`, `fauxProvider`, `getCurrentSystemMessage`, `lazyStream`, `normalizeContext`, `validateToolArguments`, `withClientIdentity` |
| `pi-ai/api/openai-responses.lazy` | 3 / 2 | `openAIResponsesApi` |
| `pi-ai/bun-oauth` | 1 / 1 | `registerBunOAuthFlows` |
| `pi-ai/models` | 25 / 17 | `AI_TELEMETRY_SCHEMA`, `Models`, `createModels`, `createProvider` |
| `pi-ai/providers/faux` | 67 / 0 | `FauxResponseFactory`, `fauxAssistantMessage`, `fauxProvider`, `fauxText`, `fauxToolCall` |
| `pi-ai/providers/openai` | 1 / 0 | `openaiProvider` |
| `pi-ai/providers/openai.models` | 11 / 1 | `OPENAI_MODELS` |
| `pi-ai/utils/estimate` | 17 / 9 | `estimateContextTokens`, `estimateMessageTokens`, `estimateTextAndImageContentTokens`, `estimateTextTokens` |
| `pi-ai/utils/identity` | 1 / 1 | `withClientIdentity` |
| `pi-ai/utils/overflow` | 3 / 1 | `isContextOverflow` |
| `pi-ai/utils/transcript` | 11 / 1 | `getCurrentTools`, `toToolDeclaration` |
| `pi-codemode` | 10 / 4 | `CodemodeJsonSchema`, `CodemodeSandbox`, `CodemodeSandboxBase`, `CodemodeTool`, `CodemodeWasmModule`, `MAX_OUTPUT_CHARS`, `MAX_OUTPUT_ITEMS`, `loadQuickJSWasm`, `renderDeclarations` |
| `pi-codemode/declarations` | 5 / 5 | `renderToolOutputType`, `renderToolSample`, `renderToolSignature`, `resolveSchemaRef`, `schemaToType`, `toCodemodeIdentifier` |
| `pi-codemode/portable` | 2 / 2 | `CodemodeRemoteMessage`, `CodemodeRemoteReply`, `DEFAULT_INTERRUPT_BUDGET`, `HostToWorkerMessage`, `VmStartData`, `WorkerToHostMessage`, `serveCodemodeRemote` |
| `pi-codemode/worker` | 2 / 1 | `*` |
| `pi-durable` | 714 / 369 | `*`, `Agent`, `AgentDoc`, `AgentState`, `AnyTask`, `AssistantEntry`, `CommitOptions`, `CompactionEntry`, `CompactionHooks`, `CompactionSettings`, `CompactionTask`, `ContextEdit`, `ContextView`, `Conversation`, `ConversationBusy`, `ConversationCreateOptions`, `ConversationDocToken`, `ConversationId`, `ConversationIdle`, `ConversationRecord`, `ConversationTranscript`, `ConversationView`, `ConversationWatch`, `Cursor`, `DURABLE_TELEMETRY_SCHEMA`, `DocumentId`, `DocumentPoint`, `DocumentQuery`, `DocumentReader`, `EntryDraft`, `EntryId`, `EntryLoader`, `EntryQuery`, `EntryRecord`, `Extension`, `GenerationHooks`, `GenerationTask`, `Harness`, `HarnessInspection`, `HarnessOptions`, `HarnessSettings`, `HookApi`, `InboxDoc`, `JsonObject`, `LiveDoc`, `LiveState`, `MemoryStorage`, `ModelRef`, `NestedCallDoc`, `NestedToolSlot`, `Page`, `ProviderDoc`, `ROOT_CONVERSATION_ID`, `Registry`, `RegistryReader`, `RegistrySnapshot`, `Report`, `ResetEntry`, `RunFailureReason`, `Seq`, `Session`, `SessionDocToken`, `SignalKey`, `SignalToken`, `Storage`, `StorageWrite`, `SubmissionDraft`, `SubmissionId`, `SubmissionRecord`, `SubmissionSettled`, `SystemEntry`, `Task`, `TaskId`, `TaskInspection`, `TaskRuntime`, `ToolExecutionApi`, `ToolExecutionResult`, `ToolHookCall`, `ToolHooks`, `ToolPark`, `ToolRegistration`, `ToolResultEntry`, `ToolSlot`, `ToolTask`, `ToolTaskCheckpoint`, `ToolTaskInput`, `TranscriptView`, `Tx`, `UsageDoc`, `UsageState`, `UserEntry`, `Wake`, `WakeReason`, `configure`, `createRegistry`, `createSession`, `defineDoc`, `defineDocFamily`, `defineEntry`, `defineExtension`, `defineSignal`, `defineTask`, `defineTool`, `hook`, `hookTask`, `section` |
| `pi-durable/codemode` | 6 / 1 | `CodemodeStoreDoc`, `createCodemodeExtension`, `createCodemodeTool` |
| `pi-durable/env` | 14 / 13 | `BinaryReader`, `ExecutionEnv`, `ExecutionError`, `FileError`, `FileInfo`, `LineScan`, `LineScanner`, `Result`, `err`, `getOrThrow`, `ok` |
| `pi-durable/env/node` | 22 / 1 | `NodeExecutionEnv` |
| `pi-durable/images` | 1 / 1 | `createPhotonImages` |
| `pi-durable/images/fit` | 4 / 4 | `fitImage`, `fitImages` |
| `pi-durable/images/node` | 3 / 2 | `*`, `createNodePhotonImages` |
| `pi-durable/package.json` | 1 / 0 | `default` |
| `pi-durable/storage/jsonl/node` | 9 / 0 | `openNodeJsonlStorage` |
| `pi-durable/storage/memory` | 1 / 0 | `MemoryStorage` |
| `pi-durable/storage/sqlite` | 33 / 10 | `CURRENT_SQLITE_SCHEMA_VERSION`, `SQLITE_MIGRATIONS`, `SqliteStorage` |
| `pi-durable/storage/sqlite/node` | 3 / 0 | `openNodeSqliteStorage` |
| `pi-durable/testing` | 3 / 0 | `StorageConformanceProvider`, `createStorageConformance`, `registerStorageConformance` |
| `pi-durable/tools` | 17 / 5 | `ImageLimits`, `ImageProcessor`, `PreparedImage`, `createBashTool`, `createReadTool`, `createWriteTool`, `imageLimits` |
| `pi-env` | 2 / 2 | `Connection`, `RemoteExecutionEnv`, `openProcess`, `openTerminal` |
| `pi-schema` | 49 / 11 | `JsonSchema`, `Static`, `compile`, `lit`, `num`, `obj`, `opt`, `str`, `union`, `unknown`, `unsafe` |
| `pi-telemetry` | 12 / 10 | `AttributeValue`, `HistogramOptions`, `InstrumentOptions`, `NOOP_TELEMETRY_CONTEXT`, `NOOP_TELEMETRY_METRICS`, `SpanAttributes`, `SpanLink`, `SpanOptions`, `TelemetryAttributeMetadata`, `TelemetryContext`, `TelemetryMetrics`, `TelemetrySpan`, `TelemetryStartAttributeDefinition`, `defineTelemetrySchema` |
| `pi-telemetry/testing` | 2 / 1 | `TelemetryAdapterFixture`, `createTelemetryAdapterConformance` |

### Internal Pi edges

Each row counts files under the source package’s `src/**/*.ts` with that exact external import or re-export. It includes compilation-only edges. `durable → env` exists primarily as a local directory inside durable. The external pi-env package depends back on durable’s execution-environment interface. Durable does **not** import the external pi-env package. The Chord root edge covers the alternative Store backend and a registry-reader adapter. Hudson's SQLite port can dispense with that backend while preserving the registry snapshot contract.

| Importer → dependency | Files | Names |
| --- | --- | --- |
| `chord` → `pi-schema` | 6 | `JsonSchema`, `Optional`, `Properties`, `Schema`, `Static`, `StaticObject`, `Validator`, `arr`, `bool`, `bytes`, `compile`, `int`, `map`, `nul`, `num`, `obj`, `opt`, `str`, `union`, `unknown` |
| `chord` → `pi-telemetry` | 27 | `AttributeValue`, `InstrumentOptions`, `MetricQuery`, `NOOP_TELEMETRY_CONTEXT`, `NOOP_TELEMETRY_METRICS`, `SchemaTelemetryCounter`, `SchemaTelemetrySpan`, `SpanAttributes`, `SpanLink`, `SpanOptions`, `SpanStatus`, `StoredMetric`, `StoredSpan`, `StoredTrace`, `TelemetryCarrier`, `TelemetryContext`, `TelemetryMetrics`, `TelemetryPropagation`, `TelemetrySchemaSpanName`, `TelemetrySchemaSpanStartAttributes`, `TelemetrySpan`, `TelemetryStore`, `TraceQuery`, `TypedSpanStarter`, `TypedTelemetryMetrics`, `createTypedMetrics`, `createTypedSpanStarter`, `defineTelemetrySchema`, `telemetryNow` |
| `durable` → `chord` | 6 | `ChordStore`, `Claimant`, `DocumentAddress`, `DocumentContent`, `DocumentEntry`, `DocumentHistory`, `DocumentPoint`, `DocumentRecord`, `EncodedRow`, `Order`, `OwnerTable`, `RegistryValue`, `SeriesCommit`, `StagedWrite`, `Step`, `Store`, `StoreOwnerTables`, `StoreWrite`, `WhereNode`, `defineTable`, `findDocument`, `findDocumentEntry`, `insertDocument`, `int`, `json`, `listDocumentEntries`, `loadContent`, `readDocument`, `readDocumentEntry`, `retireRecord`, `str`, `unknown`, `writeContent` |
| `durable` → `chord/context` | 44 | `BACKGROUND_CONTEXT`, `Context`, `awaitWithContext`, `withAbortSignal`, `withTelemetry`, `withoutAbortSignal` |
| `durable` → `chord/delta` | 21 | `Change`, `Draft`, `NonEmptyPath`, `Op`, `Path`, `PendingOps`, `Prepared`, `Tracker`, `appendText`, `apply`, `applyImmutable`, `applyImmutableBatches`, `overlap`, `ownedSlice`, `track` |
| `durable` → `chord/json` | 34 | `JsonRepresentation`, `JsonValue`, `copyJson`, `isJsonValue` |
| `durable` → `chord/output` | 3 | `OutputBuffer`, `OutputLimits`, `PROGRESS_BYTES_PER_SECOND`, `Progress`, `ProgressClock`, `boundOutput`, `characterEnd`, `utf8ByteLength` |
| `durable` → `chord/sqlite` | 11 | `SqliteDatabase`, `SqliteExecutor`, `SqliteMigration`, `SqliteValue`, `applySqliteMigrations`, `validateSqliteSchemaPrefix` |
| `durable` → `chord/sqlite/cloudflare` | 1 | `DurableObjectSqliteDatabase`, `DurableObjectSqliteStorage` |
| `durable` → `chord/sqlite/node` | 1 | `NodeSqliteDatabase`, `NodeSqliteDatabaseOptions`, `openNodeSqliteDatabase` |
| `durable` → `chord/watch` | 6 | `NativeWatchCall`, `Watch`, `WatchCall`, `WatchEnd`, `WatchHandle` |
| `durable` → `pi-ai` | 17 | `AnyModel`, `Api`, `AssistantMessage`, `AssistantMessageEvent`, `CacheRetention`, `ClassifierContext`, `ClientIdentity`, `DeferredHandle`, `ImageContent`, `ImagesContext`, `Message`, `Model`, `ModelThinkingLevel`, `ModelType`, `ModelTypeMap`, `Models`, `SimpleStreamOptions`, `SystemMessage`, `TextContent`, `ThinkingBudgets`, `Tool`, `ToolCall`, `ToolReference`, `ToolResultMessage`, `Transport`, `Usage`, `UserMessage` |
| `durable` → `pi-ai/session-resources` | 1 | `cleanupSessionResources` |
| `durable` → `pi-ai/utils/estimate` | 1 | `calculateContextTokens`, `estimateMessageTokens` |
| `durable` → `pi-ai/utils/identity` | 1 | `ClientIdentity`, `PI_ATTRIBUTION`, `mergeClientIdentity`, `withClientIdentity` |
| `durable` → `pi-ai/utils/overflow` | 1 | `isContextOverflow` |
| `durable` → `pi-ai/utils/retry` | 2 | `isRetryableAssistantError`, `retryDelayMs` |
| `durable` → `pi-ai/utils/streaming-json` | 1 | `JsonChange`, `StreamingJsonParser` |
| `durable` → `pi-ai/utils/transcript` | 2 | `declarationsEqual`, `getCurrentTools`, `toToolDeclaration` |
| `durable` → `pi-ai/utils/uuid` | 1 | `uuidv7` |
| `durable` → `pi-ai/utils/validation` | 1 | `validateToolArguments` |
| `durable` → `pi-codemode` | 1 | `CodemodeJsonSchema` |
| `durable` → `pi-codemode/declarations` | 3 | `renderToolSample`, `resolveSchemaRef`, `toCodemodeIdentifier` |
| `durable` → `pi-codemode/portable` | 2 | `CodemodeHostCall`, `CodemodeOutcome`, `CodemodeOutputItem`, `CodemodeResult`, `CodemodeRun`, `CodemodeSandboxBase` |
| `durable` → `pi-codemode/source` | 1 | `CODEMODE_SOURCE_GRAMMAR`, `parseCodemodeSource` |
| `durable` → `pi-schema` | 10 | `Properties`, `Static`, `Validator`, `arr`, `bool`, `compile`, `int`, `lit`, `num`, `obj`, `opt`, `str`, `union`, `unknown`, `unsafe` |
| `durable` → `pi-schema/formats` | 1 | `formats` |
| `durable` → `pi-telemetry` | 8 | `NOOP_TELEMETRY_CONTEXT`, `NOOP_TELEMETRY_METRICS`, `SpanAttributes`, `TelemetryCarrier`, `TelemetryContext`, `TelemetrySpan`, `createTypedMetrics`, `createTypedSpanStarter`, `defineTelemetrySchema` |
| `ai` → `pi-schema` | 5 | `Annotations`, `CoercingValidator`, `Properties`, `Schema`, `Static`, `StaticObject`, `arr`, `bool`, `compile`, `int`, `nul`, `num`, `obj`, `oneOf`, `opt`, `str`, `union` |
| `ai` → `pi-schema/formats` | 1 | `formats` |
| `ai` → `pi-telemetry` | 2 | `NOOP_TELEMETRY_CONTEXT`, `NOOP_TELEMETRY_METRICS`, `SchemaTelemetrySpan`, `TelemetryMetrics`, `TelemetrySpan`, `createTypedMetrics`, `createTypedSpanStarter`, `defineTelemetrySchema` |
| `env` → `chord/context` | 3 | `Context` |
| `env` → `pi-durable/env` | 4 | `BinaryReader`, `DirReader`, `ExecutionEnv`, `ExecutionError`, `FileChange`, `FileError`, `FileInfo`, `FileKind`, `FileListEntry`, `FileListing`, `FileWatcher`, `LineScan`, `ListFilesOptions`, `Result`, `ShellExecOptions`, `ShellExecResult`, `ShellOutputInfo`, `ShellOutputSkip`, `StreamDecoder`, `TextLine`, `TextLineReader`, `WatchTarget`, `err`, `ok` |
| `env` → `pi-durable/env/node` | 1 | `NodeExecutionEnv` |

The scan found no outgoing scoped Pi package imports under codemode, schema or telemetry src. Their module boundaries still depend on host, VM, JSON Schema and metric contracts. Dependency-free at this particular namespace boundary does not imply free to remove.
