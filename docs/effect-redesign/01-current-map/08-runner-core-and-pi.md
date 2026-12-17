# Runner core and Pi

- [Architecture](#1-runner-and-pi-architecture) and [file index](#2-complete-source-index)
- [Process and RP/1](#process-registry-and-rp1), [native turns](#native-turn-lifecycle), and [steers and cancellation](#steers-queued-messages-and-cancellation)
- [Prompt and compaction](#prompt-inference-and-compaction), [prompt source inventory](#model-facing-content-and-signal-sources), and [rewind and fork](#rewind-branch-regenerate-fork-and-restore)
- [Workspace operations](#workspace-tools-checkpoints-review-and-publication), [commands and build](#commands-and-build-entry-points), and [crash recovery](#durability-shutdown-and-crash-recovery)
- [Parity inventory](#4-parity-critical-inventory) and [performance findings](#5-architectural-smells-duplication-god-files-and-hot-path-allocations)

## 1. Runner and Pi architecture

Baseline: Hudson `ee847b2dd45fa25a217b95d572878b5c93648827`. The scope is the current runner source tree and package manifest. The sibling atlas entry covers the `mounts/` and `external/` directories. Integration points in those directories and named Pi internals appear here when they determine runner behavior. The vendor manifest identifies Pi revision `e56d35ce5eceedfa16eaf13a5f01a1f7b7271253` and package version `1.5.2`. [Vendor manifest](../../../packages/runner/vendor/pi/manifest.json)

Hudson runs a thread in a child process. The daemon supplies one spawn record, authenticates the runner over a local RP/1 socket, and uses that connection to hand over deliveries, receive summaries and feed updates, request reads or thread changes, and coordinate ownership. The writer opens a stored Pi Harness on the thread database. View mode reads and projects thread data and can hand over to a writer. One-shot maintenance uses a separate invocation path. Hudson owns placement, workspace integration, indexed attachments and output, policy and project transports, and Hudson-specific transcript projections. Pi owns native generation, tool tasks, context reconstruction, submissions, compaction, and durable task scheduling. External harnesses retain a separate task and transcript adapter. [Process](../../../packages/runner/src/process.ts), [writer](../../../packages/runner/src/work-runner.ts), [view](../../../packages/runner/src/view-runner.ts), [harness composition](../../../packages/runner/src/runner.ts)

## 2. Complete source index

The index covers 209 TypeScript files and one package manifest, 40,394 physical lines. TypeScript parsed each complete file with zero syntax diagnostics. The index includes top-level declarations, aliases, named inner callables, class and object methods, registered phase names, selected stored and wire names, and dependency links. Schema and registration rows point into definitions and hook bindings. Link anchors point to the snapshot used for this map. The source inventory fingerprint is `12e2e732c3cc07c7e3e820f98b108b0e2733d500be191ef76f94c59b8bdccd4b` (SHA-256 over the manifest followed by sorted source paths, with each path and complete UTF-8 content NUL-separated).

### Package manifest

#### [package.json](../../../packages/runner/package.json)

Private ESM package. The build uses vendored Pi, Chord, codemode, schema, telemetry, and environment tarballs pinned to 1.5.2. The Hudson dependencies bind agent, store, protocol, inference, policy, project, events, channels, telemetry, and shared services. Other runtime dependencies include the sandbox runtime, Photon, JSON-RPC, and Zod. The test script invokes `test/fast.sh`.

- **Export map** `./build/discovery-mounts` → [`./src/build/discovery-mounts.ts`](../../../packages/runner/src/build/discovery-mounts.ts), `./tools-command` → [`./src/mounts/tools-command.ts`](../../../packages/runner/src/mounts/tools-command.ts), `./commerce-mount` → [`./src/mounts/commerce.ts`](../../../packages/runner/src/mounts/commerce.ts), `./git-output` → [`./src/git-output.ts`](../../../packages/runner/src/git-output.ts),
  `./host-local-memo` → [`./src/host-local-memo.ts`](../../../packages/runner/src/host-local-memo.ts), `./build/upstream-bun` → [`./src/build/upstream-bun.ts`](../../../packages/runner/src/build/upstream-bun.ts), `./build/posix-sandbox` → [`./src/build/posix-sandbox-build.ts`](../../../packages/runner/src/build/posix-sandbox-build.ts),
  `./sandbox-command` → [`./src/isolated-sandbox-worker.ts`](../../../packages/runner/src/isolated-sandbox-worker.ts), `./managed-shell` → [`./src/commands/managed-shell-worker.ts`](../../../packages/runner/src/commands/managed-shell-worker.ts), `./stock-sandbox-launcher` → [`./src/stock-sandbox-launcher.ts`](../../../packages/runner/src/stock-sandbox-launcher.ts),
  `./command-wrapper` → [`./src/commands/wrapper.ts`](../../../packages/runner/src/commands/wrapper.ts), `./rewind` → [`./src/forwarded-rewind-write.ts`](../../../packages/runner/src/forwarded-rewind-write.ts), `./workspace-publication` → [`./src/workspace-publication.ts`](../../../packages/runner/src/workspace-publication.ts), `./stock-root` → [`./src/stock-root.ts`](../../../packages/runner/src/stock-root.ts),
  `./commands/store-journal` → [`./src/commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts), `./stock-command-runtime` → [`./src/stock-command-runtime.ts`](../../../packages/runner/src/stock-command-runtime.ts), `./work-command-follow` → [`./src/work-command-follow.ts`](../../../packages/runner/src/work-command-follow.ts),
  `./stock-command` → [`./src/stock-command.ts`](../../../packages/runner/src/stock-command.ts), `./commands/journal` → [`./src/commands/journal.ts`](../../../packages/runner/src/commands/journal.ts), `./provides` → [`./src/provides.ts`](../../../packages/runner/src/provides.ts), `./rp` → [`./src/rp.ts`](../../../packages/runner/src/rp.ts), `./runner` → [`./src/runner.ts`](../../../packages/runner/src/runner.ts),
  `./activity-summary` → [`./src/activity-summary.ts`](../../../packages/runner/src/activity-summary.ts), `./settings` → [`./src/settings.ts`](../../../packages/runner/src/settings.ts), `./exit-codes` → [`./src/exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), `./process` → [`./src/process.ts`](../../../packages/runner/src/process.ts), `./view` → [`./src/view-runner.ts`](../../../packages/runner/src/view-runner.ts),
  `./maintenance` → [`./src/maintenance.ts`](../../../packages/runner/src/maintenance.ts), `./thread-timers` → [`./src/thread-timers.ts`](../../../packages/runner/src/thread-timers.ts), `./deliver` → [`./src/deliver.ts`](../../../packages/runner/src/deliver.ts), `./diagnostics` → [`./src/runner-diagnostics.ts`](../../../packages/runner/src/runner-diagnostics.ts),
  `./interactions` → [`./src/interactions.ts`](../../../packages/runner/src/interactions.ts), `./signals` → [`./src/signals.ts`](../../../packages/runner/src/signals.ts), `./thread-receipts` → [`./src/thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), `./thread-outbox` → [`./src/thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts),
  `./tool-effects` → [`./src/tool-effects.ts`](../../../packages/runner/src/tool-effects.ts), `./thread-documents` → [`./src/thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), `./thread-maintenance` → [`./src/thread-maintenance.ts`](../../../packages/runner/src/thread-maintenance.ts), `./codex-token` → [`./src/external/drivers/codex/cli-token.ts`](../../../packages/runner/src/external/drivers/codex/cli-token.ts),
  `./external` → [`./src/external/documents.ts`](../../../packages/runner/src/external/documents.ts), `./external/mcp-bridge` → [`./src/external/mcp-bridge.ts`](../../../packages/runner/src/external/mcp-bridge.ts), `./external/hudson-mcp-tools` → [`./src/external/hudson-mcp-tools.ts`](../../../packages/runner/src/external/hudson-mcp-tools.ts),
  `./external/rp-orchestration-client` → [`./src/external/rp-orchestration-client.ts`](../../../packages/runner/src/external/rp-orchestration-client.ts), `./image-fit` → [`./src/image-processor.ts`](../../../packages/runner/src/image-processor.ts), `./vendor/pi/manifest.json` → [`./vendor/pi/manifest.json`](../../../packages/runner/vendor/pi/manifest.json).

### Core modules

#### [account-question-transport.ts](../../../packages/runner/src/account-question-transport.ts)

- **Exports** [`accountQuestionTransport`](../../../packages/runner/src/account-question-transport.ts#L10).
- **Methods and local callables** [`apply`](../../../packages/runner/src/account-question-transport.ts#L16), [`ownerInteraction`](../../../packages/runner/src/account-question-transport.ts#L27).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/shared/ids`, [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts).

#### [activation.ts](../../../packages/runner/src/activation.ts)

- **Exports** [`applyActivation`](../../../packages/runner/src/activation.ts#L277).
- **File-level declarations** [`Options`](../../../packages/runner/src/activation.ts#L25), [`remapPath`](../../../packages/runner/src/activation.ts#L35), [`rewritePaths`](../../../packages/runner/src/activation.ts#L46), [`replayCarry`](../../../packages/runner/src/activation.ts#L131), [`deliverNotice`](../../../packages/runner/src/activation.ts#L162).
- **Persisted names, identifiers and wire literals** [`hudson.pause-gate`](../../../packages/runner/src/activation.ts#L178), [`hudson.notice`](../../../packages/runner/src/activation.ts#L269).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./external/handoff.ts`](../../../packages/runner/src/external/handoff.ts),
  [`./machine-interruptions.ts`](../../../packages/runner/src/machine-interruptions.ts), [`./machine-notice.ts`](../../../packages/runner/src/machine-notice.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [activity-feed.ts](../../../packages/runner/src/activity-feed.ts)

- **Exports** [`runningCommandProcesses`](../../../packages/runner/src/activity-feed.ts#L18), [`childRssBytes`](../../../packages/runner/src/activity-feed.ts#L40), [`heartbeatTimer`](../../../packages/runner/src/activity-feed.ts#L61), [`ActivitySummaries`](../../../packages/runner/src/activity-feed.ts#L81), [`publishActivity`](../../../packages/runner/src/activity-feed.ts#L129).
- **File-level declarations** [`exec`](../../../packages/runner/src/activity-feed.ts#L16), [`Managed`](../../../packages/runner/src/activity-feed.ts#L17), [`ActivityPeer`](../../../packages/runner/src/activity-feed.ts#L78), [`SummaryHistory`](../../../packages/runner/src/activity-feed.ts#L79).
- **Methods and local callables** [`fire`](../../../packages/runner/src/activity-feed.ts#L65), [`[Symbol.dispose]`](../../../packages/runner/src/activity-feed.ts#L72), [`remember`](../../../packages/runner/src/activity-feed.ts#L84), [`publish`](../../../packages/runner/src/activity-feed.ts#L88), [`flush`](../../../packages/runner/src/activity-feed.ts#L108), [`enqueue`](../../../packages/runner/src/activity-feed.ts#L153),
  [`schedule`](../../../packages/runner/src/activity-feed.ts#L166), [`write`](../../../packages/runner/src/activity-feed.ts#L169), [`scheduleMirror`](../../../packages/runner/src/activity-feed.ts#L194), [`dirty`](../../../packages/runner/src/activity-feed.ts#L216), [`Sample`](../../../packages/runner/src/activity-feed.ts#L222), [`sample`](../../../packages/runner/src/activity-feed.ts#L235),
  [`heartbeat`](../../../packages/runner/src/activity-feed.ts#L260), [`end`](../../../packages/runner/src/activity-feed.ts#L281), [`stop`](../../../packages/runner/src/activity-feed.ts#L285), [`[Symbol.asyncDispose]`](../../../packages/runner/src/activity-feed.ts#L297).
- **Persisted names, identifiers and wire literals** [`runner.summary`](../../../packages/runner/src/activity-feed.ts#L97), [`runner.heartbeat`](../../../packages/runner/src/activity-feed.ts#L269).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@hudson/protocol/rp1`, `@hudson/shared/coalesce`, `@hudson/shared/clock`, [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), `@hudson/store/thread-storage`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./runner.ts`](../../../packages/runner/src/runner.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [activity-summary.ts](../../../packages/runner/src/activity-summary.ts)

- **Exports** [`SummaryOptions`](../../../packages/runner/src/activity-summary.ts#L51), [`lastProviderResponse`](../../../packages/runner/src/activity-summary.ts#L106), [`projectRunnerSummary`](../../../packages/runner/src/activity-summary.ts#L223), [`closedRunnerSummary`](../../../packages/runner/src/activity-summary.ts#L512), [`patchedRunnerSummary`](../../../packages/runner/src/activity-summary.ts#L520).
- **File-level declarations** [`Summary`](../../../packages/runner/src/activity-summary.ts#L39), [`latestRun`](../../../packages/runner/src/activity-summary.ts#L40), [`wireSummary`](../../../packages/runner/src/activity-summary.ts#L47), [`Audience`](../../../packages/runner/src/activity-summary.ts#L50), [`storedDocument`](../../../packages/runner/src/activity-summary.ts#L62), [`sumUsage`](../../../packages/runner/src/activity-summary.ts#L77),
  [`LastRequestUsage`](../../../packages/runner/src/activity-summary.ts#L92), [`ClosedConversationCacheEntry`](../../../packages/runner/src/activity-summary.ts#L98), [`closedConversationUsageCache`](../../../packages/runner/src/activity-summary.ts#L102), [`lastRequestUsage`](../../../packages/runner/src/activity-summary.ts#L133), [`activity`](../../../packages/runner/src/activity-summary.ts#L163),
  [`attention`](../../../packages/runner/src/activity-summary.ts#L181).
- **Methods and local callables** [`urgency`](../../../packages/runner/src/activity-summary.ts#L191), [`shortSleep`](../../../packages/runner/src/activity-summary.ts#L431).
- **Persisted names, identifiers and wire literals** [`hudson.control`](../../../packages/runner/src/activity-summary.ts#L232), [`hudson.idle-compaction`](../../../packages/runner/src/activity-summary.ts#L247), [`hudson.outbox-delivery`](../../../packages/runner/src/activity-summary.ts#L247), [`hudson.usage`](../../../packages/runner/src/activity-summary.ts#L314), [`hudson.inference`](../../../packages/runner/src/activity-summary.ts#L373).
- **Hudson, Pi and local dependencies** [`./commands/follow.ts`](../../../packages/runner/src/commands/follow.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  `@hudson/agent/context`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/settings`, `@hudson/protocol/rp1`, `@hudson/store/closed-thread`, `@hudson/store/errors`, `@hudson/store/thread-storage`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./mounts/inference-suspension.ts`](../../../packages/runner/src/mounts/inference-suspension.ts),
  [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts).

#### [after-run-checks.ts](../../../packages/runner/src/after-run-checks.ts)

- **Exports** [`afterRunChecks`](../../../packages/runner/src/after-run-checks.ts#L20).
- **File-level declarations** [`range`](../../../packages/runner/src/after-run-checks.ts#L17), [`phase`](../../../packages/runner/src/after-run-checks.ts#L18), [`done`](../../../packages/runner/src/after-run-checks.ts#L19).
- **Methods and local callables** [`initial`](../../../packages/runner/src/after-run-checks.ts#L32), [`migrate`](../../../packages/runner/src/after-run-checks.ts#L33), [`check`](../../../packages/runner/src/after-run-checks.ts#L38), [`abort`](../../../packages/runner/src/after-run-checks.ts#L84), [`afterRun`](../../../packages/runner/src/after-run-checks.ts#L93).
- **Registry keys and phases** [`check`](../../../packages/runner/src/after-run-checks.ts#L38).
- **Persisted names, identifiers and wire literals** [`hudson.after-run-checks`](../../../packages/runner/src/after-run-checks.ts#L30), [`hudson.notice`](../../../packages/runner/src/after-run-checks.ts#L57), [`hudson-configured-run-checks`](../../../packages/runner/src/after-run-checks.ts#L89).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/shared/clock`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./workspace-checks.ts`](../../../packages/runner/src/workspace-checks.ts), [`./workspace-setup.ts`](../../../packages/runner/src/workspace-setup.ts).
- **Schema and registration sites**
  [`range schema`](../../../packages/runner/src/after-run-checks.ts#L17), [`phase schema`](../../../packages/runner/src/after-run-checks.ts#L18), [`defineTask hudson.after-run-checks`](../../../packages/runner/src/after-run-checks.ts#L29), [`defineExtension hudson-configured-run-checks`](../../../packages/runner/src/after-run-checks.ts#L88), [`hook GenerationTask`](../../../packages/runner/src/after-run-checks.ts#L92),
  [`afterRun hook binding`](../../../packages/runner/src/after-run-checks.ts#L93).

#### [agent-admission.ts](../../../packages/runner/src/agent-admission.ts)

- **Exports** [`prepareStoredAgents`](../../../packages/runner/src/agent-admission.ts#L16), [`storedToolPins`](../../../packages/runner/src/agent-admission.ts#L82).
- **File-level declarations** [`AgentKind`](../../../packages/runner/src/agent-admission.ts#L14), [`loadedTools`](../../../packages/runner/src/agent-admission.ts#L69).
- **Persisted names, identifiers and wire literals** [`hudson.agent.turn-limit`](../../../packages/runner/src/agent-admission.ts#L23).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/registry/documents`, `@hudson/agent/settings`, `@hudson/store/thread-storage`.

#### [approved-patch.ts](../../../packages/runner/src/approved-patch.ts)

- **Exports** [`resumeApprovedNative`](../../../packages/runner/src/approved-patch.ts#L20).
- **File-level declarations** [`Call`](../../../packages/runner/src/approved-patch.ts#L19).
- **Methods and local callables** [`outsideApprovedCall`](../../../packages/runner/src/approved-patch.ts#L47), [`commit`](../../../packages/runner/src/approved-patch.ts#L63).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/broker-client`, `@hudson/agent/tools`, [`./stock-held-actions.ts`](../../../packages/runner/src/stock-held-actions.ts).

#### [approved-payment.ts](../../../packages/runner/src/approved-payment.ts)

- **Exports** [`PaymentBudgetPausedError`](../../../packages/runner/src/approved-payment.ts#L5), [`reserveApprovedPayment`](../../../packages/runner/src/approved-payment.ts#L7).
- **Hudson, Pi and local dependencies** `@hudson/policy/held`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [assistant-timing.ts](../../../packages/runner/src/assistant-timing.ts)

- **Exports** [`measureAssistantBlocks`](../../../packages/runner/src/assistant-timing.ts#L7).
- **File-level declarations** [`Runtime`](../../../packages/runner/src/assistant-timing.ts#L4), [`Block`](../../../packages/runner/src/assistant-timing.ts#L5).
- **Methods and local callables** [`get`](../../../packages/runner/src/assistant-timing.ts#L17), [`get`](../../../packages/runner/src/assistant-timing.ts#L22), [`stream`](../../../packages/runner/src/assistant-timing.ts#L24), [`get`](../../../packages/runner/src/assistant-timing.ts#L29), [`stamp`](../../../packages/runner/src/assistant-timing.ts#L65), [`restore`](../../../packages/runner/src/assistant-timing.ts#L84).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts).

#### [blob-rpc.ts](../../../packages/runner/src/blob-rpc.ts)

- **Exports** [`handleWorkBlobRpc`](../../../packages/runner/src/blob-rpc.ts#L22), [`handleViewBlobRpc`](../../../packages/runner/src/blob-rpc.ts#L51).
- **File-level declarations** [`hashParameter`](../../../packages/runner/src/blob-rpc.ts#L7), [`wireStat`](../../../packages/runner/src/blob-rpc.ts#L17).
- **Persisted names, identifiers and wire literals** [`blob.stat`](../../../packages/runner/src/blob-rpc.ts#L28), [`blob.adopt`](../../../packages/runner/src/blob-rpc.ts#L32).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/store/attachments`, `@hudson/store/blobs`, `@hudson/store/closed-thread`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [branches.ts](../../../packages/runner/src/branches.ts)

- **Exports** [`branchResult`](../../../packages/runner/src/branches.ts#L20).
- **File-level declarations** [`branchIndex`](../../../packages/runner/src/branches.ts#L5).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/rp1`.
- **Schema and registration sites**
  [`branchIndex schema`](../../../packages/runner/src/branches.ts#L5).

#### [cache-cost.ts](../../../packages/runner/src/cache-cost.ts)

- **Exports** [`learnedCacheCost`](../../../packages/runner/src/cache-cost.ts#L6).
- **Persisted names, identifiers and wire literals** [`inference.context`](../../../packages/runner/src/cache-cost.ts#L15).
- **Hudson, Pi and local dependencies** `@hudson/agent/hooks`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [capabilities.ts](../../../packages/runner/src/capabilities.ts)

- **Exports** [`runnerCapabilities`](../../../packages/runner/src/capabilities.ts#L9).
- **File-level declarations** [`agentKind`](../../../packages/runner/src/capabilities.ts#L7).
- **Hudson, Pi and local dependencies** [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), [`./provides.ts`](../../../packages/runner/src/provides.ts), [`./runtime.ts`](../../../packages/runner/src/runtime.ts).

#### [card-grants.ts](../../../packages/runner/src/card-grants.ts)

- **Exports** [`applyStandingGrant`](../../../packages/runner/src/card-grants.ts#L5).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [channel-output.ts](../../../packages/runner/src/channel-output.ts)

- **Exports** [`channelOutputName`](../../../packages/runner/src/channel-output.ts#L6), [`stockChannelOutput`](../../../packages/runner/src/channel-output.ts#L8).
- **Methods and local callables** [`post`](../../../packages/runner/src/channel-output.ts#L11), [`send`](../../../packages/runner/src/channel-output.ts#L43), [`readBack`](../../../packages/runner/src/channel-output.ts#L47).
- **Hudson, Pi and local dependencies** `@hudson/protocol/hub`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).

#### [checkpoint-receipts.ts](../../../packages/runner/src/checkpoint-receipts.ts)

- **Exports** [`observeCheckpointReceipts`](../../../packages/runner/src/checkpoint-receipts.ts#L12).
- **Methods and local callables** [`reconcile`](../../../packages/runner/src/checkpoint-receipts.ts#L24), [`schedule`](../../../packages/runner/src/checkpoint-receipts.ts#L29), [`advance`](../../../packages/runner/src/checkpoint-receipts.ts#L46), [`end`](../../../packages/runner/src/checkpoint-receipts.ts#L56), [`recover`](../../../packages/runner/src/checkpoint-receipts.ts#L60),
  [`close`](../../../packages/runner/src/checkpoint-receipts.ts#L68).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/hooks`.

#### [close-report.ts](../../../packages/runner/src/close-report.ts)

- **Exports** [`CloseInputs`](../../../packages/runner/src/close-report.ts#L19), [`CapturedCloseReport`](../../../packages/runner/src/close-report.ts#L27), [`captureCloseReport`](../../../packages/runner/src/close-report.ts#L60).
- **File-level declarations** [`pages`](../../../packages/runner/src/close-report.ts#L35), [`committedWake`](../../../packages/runner/src/close-report.ts#L44).
- **Methods and local callables** [`recordVersion`](../../../packages/runner/src/close-report.ts#L81), [`namedVersion`](../../../packages/runner/src/close-report.ts#L84), [`readDocuments`](../../../packages/runner/src/close-report.ts#L92).
- **Persisted names, identifiers and wire literals** [`hudson.thread`](../../../packages/runner/src/close-report.ts#L77), [`pi.sqlite_schema`](../../../packages/runner/src/close-report.ts#L78), [`pi.durable`](../../../packages/runner/src/close-report.ts#L79).
- **Hudson, Pi and local dependencies** `@hudson/agent/context`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-durable/storage/sqlite`, `@hudson/store/requirements`, `@hudson/store/thread-storage`, [`./provides.ts`](../../../packages/runner/src/provides.ts).

#### [command-checkpoint.ts](../../../packages/runner/src/command-checkpoint.ts)

- **Exports** [`commandCheckpointRecord`](../../../packages/runner/src/command-checkpoint.ts#L54), [`CommandCheckpointRecord`](../../../packages/runner/src/command-checkpoint.ts#L79), [`commandCheckpoints`](../../../packages/runner/src/command-checkpoint.ts#L97), [`commandUndo`](../../../packages/runner/src/command-checkpoint.ts#L412).
- **File-level declarations** [`target`](../../../packages/runner/src/command-checkpoint.ts#L22), [`commandScope`](../../../packages/runner/src/command-checkpoint.ts#L26), [`execute`](../../../packages/runner/src/command-checkpoint.ts#L27), [`diff`](../../../packages/runner/src/command-checkpoint.ts#L28), [`trackedFiles`](../../../packages/runner/src/command-checkpoint.ts#L30),
  [`workspacePath`](../../../packages/runner/src/command-checkpoint.ts#L48), [`marker`](../../../packages/runner/src/command-checkpoint.ts#L81), [`markId`](../../../packages/runner/src/command-checkpoint.ts#L86), [`Options`](../../../packages/runner/src/command-checkpoint.ts#L88), [`completionKey`](../../../packages/runner/src/command-checkpoint.ts#L391), [`completion`](../../../packages/runner/src/command-checkpoint.ts#L392),
  [`undoAction`](../../../packages/runner/src/command-checkpoint.ts#L399), [`contentDigest`](../../../packages/runner/src/command-checkpoint.ts#L426).
- **Methods and local callables** [`observe`](../../../packages/runner/src/command-checkpoint.ts#L98), [`recordObserved`](../../../packages/runner/src/command-checkpoint.ts#L127), [`mark`](../../../packages/runner/src/command-checkpoint.ts#L207), [`capture`](../../../packages/runner/src/command-checkpoint.ts#L237), [`complete`](../../../packages/runner/src/command-checkpoint.ts#L287).
- **Persisted names, identifiers and wire literals** [`workspace.diff`](../../../packages/runner/src/command-checkpoint.ts#L28), [`hudson.file-write`](../../../packages/runner/src/command-checkpoint.ts#L186), [`hudson.policy-observation`](../../../packages/runner/src/command-checkpoint.ts#L223), [`hudson.checkpoint`](../../../packages/runner/src/command-checkpoint.ts#L367),
  [`workspace.restore`](../../../packages/runner/src/command-checkpoint.ts#L406).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools/command`, `@hudson/policy/checkpoint`, `@hudson/policy/guard`, `@hudson/protocol/jsonrpc`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, `@hudson/shared/clock`, [`./commands/journal.ts`](../../../packages/runner/src/commands/journal.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./workspace-checkpoint.ts`](../../../packages/runner/src/workspace-checkpoint.ts).
- **Schema and registration sites**
  [`target schema`](../../../packages/runner/src/command-checkpoint.ts#L22), [`commandScope schema`](../../../packages/runner/src/command-checkpoint.ts#L26), [`commandCheckpointRecord schema`](../../../packages/runner/src/command-checkpoint.ts#L54), [`marker schema`](../../../packages/runner/src/command-checkpoint.ts#L81), [`completion schema`](../../../packages/runner/src/command-checkpoint.ts#L392).

#### [command-output-source.ts](../../../packages/runner/src/command-output-source.ts)

- **Exports** [`commandOutputSource`](../../../packages/runner/src/command-output-source.ts#L6).
- **Methods and local callables** [`read`](../../../packages/runner/src/command-output-source.ts#L20).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ids`, `@hudson/store/attachments`, `@hudson/store/thread-storage`, [`./commands/output.ts`](../../../packages/runner/src/commands/output.ts).

#### [creation-core.ts](../../../packages/runner/src/creation-core.ts)

- **Exports** [`requireCreationCore`](../../../packages/runner/src/creation-core.ts#L32).
- **File-level declarations** [`CreationTransaction`](../../../packages/runner/src/creation-core.ts#L10), [`canSettle`](../../../packages/runner/src/creation-core.ts#L15), [`selectsCore`](../../../packages/runner/src/creation-core.ts#L24).
- **Persisted names, identifiers and wire literals** [`hudson-core`](../../../packages/runner/src/creation-core.ts#L25).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`.

#### [daemon-identity.ts](../../../packages/runner/src/daemon-identity.ts)

- **Exports** [`verifyAdoptingDaemon`](../../../packages/runner/src/daemon-identity.ts#L8).
- **Persisted names, identifiers and wire literals** [`runner.sock`](../../../packages/runner/src/daemon-identity.ts#L19).
- **Hudson, Pi and local dependencies** `@hudson/protocol/discovery`, `@hudson/store/fs`, `@hudson/store/socket-peer`, `@hudson/store/process`.

#### [daemon-session.ts](../../../packages/runner/src/daemon-session.ts)

- **Exports** [`runnerRedialSchedule`](../../../packages/runner/src/daemon-session.ts#L10), [`DaemonSession`](../../../packages/runner/src/daemon-session.ts#L21).
- **File-level declarations** [`Receive`](../../../packages/runner/src/daemon-session.ts#L8), [`Open`](../../../packages/runner/src/daemon-session.ts#L9), [`unavailable`](../../../packages/runner/src/daemon-session.ts#L18).
- **Methods and local callables** [`constructor`](../../../packages/runner/src/daemon-session.ts#L33), [`get signal`](../../../packages/runner/src/daemon-session.ts#L44), [`get closed`](../../../packages/runner/src/daemon-session.ts#L47), [`get connection`](../../../packages/runner/src/daemon-session.ts#L50), [`get online`](../../../packages/runner/src/daemon-session.ts#L53), [`#dial`](../../../packages/runner/src/daemon-session.ts#L56),
  [`start`](../../../packages/runner/src/daemon-session.ts#L84), [`#monitor`](../../../packages/runner/src/daemon-session.ts#L103), [`#finish`](../../../packages/runner/src/daemon-session.ts#L144), [`#available`](../../../packages/runner/src/daemon-session.ts#L148), [`call`](../../../packages/runner/src/daemon-session.ts#L161), [`retryDisconnectedCall`](../../../packages/runner/src/daemon-session.ts#L165),
  [`notify`](../../../packages/runner/src/daemon-session.ts#L176), [`flushDeliveryReplies`](../../../packages/runner/src/daemon-session.ts#L192), [`[Symbol.asyncDispose]`](../../../packages/runner/src/daemon-session.ts#L195).
- **Persisted names, identifiers and wire literals** [`runner.summary`](../../../packages/runner/src/daemon-session.ts#L179), [`runner.heartbeat`](../../../packages/runner/src/daemon-session.ts#L179), [`runner.wake`](../../../packages/runner/src/daemon-session.ts#L179), [`runner.update`](../../../packages/runner/src/daemon-session.ts#L190).
- **Hudson, Pi and local dependencies** [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), `@hudson/shared/clock`, `@hudson/shared/retry`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [deliver.ts](../../../packages/runner/src/deliver.ts)

- **Exports** [`decodeRunnerDeliveries`](../../../packages/runner/src/deliver.ts#L47) → [`./delivery-codec.ts`](../../../packages/runner/src/delivery-codec.ts), [`DeliveryStage`](../../../packages/runner/src/deliver.ts#L56), [`applyRunnerDelivery`](../../../packages/runner/src/deliver.ts#L401).
- **File-level declarations** [`CommandExitDelivery`](../../../packages/runner/src/deliver.ts#L49), [`machineNoticeType`](../../../packages/runner/src/deliver.ts#L50), [`captureAt`](../../../packages/runner/src/deliver.ts#L53), [`memoryAdmitted`](../../../packages/runner/src/deliver.ts#L54), [`CapturedCheckpoint`](../../../packages/runner/src/deliver.ts#L55), [`DeliveryOptions`](../../../packages/runner/src/deliver.ts#L63),
  [`Prepared`](../../../packages/runner/src/deliver.ts#L112), [`Runner`](../../../packages/runner/src/deliver.ts#L113), [`EntryDelivery`](../../../packages/runner/src/deliver.ts#L114), [`placed`](../../../packages/runner/src/deliver.ts#L117), [`commitEntry`](../../../packages/runner/src/deliver.ts#L121).
- **Methods and local callables** [`submit`](../../../packages/runner/src/deliver.ts#L141), [`allocateNotify`](../../../packages/runner/src/deliver.ts#L309), [`admit`](../../../packages/runner/src/deliver.ts#L573), [`lookupBlob`](../../../packages/runner/src/deliver.ts#L632).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/deliver.ts#L341), [`hudson.file-write`](../../../packages/runner/src/deliver.ts#L442), [`hudson.memory.notice`](../../../packages/runner/src/deliver.ts#L453), [`hudson.staff.segment`](../../../packages/runner/src/deliver.ts#L486), [`hudson.staff.segment/`](../../../packages/runner/src/deliver.ts#L504).
- **Hudson, Pi and local dependencies** `@hudson/project/memory`, `@hudson/project/client`, `@hudson/protocol/project`, `@hudson/protocol/ids`, [`./idle-compaction.ts`](../../../packages/runner/src/idle-compaction.ts), `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-durable/tools`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  [`./machine-interruptions.ts`](../../../packages/runner/src/machine-interruptions.ts), [`./machine-notice.ts`](../../../packages/runner/src/machine-notice.ts), `@hudson/policy/ingress`, `@hudson/agent/context`, `@hudson/policy/origins`, `@hudson/protocol/rp1`, `@hudson/store/attachments`, `@hudson/store/thread-storage`, [`./image-processor.ts`](../../../packages/runner/src/image-processor.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./workspace-checkpoint.ts`](../../../packages/runner/src/workspace-checkpoint.ts), [`./interrupt.ts`](../../../packages/runner/src/interrupt.ts), [`./input-arrivals.ts`](../../../packages/runner/src/input-arrivals.ts), [`./interactions.ts`](../../../packages/runner/src/interactions.ts), [`./runner.ts`](../../../packages/runner/src/runner.ts),
  [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), `@hudson/shared/clock`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).
- **Schema and registration sites**
  [`machineNoticeType schema`](../../../packages/runner/src/deliver.ts#L50).

#### [delivery-codec.ts](../../../packages/runner/src/delivery-codec.ts)

- **Exports** [`DecodedRunnerDelivery`](../../../packages/runner/src/delivery-codec.ts#L13), [`decodeRunnerDeliveries`](../../../packages/runner/src/delivery-codec.ts#L50).
- **File-level declarations** [`packet`](../../../packages/runner/src/delivery-codec.ts#L8), [`invalidPacket`](../../../packages/runner/src/delivery-codec.ts#L17), [`decodeItem`](../../../packages/runner/src/delivery-codec.ts#L21), [`decodeBulkItem`](../../../packages/runner/src/delivery-codec.ts#L36).
- **Hudson, Pi and local dependencies** `@hudson/protocol/codec`, `@hudson/protocol/hub`, `@hudson/protocol/rp1`, `@hudson/protocol/schema`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [discovery-compaction.ts](../../../packages/runner/src/discovery-compaction.ts)

- **Exports** [`requestConversationCompaction`](../../../packages/runner/src/discovery-compaction.ts#L3), [`requestDiscoveryCompaction`](../../../packages/runner/src/discovery-compaction.ts#L22).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`.

#### [entry-origins.ts](../../../packages/runner/src/entry-origins.ts)

- **Exports** [`EntryOriginContext`](../../../packages/runner/src/entry-origins.ts#L41), [`toolEvidence`](../../../packages/runner/src/entry-origins.ts#L65), [`nativeEntryPhase`](../../../packages/runner/src/entry-origins.ts#L110).
- **File-level declarations** [`Runtime`](../../../packages/runner/src/entry-origins.ts#L48), [`NativePhase`](../../../packages/runner/src/entry-origins.ts#L49), [`forwarded`](../../../packages/runner/src/entry-origins.ts#L55), [`originatingCall`](../../../packages/runner/src/entry-origins.ts#L71), [`compactionContext`](../../../packages/runner/src/entry-origins.ts#L83).
- **Methods and local callables** [`get`](../../../packages/runner/src/entry-origins.ts#L57), [`summary`](../../../packages/runner/src/entry-origins.ts#L136), [`commit`](../../../packages/runner/src/entry-origins.ts#L156), [`append`](../../../packages/runner/src/entry-origins.ts#L179), [`context`](../../../packages/runner/src/entry-origins.ts#L292).
- **Persisted names, identifiers and wire literals** [`hudson.fragment`](../../../packages/runner/src/entry-origins.ts#L89), [`hudson-checkpoint-retention`](../../../packages/runner/src/entry-origins.ts#L160).
- **Hudson, Pi and local dependencies** `@hudson/protocol/project`, `@earendil-works/pi-durable`, `@earendil-works/chord/json`, `@hudson/agent/hooks`, `@hudson/policy/origins`, `@hudson/policy/ingress`, [`./assistant-timing.ts`](../../../packages/runner/src/assistant-timing.ts), [`./progress-outbox.ts`](../../../packages/runner/src/progress-outbox.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts),
  `@hudson/agent/context`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./run-end.ts`](../../../packages/runner/src/run-end.ts), [`./run-memory-citations.ts`](../../../packages/runner/src/run-memory-citations.ts), [`./thread-outbox-tool.ts`](../../../packages/runner/src/thread-outbox-tool.ts).

#### [entry-registry.ts](../../../packages/runner/src/entry-registry.ts)

- **Exports** [`entryBlobRef`](../../../packages/runner/src/entry-registry.ts#L15), [`machineNoticeData`](../../../packages/runner/src/entry-registry.ts#L96), [`noticeData`](../../../packages/runner/src/entry-registry.ts#L97), [`assistantTiming`](../../../packages/runner/src/entry-registry.ts#L138), [`hudsonEntries`](../../../packages/runner/src/entry-registry.ts#L150), [`HudsonEntryKind`](../../../packages/runner/src/entry-registry.ts#L239),
  [`HudsonEntryData`](../../../packages/runner/src/entry-registry.ts#L240), [`hudsonEntryData`](../../../packages/runner/src/entry-registry.ts#L243), [`hudsonEntry`](../../../packages/runner/src/entry-registry.ts#L246).
- **File-level declarations** [`text`](../../../packages/runner/src/entry-registry.ts#L10), [`count`](../../../packages/runner/src/entry-registry.ts#L11), [`integer`](../../../packages/runner/src/entry-registry.ts#L12), [`data`](../../../packages/runner/src/entry-registry.ts#L13), [`digest`](../../../packages/runner/src/entry-registry.ts#L14), [`principal`](../../../packages/runner/src/entry-registry.ts#L23),
  [`origin`](../../../packages/runner/src/entry-registry.ts#L24), [`outcome`](../../../packages/runner/src/entry-registry.ts#L38), [`usage`](../../../packages/runner/src/entry-registry.ts#L51), [`answerNotice`](../../../packages/runner/src/entry-registry.ts#L65), [`branchNotice`](../../../packages/runner/src/entry-registry.ts#L77), [`moveNotice`](../../../packages/runner/src/entry-registry.ts#L85),
  [`machineNotices`](../../../packages/runner/src/entry-registry.ts#L86), [`entry`](../../../packages/runner/src/entry-registry.ts#L143).
- **Registry keys and phases** [`title`](../../../packages/runner/src/entry-registry.ts#L66), [`interactionId`](../../../packages/runner/src/entry-registry.ts#L67), [`callId`](../../../packages/runner/src/entry-registry.ts#L68), [`via`](../../../packages/runner/src/entry-registry.ts#L69), [`note`](../../../packages/runner/src/entry-registry.ts#L70), [`result`](../../../packages/runner/src/entry-registry.ts#L71),
  [`toEntryId`](../../../packages/runner/src/entry-registry.ts#L78), [`fromThreadId`](../../../packages/runner/src/entry-registry.ts#L79), [`checkpointId`](../../../packages/runner/src/entry-registry.ts#L80), [`workspaceRestore`](../../../packages/runner/src/entry-registry.ts#L81), [`effects`](../../../packages/runner/src/entry-registry.ts#L82), [`omitted`](../../../packages/runner/src/entry-registry.ts#L83),
  [`migrationId`](../../../packages/runner/src/entry-registry.ts#L85), [`fromHostId`](../../../packages/runner/src/entry-registry.ts#L85), [`toHostId`](../../../packages/runner/src/entry-registry.ts#L85).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/entry-registry.ts#L151), [`hudson.wake`](../../../packages/runner/src/entry-registry.ts#L167), [`hudson.message`](../../../packages/runner/src/entry-registry.ts#L179), [`hudson.notice`](../../../packages/runner/src/entry-registry.ts#L191), [`hudson.interrupt`](../../../packages/runner/src/entry-registry.ts#L192),
  [`hudson.checkpoint`](../../../packages/runner/src/entry-registry.ts#L203), [`hudson.timer`](../../../packages/runner/src/entry-registry.ts#L214), [`hudson.run_end`](../../../packages/runner/src/entry-registry.ts#L219), [`hudson.compaction`](../../../packages/runner/src/entry-registry.ts#L237).
- **Hudson, Pi and local dependencies** `@hudson/protocol/project`, `@hudson/protocol/ids`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/protocol/compaction`, `@hudson/protocol/rp1`, `@hudson/store/attachments`.
- **Schema and registration sites**
  [`noticeData schema`](../../../packages/runner/src/entry-registry.ts#L97), [`defineEntry hudson.input`](../../../packages/runner/src/entry-registry.ts#L152), [`defineEntry hudson.wake`](../../../packages/runner/src/entry-registry.ts#L168), [`defineEntry hudson.message`](../../../packages/runner/src/entry-registry.ts#L180), [`defineEntry hudson.notice`](../../../packages/runner/src/entry-registry.ts#L191),
  [`defineEntry hudson.interrupt`](../../../packages/runner/src/entry-registry.ts#L193), [`defineEntry hudson.checkpoint`](../../../packages/runner/src/entry-registry.ts#L204), [`defineEntry hudson.timer`](../../../packages/runner/src/entry-registry.ts#L215), [`defineEntry hudson.run_end`](../../../packages/runner/src/entry-registry.ts#L220), [`defineEntry hudson.compaction`](../../../packages/runner/src/entry-registry.ts#L237).

#### [exit-codes.ts](../../../packages/runner/src/exit-codes.ts)

- **Exports** [`runnerExitCodes`](../../../packages/runner/src/exit-codes.ts#L3), [`signalExitCode`](../../../packages/runner/src/exit-codes.ts#L13).
- **Hudson, Pi and local dependencies** `@hudson/protocol/errors`.

#### [file-write-proof.ts](../../../packages/runner/src/file-write-proof.ts)

- **Exports** [`fileWriteProofRequest`](../../../packages/runner/src/file-write-proof.ts#L108), [`withFileWriteProof`](../../../packages/runner/src/file-write-proof.ts#L119).
- **File-level declarations** [`image`](../../../packages/runner/src/file-write-proof.ts#L9), [`images`](../../../packages/runner/src/file-write-proof.ts#L16), [`receipt`](../../../packages/runner/src/file-write-proof.ts#L17), [`history`](../../../packages/runner/src/file-write-proof.ts#L24), [`journal`](../../../packages/runner/src/file-write-proof.ts#L27), [`Pi`](../../../packages/runner/src/file-write-proof.ts#L32),
  [`Placement`](../../../packages/runner/src/file-write-proof.ts#L33), [`sameImage`](../../../packages/runner/src/file-write-proof.ts#L35), [`verified`](../../../packages/runner/src/file-write-proof.ts#L39).
- **Methods and local callables** [`atReceipt`](../../../packages/runner/src/file-write-proof.ts#L78).
- **Persisted names, identifiers and wire literals** [`hudson.file-write`](../../../packages/runner/src/file-write-proof.ts#L41), [`thread.entry`](../../../packages/runner/src/file-write-proof.ts#L110).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`images schema`](../../../packages/runner/src/file-write-proof.ts#L16), [`receipt schema`](../../../packages/runner/src/file-write-proof.ts#L17), [`history schema`](../../../packages/runner/src/file-write-proof.ts#L24), [`journal schema`](../../../packages/runner/src/file-write-proof.ts#L27).

#### [fork-copy.ts](../../../packages/runner/src/fork-copy.ts)

- **Exports** [`forkMaintenanceMethods`](../../../packages/runner/src/fork-copy.ts#L35), [`sanitizeFork`](../../../packages/runner/src/fork-copy.ts#L44), [`finishFork`](../../../packages/runner/src/fork-copy.ts#L105).
- **File-level declarations** [`usageDocument`](../../../packages/runner/src/fork-copy.ts#L31), [`Source`](../../../packages/runner/src/fork-copy.ts#L33).
- **Methods and local callables** [`close`](../../../packages/runner/src/fork-copy.ts#L61), [`ForkInit`](../../../packages/runner/src/fork-copy.ts#L116), [`initialise`](../../../packages/runner/src/fork-copy.ts#L117).
- **Persisted names, identifiers and wire literals** [`thread.branches`](../../../packages/runner/src/fork-copy.ts#L36), [`thread.entries`](../../../packages/runner/src/fork-copy.ts#L37), [`thread.inspect`](../../../packages/runner/src/fork-copy.ts#L38), [`thread.patch`](../../../packages/runner/src/fork-copy.ts#L39), [`runner.drain`](../../../packages/runner/src/fork-copy.ts#L40),
  [`runner.unload`](../../../packages/runner/src/fork-copy.ts#L41), [`hudson.notice`](../../../packages/runner/src/fork-copy.ts#L132).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), `@hudson/inference/usage-report`, `@hudson/shared/clock`, `@hudson/project/client/documents`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  `@hudson/store/thread-storage`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/fork-copy.ts#L31).

#### [forwarded-continue.ts](../../../packages/runner/src/forwarded-continue.ts)

- **Exports** [`continueThread`](../../../packages/runner/src/forwarded-continue.ts#L43).
- **File-level declarations** [`cutOffAnswer`](../../../packages/runner/src/forwarded-continue.ts#L21).
- **Persisted names, identifiers and wire literals** [`thread.continue`](../../../packages/runner/src/forwarded-continue.ts#L59), [`hudson.continue`](../../../packages/runner/src/forwarded-continue.ts#L110).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/codec`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), `@hudson/shared/clock`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).

#### [forwarded-invocation.ts](../../../packages/runner/src/forwarded-invocation.ts)

- **Exports** [`isAddressedForward`](../../../packages/runner/src/forwarded-invocation.ts#L7), [`parseForwardedInvocation`](../../../packages/runner/src/forwarded-invocation.ts#L16).
- **Hudson, Pi and local dependencies** `@hudson/protocol/codec`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [forwarded-reads.ts](../../../packages/runner/src/forwarded-reads.ts)

- **Exports** [`forwardedTranscriptRead`](../../../packages/runner/src/forwarded-reads.ts#L24).
- **File-level declarations** [`conversationNumber`](../../../packages/runner/src/forwarded-reads.ts#L15).
- **Persisted names, identifiers and wire literals** [`thread.entries`](../../../packages/runner/src/forwarded-reads.ts#L26), [`thread.search`](../../../packages/runner/src/forwarded-reads.ts#L26).
- **Hudson, Pi and local dependencies** `@hudson/protocol/codec`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/protocol/ssp`, `@hudson/store/closed-thread`, [`./forwarded-invocation.ts`](../../../packages/runner/src/forwarded-invocation.ts), [`./transcript-rpc.ts`](../../../packages/runner/src/transcript-rpc.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [forwarded-rewind-edit.ts](../../../packages/runner/src/forwarded-rewind-edit.ts)

- **Exports** [`createRewindEditPreparer`](../../../packages/runner/src/forwarded-rewind-edit.ts#L16).
- **File-level declarations** [`sourceMetadata`](../../../packages/runner/src/forwarded-rewind-edit.ts#L13), [`Edit`](../../../packages/runner/src/forwarded-rewind-edit.ts#L14).
- **Methods and local callables** [`lookupBlob`](../../../packages/runner/src/forwarded-rewind-edit.ts#L57).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/forwarded-rewind-edit.ts#L73).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-durable/tools`, `@hudson/protocol/rp1`, `@hudson/store/attachments`, `@hudson/store/thread-storage`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts),
  [`./image-processor.ts`](../../../packages/runner/src/image-processor.ts).
- **Schema and registration sites**
  [`sourceMetadata schema`](../../../packages/runner/src/forwarded-rewind-edit.ts#L13).

#### [forwarded-rewind-effects.ts](../../../packages/runner/src/forwarded-rewind-effects.ts)

- **Exports** [`createRewindClassifier`](../../../packages/runner/src/forwarded-rewind-effects.ts#L86), [`deriveRewindEffects`](../../../packages/runner/src/forwarded-rewind-effects.ts#L178).
- **File-level declarations** [`RewindPoint`](../../../packages/runner/src/forwarded-rewind-effects.ts#L13), [`Point`](../../../packages/runner/src/forwarded-rewind-effects.ts#L14), [`EffectClass`](../../../packages/runner/src/forwarded-rewind-effects.ts#L18), [`Script`](../../../packages/runner/src/forwarded-rewind-effects.ts#L19), [`RewindEffect`](../../../packages/runner/src/forwarded-rewind-effects.ts#L20),
  [`Classify`](../../../packages/runner/src/forwarded-rewind-effects.ts#L30), [`Lookup`](../../../packages/runner/src/forwarded-rewind-effects.ts#L31), [`outwardClass`](../../../packages/runner/src/forwarded-rewind-effects.ts#L41), [`completedEffect`](../../../packages/runner/src/forwarded-rewind-effects.ts#L42), [`declined`](../../../packages/runner/src/forwarded-rewind-effects.ts#L51),
  [`recordedEffect`](../../../packages/runner/src/forwarded-rewind-effects.ts#L57), [`LiveNested`](../../../packages/runner/src/forwarded-rewind-effects.ts#L115), [`nestedResult`](../../../packages/runner/src/forwarded-rewind-effects.ts#L122), [`heldResult`](../../../packages/runner/src/forwarded-rewind-effects.ts#L135), [`nestedArguments`](../../../packages/runner/src/forwarded-rewind-effects.ts#L136),
  [`PiReader`](../../../packages/runner/src/forwarded-rewind-effects.ts#L146), [`nestedInput`](../../../packages/runner/src/forwarded-rewind-effects.ts#L147), [`recordedCalls`](../../../packages/runner/src/forwarded-rewind-effects.ts#L153).
- **Methods and local callables** [`add`](../../../packages/runner/src/forwarded-rewind-effects.ts#L192).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/policy/activity`, `@hudson/policy/descriptor`, [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts).
- **Schema and registration sites**
  [`completedEffect schema`](../../../packages/runner/src/forwarded-rewind-effects.ts#L42), [`declined schema`](../../../packages/runner/src/forwarded-rewind-effects.ts#L51), [`nestedResult schema`](../../../packages/runner/src/forwarded-rewind-effects.ts#L122), [`heldResult schema`](../../../packages/runner/src/forwarded-rewind-effects.ts#L135), [`nestedInput schema`](../../../packages/runner/src/forwarded-rewind-effects.ts#L147).

#### [forwarded-rewind-install.ts](../../../packages/runner/src/forwarded-rewind-install.ts)

- **Exports** [`installWorkRewind`](../../../packages/runner/src/forwarded-rewind-install.ts#L15).
- **Methods and local callables** [`activeConversation`](../../../packages/runner/src/forwarded-rewind-install.ts#L36), [`restoreWorkspace`](../../../packages/runner/src/forwarded-rewind-install.ts#L50).
- **Persisted names, identifiers and wire literals** [`workspace.restore`](../../../packages/runner/src/forwarded-rewind-install.ts#L69).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/store/thread-storage`, `@hudson/shared/clock`, [`./forwarded-rewind-edit.ts`](../../../packages/runner/src/forwarded-rewind-edit.ts), [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts), [`./forwarded-rewind-rpc.ts`](../../../packages/runner/src/forwarded-rewind-rpc.ts),
  [`./forwarded-rewind-write.ts`](../../../packages/runner/src/forwarded-rewind-write.ts), [`./workspace-checkpoint.ts`](../../../packages/runner/src/workspace-checkpoint.ts), [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [forwarded-rewind-point.ts](../../../packages/runner/src/forwarded-rewind-point.ts)

- **Exports** [`decodeRewindRequest`](../../../packages/runner/src/forwarded-rewind-point.ts#L22), [`rewindFiles`](../../../packages/runner/src/forwarded-rewind-point.ts#L51), [`readRewindPoint`](../../../packages/runner/src/forwarded-rewind-point.ts#L58), [`rewindInput`](../../../packages/runner/src/forwarded-rewind-point.ts#L84).
- **File-level declarations** [`inputData`](../../../packages/runner/src/forwarded-rewind-point.ts#L17).
- **Persisted names, identifiers and wire literals** [`thread.rewind`](../../../packages/runner/src/forwarded-rewind-point.ts#L24), [`thread.rewind.preview`](../../../packages/runner/src/forwarded-rewind-point.ts#L24).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/codec`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./forwarded-invocation.ts`](../../../packages/runner/src/forwarded-invocation.ts), [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`inputData schema`](../../../packages/runner/src/forwarded-rewind-point.ts#L17).

#### [forwarded-rewind-rpc.ts](../../../packages/runner/src/forwarded-rewind-rpc.ts)

- **Exports** [`createRewindRpc`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L18).
- **File-level declarations** [`Write`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L16).
- **Methods and local callables** [`write`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L129), [`prepare`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L145).
- **Persisted names, identifiers and wire literals** [`thread.rewind.preview`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L28), [`thread.rewind`](../../../packages/runner/src/forwarded-rewind-rpc.ts#L28).
- **Hudson, Pi and local dependencies** [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/codec`, `@hudson/protocol/canonical`, `@hudson/protocol/crypto`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts),
  [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts), [`./forwarded-rewind-edit.ts`](../../../packages/runner/src/forwarded-rewind-edit.ts), [`./forwarded-rewind-write.ts`](../../../packages/runner/src/forwarded-rewind-write.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [forwarded-rewind-view.ts](../../../packages/runner/src/forwarded-rewind-view.ts)

- **Exports** [`createImmutableRewindPreview`](../../../packages/runner/src/forwarded-rewind-view.ts#L16).
- **File-level declarations** [`checkpoint`](../../../packages/runner/src/forwarded-rewind-view.ts#L13), [`writes`](../../../packages/runner/src/forwarded-rewind-view.ts#L14).
- **Methods and local callables** [`entries`](../../../packages/runner/src/forwarded-rewind-view.ts#L42).
- **Persisted names, identifiers and wire literals** [`thread.rewind.preview`](../../../packages/runner/src/forwarded-rewind-view.ts#L26).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/codec`, `@hudson/protocol/ids`, `@hudson/store/closed-thread`, [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts), `@hudson/protocol/rp1`, [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts),
  [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`checkpoint schema`](../../../packages/runner/src/forwarded-rewind-view.ts#L13), [`writes schema`](../../../packages/runner/src/forwarded-rewind-view.ts#L14).

#### [forwarded-rewind-write.ts](../../../packages/runner/src/forwarded-rewind-write.ts)

- **Exports** [`createRewindWriter`](../../../packages/runner/src/forwarded-rewind-write.ts#L46), [`createRewindClassifier`](../../../packages/runner/src/forwarded-rewind-write.ts#L320) → [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts),
  [`deriveRewindEffects`](../../../packages/runner/src/forwarded-rewind-write.ts#L320) → [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts), [`readRewindPoint`](../../../packages/runner/src/forwarded-rewind-write.ts#L321) → [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts),
  [`createRewindRpc`](../../../packages/runner/src/forwarded-rewind-write.ts#L322) → [`./forwarded-rewind-rpc.ts`](../../../packages/runner/src/forwarded-rewind-rpc.ts), [`createRewindEditPreparer`](../../../packages/runner/src/forwarded-rewind-write.ts#L324) → [`./forwarded-rewind-edit.ts`](../../../packages/runner/src/forwarded-rewind-edit.ts).
- **File-level declarations** [`Edit`](../../../packages/runner/src/forwarded-rewind-write.ts#L32), [`EditDraft`](../../../packages/runner/src/forwarded-rewind-write.ts#L33), [`Request`](../../../packages/runner/src/forwarded-rewind-write.ts#L34).
- **Methods and local callables** [`write`](../../../packages/runner/src/forwarded-rewind-write.ts#L70), [`finish`](../../../packages/runner/src/forwarded-rewind-write.ts#L81), [`init`](../../../packages/runner/src/forwarded-rewind-write.ts#L211).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/forwarded-rewind-write.ts#L134), [`pi.user`](../../../packages/runner/src/forwarded-rewind-write.ts#L134), [`hudson.notice`](../../../packages/runner/src/forwarded-rewind-write.ts#L267).
- **Hudson, Pi and local dependencies** [`./stop-commands.ts`](../../../packages/runner/src/stop-commands.ts), [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts), [`./forwarded-rewind-point.ts`](../../../packages/runner/src/forwarded-rewind-point.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-timers.ts`](../../../packages/runner/src/thread-timers.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./run-state.ts`](../../../packages/runner/src/run-state.ts).

#### [forwarded-tasks.ts](../../../packages/runner/src/forwarded-tasks.ts)

- **Exports** [`forwardedReceipt`](../../../packages/runner/src/forwarded-tasks.ts#L31), [`forwardedTaskCommand`](../../../packages/runner/src/forwarded-tasks.ts#L66), [`refreshCoordinator`](../../../packages/runner/src/forwarded-tasks.ts#L143).
- **Methods and local callables** [`replay`](../../../packages/runner/src/forwarded-tasks.ts#L40), [`read`](../../../packages/runner/src/forwarded-tasks.ts#L51), [`apply`](../../../packages/runner/src/forwarded-tasks.ts#L54).
- **Persisted names, identifiers and wire literals** [`thread.withdraw`](../../../packages/runner/src/forwarded-tasks.ts#L69), [`thread.compact`](../../../packages/runner/src/forwarded-tasks.ts#L69), [`hudson.notice`](../../../packages/runner/src/forwarded-tasks.ts#L127), [`hudson.context-refreshed:`](../../../packages/runner/src/forwarded-tasks.ts#L191).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/hooks`, `@hudson/agent/registry/documents`, `@hudson/protocol/canonical`, `@hudson/protocol/codec`, `@hudson/protocol/crypto`, `@hudson/protocol/ids`, [`./forwarded-invocation.ts`](../../../packages/runner/src/forwarded-invocation.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts),
  [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts).

#### [generation-context.ts](../../../packages/runner/src/generation-context.ts)

- **Exports** [`placeGenerationContext`](../../../packages/runner/src/generation-context.ts#L1) → `@hudson/agent/context`.

#### [git-helper.ts](../../../packages/runner/src/git-helper.ts)

- **Exports** [`GitHelperEnvironment`](../../../packages/runner/src/git-helper.ts#L10), [`GitHelperSource`](../../../packages/runner/src/git-helper.ts#L11), [`OpenGitHelper`](../../../packages/runner/src/git-helper.ts#L12), [`deferredGitHelper`](../../../packages/runner/src/git-helper.ts#L22), [`runnerGitCredential`](../../../packages/runner/src/git-helper.ts#L42).
- **File-level declarations** [`Request`](../../../packages/runner/src/git-helper.ts#L8), [`Credential`](../../../packages/runner/src/git-helper.ts#L9).
- **Methods and local callables** [`environment`](../../../packages/runner/src/git-helper.ts#L26), [`[Symbol.asyncDispose]`](../../../packages/runner/src/git-helper.ts#L34).
- **Persisted names, identifiers and wire literals** [`git.credential`](../../../packages/runner/src/git-helper.ts#L51).
- **Hudson, Pi and local dependencies** `@hudson/protocol/bp1`, `@hudson/protocol/ids`, `@hudson/shared/ids`, `@hudson/shared/clock`, `@hudson/telemetry/redact`, [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts).

#### [git-output.ts](../../../packages/runner/src/git-output.ts)

- **Exports** [`gitCredentialOutput`](../../../packages/runner/src/git-output.ts#L10).
- **File-level declarations** [`patterns`](../../../packages/runner/src/git-output.ts#L1).
- **Methods and local callables** [`process`](../../../packages/runner/src/git-output.ts#L13), [`push`](../../../packages/runner/src/git-output.ts#L60), [`flush`](../../../packages/runner/src/git-output.ts#L61).

#### [host-local-memo.ts](../../../packages/runner/src/host-local-memo.ts)

- **Exports** [`HostLocalMemo`](../../../packages/runner/src/host-local-memo.ts#L8), [`hostLocalMemos`](../../../packages/runner/src/host-local-memo.ts#L10).
- **File-level declarations** [`LocalMemo`](../../../packages/runner/src/host-local-memo.ts#L7).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/store/process`.

#### [idle-compaction.ts](../../../packages/runner/src/idle-compaction.ts)

- **Exports** [`idleAlarmDocuments`](../../../packages/runner/src/idle-compaction.ts#L43), [`cancelIdleAlarmForInput`](../../../packages/runner/src/idle-compaction.ts#L67), [`idleCompactionExtension`](../../../packages/runner/src/idle-compaction.ts#L77).
- **File-level declarations** [`alarm`](../../../packages/runner/src/idle-compaction.ts#L27), [`input`](../../../packages/runner/src/idle-compaction.ts#L44), [`checkpoint`](../../../packages/runner/src/idle-compaction.ts#L45), [`finished`](../../../packages/runner/src/idle-compaction.ts#L46), [`key`](../../../packages/runner/src/idle-compaction.ts#L47), [`clear`](../../../packages/runner/src/idle-compaction.ts#L48),
  [`cancelIdleAlarm`](../../../packages/runner/src/idle-compaction.ts#L56).
- **Methods and local callables** [`initial`](../../../packages/runner/src/idle-compaction.ts#L40), [`checkpointWhen`](../../../packages/runner/src/idle-compaction.ts#L41), [`publish`](../../../packages/runner/src/idle-compaction.ts#L87), [`state`](../../../packages/runner/src/idle-compaction.ts#L103), [`compact`](../../../packages/runner/src/idle-compaction.ts#L116), [`initial`](../../../packages/runner/src/idle-compaction.ts#L127),
  [`migrate`](../../../packages/runner/src/idle-compaction.ts#L128), [`wait`](../../../packages/runner/src/idle-compaction.ts#L130), [`abort`](../../../packages/runner/src/idle-compaction.ts#L166), [`beforeRequest`](../../../packages/runner/src/idle-compaction.ts#L179), [`afterRun`](../../../packages/runner/src/idle-compaction.ts#L183).
- **Registry keys and phases** [`wait`](../../../packages/runner/src/idle-compaction.ts#L130).
- **Persisted names, identifiers and wire literals** [`hudson.idle-compaction-alarm`](../../../packages/runner/src/idle-compaction.ts#L35), [`hudson.idle-compaction`](../../../packages/runner/src/idle-compaction.ts#L125), [`hudson-idle-compaction`](../../../packages/runner/src/idle-compaction.ts#L175).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/context`, `@hudson/agent/hooks`, `@hudson/agent/settings`, `@hudson/agent/registry/documents`, [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts).
- **Schema and registration sites**
  [`defineDoc hudson.idle-compaction-alarm`](../../../packages/runner/src/idle-compaction.ts#L27), [`input schema`](../../../packages/runner/src/idle-compaction.ts#L44), [`checkpoint schema`](../../../packages/runner/src/idle-compaction.ts#L45), [`defineTask hudson.idle-compaction`](../../../packages/runner/src/idle-compaction.ts#L124), [`defineExtension hudson-idle-compaction`](../../../packages/runner/src/idle-compaction.ts#L174),
  [`hook GenerationTask`](../../../packages/runner/src/idle-compaction.ts#L178), [`beforeRequest hook binding`](../../../packages/runner/src/idle-compaction.ts#L179), [`afterRun hook binding`](../../../packages/runner/src/idle-compaction.ts#L183).

#### [idle-unload.ts](../../../packages/runner/src/idle-unload.ts)

- **Exports** [`idleUnload`](../../../packages/runner/src/idle-unload.ts#L29).
- **File-level declarations** [`Wake`](../../../packages/runner/src/idle-unload.ts#L4), [`Readiness`](../../../packages/runner/src/idle-unload.ts#L5), [`Reason`](../../../packages/runner/src/idle-unload.ts#L6), [`Retention`](../../../packages/runner/src/idle-unload.ts#L7), [`Timing`](../../../packages/runner/src/idle-unload.ts#L14), [`Options`](../../../packages/runner/src/idle-unload.ts#L20).
- **Methods and local callables** [`clearTimer`](../../../packages/runner/src/idle-unload.ts#L48), [`unblocked`](../../../packages/runner/src/idle-unload.ts#L53), [`dueAt`](../../../packages/runner/src/idle-unload.ts#L66), [`reschedule`](../../../packages/runner/src/idle-unload.ts#L94), [`stopPreparation`](../../../packages/runner/src/idle-unload.ts#L124), [`reserve`](../../../packages/runner/src/idle-unload.ts#L128),
  [`eligible`](../../../packages/runner/src/idle-unload.ts#L130), [`cancel`](../../../packages/runner/src/idle-unload.ts#L157), [`stop`](../../../packages/runner/src/idle-unload.ts#L163), [`ready`](../../../packages/runner/src/idle-unload.ts#L176), [`wake`](../../../packages/runner/src/idle-unload.ts#L182), [`retention`](../../../packages/runner/src/idle-unload.ts#L192), [`beginWork`](../../../packages/runner/src/idle-unload.ts#L200),
  [`release`](../../../packages/runner/src/idle-unload.ts#L207), [`request`](../../../packages/runner/src/idle-unload.ts#L215), [`[Symbol.dispose]`](../../../packages/runner/src/idle-unload.ts#L216).
- **Hudson, Pi and local dependencies** `@hudson/shared/clock`, [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [image-processor.ts](../../../packages/runner/src/image-processor.ts)

- **Exports** [`ImageWork`](../../../packages/runner/src/image-processor.ts#L12), [`createWorkerPhotonImages`](../../../packages/runner/src/image-processor.ts#L24), [`fitRemoteImage`](../../../packages/runner/src/image-processor.ts#L51).
- **File-level declarations** [`imageWorker`](../../../packages/runner/src/image-processor.ts#L18).
- **Methods and local callables** [`prepare`](../../../packages/runner/src/image-processor.ts#L26), [`[Symbol.asyncDispose]`](../../../packages/runner/src/image-processor.ts#L35).
- **Hudson, Pi and local dependencies** `@hudson/shared/worker-entry`, `@earendil-works/pi-durable/images/fit`, `@earendil-works/pi-durable/tools`.

#### [image-worker.ts](../../../packages/runner/src/image-worker.ts)

- **File-level declarations** [`job`](../../../packages/runner/src/image-worker.ts#L7), [`processor`](../../../packages/runner/src/image-worker.ts#L8).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable/images`, [`./image-processor.ts`](../../../packages/runner/src/image-processor.ts).

#### [import-verify.ts](../../../packages/runner/src/import-verify.ts)

- **Exports** [`ImportVerifyRecord`](../../../packages/runner/src/import-verify.ts#L27), [`ImportVerifyRuntime`](../../../packages/runner/src/import-verify.ts#L35), [`VerifyReport`](../../../packages/runner/src/import-verify.ts#L55), [`runImportVerify`](../../../packages/runner/src/import-verify.ts#L115).
- **File-level declarations** [`sha256`](../../../packages/runner/src/import-verify.ts#L21), [`requestSchema`](../../../packages/runner/src/import-verify.ts#L22), [`Output`](../../../packages/runner/src/import-verify.ts#L36), [`BlockerCode`](../../../packages/runner/src/import-verify.ts#L37), [`VerifyBlocker`](../../../packages/runner/src/import-verify.ts#L54), [`readManifest`](../../../packages/runner/src/import-verify.ts#L62),
  [`emit`](../../../packages/runner/src/import-verify.ts#L72), [`refusal`](../../../packages/runner/src/import-verify.ts#L77), [`fail`](../../../packages/runner/src/import-verify.ts#L87).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, [`./close-report.ts`](../../../packages/runner/src/close-report.ts), `@hudson/protocol/ids`, `@hudson/protocol/thread-export`, `@hudson/store/export-thread`, `@hudson/store/fs`, `@hudson/store/thread-lock`, [`./release-version.ts`](../../../packages/runner/src/release-version.ts), [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts).
- **Schema and registration sites**
  [`requestSchema schema`](../../../packages/runner/src/import-verify.ts#L22).

#### [inference-port.ts](../../../packages/runner/src/inference-port.ts)

- **Exports** [`runnerInferencePort`](../../../packages/runner/src/inference-port.ts#L25).
- **File-level declarations** [`capabilityMap`](../../../packages/runner/src/inference-port.ts#L16), [`contextView`](../../../packages/runner/src/inference-port.ts#L20).
- **Methods and local callables** [`grant`](../../../packages/runner/src/inference-port.ts#L30), [`context`](../../../packages/runner/src/inference-port.ts#L42), [`token`](../../../packages/runner/src/inference-port.ts#L64), [`unauthorized`](../../../packages/runner/src/inference-port.ts#L65), [`learn`](../../../packages/runner/src/inference-port.ts#L74).
- **Persisted names, identifiers and wire literals** [`inference.context`](../../../packages/runner/src/inference-port.ts#L52).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/inference/capabilities`, `@hudson/inference/runner`, `@hudson/shared/clock`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [inference-retry.ts](../../../packages/runner/src/inference-retry.ts)

- **Exports** [`durableInferenceRetry`](../../../packages/runner/src/inference-retry.ts#L29).
- **File-level declarations** [`Scope`](../../../packages/runner/src/inference-retry.ts#L15), [`memoKey`](../../../packages/runner/src/inference-retry.ts#L24), [`deadline`](../../../packages/runner/src/inference-retry.ts#L25).
- **Methods and local callables** [`bind`](../../../packages/runner/src/inference-retry.ts#L36), [`inject`](../../../packages/runner/src/inference-retry.ts#L42), [`extract`](../../../packages/runner/src/inference-retry.ts#L43), [`startSpan`](../../../packages/runner/src/inference-retry.ts#L46), [`settings`](../../../packages/runner/src/inference-retry.ts#L85), [`harnessNow`](../../../packages/runner/src/inference-retry.ts#L96),
  [`afterResponse`](../../../packages/runner/src/inference-retry.ts#L104), [`current`](../../../packages/runner/src/inference-retry.ts#L127).
- **Persisted names, identifiers and wire literals** [`pi.durable.phase`](../../../packages/runner/src/inference-retry.ts#L49).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-telemetry`, `@hudson/inference/runner`, [`./mounts/inference-suspension.ts`](../../../packages/runner/src/mounts/inference-suspension.ts).
- **Schema and registration sites**
  [`hook GenerationTask`](../../../packages/runner/src/inference-retry.ts#L103), [`afterResponse hook binding`](../../../packages/runner/src/inference-retry.ts#L104).

#### [inference-segments.ts](../../../packages/runner/src/inference-segments.ts)

- **Exports** [`runnerPlanLeasePort`](../../../packages/runner/src/inference-segments.ts#L49), [`inferenceSegments`](../../../packages/runner/src/inference-segments.ts#L99).
- **File-level declarations** [`Segment`](../../../packages/runner/src/inference-segments.ts#L33), [`LeaseLink`](../../../packages/runner/src/inference-segments.ts#L47).
- **Methods and local callables** [`acquire`](../../../packages/runner/src/inference-segments.ts#L53), [`renew`](../../../packages/runner/src/inference-segments.ts#L71), [`release`](../../../packages/runner/src/inference-segments.ts#L90), [`beforeRequest`](../../../packages/runner/src/inference-segments.ts#L112), [`threadTotals`](../../../packages/runner/src/inference-segments.ts#L150),
  [`release`](../../../packages/runner/src/inference-segments.ts#L161), [`reconcile`](../../../packages/runner/src/inference-segments.ts#L166), [`advance`](../../../packages/runner/src/inference-segments.ts#L197), [`end`](../../../packages/runner/src/inference-segments.ts#L224), [`record`](../../../packages/runner/src/inference-segments.ts#L227), [`recover`](../../../packages/runner/src/inference-segments.ts#L230),
  [`unavailable`](../../../packages/runner/src/inference-segments.ts#L237), [`waitForAvailability`](../../../packages/runner/src/inference-segments.ts#L254), [`waitForRefresh`](../../../packages/runner/src/inference-segments.ts#L257), [`held`](../../../packages/runner/src/inference-segments.ts#L263), [`beforeRequest`](../../../packages/runner/src/inference-segments.ts#L275),
  [`close`](../../../packages/runner/src/inference-segments.ts#L279).
- **Persisted names, identifiers and wire literals** [`inference.acquire`](../../../packages/runner/src/inference-segments.ts#L56), [`inference.renew`](../../../packages/runner/src/inference-segments.ts#L74), [`inference.release`](../../../packages/runner/src/inference-segments.ts#L93), [`inference.unavailable`](../../../packages/runner/src/inference-segments.ts#L247).
- **Hudson, Pi and local dependencies** `@hudson/agent/runtime`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/inference/runner`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/shared/ids`, [`./inference-usage.ts`](../../../packages/runner/src/inference-usage.ts), [`./daemon-session.ts`](../../../packages/runner/src/daemon-session.ts),
  [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`beforeRequest hook binding`](../../../packages/runner/src/inference-segments.ts#L275).

#### [inference-usage.ts](../../../packages/runner/src/inference-usage.ts)

- **Exports** [`triggerFrom`](../../../packages/runner/src/inference-usage.ts#L45), [`openRunnerUsage`](../../../packages/runner/src/inference-usage.ts#L71).
- **File-level declarations** [`usageDocument`](../../../packages/runner/src/inference-usage.ts#L37), [`wakeTrigger`](../../../packages/runner/src/inference-usage.ts#L38).
- **Methods and local callables** [`publish`](../../../packages/runner/src/inference-usage.ts#L89), [`mutate`](../../../packages/runner/src/inference-usage.ts#L96), [`read`](../../../packages/runner/src/inference-usage.ts#L101), [`begin`](../../../packages/runner/src/inference-usage.ts#L113), [`attribution`](../../../packages/runner/src/inference-usage.ts#L155), [`beginReplay`](../../../packages/runner/src/inference-usage.ts#L211),
  [`captureWakes`](../../../packages/runner/src/inference-usage.ts#L240), [`read`](../../../packages/runner/src/inference-usage.ts#L241), [`watchWakes`](../../../packages/runner/src/inference-usage.ts#L269), [`advance`](../../../packages/runner/src/inference-usage.ts#L271), [`end`](../../../packages/runner/src/inference-usage.ts#L279), [`stopWakes`](../../../packages/runner/src/inference-usage.ts#L283),
  [`flush`](../../../packages/runner/src/inference-usage.ts#L288), [`create`](../../../packages/runner/src/inference-usage.ts#L300), [`begin`](../../../packages/runner/src/inference-usage.ts#L305).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/inference-usage.ts#L46), [`hudson.message`](../../../packages/runner/src/inference-usage.ts#L60), [`hudson.timer`](../../../packages/runner/src/inference-usage.ts#L61), [`hudson.notice`](../../../packages/runner/src/inference-usage.ts#L64), [`hudson.wake`](../../../packages/runner/src/inference-usage.ts#L66).
- **Hudson, Pi and local dependencies** `@hudson/inference/runner`, `@hudson/agent/runtime`, `@hudson/agent/context`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/events/wake-usage`, `@hudson/inference/routes`, `@hudson/inference/pin`, `@hudson/inference/usage-report`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./inference-retry.ts`](../../../packages/runner/src/inference-retry.ts),
  [`./thread-maintenance.ts`](../../../packages/runner/src/thread-maintenance.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/inference-usage.ts#L37).

#### [input-arrivals.ts](../../../packages/runner/src/input-arrivals.ts)

- **Exports** [`relayInputArrival`](../../../packages/runner/src/input-arrivals.ts#L6), [`recoverInputArrivals`](../../../packages/runner/src/input-arrivals.ts#L21).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools/questions`, [`./signals.ts`](../../../packages/runner/src/signals.ts).

#### [interaction-rpc.ts](../../../packages/runner/src/interaction-rpc.ts)

- **Exports** [`interactionHeader`](../../../packages/runner/src/interaction-rpc.ts#L16), [`storedInteractionResolution`](../../../packages/runner/src/interaction-rpc.ts#L40), [`readInteractionRpc`](../../../packages/runner/src/interaction-rpc.ts#L54).
- **File-level declarations** [`Row`](../../../packages/runner/src/interaction-rpc.ts#L14), [`withPayload`](../../../packages/runner/src/interaction-rpc.ts#L45).
- **Persisted names, identifiers and wire literals** [`interaction.get`](../../../packages/runner/src/interaction-rpc.ts#L56), [`interaction.list`](../../../packages/runner/src/interaction-rpc.ts#L56).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/policy/held`, `@hudson/store/closed-thread`, `@hudson/store/tables`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [interactions.ts](../../../packages/runner/src/interactions.ts)

- **Exports** [`CardSpec`](../../../packages/runner/src/interactions.ts#L61), [`interactionCard`](../../../packages/runner/src/interactions.ts#L118), [`createInteractions`](../../../packages/runner/src/interactions.ts#L284), [`parkForProjectOperationReceipt`](../../../packages/runner/src/interactions.ts#L836) → [`./project-interaction-receipts.ts`](../../../packages/runner/src/project-interaction-receipts.ts),
  [`readProjectOperationReceipt`](../../../packages/runner/src/interactions.ts#L837) → [`./project-interaction-receipts.ts`](../../../packages/runner/src/project-interaction-receipts.ts), [`createRunnerProjectQuestions`](../../../packages/runner/src/interactions.ts#L840) → [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts),
  [`ProjectQuestionPorts`](../../../packages/runner/src/interactions.ts#L840) → [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts).
- **File-level declarations** [`Row`](../../../packages/runner/src/interactions.ts#L55), [`Answer`](../../../packages/runner/src/interactions.ts#L56), [`Changed`](../../../packages/runner/src/interactions.ts#L57), [`Result`](../../../packages/runner/src/interactions.ts#L58), [`View`](../../../packages/runner/src/interactions.ts#L59), [`Tool`](../../../packages/runner/src/interactions.ts#L60),
  [`BudgetCard`](../../../packages/runner/src/interactions.ts#L82), [`Ports`](../../../packages/runner/src/interactions.ts#L91), [`validate`](../../../packages/runner/src/interactions.ts#L152), [`resolutionSummary`](../../../packages/runner/src/interactions.ts#L179), [`resolved`](../../../packages/runner/src/interactions.ts#L214), [`response`](../../../packages/runner/src/interactions.ts#L228),
  [`questionResult`](../../../packages/runner/src/interactions.ts#L235), [`isExternalHarnessRow`](../../../packages/runner/src/interactions.ts#L274).
- **Methods and local callables** [`reads`](../../../packages/runner/src/interactions.ts#L296), [`emit`](../../../packages/runner/src/interactions.ts#L298), [`deliver`](../../../packages/runner/src/interactions.ts#L301), [`finish`](../../../packages/runner/src/interactions.ts#L451), [`prepareRepair`](../../../packages/runner/src/interactions.ts#L458), [`page`](../../../packages/runner/src/interactions.ts#L459),
  [`repair`](../../../packages/runner/src/interactions.ts#L479), [`answer`](../../../packages/runner/src/interactions.ts#L484), [`answeredRow`](../../../packages/runner/src/interactions.ts#L580), [`findAnswered`](../../../packages/runner/src/interactions.ts#L587), [`persistCard`](../../../packages/runner/src/interactions.ts#L593), [`open`](../../../packages/runner/src/interactions.ts#L658),
  [`close`](../../../packages/runner/src/interactions.ts#L688), [`readResolution`](../../../packages/runner/src/interactions.ts#L706), [`open`](../../../packages/runner/src/interactions.ts#L727), [`resolved`](../../../packages/runner/src/interactions.ts#L772), [`openBudget`](../../../packages/runner/src/interactions.ts#L780), [`publishApproval`](../../../packages/runner/src/interactions.ts#L787),
  [`id`](../../../packages/runner/src/interactions.ts#L795), [`review`](../../../packages/runner/src/interactions.ts#L797).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/interactions.ts#L421).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-schema`, `@hudson/agent/tools/questions`, `@hudson/agent/registry/documents`, `@hudson/protocol/canonical`, `@hudson/protocol/project`, `@hudson/protocol/ids`, `@hudson/protocol/form-answer`, `@hudson/protocol/crypto`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/shared/ids`, `@hudson/shared/sql`, `@hudson/store/tables`, `@hudson/store/thread-storage`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./interaction-rpc.ts`](../../../packages/runner/src/interaction-rpc.ts), [`./project-interaction-correlation.ts`](../../../packages/runner/src/project-interaction-correlation.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./run-state.ts`](../../../packages/runner/src/run-state.ts).

#### [interrupt.ts](../../../packages/runner/src/interrupt.ts)

- **Exports** [`stopRunnerTool`](../../../packages/runner/src/interrupt.ts#L218), [`recoverRunnerInterrupts`](../../../packages/runner/src/interrupt.ts#L291), [`applyRunnerInterrupt`](../../../packages/runner/src/interrupt.ts#L304).
- **File-level declarations** [`Interrupt`](../../../packages/runner/src/interrupt.ts#L28), [`Outcome`](../../../packages/runner/src/interrupt.ts#L29), [`Decision`](../../../packages/runner/src/interrupt.ts#L30), [`Rejection`](../../../packages/runner/src/interrupt.ts#L31), [`receipt`](../../../packages/runner/src/interrupt.ts#L32), [`liveTasks`](../../../packages/runner/src/interrupt.ts#L39),
  [`queueWithdrawal`](../../../packages/runner/src/interrupt.ts#L52), [`commitInterrupt`](../../../packages/runner/src/interrupt.ts#L103), [`applyPending`](../../../packages/runner/src/interrupt.ts#L187).
- **Methods and local callables** [`collect`](../../../packages/runner/src/interrupt.ts#L54), [`remove`](../../../packages/runner/src/interrupt.ts#L66), [`remove`](../../../packages/runner/src/interrupt.ts#L79), [`matches`](../../../packages/runner/src/interrupt.ts#L273).
- **Persisted names, identifiers and wire literals** [`hudson.interrupt`](../../../packages/runner/src/interrupt.ts#L120), [`thread.tool.stop`](../../../packages/runner/src/interrupt.ts#L231).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/protocol/codec`, `@hudson/store/thread-storage`, [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), `@hudson/protocol/rp1`, [`./stop-commands.ts`](../../../packages/runner/src/stop-commands.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).
- **Schema and registration sites**
  [`receipt schema`](../../../packages/runner/src/interrupt.ts#L32).

#### [interruption.ts](../../../packages/runner/src/interruption.ts)

- **Exports** [`isOneShotMaintenance`](../../../packages/runner/src/interruption.ts#L8), [`runnerInterruption`](../../../packages/runner/src/interruption.ts#L15).
- **File-level declarations** [`signalDeadlineMs`](../../../packages/runner/src/interruption.ts#L5), [`parentCheckMs`](../../../packages/runner/src/interruption.ts#L6).
- **Methods and local callables** [`stop`](../../../packages/runner/src/interruption.ts#L23), [`terminate`](../../../packages/runner/src/interruption.ts#L33), [`ignore`](../../../packages/runner/src/interruption.ts#L34), [`watch`](../../../packages/runner/src/interruption.ts#L48), [`[Symbol.dispose]`](../../../packages/runner/src/interruption.ts#L57).
- **Hudson, Pi and local dependencies** `@hudson/shared/clock`, [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts).

#### [isolated-sandbox-worker.ts](../../../packages/runner/src/isolated-sandbox-worker.ts)

- **Exports** [`isolatedSandboxWorker`](../../../packages/runner/src/isolated-sandbox-worker.ts#L29).
- **File-level declarations** [`localSockets`](../../../packages/runner/src/isolated-sandbox-worker.ts#L6), [`network`](../../../packages/runner/src/isolated-sandbox-worker.ts#L10), [`request`](../../../packages/runner/src/isolated-sandbox-worker.ts#L18).
- **Methods and local callables** [`reportDenial`](../../../packages/runner/src/isolated-sandbox-worker.ts#L46).
- **Hudson, Pi and local dependencies** `@hudson/policy/profile`, [`./stock-sandbox-launcher.ts`](../../../packages/runner/src/stock-sandbox-launcher.ts).
- **Schema and registration sites**
  [`request schema`](../../../packages/runner/src/isolated-sandbox-worker.ts#L18).

#### [isolated-sandbox.ts](../../../packages/runner/src/isolated-sandbox.ts)

- **Exports** [`IsolatedSandboxCommands`](../../../packages/runner/src/isolated-sandbox.ts#L11).
- **File-level declarations** [`violation`](../../../packages/runner/src/isolated-sandbox.ts#L8), [`commandVector`](../../../packages/runner/src/isolated-sandbox.ts#L9).
- **Methods and local callables** [`launch`](../../../packages/runner/src/isolated-sandbox.ts#L13), [`forget`](../../../packages/runner/src/isolated-sandbox.ts#L28), [`[Symbol.asyncDispose]`](../../../packages/runner/src/isolated-sandbox.ts#L70).
- **Hudson, Pi and local dependencies** [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts).
- **Schema and registration sites**
  [`violation schema`](../../../packages/runner/src/isolated-sandbox.ts#L8).

#### [light-entry.ts](../../../packages/runner/src/light-entry.ts)

- **Exports** [`fullEntry`](../../../packages/runner/src/light-entry.ts#L136), [`lightEntry`](../../../packages/runner/src/light-entry.ts#L154).
- **File-level declarations** [`blobHandle`](../../../packages/runner/src/light-entry.ts#L8), [`previewEnd`](../../../packages/runner/src/light-entry.ts#L10), [`lineCount`](../../../packages/runner/src/light-entry.ts#L22), [`Reader`](../../../packages/runner/src/light-entry.ts#L32), [`BodyRef`](../../../packages/runner/src/light-entry.ts#L34), [`Message`](../../../packages/runner/src/light-entry.ts#L35),
  [`ProjectedMedia`](../../../packages/runner/src/light-entry.ts#L36), [`ProjectedEntry`](../../../packages/runner/src/light-entry.ts#L43), [`detailsOutputBody`](../../../packages/runner/src/light-entry.ts#L47), [`detailsMediaItems`](../../../packages/runner/src/light-entry.ts#L61), [`commandBody`](../../../packages/runner/src/light-entry.ts#L89), [`attachmentData`](../../../packages/runner/src/light-entry.ts#L107).
- **Methods and local callables** [`observed`](../../../packages/runner/src/light-entry.ts#L110).
- **Persisted names, identifiers and wire literals** [`pi.tool-result`](../../../packages/runner/src/light-entry.ts#L139).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/store/closed-thread`, [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [machine-interruptions.ts](../../../packages/runner/src/machine-interruptions.ts)

- **Exports** [`interruptedMachineSessions`](../../../packages/runner/src/machine-interruptions.ts#L9).
- **File-level declarations** [`Replacement`](../../../packages/runner/src/machine-interruptions.ts#L7).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/store/thread-storage`, `@hudson/agent/tools/command`, [`./machine-notice.ts`](../../../packages/runner/src/machine-notice.ts).

#### [machine-notice.ts](../../../packages/runner/src/machine-notice.ts)

- **Exports** [`MachineNoticeFact`](../../../packages/runner/src/machine-notice.ts#L5), [`InterruptedSession`](../../../packages/runner/src/machine-notice.ts#L6), [`machineNoticeEntry`](../../../packages/runner/src/machine-notice.ts#L8).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/machine-notice.ts#L22).
- **Hudson, Pi and local dependencies** `@hudson/agent/context`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts).

#### [maintenance.ts](../../../packages/runner/src/maintenance.ts)

- **Exports** [`RunnerVolume`](../../../packages/runner/src/maintenance.ts#L120), [`runMaintenance`](../../../packages/runner/src/maintenance.ts#L130).
- **File-level declarations** [`leaving`](../../../packages/runner/src/maintenance.ts#L33), [`migrationId`](../../../packages/runner/src/maintenance.ts#L34), [`ms`](../../../packages/runner/src/maintenance.ts#L35), [`placement`](../../../packages/runner/src/maintenance.ts#L36), [`patchSchema`](../../../packages/runner/src/maintenance.ts#L61), [`recordSchema`](../../../packages/runner/src/maintenance.ts#L74),
  [`IO`](../../../packages/runner/src/maintenance.ts#L124), [`NativeBindings`](../../../packages/runner/src/maintenance.ts#L129).
- **Methods and local callables** [`authenticate`](../../../packages/runner/src/maintenance.ts#L310), [`providesForThread`](../../../packages/runner/src/maintenance.ts#L475), [`inspect`](../../../packages/runner/src/maintenance.ts#L496), [`authenticate`](../../../packages/runner/src/maintenance.ts#L547).
- **Persisted names, identifiers and wire literals** [`runner.summary`](../../../packages/runner/src/maintenance.ts#L273), [`runner.unloading`](../../../packages/runner/src/maintenance.ts#L275).
- **Hudson, Pi and local dependencies** [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./stored-activity-summary.ts`](../../../packages/runner/src/stored-activity-summary.ts), `@earendil-works/chord/context`, [`./close-report.ts`](../../../packages/runner/src/close-report.ts),
  `@hudson/store/export-thread`, `@hudson/shared/clock`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/store/patch-thread`, `@hudson/store/thread-lock`, `@hudson/store/thread-storage`, [`./release-version.ts`](../../../packages/runner/src/release-version.ts), [`./restore-export.ts`](../../../packages/runner/src/restore-export.ts), [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts),
  [`./import-verify.ts`](../../../packages/runner/src/import-verify.ts), [`./provides.ts`](../../../packages/runner/src/provides.ts), [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./set-epoch.ts`](../../../packages/runner/src/set-epoch.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts),
  [`./runtime.ts`](../../../packages/runner/src/runtime.ts).
- **Schema and registration sites**
  [`placement schema`](../../../packages/runner/src/maintenance.ts#L36), [`recordSchema schema`](../../../packages/runner/src/maintenance.ts#L74).

#### [managed-sandbox-network.ts](../../../packages/runner/src/managed-sandbox-network.ts)

- **Exports** [`SandboxDenial`](../../../packages/runner/src/managed-sandbox-network.ts#L8), [`ManagedSandboxNetwork`](../../../packages/runner/src/managed-sandbox-network.ts#L28).
- **File-level declarations** [`listening`](../../../packages/runner/src/managed-sandbox-network.ts#L10), [`sessionNetwork`](../../../packages/runner/src/managed-sandbox-network.ts#L25).
- **Methods and local callables** [`constructor`](../../../packages/runner/src/managed-sandbox-network.ts#L38), [`run`](../../../packages/runner/src/managed-sandbox-network.ts#L42), [`#cancel`](../../../packages/runner/src/managed-sandbox-network.ts#L50), [`isolate`](../../../packages/runner/src/managed-sandbox-network.ts#L55), [`register`](../../../packages/runner/src/managed-sandbox-network.ts#L61),
  [`direct`](../../../packages/runner/src/managed-sandbox-network.ts#L89), [`#ensure`](../../../packages/runner/src/managed-sandbox-network.ts#L95), [`configure`](../../../packages/runner/src/managed-sandbox-network.ts#L108), [`#monitor`](../../../packages/runner/src/managed-sandbox-network.ts#L122), [`[Symbol.asyncDispose]`](../../../packages/runner/src/managed-sandbox-network.ts#L154).
- **Hudson, Pi and local dependencies** `@hudson/protocol/crypto`, `@hudson/protocol/canonical`, `@hudson/shared/retry`, `@hudson/shared/clock`.

#### [manager-startup.ts](../../../packages/runner/src/manager-startup.ts)

- **Exports** [`managerSetupDocument`](../../../packages/runner/src/manager-startup.ts#L20), [`managerRole`](../../../packages/runner/src/manager-startup.ts#L27), [`managerMount`](../../../packages/runner/src/manager-startup.ts#L35), [`initialiseManager`](../../../packages/runner/src/manager-startup.ts#L38), [`deliverManagerSetup`](../../../packages/runner/src/manager-startup.ts#L49).
- **File-level declarations** [`Creation`](../../../packages/runner/src/manager-startup.ts#L18), [`pendingSetup`](../../../packages/runner/src/manager-startup.ts#L19).
- **Methods and local callables** [`initial`](../../../packages/runner/src/manager-startup.ts#L24), [`checkpointWhen`](../../../packages/runner/src/manager-startup.ts#L25).
- **Persisted names, identifiers and wire literals** [`hudson.project.manager-setup`](../../../packages/runner/src/manager-startup.ts#L21).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/client/documents`, `@hudson/project/roles`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts).
- **Schema and registration sites**
  [`defineDoc hudson.project.manager-setup`](../../../packages/runner/src/manager-startup.ts#L20).

#### [mcp-form.ts](../../../packages/runner/src/mcp-form.ts)

- **Exports** [`mcpFormCard`](../../../packages/runner/src/mcp-form.ts#L5), [`mcpFormAnswer`](../../../packages/runner/src/mcp-form.ts#L98).
- **Hudson, Pi and local dependencies** `@hudson/protocol/bp1`, `@hudson/protocol/mcp-elicitation`, [`./interactions.ts`](../../../packages/runner/src/interactions.ts).

#### [memory-limit.ts](../../../packages/runner/src/memory-limit.ts)

- **Exports** [`recordMemoryLimit`](../../../packages/runner/src/memory-limit.ts#L11).
- **Persisted names, identifiers and wire literals** [`runner.drain.memory:`](../../../packages/runner/src/memory-limit.ts#L21), [`hudson.notice`](../../../packages/runner/src/memory-limit.ts#L44).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/context`, `@hudson/protocol/canonical`, `@hudson/protocol/rp1`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [message-judge-model.ts](../../../packages/runner/src/message-judge-model.ts)

- **Exports** [`MessageJudgeModel`](../../../packages/runner/src/message-judge-model.ts#L22), [`guardConversation`](../../../packages/runner/src/message-judge-model.ts#L33), [`messageJudgeModel`](../../../packages/runner/src/message-judge-model.ts#L40).
- **Methods and local callables** [`threadBudget`](../../../packages/runner/src/message-judge-model.ts#L94), [`threadTotals`](../../../packages/runner/src/message-judge-model.ts#L95), [`create`](../../../packages/runner/src/message-judge-model.ts#L111), [`completeSimple`](../../../packages/runner/src/message-judge-model.ts#L136), [`[Symbol.asyncDispose]`](../../../packages/runner/src/message-judge-model.ts#L142).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/inference/pin`, `@hudson/inference/runner`, `@hudson/inference/usage-report`, `@hudson/policy/checkpoint`, `@hudson/policy/guard`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/shared/clock`, [`./runner-workspace-catalogue.ts`](../../../packages/runner/src/runner-workspace-catalogue.ts),
  [`./inference-port.ts`](../../../packages/runner/src/inference-port.ts), [`./inference-segments.ts`](../../../packages/runner/src/inference-segments.ts), [`./inference-usage.ts`](../../../packages/runner/src/inference-usage.ts), `@hudson/store/thread-storage`, `@earendil-works/pi-ai`, `@hudson/inference/routes`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts).

#### [message-judge.ts](../../../packages/runner/src/message-judge.ts)

- **Exports** [`stockMessageJudge`](../../../packages/runner/src/message-judge.ts#L95).
- **File-level declarations** [`Ports`](../../../packages/runner/src/message-judge.ts#L37), [`ownerOrigin`](../../../packages/runner/src/message-judge.ts#L45), [`forConversation`](../../../packages/runner/src/message-judge.ts#L53), [`activeContext`](../../../packages/runner/src/message-judge.ts#L54), [`tokens`](../../../packages/runner/src/message-judge.ts#L55), [`ownerWords`](../../../packages/runner/src/message-judge.ts#L57),
  [`isMessage`](../../../packages/runner/src/message-judge.ts#L93).
- **Methods and local callables** [`staged`](../../../packages/runner/src/message-judge.ts#L98), [`reserve`](../../../packages/runner/src/message-judge.ts#L104), [`read`](../../../packages/runner/src/message-judge.ts#L105), [`write`](../../../packages/runner/src/message-judge.ts#L106), [`completeGuard`](../../../packages/runner/src/message-judge.ts#L145), [`now`](../../../packages/runner/src/message-judge.ts#L248),
  [`beforeRequest`](../../../packages/runner/src/message-judge.ts#L250), [`afterRun`](../../../packages/runner/src/message-judge.ts#L259), [`wrap`](../../../packages/runner/src/message-judge.ts#L268), [`[Symbol.dispose]`](../../../packages/runner/src/message-judge.ts#L299).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/message-judge.ts#L67).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/utils/estimate`, `@earendil-works/pi-durable`, `@hudson/agent/tools`, `@hudson/inference/routes`, `@hudson/inference/runner`, `@hudson/protocol/ids`, `@hudson/policy/action-digest`, `@hudson/policy/checkpoint`, `@hudson/policy/guard`, `@hudson/store/thread-storage`, `@hudson/policy/types`, `@hudson/shared/decisions`, [`./runner-decisions.ts`](../../../packages/runner/src/runner-decisions.ts),
  [`./message-judge-model.ts`](../../../packages/runner/src/message-judge-model.ts).
- **Schema and registration sites**
  [`ownerOrigin schema`](../../../packages/runner/src/message-judge.ts#L45), [`hook GenerationTask`](../../../packages/runner/src/message-judge.ts#L249), [`beforeRequest hook binding`](../../../packages/runner/src/message-judge.ts#L250), [`afterRun hook binding`](../../../packages/runner/src/message-judge.ts#L259).

#### [mount-point.ts](../../../packages/runner/src/mount-point.ts)

- **Exports** [`PreparedNamespace`](../../../packages/runner/src/mount-point.ts#L17), [`RunnerMount`](../../../packages/runner/src/mount-point.ts#L76), [`installRunnerMounts`](../../../packages/runner/src/mount-point.ts#L86).
- **File-level declarations** [`StockLayer`](../../../packages/runner/src/mount-point.ts#L15), [`MountedRpc`](../../../packages/runner/src/mount-point.ts#L20), [`MountPorts`](../../../packages/runner/src/mount-point.ts#L29), [`Contribution`](../../../packages/runner/src/mount-point.ts#L77).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools`, `@hudson/agent/tools/discovery`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./runner-workspace.ts`](../../../packages/runner/src/runner-workspace.ts),
  [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts), [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts), [`./mounts/index.ts`](../../../packages/runner/src/mounts/index.ts).

#### [move-rpc.ts](../../../packages/runner/src/move-rpc.ts)

- **Exports** [`moveResume`](../../../packages/runner/src/move-rpc.ts#L44), [`moveCoreTasks`](../../../packages/runner/src/move-rpc.ts#L106), [`moveCoreHooksFor`](../../../packages/runner/src/move-rpc.ts#L107), [`moveCoreHooks`](../../../packages/runner/src/move-rpc.ts#L124), [`moveRequirements`](../../../packages/runner/src/move-rpc.ts#L125), [`MoveUnload`](../../../packages/runner/src/move-rpc.ts#L132),
  [`handleSourceMove`](../../../packages/runner/src/move-rpc.ts#L359), [`createMoveRpc`](../../../packages/runner/src/move-rpc.ts#L402).
- **File-level declarations** [`Purpose`](../../../packages/runner/src/move-rpc.ts#L42), [`PauseCheckpoint`](../../../packages/runner/src/move-rpc.ts#L46), [`pauseGate`](../../../packages/runner/src/move-rpc.ts#L47), [`Export`](../../../packages/runner/src/move-rpc.ts#L131), [`Options`](../../../packages/runner/src/move-rpc.ts#L133), [`QuiesceRequest`](../../../packages/runner/src/move-rpc.ts#L147),
  [`QuiesceResult`](../../../packages/runner/src/move-rpc.ts#L148), [`Start`](../../../packages/runner/src/move-rpc.ts#L149), [`Attempt`](../../../packages/runner/src/move-rpc.ts#L150), [`migrationFault`](../../../packages/runner/src/move-rpc.ts#L161), [`startQuiesce`](../../../packages/runner/src/move-rpc.ts#L165), [`waitForQuiesce`](../../../packages/runner/src/move-rpc.ts#L202),
  [`Delivery`](../../../packages/runner/src/move-rpc.ts#L289), [`storeDeliveries`](../../../packages/runner/src/move-rpc.ts#L290).
- **Methods and local callables** [`initial`](../../../packages/runner/src/move-rpc.ts#L50), [`migrate`](../../../packages/runner/src/move-rpc.ts#L51), [`park`](../../../packages/runner/src/move-rpc.ts#L62), [`resume`](../../../packages/runner/src/move-rpc.ts#L74), [`abort`](../../../packages/runner/src/move-rpc.ts#L102), [`afterTools`](../../../packages/runner/src/move-rpc.ts#L112),
  [`wakeChanged`](../../../packages/runner/src/move-rpc.ts#L212), [`end`](../../../packages/runner/src/move-rpc.ts#L219), [`onAbort`](../../../packages/runner/src/move-rpc.ts#L227), [`currentFor`](../../../packages/runner/src/move-rpc.ts#L407), [`handleMove`](../../../packages/runner/src/move-rpc.ts#L412), [`close`](../../../packages/runner/src/move-rpc.ts#L508), [`afterReply`](../../../packages/runner/src/move-rpc.ts#L530),
  [`custodySnapshot`](../../../packages/runner/src/move-rpc.ts#L555), [`wakeChanged`](../../../packages/runner/src/move-rpc.ts#L564).
- **Registry keys and phases** [`park`](../../../packages/runner/src/move-rpc.ts#L62), [`resume`](../../../packages/runner/src/move-rpc.ts#L74).
- **Persisted names, identifiers and wire literals** [`hudson.pause-gate`](../../../packages/runner/src/move-rpc.ts#L48), [`hudson.notice`](../../../packages/runner/src/move-rpc.ts#L95), [`runner.unload`](../../../packages/runner/src/move-rpc.ts#L367), [`runner.drain`](../../../packages/runner/src/move-rpc.ts#L371), [`thread.snapshot`](../../../packages/runner/src/move-rpc.ts#L376),
  [`thread.quiesce`](../../../packages/runner/src/move-rpc.ts#L382), [`thread.carry`](../../../packages/runner/src/move-rpc.ts#L390), [`thread.export`](../../../packages/runner/src/move-rpc.ts#L390).
- **Hudson, Pi and local dependencies** [`./run-state.ts`](../../../packages/runner/src/run-state.ts), `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/store/attachments`, `@hudson/shared/clock`, `@hudson/store/export-thread`, `@hudson/store/thread-storage`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`defineTask hudson.pause-gate`](../../../packages/runner/src/move-rpc.ts#L47), [`hook GenerationTask`](../../../packages/runner/src/move-rpc.ts#L111), [`afterTools hook binding`](../../../packages/runner/src/move-rpc.ts#L112).

#### [native-import.ts](../../../packages/runner/src/native-import.ts)

- **Exports** [`ImportRegistryInspection`](../../../packages/runner/src/native-import.ts#L27), [`nativeImportRuntime`](../../../packages/runner/src/native-import.ts#L34).
- **File-level declarations** [`Source`](../../../packages/runner/src/native-import.ts#L26).
- **Methods and local callables** [`readDocument`](../../../packages/runner/src/native-import.ts#L54), [`error`](../../../packages/runner/src/native-import.ts#L84), [`readActiveDocument`](../../../packages/runner/src/native-import.ts#L93), [`inspectSaved`](../../../packages/runner/src/native-import.ts#L95), [`inspect`](../../../packages/runner/src/native-import.ts#L96), [`resolveModel`](../../../packages/runner/src/native-import.ts#L121),
  [`now`](../../../packages/runner/src/native-import.ts#L152), [`modelClass`](../../../packages/runner/src/native-import.ts#L177).
- **Persisted names, identifiers and wire literals** [`hudson-external-`](../../../packages/runner/src/native-import.ts#L124).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/inference/pin-change`, `@hudson/inference/pin`, `@hudson/inference/runner`, `@hudson/inference/routes`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/store/export-thread`, `@hudson/store/fs`, `@hudson/store/thread-storage`, [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts),
  [`./inference-port.ts`](../../../packages/runner/src/inference-port.ts), [`./pin-catalogue.ts`](../../../packages/runner/src/pin-catalogue.ts), [`./runner.ts`](../../../packages/runner/src/runner.ts), [`./set-epoch.ts`](../../../packages/runner/src/set-epoch.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts).

#### [native-thread-bindings.ts](../../../packages/runner/src/native-thread-bindings.ts)

- **Exports** [`nativeThreadBindings`](../../../packages/runner/src/native-thread-bindings.ts#L9).
- **Methods and local callables** [`ownIdentity`](../../../packages/runner/src/native-thread-bindings.ts#L18), [`createWorkspaceRoot`](../../../packages/runner/src/native-thread-bindings.ts#L28), [`storedWorkspaceRoot`](../../../packages/runner/src/native-thread-bindings.ts#L31), [`workspaceExecutionEnvironment`](../../../packages/runner/src/native-thread-bindings.ts#L34),
  [`ownerTimeZone`](../../../packages/runner/src/native-thread-bindings.ts#L40), [`initialWorkspaceRoot`](../../../packages/runner/src/native-thread-bindings.ts#L41), [`withClosedThread`](../../../packages/runner/src/native-thread-bindings.ts#L44), [`createModels`](../../../packages/runner/src/native-thread-bindings.ts#L47), [`connectDaemon`](../../../packages/runner/src/native-thread-bindings.ts#L50),
  [`verifyAdoptingDaemon`](../../../packages/runner/src/native-thread-bindings.ts#L55), [`manageSandbox`](../../../packages/runner/src/native-thread-bindings.ts#L65), [`commandProcesses`](../../../packages/runner/src/native-thread-bindings.ts#L75), [`rssBytes`](../../../packages/runner/src/native-thread-bindings.ts#L79).
- **Hudson, Pi and local dependencies** `@hudson/inference/models`, `@hudson/shared/clock`, `@hudson/store/process`, [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./work-runner.ts`](../../../packages/runner/src/work-runner.ts).

#### [owner-notice.ts](../../../packages/runner/src/owner-notice.ts)

- **Exports** [`ownerNoticeSender`](../../../packages/runner/src/owner-notice.ts#L10), [`policyNoticeChannel`](../../../packages/runner/src/owner-notice.ts#L46), [`stockPolicyNoticeChannel`](../../../packages/runner/src/owner-notice.ts#L48).
- **File-level declarations** [`Ports`](../../../packages/runner/src/owner-notice.ts#L9), [`notice`](../../../packages/runner/src/owner-notice.ts#L47).
- **Methods and local callables** [`deliver`](../../../packages/runner/src/owner-notice.ts#L50).
- **Hudson, Pi and local dependencies** `@hudson/protocol/events`, `@hudson/protocol/project`, `@hudson/protocol/rp1`, `@hudson/shared/ids`, [`./mount-point.ts`](../../../packages/runner/src/mount-point.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).
- **Schema and registration sites**
  [`notice schema`](../../../packages/runner/src/owner-notice.ts#L47).

#### [patch-images.ts](../../../packages/runner/src/patch-images.ts)

- **Exports** [`patchImages`](../../../packages/runner/src/patch-images.ts#L8).
- **File-level declarations** [`Images`](../../../packages/runner/src/patch-images.ts#L4), [`Image`](../../../packages/runner/src/patch-images.ts#L5), [`preimageBytes`](../../../packages/runner/src/patch-images.ts#L6).
- **Methods and local callables** [`capture`](../../../packages/runner/src/patch-images.ts#L11), [`chunks`](../../../packages/runner/src/patch-images.ts#L18).
- **Hudson, Pi and local dependencies** `@hudson/agent/workspace`, `@hudson/store/thread-storage`.

#### [payment-screenshots.ts](../../../packages/runner/src/payment-screenshots.ts)

- **Exports** [`threadScreenshots`](../../../packages/runner/src/payment-screenshots.ts#L4).
- **Methods and local callables** [`keep`](../../../packages/runner/src/payment-screenshots.ts#L6), [`chunks`](../../../packages/runner/src/payment-screenshots.ts#L7).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools`, `@hudson/store/thread-storage`.

#### [personal-mail-rpc.ts](../../../packages/runner/src/personal-mail-rpc.ts)

- **Exports** [`comparableMailbox`](../../../packages/runner/src/personal-mail-rpc.ts#L12), [`callPersonalMail`](../../../packages/runner/src/personal-mail-rpc.ts#L19).
- **File-level declarations** [`mailboxAddress`](../../../packages/runner/src/personal-mail-rpc.ts#L11).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ids`, `@hudson/protocol/personal-mail`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [photon-asset.d.ts](../../../packages/runner/src/photon-asset.d.ts)

- **File-level declarations** [`@silvia-odwyer/photon/photon_rs_bg.wasm`](../../../packages/runner/src/photon-asset.d.ts#L1).

#### [pin-catalogue.ts](../../../packages/runner/src/pin-catalogue.ts)

- **Exports** [`runnerPinCatalogue`](../../../packages/runner/src/pin-catalogue.ts#L10), [`nextRunnerPin`](../../../packages/runner/src/pin-catalogue.ts#L56).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-ai/models`, `@hudson/inference/pin`, `@hudson/inference/routes`, `@hudson/inference/runner`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/shared/clock`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [pin-writer-rpc.ts](../../../packages/runner/src/pin-writer-rpc.ts)

- **Exports** [`loadedPinRpc`](../../../packages/runner/src/pin-writer-rpc.ts#L71), [`filterPinReasoning`](../../../packages/runner/src/pin-writer-rpc.ts#L195).
- **File-level declarations** [`root`](../../../packages/runner/src/pin-writer-rpc.ts#L29), [`inference`](../../../packages/runner/src/pin-writer-rpc.ts#L30), [`pinValue`](../../../packages/runner/src/pin-writer-rpc.ts#L32), [`runsInference`](../../../packages/runner/src/pin-writer-rpc.ts#L36), [`recorded`](../../../packages/runner/src/pin-writer-rpc.ts#L46), [`noticeText`](../../../packages/runner/src/pin-writer-rpc.ts#L60).
- **Methods and local callables** [`commitOnce`](../../../packages/runner/src/pin-writer-rpc.ts#L117), [`bindProfile`](../../../packages/runner/src/pin-writer-rpc.ts#L139), [`beginPrefixEpoch`](../../../packages/runner/src/pin-writer-rpc.ts#L142), [`appendNotice`](../../../packages/runner/src/pin-writer-rpc.ts#L156).
- **Persisted names, identifiers and wire literals** [`inference.model_changed`](../../../packages/runner/src/pin-writer-rpc.ts#L62), [`inference.profile_changed`](../../../packages/runner/src/pin-writer-rpc.ts#L64), [`inference.reasoning_rejected`](../../../packages/runner/src/pin-writer-rpc.ts#L66), [`thread.pin.read`](../../../packages/runner/src/pin-writer-rpc.ts#L74),
  [`thread.pin.commit`](../../../packages/runner/src/pin-writer-rpc.ts#L74).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/inference/pin-change`, `@hudson/protocol/canonical`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, [`./prefix-boundary.ts`](../../../packages/runner/src/prefix-boundary.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/pin-writer-rpc.ts#L30).

#### [policy-fragment.ts](../../../packages/runner/src/policy-fragment.ts)

- **Exports** [`composePolicyFragment`](../../../packages/runner/src/policy-fragment.ts#L6).
- **Persisted names, identifiers and wire literals** [`hudson.fragment`](../../../packages/runner/src/policy-fragment.ts#L65).
- **Hudson, Pi and local dependencies** `@hudson/agent/registry/documents`, `@hudson/agent/context`, `@earendil-works/pi-durable`, `@hudson/policy/extension`, `@hudson/protocol/crypto`.

#### [policy-rpc.ts](../../../packages/runner/src/policy-rpc.ts)

- **Exports** [`policyRpContracts`](../../../packages/runner/src/policy-rpc.ts#L105), [`requestRunnerAccessChange`](../../../packages/runner/src/policy-rpc.ts#L149), [`createRunnerPolicyRpc`](../../../packages/runner/src/policy-rpc.ts#L173).
- **File-level declarations** [`Exact`](../../../packages/runner/src/policy-rpc.ts#L31), [`exactValue`](../../../packages/runner/src/policy-rpc.ts#L39), [`exact`](../../../packages/runner/src/policy-rpc.ts#L50), [`decoder`](../../../packages/runner/src/policy-rpc.ts#L54), [`sandboxEnvelope`](../../../packages/runner/src/policy-rpc.ts#L58), [`retainWireFields`](../../../packages/runner/src/policy-rpc.ts#L63),
  [`decodeSandbox`](../../../packages/runner/src/policy-rpc.ts#L80), [`RuleInvocation`](../../../packages/runner/src/policy-rpc.ts#L146), [`AccessInvocation`](../../../packages/runner/src/policy-rpc.ts#L147).
- **Methods and local callables** [`parse`](../../../packages/runner/src/policy-rpc.ts#L55), [`parse`](../../../packages/runner/src/policy-rpc.ts#L109), [`parse`](../../../packages/runner/src/policy-rpc.ts#L121), [`Run`](../../../packages/runner/src/policy-rpc.ts#L183), [`PublishRuns`](../../../packages/runner/src/policy-rpc.ts#L184), [`ScopedSnapshot`](../../../packages/runner/src/policy-rpc.ts#L185),
  [`Connection`](../../../packages/runner/src/policy-rpc.ts#L190), [`readCurrentPolicy`](../../../packages/runner/src/policy-rpc.ts#L209), [`refresh`](../../../packages/runner/src/policy-rpc.ts#L236), [`activeSettingsRun`](../../../packages/runner/src/policy-rpc.ts#L255), [`runSnapshot`](../../../packages/runner/src/policy-rpc.ts#L267), [`authenticated`](../../../packages/runner/src/policy-rpc.ts#L298),
  [`refreshGrant`](../../../packages/runner/src/policy-rpc.ts#L299), [`snapshot`](../../../packages/runner/src/policy-rpc.ts#L330), [`run`](../../../packages/runner/src/policy-rpc.ts#L344), [`recordPreauthorisation`](../../../packages/runner/src/policy-rpc.ts#L386), [`editRule`](../../../packages/runner/src/policy-rpc.ts#L409), [`commandAccess`](../../../packages/runner/src/policy-rpc.ts#L441),
  [`changeAccess`](../../../packages/runner/src/policy-rpc.ts#L487), [`round`](../../../packages/runner/src/policy-rpc.ts#L512), [`connect`](../../../packages/runner/src/policy-rpc.ts#L515), [`handle`](../../../packages/runner/src/policy-rpc.ts#L543), [`[Symbol.dispose]`](../../../packages/runner/src/policy-rpc.ts#L559).
- **Hudson, Pi and local dependencies** `@hudson/agent/workspace`, `@hudson/policy/profile`, `@hudson/policy/daemon-records`, `@hudson/policy/daemon-service`, `@hudson/policy/types`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`sandboxEnvelope schema`](../../../packages/runner/src/policy-rpc.ts#L58).

#### [post-run-checkpoint.ts](../../../packages/runner/src/post-run-checkpoint.ts)

- **Exports** [`postRunCheckpointExtension`](../../../packages/runner/src/post-run-checkpoint.ts#L31).
- **File-level declarations** [`taskName`](../../../packages/runner/src/post-run-checkpoint.ts#L17), [`input`](../../../packages/runner/src/post-run-checkpoint.ts#L18), [`state`](../../../packages/runner/src/post-run-checkpoint.ts#L24), [`complete`](../../../packages/runner/src/post-run-checkpoint.ts#L25), [`Capture`](../../../packages/runner/src/post-run-checkpoint.ts#L26).
- **Methods and local callables** [`initial`](../../../packages/runner/src/post-run-checkpoint.ts#L39), [`migrate`](../../../packages/runner/src/post-run-checkpoint.ts#L40), [`capture`](../../../packages/runner/src/post-run-checkpoint.ts#L45), [`abort`](../../../packages/runner/src/post-run-checkpoint.ts#L137), [`afterRun`](../../../packages/runner/src/post-run-checkpoint.ts#L146).
- **Registry keys and phases** [`capture`](../../../packages/runner/src/post-run-checkpoint.ts#L45).
- **Persisted names, identifiers and wire literals** [`hudson.post-run-checkpoint`](../../../packages/runner/src/post-run-checkpoint.ts#L17), [`hudson.post-run.checkpoint`](../../../packages/runner/src/post-run-checkpoint.ts#L56), [`hudson.post-run.capture-request`](../../../packages/runner/src/post-run-checkpoint.ts#L61), [`hudson.checkpoint`](../../../packages/runner/src/post-run-checkpoint.ts#L116),
  [`hudson-workspace-post-checkpoint`](../../../packages/runner/src/post-run-checkpoint.ts#L142).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/store/thread-storage`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./daemon-session.ts`](../../../packages/runner/src/daemon-session.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./workspace-checkpoint.ts`](../../../packages/runner/src/workspace-checkpoint.ts).
- **Schema and registration sites**
  [`input schema`](../../../packages/runner/src/post-run-checkpoint.ts#L18), [`state schema`](../../../packages/runner/src/post-run-checkpoint.ts#L24), [`defineTask taskName`](../../../packages/runner/src/post-run-checkpoint.ts#L36), [`defineExtension hudson-workspace-post-checkpoint`](../../../packages/runner/src/post-run-checkpoint.ts#L141), [`hook GenerationTask`](../../../packages/runner/src/post-run-checkpoint.ts#L145),
  [`afterRun hook binding`](../../../packages/runner/src/post-run-checkpoint.ts#L146).

#### [prefix-boundary.ts](../../../packages/runner/src/prefix-boundary.ts)

- **Exports** [`projectPinEpoch`](../../../packages/runner/src/prefix-boundary.ts#L33), [`restoreConversationSettings`](../../../packages/runner/src/prefix-boundary.ts#L57), [`prefixBoundary`](../../../packages/runner/src/prefix-boundary.ts#L91).
- **File-level declarations** [`storedPin`](../../../packages/runner/src/prefix-boundary.ts#L31).
- **Methods and local callables** [`bound`](../../../packages/runner/src/prefix-boundary.ts#L102), [`refresh`](../../../packages/runner/src/prefix-boundary.ts#L120), [`readPin`](../../../packages/runner/src/prefix-boundary.ts#L128), [`apply`](../../../packages/runner/src/prefix-boundary.ts#L138), [`bind`](../../../packages/runner/src/prefix-boundary.ts#L155), [`selectStaffDutyPin`](../../../packages/runner/src/prefix-boundary.ts#L165),
  [`current`](../../../packages/runner/src/prefix-boundary.ts#L225), [`receive`](../../../packages/runner/src/prefix-boundary.ts#L226), [`phase`](../../../packages/runner/src/prefix-boundary.ts#L239).
- **Persisted names, identifiers and wire literals** [`hudson.settings.active-pin`](../../../packages/runner/src/prefix-boundary.ts#L62), [`inference.changed`](../../../packages/runner/src/prefix-boundary.ts#L228).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/agent/registry/documents`, `@hudson/inference/pin-change`, `@hudson/inference/routes`, `@hudson/inference/runner`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/shared/clock`, `@hudson/inference/pin`, [`./pin-catalogue.ts`](../../../packages/runner/src/pin-catalogue.ts),
  [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/prefix-boundary.ts#L31).

#### [process.ts](../../../packages/runner/src/process.ts)

- **Exports** [`runnerGitCredential`](../../../packages/runner/src/process.ts#L16) → [`./git-helper.ts`](../../../packages/runner/src/git-helper.ts), [`OpenGitHelper`](../../../packages/runner/src/process.ts#L16) → [`./git-helper.ts`](../../../packages/runner/src/git-helper.ts), [`RunnerBoot`](../../../packages/runner/src/process.ts#L17) → [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts),
  [`RunningThread`](../../../packages/runner/src/process.ts#L17) → [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`startThread`](../../../packages/runner/src/process.ts#L17) → [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`runRunnerProcess`](../../../packages/runner/src/process.ts#L25), [`runRunnerCommand`](../../../packages/runner/src/process.ts#L99).
- **File-level declarations** [`IO`](../../../packages/runner/src/process.ts#L19), [`bootRecord`](../../../packages/runner/src/process.ts#L24).
- **Hudson, Pi and local dependencies** `@hudson/telemetry/log`, `@hudson/inference/custody`, [`./native-thread-bindings.ts`](../../../packages/runner/src/native-thread-bindings.ts), `@hudson/protocol/ids`, [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), [`./maintenance.ts`](../../../packages/runner/src/maintenance.ts), [`./interruption.ts`](../../../packages/runner/src/interruption.ts),
  [`./runtime.ts`](../../../packages/runner/src/runtime.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./work-runner.ts`](../../../packages/runner/src/work-runner.ts).
- **Schema and registration sites**
  [`bootRecord schema`](../../../packages/runner/src/process.ts#L24).

#### [progress-outbox.ts](../../../packages/runner/src/progress-outbox.ts)

- **Exports** [`progressChannel`](../../../packages/runner/src/progress-outbox.ts#L8), [`stockProgressChannel`](../../../packages/runner/src/progress-outbox.ts#L10), [`CheckpointProgress`](../../../packages/runner/src/progress-outbox.ts#L30), [`publishRunProgress`](../../../packages/runner/src/progress-outbox.ts#L73).
- **File-level declarations** [`Run`](../../../packages/runner/src/progress-outbox.ts#L38), [`firstEvidence`](../../../packages/runner/src/progress-outbox.ts#L46).
- **Methods and local callables** [`deliver`](../../../packages/runner/src/progress-outbox.ts#L13).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/progress-outbox.ts#L52), [`hudson.input`](../../../packages/runner/src/progress-outbox.ts#L68), [`pi.user`](../../../packages/runner/src/progress-outbox.ts#L68).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).

#### [project-interaction-correlation.ts](../../../packages/runner/src/project-interaction-correlation.ts)

- **Exports** [`projectInteractionAudience`](../../../packages/runner/src/project-interaction-correlation.ts#L18), [`createProjectInteractionCorrelation`](../../../packages/runner/src/project-interaction-correlation.ts#L20), [`recordProjectQuestionDecisions`](../../../packages/runner/src/project-interaction-correlation.ts#L78), [`settleProjectQuestion`](../../../packages/runner/src/project-interaction-correlation.ts#L114).
- **File-level declarations** [`Open`](../../../packages/runner/src/project-interaction-correlation.ts#L12), [`Form`](../../../packages/runner/src/project-interaction-correlation.ts#L13), [`Tool`](../../../packages/runner/src/project-interaction-correlation.ts#L14), [`Context`](../../../packages/runner/src/project-interaction-correlation.ts#L15), [`Row`](../../../packages/runner/src/project-interaction-correlation.ts#L16),
  [`Resolution`](../../../packages/runner/src/project-interaction-correlation.ts#L77).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools/questions`, `@hudson/protocol/canonical`, `@hudson/protocol/crypto`, `@hudson/protocol/project`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/shared/ids`, `@hudson/store/tables`, `@hudson/store/thread-storage`.

#### [project-interaction-receipts.ts](../../../packages/runner/src/project-interaction-receipts.ts)

- **Exports** [`parkForProjectOperationReceipt`](../../../packages/runner/src/project-interaction-receipts.ts#L15), [`readProjectOperationReceipt`](../../../packages/runner/src/project-interaction-receipts.ts#L25).
- **File-level declarations** [`ReceiptWait`](../../../packages/runner/src/project-interaction-receipts.ts#L6), [`ReceiptTool`](../../../packages/runner/src/project-interaction-receipts.ts#L7), [`ReceiptContext`](../../../packages/runner/src/project-interaction-receipts.ts#L8), [`receiptKey`](../../../packages/runner/src/project-interaction-receipts.ts#L10).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools/questions`, `@hudson/project/client/receipt-signal`, `@hudson/protocol/project`, [`./signals.ts`](../../../packages/runner/src/signals.ts).

#### [project-notification.ts](../../../packages/runner/src/project-notification.ts)

- **Exports** [`notifyCommittedProjectMessage`](../../../packages/runner/src/project-notification.ts#L9).
- **Persisted names, identifiers and wire literals** [`project.read`](../../../packages/runner/src/project-notification.ts#L31).
- **Hudson, Pi and local dependencies** `@hudson/project/client`, `@hudson/protocol/ids`, `@hudson/protocol/project`, `@hudson/protocol/rp1`, [`./thread-notify.ts`](../../../packages/runner/src/thread-notify.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [project-questions.ts](../../../packages/runner/src/project-questions.ts)

- **Exports** [`ProjectQuestionPorts`](../../../packages/runner/src/project-questions.ts#L39), [`unavailableProjectQuestions`](../../../packages/runner/src/project-questions.ts#L58), [`createRunnerProjectQuestions`](../../../packages/runner/src/project-questions.ts#L76).
- **File-level declarations** [`Client`](../../../packages/runner/src/project-questions.ts#L38), [`Api`](../../../packages/runner/src/project-questions.ts#L44), [`Watch`](../../../packages/runner/src/project-questions.ts#L45), [`State`](../../../packages/runner/src/project-questions.ts#L46), [`Slot`](../../../packages/runner/src/project-questions.ts#L47), [`payload`](../../../packages/runner/src/project-questions.ts#L51),
  [`acceptedSlot`](../../../packages/runner/src/project-questions.ts#L57).
- **Methods and local callables** [`open`](../../../packages/runner/src/project-questions.ts#L59), [`resolved`](../../../packages/runner/src/project-questions.ts#L68), [`close`](../../../packages/runner/src/project-questions.ts#L71), [`keyFor`](../../../packages/runner/src/project-questions.ts#L82), [`initial`](../../../packages/runner/src/project-questions.ts#L95), [`abort`](../../../packages/runner/src/project-questions.ts#L96),
  [`watch`](../../../packages/runner/src/project-questions.ts#L101), [`sleep`](../../../packages/runner/src/project-questions.ts#L106), [`terminal`](../../../packages/runner/src/project-questions.ts#L115), [`inspect`](../../../packages/runner/src/project-questions.ts#L192), [`resolved`](../../../packages/runner/src/project-questions.ts#L197), [`close`](../../../packages/runner/src/project-questions.ts#L219),
  [`open`](../../../packages/runner/src/project-questions.ts#L294), [`reserve`](../../../packages/runner/src/project-questions.ts#L298), [`mark`](../../../packages/runner/src/project-questions.ts#L301), [`continuation`](../../../packages/runner/src/project-questions.ts#L320), [`apply`](../../../packages/runner/src/project-questions.ts#L342), [`askForm`](../../../packages/runner/src/project-questions.ts#L346),
  [`findAnswered`](../../../packages/runner/src/project-questions.ts#L354), [`open`](../../../packages/runner/src/project-questions.ts#L366), [`acceptQueued`](../../../packages/runner/src/project-questions.ts#L382).
- **Registry keys and phases** [`watch`](../../../packages/runner/src/project-questions.ts#L101).
- **Persisted names, identifiers and wire literals** [`hudson.project-question`](../../../packages/runner/src/project-questions.ts#L93), [`runner.question`](../../../packages/runner/src/project-questions.ts#L121), [`project.question`](../../../packages/runner/src/project-questions.ts#L152), [`hudson.notice`](../../../packages/runner/src/project-questions.ts#L172).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools/questions`, `@hudson/project/client`, `@hudson/project/client/receipt-signal`, `@hudson/protocol/ids`, `@hudson/protocol/canonical`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  `@hudson/protocol/project`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./project-interaction-correlation.ts`](../../../packages/runner/src/project-interaction-correlation.ts), [`./project-interaction-receipts.ts`](../../../packages/runner/src/project-interaction-receipts.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts).
- **Schema and registration sites**
  [`defineTask hudson.project-question`](../../../packages/runner/src/project-questions.ts#L92).

#### [project-retry.ts](../../../packages/runner/src/project-retry.ts)

- **Exports** [`projectDeliveryRetry`](../../../packages/runner/src/project-retry.ts#L35).
- **File-level declarations** [`projectOfflineRetryMs`](../../../packages/runner/src/project-retry.ts#L22), [`tracking`](../../../packages/runner/src/project-retry.ts#L23), [`payload`](../../../packages/runner/src/project-retry.ts#L30), [`state`](../../../packages/runner/src/project-retry.ts#L31), [`checkpoint`](../../../packages/runner/src/project-retry.ts#L32), [`complete`](../../../packages/runner/src/project-retry.ts#L33).
- **Methods and local callables** [`initial`](../../../packages/runner/src/project-retry.ts#L27), [`checkpointWhen`](../../../packages/runner/src/project-retry.ts#L28), [`initial`](../../../packages/runner/src/project-retry.ts#L44), [`migrate`](../../../packages/runner/src/project-retry.ts#L45), [`abort`](../../../packages/runner/src/project-retry.ts#L46), [`dispatch`](../../../packages/runner/src/project-retry.ts#L54),
  [`scheduleReplay`](../../../packages/runner/src/project-retry.ts#L94), [`repair`](../../../packages/runner/src/project-retry.ts#L114).
- **Registry keys and phases** [`dispatch`](../../../packages/runner/src/project-retry.ts#L54).
- **Persisted names, identifiers and wire literals** [`hudson.project.delivery-task`](../../../packages/runner/src/project-retry.ts#L24), [`hudson-project-delivery`](../../../packages/runner/src/project-retry.ts#L113).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/client/documents`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/shared/retry`, [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).
- **Schema and registration sites**
  [`defineDoc hudson.project.delivery-task`](../../../packages/runner/src/project-retry.ts#L23), [`payload schema`](../../../packages/runner/src/project-retry.ts#L30), [`state schema`](../../../packages/runner/src/project-retry.ts#L31), [`defineTask projectDeliveryTaskName`](../../../packages/runner/src/project-retry.ts#L41), [`defineExtension hudson-project-delivery`](../../../packages/runner/src/project-retry.ts#L113).

#### [project-rp.ts](../../../packages/runner/src/project-rp.ts)

- **Exports** [`runnerProjectTransport`](../../../packages/runner/src/project-rp.ts#L39).
- **Methods and local callables** [`sender`](../../../packages/runner/src/project-rp.ts#L47), [`call`](../../../packages/runner/src/project-rp.ts#L58), [`wakeDurableProjectOutbox`](../../../packages/runner/src/project-rp.ts#L71), [`apply`](../../../packages/runner/src/project-rp.ts#L84), [`observe`](../../../packages/runner/src/project-rp.ts#L103), [`drain`](../../../packages/runner/src/project-rp.ts#L111),
  [`read`](../../../packages/runner/src/project-rp.ts#L116), [`apply`](../../../packages/runner/src/project-rp.ts#L122), [`estimate`](../../../packages/runner/src/project-rp.ts#L150), [`records`](../../../packages/runner/src/project-rp.ts#L151), [`read`](../../../packages/runner/src/project-rp.ts#L177), [`coordinatorRecord`](../../../packages/runner/src/project-rp.ts#L191),
  [`standingMemory`](../../../packages/runner/src/project-rp.ts#L241), [`replay`](../../../packages/runner/src/project-rp.ts#L320), [`grant`](../../../packages/runner/src/project-rp.ts#L324).
- **Persisted names, identifiers and wire literals** [`project.op`](../../../packages/runner/src/project-rp.ts#L95), [`project.observe`](../../../packages/runner/src/project-rp.ts#L105), [`project.read`](../../../packages/runner/src/project-rp.ts#L180), [`project.grant.observe`](../../../packages/runner/src/project-rp.ts#L325).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-ai/utils/estimate`, [`./project-notification.ts`](../../../packages/runner/src/project-notification.ts), [`./project-retry.ts`](../../../packages/runner/src/project-retry.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/client`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./account-question-transport.ts`](../../../packages/runner/src/account-question-transport.ts), `@hudson/shared/ids`, `@hudson/shared/clock`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts),
  [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).

#### [prompt-pin.ts](../../../packages/runner/src/prompt-pin.ts)

- **Exports** [`initialisePin`](../../../packages/runner/src/prompt-pin.ts#L18), [`PrepareCompaction`](../../../packages/runner/src/prompt-pin.ts#L29), [`checkedBuiltinSummary`](../../../packages/runner/src/prompt-pin.ts#L41), [`preReturnPin`](../../../packages/runner/src/prompt-pin.ts#L69).
- **File-level declarations** [`CompactionArgs`](../../../packages/runner/src/prompt-pin.ts#L23), [`SummaryAndPin`](../../../packages/runner/src/prompt-pin.ts#L24), [`terminalFailure`](../../../packages/runner/src/prompt-pin.ts#L36), [`TerminalFailure`](../../../packages/runner/src/prompt-pin.ts#L37).
- **Persisted names, identifiers and wire literals** [`hudson.checkpoint-terminal-failure`](../../../packages/runner/src/prompt-pin.ts#L36), [`hudson.compaction-base-epoch`](../../../packages/runner/src/prompt-pin.ts#L77), [`hudson.compaction-pin-result`](../../../packages/runner/src/prompt-pin.ts#L79).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/hooks`, `@hudson/agent/registry/documents`.

#### [provides.ts](../../../packages/runner/src/provides.ts)

- **Exports** [`piDurableVersion`](../../../packages/runner/src/provides.ts#L33), [`runnerProvides`](../../../packages/runner/src/provides.ts#L35), [`runnerBuildProvides`](../../../packages/runner/src/provides.ts#L81).
- **File-level declarations** [`heldDocument`](../../../packages/runner/src/provides.ts#L30), [`durable`](../../../packages/runner/src/provides.ts#L31).
- **Persisted names, identifiers and wire literals** [`hudson.thread`](../../../packages/runner/src/provides.ts#L50), [`hudson.release`](../../../packages/runner/src/provides.ts#L51), [`pi.sqlite_schema`](../../../packages/runner/src/provides.ts#L52), [`pi.durable`](../../../packages/runner/src/provides.ts#L53).
- **Hudson, Pi and local dependencies** `@hudson/store/thread-storage`, `@hudson/agent/hooks`, `@hudson/agent/context`, `@hudson/policy/held`, `@earendil-works/pi-durable`, `@earendil-works/pi-durable/storage/sqlite`, `@hudson/agent/registry/inventory`, `@hudson/agent/tools/questions`, `@hudson/agent/registry/documents`, `@hudson/inference/pin-change`, `@hudson/inference/usage-report`, `@hudson/project/client/documents`, [`../vendor/pi/manifest.json`](../../../packages/runner/vendor/pi/manifest.json),
  [`./release-version.ts`](../../../packages/runner/src/release-version.ts), [`./move-rpc.ts`](../../../packages/runner/src/move-rpc.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./thread-timers.ts`](../../../packages/runner/src/thread-timers.ts).

#### [registered-result-effect.ts](../../../packages/runner/src/registered-result-effect.ts)

- **Exports** [`registeredResultEffect`](../../../packages/runner/src/registered-result-effect.ts#L6).
- **Persisted names, identifiers and wire literals** [`hudson.skill-change-with-undo`](../../../packages/runner/src/registered-result-effect.ts#L21).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools`, `@hudson/policy/descriptor`.

#### [release-version.ts](../../../packages/runner/src/release-version.ts)

- **Exports** [`runnerVersion`](../../../packages/runner/src/release-version.ts#L5).
- **File-level declarations** [`HUDSON_VERSION`](../../../packages/runner/src/release-version.ts#L3).
- **Hudson, Pi and local dependencies** [`../package.json`](../../../packages/runner/package.json).

#### [request-compaction.ts](../../../packages/runner/src/request-compaction.ts)

- **Exports** [`requestSize`](../../../packages/runner/src/request-compaction.ts#L15), [`sizeCheckedRequest`](../../../packages/runner/src/request-compaction.ts#L64).
- **File-level declarations** [`RequestPhase`](../../../packages/runner/src/request-compaction.ts#L14).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/agent/registry/documents`, `@hudson/agent/settings`, [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts), `@hudson/agent/context`, `@earendil-works/pi-ai`, [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [restart-notice.ts](../../../packages/runner/src/restart-notice.ts)

- **Exports** [`recordCrashRestart`](../../../packages/runner/src/restart-notice.ts#L7).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/restart-notice.ts#L21).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/context`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [restore-export.ts](../../../packages/runner/src/restore-export.ts)

- **Exports** [`restoreExport`](../../../packages/runner/src/restore-export.ts#L12), [`restoreActivation`](../../../packages/runner/src/restore-export.ts#L75).
- **File-level declarations** [`Export`](../../../packages/runner/src/restore-export.ts#L15), [`Restore`](../../../packages/runner/src/restore-export.ts#L16), [`Claim`](../../../packages/runner/src/restore-export.ts#L17), [`readLost`](../../../packages/runner/src/restore-export.ts#L25).
- **Methods and local callables** [`entries`](../../../packages/runner/src/restore-export.ts#L46).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/thread-export`, `@hudson/protocol/canonical`, `@hudson/shared/ids`, `@hudson/store/closed-thread`, `@hudson/store/thread-storage`, [`./forwarded-rewind-effects.ts`](../../../packages/runner/src/forwarded-rewind-effects.ts).

#### [result-registry.ts](../../../packages/runner/src/result-registry.ts)

- **Exports** [`createResultRegistry`](../../../packages/runner/src/result-registry.ts#L9).
- **Methods and local callables** [`snapshot`](../../../packages/runner/src/result-registry.ts#L26), [`subscribe`](../../../packages/runner/src/result-registry.ts#L27), [`uninstall`](../../../packages/runner/src/result-registry.ts#L28), [`install`](../../../packages/runner/src/result-registry.ts#L29).
- **Persisted names, identifiers and wire literals** [`hudson-registry-call-path`](../../../packages/runner/src/result-registry.ts#L11), [`hudson-core`](../../../packages/runner/src/result-registry.ts#L35).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/agent/hooks`.

#### [rp-link.ts](../../../packages/runner/src/rp-link.ts)

- **Exports** [`RpFault`](../../../packages/runner/src/rp-link.ts#L22), [`RpReply`](../../../packages/runner/src/rp-link.ts#L33), [`RunnerRequestHandler`](../../../packages/runner/src/rp-link.ts#L41), [`RunnerLink`](../../../packages/runner/src/rp-link.ts#L48).
- **File-level declarations** [`limit`](../../../packages/runner/src/rp-link.ts#L17), [`limits`](../../../packages/runner/src/rp-link.ts#L18), [`inlineBodyBytes`](../../../packages/runner/src/rp-link.ts#L19), [`Body`](../../../packages/runner/src/rp-link.ts#L20), [`emptyBody`](../../../packages/runner/src/rp-link.ts#L21), [`Waiter`](../../../packages/runner/src/rp-link.ts#L47).
- **Methods and local callables** [`constructor`](../../../packages/runner/src/rp-link.ts#L26), [`setTraceCarrier`](../../../packages/runner/src/rp-link.ts#L59), [`setInternalFaultReporter`](../../../packages/runner/src/rp-link.ts#L63), [`flushDeliveryReplies`](../../../packages/runner/src/rp-link.ts#L67), [`verifyDaemon`](../../../packages/runner/src/rp-link.ts#L70), [`get closed`](../../../packages/runner/src/rp-link.ts#L73),
  [`get signal`](../../../packages/runner/src/rp-link.ts#L76), [`constructor`](../../../packages/runner/src/rp-link.ts#L79), [`connect`](../../../packages/runner/src/rp-link.ts#L107), [`cancel`](../../../packages/runner/src/rp-link.ts#L112), [`clean`](../../../packages/runner/src/rp-link.ts#L113), [`connected`](../../../packages/runner/src/rp-link.ts#L118), [`closed`](../../../packages/runner/src/rp-link.ts#L122),
  [`#fail`](../../../packages/runner/src/rp-link.ts#L132), [`#refuse`](../../../packages/runner/src/rp-link.ts#L139), [`#send`](../../../packages/runner/src/rp-link.ts#L152), [`#write`](../../../packages/runner/src/rp-link.ts#L162), [`finish`](../../../packages/runner/src/rp-link.ts#L183), [`fail`](../../../packages/runner/src/rp-link.ts#L190), [`onDrain`](../../../packages/runner/src/rp-link.ts#L196),
  [`cleanup`](../../../packages/runner/src/rp-link.ts#L201), [`onWritten`](../../../packages/runner/src/rp-link.ts#L205), [`#requestFault`](../../../packages/runner/src/rp-link.ts#L237), [`#accept`](../../../packages/runner/src/rp-link.ts#L248), [`reply`](../../../packages/runner/src/rp-link.ts#L262), [`ok`](../../../packages/runner/src/rp-link.ts#L270), [`error`](../../../packages/runner/src/rp-link.ts#L287),
  [`call`](../../../packages/runner/src/rp-link.ts#L333), [`abort`](../../../packages/runner/src/rp-link.ts#L339), [`notify`](../../../packages/runner/src/rp-link.ts#L349), [`[Symbol.asyncDispose]`](../../../packages/runner/src/rp-link.ts#L352).
- **Persisted names, identifiers and wire literals** [`thread.deliver`](../../../packages/runner/src/rp-link.ts#L299).
- **Hudson, Pi and local dependencies** `@hudson/shared/result`, `@hudson/protocol/rp1/limits`, `@hudson/protocol/codec`, `@hudson/protocol/frame`, [`./rp-storage-fault.ts`](../../../packages/runner/src/rp-storage-fault.ts), `@hudson/telemetry/recorder`.

#### [rp-storage-fault.ts](../../../packages/runner/src/rp-storage-fault.ts)

- **Exports** [`classifyStorageFault`](../../../packages/runner/src/rp-storage-fault.ts#L23).
- **File-level declarations** [`StorageClass`](../../../packages/runner/src/rp-storage-fault.ts#L1), [`byCode`](../../../packages/runner/src/rp-storage-fault.ts#L3).

#### [rp.ts](../../../packages/runner/src/rp.ts)

- **Exports** [`createRunnerPolicyRpc`](../../../packages/runner/src/rp.ts#L1) → [`./policy-rpc.ts`](../../../packages/runner/src/policy-rpc.ts), [`policyRpContracts`](../../../packages/runner/src/rp.ts#L1) → [`./policy-rpc.ts`](../../../packages/runner/src/policy-rpc.ts), [`runnerInferencePort`](../../../packages/runner/src/rp.ts#L2) → [`./inference-port.ts`](../../../packages/runner/src/inference-port.ts),
  [`RunnerLink`](../../../packages/runner/src/rp.ts#L3) → [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`requestRunnerAccessChange`](../../../packages/runner/src/rp.ts#L4) → [`./policy-rpc.ts`](../../../packages/runner/src/policy-rpc.ts), [`runnerProjectTransport`](../../../packages/runner/src/rp.ts#L5) → [`./project-rp.ts`](../../../packages/runner/src/project-rp.ts),
  [`runnerRedialSchedule`](../../../packages/runner/src/rp.ts#L6) → [`./daemon-session.ts`](../../../packages/runner/src/daemon-session.ts), [`requestThreadNotification`](../../../packages/runner/src/rp.ts#L7) → [`./thread-notify.ts`](../../../packages/runner/src/thread-notify.ts).

#### [run-end.ts](../../../packages/runner/src/run-end.ts)

- **Exports** [`startRunAudit`](../../../packages/runner/src/run-end.ts#L53).
- **File-level declarations** [`Usage`](../../../packages/runner/src/run-end.ts#L16), [`emptyUsage`](../../../packages/runner/src/run-end.ts#L18), [`add`](../../../packages/runner/src/run-end.ts#L22), [`since`](../../../packages/runner/src/run-end.ts#L29), [`priorAssistantUsage`](../../../packages/runner/src/run-end.ts#L38).
- **Methods and local callables** [`summed`](../../../packages/runner/src/run-end.ts#L68), [`appended`](../../../packages/runner/src/run-end.ts#L138), [`finish`](../../../packages/runner/src/run-end.ts#L141).
- **Persisted names, identifiers and wire literals** [`hudson.checkpoint`](../../../packages/runner/src/run-end.ts#L108), [`hudson.run_end`](../../../packages/runner/src/run-end.ts#L157).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/project`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./progress-outbox.ts`](../../../packages/runner/src/progress-outbox.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [run-memory-citations.ts](../../../packages/runner/src/run-memory-citations.ts)

- **Exports** [`memoryToolRun`](../../../packages/runner/src/run-memory-citations.ts#L18), [`completeMemoryTool`](../../../packages/runner/src/run-memory-citations.ts#L30).
- **File-level declarations** [`tracked`](../../../packages/runner/src/run-memory-citations.ts#L15), [`citations`](../../../packages/runner/src/run-memory-citations.ts#L16).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/project`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`citations schema`](../../../packages/runner/src/run-memory-citations.ts#L16).

#### [run-state.ts](../../../packages/runner/src/run-state.ts)

- **Exports** [`RunnerInput`](../../../packages/runner/src/run-state.ts#L16), [`submitToConversation`](../../../packages/runner/src/run-state.ts#L25), [`admitRunnerInput`](../../../packages/runner/src/run-state.ts#L85), [`submitRunnerInput`](../../../packages/runner/src/run-state.ts#L122).
- **File-level declarations** [`InputDraft`](../../../packages/runner/src/run-state.ts#L15).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/run-state.ts#L101).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/shared/clock`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).

#### [runner-decisions.ts](../../../packages/runner/src/runner-decisions.ts)

- **Exports** [`RunnerHeldDecisionPorts`](../../../packages/runner/src/runner-decisions.ts#L15), [`createRunnerHeldDecide`](../../../packages/runner/src/runner-decisions.ts#L32).
- **Methods and local callables** [`utilityComplete`](../../../packages/runner/src/runner-decisions.ts#L52).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/inference/decisions`, `@hudson/inference/routes`, `@hudson/inference/runner`, `@hudson/inference/utility`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/shared/clock`, `@hudson/shared/decisions`, [`./inference-segments.ts`](../../../packages/runner/src/inference-segments.ts).

#### [runner-diagnostics.ts](../../../packages/runner/src/runner-diagnostics.ts)

- **Exports** [`RunnerLogSettings`](../../../packages/runner/src/runner-diagnostics.ts#L35), [`openRunnerDiagnostics`](../../../packages/runner/src/runner-diagnostics.ts#L40).
- **File-level declarations** [`messages`](../../../packages/runner/src/runner-diagnostics.ts#L13).
- **Methods and local callables** [`debugSnapshot`](../../../packages/runner/src/runner-diagnostics.ts#L69), [`registered`](../../../packages/runner/src/runner-diagnostics.ts#L71), [`unlabelledIngress`](../../../packages/runner/src/runner-diagnostics.ts#L79), [`tool`](../../../packages/runner/src/runner-diagnostics.ts#L82), [`rpcFailure`](../../../packages/runner/src/runner-diagnostics.ts#L96),
  [`deliveryFailure`](../../../packages/runner/src/runner-diagnostics.ts#L101), [`failure`](../../../packages/runner/src/runner-diagnostics.ts#L114), [`serving`](../../../packages/runner/src/runner-diagnostics.ts#L115), [`report`](../../../packages/runner/src/runner-diagnostics.ts#L118), [`[Symbol.asyncDispose]`](../../../packages/runner/src/runner-diagnostics.ts#L154).
- **Persisted names, identifiers and wire literals** [`hudson-core`](../../../packages/runner/src/runner-diagnostics.ts#L72), [`hudson-prompt`](../../../packages/runner/src/runner-diagnostics.ts#L72).
- **Hudson, Pi and local dependencies** [`./storage-diagnostics.ts`](../../../packages/runner/src/storage-diagnostics.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), `@hudson/protocol/rp1`, [`./deliver.ts`](../../../packages/runner/src/deliver.ts), `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/policy/extension`, `@hudson/telemetry/log`.

#### [runner-drain.ts](../../../packages/runner/src/runner-drain.ts)

- **Exports** [`waitingForOwner`](../../../packages/runner/src/runner-drain.ts#L9), [`drainable`](../../../packages/runner/src/runner-drain.ts#L37), [`boundaryDrainWork`](../../../packages/runner/src/runner-drain.ts#L41), [`waitForDrain`](../../../packages/runner/src/runner-drain.ts#L51).
- **File-level declarations** [`Inspection`](../../../packages/runner/src/runner-drain.ts#L7), [`runningDrainBlocker`](../../../packages/runner/src/runner-drain.ts#L17).
- **Methods and local callables** [`stop`](../../../packages/runner/src/runner-drain.ts#L61), [`advance`](../../../packages/runner/src/runner-drain.ts#L70).
- **Persisted names, identifiers and wire literals** [`pi.generation`](../../../packages/runner/src/runner-drain.ts#L24), [`pi.tool`](../../../packages/runner/src/runner-drain.ts#L28).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/shared/clock`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts).

#### [runner-telemetry.ts](../../../packages/runner/src/runner-telemetry.ts)

- **Exports** [`storedTraceProject`](../../../packages/runner/src/runner-telemetry.ts#L28), [`openRunnerTelemetry`](../../../packages/runner/src/runner-telemetry.ts#L56).
- **File-level declarations** [`projectDocument`](../../../packages/runner/src/runner-telemetry.ts#L25), [`Source`](../../../packages/runner/src/runner-telemetry.ts#L34), [`Request`](../../../packages/runner/src/runner-telemetry.ts#L41), [`incoming`](../../../packages/runner/src/runner-telemetry.ts#L43).
- **Methods and local callables** [`bounded`](../../../packages/runner/src/runner-telemetry.ts#L59), [`send`](../../../packages/runner/src/runner-telemetry.ts#L67), [`send`](../../../packages/runner/src/runner-telemetry.ts#L85), [`publishTail`](../../../packages/runner/src/runner-telemetry.ts#L86), [`phased`](../../../packages/runner/src/runner-telemetry.ts#L93), [`inject`](../../../packages/runner/src/runner-telemetry.ts#L99),
  [`extract`](../../../packages/runner/src/runner-telemetry.ts#L100), [`startSpan`](../../../packages/runner/src/runner-telemetry.ts#L103), [`request`](../../../packages/runner/src/runner-telemetry.ts#L120), [`delegate`](../../../packages/runner/src/runner-telemetry.ts#L159), [`carrier`](../../../packages/runner/src/runner-telemetry.ts#L162), [`environment`](../../../packages/runner/src/runner-telemetry.ts#L167),
  [`flush`](../../../packages/runner/src/runner-telemetry.ts#L172), [`get droppedSpans`](../../../packages/runner/src/runner-telemetry.ts#L175), [`[Symbol.dispose]`](../../../packages/runner/src/runner-telemetry.ts#L178).
- **Persisted names, identifiers and wire literals** [`pi.durable.submit`](../../../packages/runner/src/runner-telemetry.ts#L104), [`hudson.rpc`](../../../packages/runner/src/runner-telemetry.ts#L131), [`hudson.thread.id`](../../../packages/runner/src/runner-telemetry.ts#L133).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-telemetry`, `@hudson/protocol/codec`, `@hudson/protocol/ssp`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/telemetry/recorder`, `@hudson/telemetry/redact`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`projectDocument schema`](../../../packages/runner/src/runner-telemetry.ts#L25).

#### [runner-workspace-catalogue.ts](../../../packages/runner/src/runner-workspace-catalogue.ts)

- **Exports** [`stockCatalogue`](../../../packages/runner/src/runner-workspace-catalogue.ts#L254).
- **File-level declarations** [`Catalogue`](../../../packages/runner/src/runner-workspace-catalogue.ts#L43), [`ToolPin`](../../../packages/runner/src/runner-workspace-catalogue.ts#L44), [`UtilityOptions`](../../../packages/runner/src/runner-workspace-catalogue.ts#L49), [`TitleRun`](../../../packages/runner/src/runner-workspace-catalogue.ts#L50), [`Options`](../../../packages/runner/src/runner-workspace-catalogue.ts#L58),
  [`capabilityKeys`](../../../packages/runner/src/runner-workspace-catalogue.ts#L82), [`isCapability`](../../../packages/runner/src/runner-workspace-catalogue.ts#L83), [`capability`](../../../packages/runner/src/runner-workspace-catalogue.ts#L86), [`model`](../../../packages/runner/src/runner-workspace-catalogue.ts#L90), [`utilityContext`](../../../packages/runner/src/runner-workspace-catalogue.ts#L103),
  [`unavailableUtility`](../../../packages/runner/src/runner-workspace-catalogue.ts#L126), [`titleRoutes`](../../../packages/runner/src/runner-workspace-catalogue.ts#L130), [`brokerSkillError`](../../../packages/runner/src/runner-workspace-catalogue.ts#L192), [`stockBrokerSkills`](../../../packages/runner/src/runner-workspace-catalogue.ts#L196), [`roleMcpPins`](../../../packages/runner/src/runner-workspace-catalogue.ts#L454),
  [`promptCatalogue`](../../../packages/runner/src/runner-workspace-catalogue.ts#L481), [`isContextKind`](../../../packages/runner/src/runner-workspace-catalogue.ts#L510).
- **Methods and local callables** [`title`](../../../packages/runner/src/runner-workspace-catalogue.ts#L133), [`heldRun`](../../../packages/runner/src/runner-workspace-catalogue.ts#L138), [`credential`](../../../packages/runner/src/runner-workspace-catalogue.ts#L167), [`acquire`](../../../packages/runner/src/runner-workspace-catalogue.ts#L176), [`record`](../../../packages/runner/src/runner-workspace-catalogue.ts#L181),
  [`patch`](../../../packages/runner/src/runner-workspace-catalogue.ts#L184), [`read`](../../../packages/runner/src/runner-workspace-catalogue.ts#L197), [`resolve`](../../../packages/runner/src/runner-workspace-catalogue.ts#L224), [`load`](../../../packages/runner/src/runner-workspace-catalogue.ts#L243), [`read`](../../../packages/runner/src/runner-workspace-catalogue.ts#L245),
  [`read`](../../../packages/runner/src/runner-workspace-catalogue.ts#L259), [`put`](../../../packages/runner/src/runner-workspace-catalogue.ts#L260), [`stat`](../../../packages/runner/src/runner-workspace-catalogue.ts#L261), [`promptModel`](../../../packages/runner/src/runner-workspace-catalogue.ts#L265), [`threadRole`](../../../packages/runner/src/runner-workspace-catalogue.ts#L268),
  [`scope`](../../../packages/runner/src/runner-workspace-catalogue.ts#L280), [`prompt`](../../../packages/runner/src/runner-workspace-catalogue.ts#L332), [`selectModel`](../../../packages/runner/src/runner-workspace-catalogue.ts#L376), [`checkout`](../../../packages/runner/src/runner-workspace-catalogue.ts#L403), [`promptView`](../../../packages/runner/src/runner-workspace-catalogue.ts#L413),
  [`initial`](../../../packages/runner/src/runner-workspace-catalogue.ts#L416), [`apply`](../../../packages/runner/src/runner-workspace-catalogue.ts#L429).
- **Persisted names, identifiers and wire literals** [`inference.context`](../../../packages/runner/src/runner-workspace-catalogue.ts#L156).
- **Hudson, Pi and local dependencies** `@hudson/agent/skills`, `@hudson/agent/settings`, [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts), [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts),
  `@earendil-works/pi-ai/models`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/prompt`, `@hudson/agent/registry/documents`, `@hudson/agent/tools/discovery`, `@hudson/agent/tools`, `@hudson/agent/workspace`, `@hudson/inference/capabilities`, `@hudson/inference/models`, `@hudson/inference/pin`, `@hudson/inference/routes`, `@hudson/inference/utility`, `@hudson/policy/types`, `@hudson/project/roles`, `@hudson/protocol/ids`, `@hudson/protocol/bp1`, `@hudson/protocol/inference`, `@hudson/shared/clock`, `@hudson/shared/decisions`, `@hudson/store/thread-storage`, [`./inference-port.ts`](../../../packages/runner/src/inference-port.ts),
  [`./inference-segments.ts`](../../../packages/runner/src/inference-segments.ts), [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts).
- **Schema and registration sites**
  [`model schema`](../../../packages/runner/src/runner-workspace-catalogue.ts#L90), [`utilityContext schema`](../../../packages/runner/src/runner-workspace-catalogue.ts#L103).

#### [runner-workspace-patch.ts](../../../packages/runner/src/runner-workspace-patch.ts)

- **Exports** [`WorkspaceProjectSeat`](../../../packages/runner/src/runner-workspace-patch.ts#L18), [`workspacePatch`](../../../packages/runner/src/runner-workspace-patch.ts#L49).
- **File-level declarations** [`ProjectClaims`](../../../packages/runner/src/runner-workspace-patch.ts#L17), [`Ports`](../../../packages/runner/src/runner-workspace-patch.ts#L22), [`workspaceRelativePath`](../../../packages/runner/src/runner-workspace-patch.ts#L43).
- **Methods and local callables** [`Binding`](../../../packages/runner/src/runner-workspace-patch.ts#L54), [`bindings`](../../../packages/runner/src/runner-workspace-patch.ts#L59), [`select`](../../../packages/runner/src/runner-workspace-patch.ts#L85), [`mayWrite`](../../../packages/runner/src/runner-workspace-patch.ts#L88), [`groupPaths`](../../../packages/runner/src/runner-workspace-patch.ts#L118),
  [`projectClaims`](../../../packages/runner/src/runner-workspace-patch.ts#L129), [`checkpoint`](../../../packages/runner/src/runner-workspace-patch.ts#L158), [`coordinate`](../../../packages/runner/src/runner-workspace-patch.ts#L206), [`changedBy`](../../../packages/runner/src/runner-workspace-patch.ts#L222), [`checkpoint`](../../../packages/runner/src/runner-workspace-patch.ts#L238),
  [`languageDiagnostics`](../../../packages/runner/src/runner-workspace-patch.ts#L249), [`recordWrite`](../../../packages/runner/src/runner-workspace-patch.ts#L261), [`afterEdit`](../../../packages/runner/src/runner-workspace-patch.ts#L323), [`filesChanged`](../../../packages/runner/src/runner-workspace-patch.ts#L349).
- **Persisted names, identifiers and wire literals** [`hudson.checkpoint`](../../../packages/runner/src/runner-workspace-patch.ts#L192), [`hudson.file-write`](../../../packages/runner/src/runner-workspace-patch.ts#L296).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, [`./patch-images.ts`](../../../packages/runner/src/patch-images.ts), `@hudson/agent/workspace`, `@hudson/store/thread-storage`, `@hudson/shared/clock`, `@hudson/policy/profile`, `@hudson/policy/types`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  [`./workspace-checkpoint.ts`](../../../packages/runner/src/workspace-checkpoint.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [runner-workspace.ts](../../../packages/runner/src/runner-workspace.ts)

- **Exports** [`NativeToolRegistry`](../../../packages/runner/src/runner-workspace.ts#L70), [`NativeKindExtensions`](../../../packages/runner/src/runner-workspace.ts#L73), [`RunnerWorkspace`](../../../packages/runner/src/runner-workspace.ts#L134), [`createRunnerWorkspace`](../../../packages/runner/src/runner-workspace.ts#L135).
- **File-level declarations** [`Options`](../../../packages/runner/src/runner-workspace.ts#L76).
- **Methods and local callables** [`currentPolicy`](../../../packages/runner/src/runner-workspace.ts#L138), [`commandAccess`](../../../packages/runner/src/runner-workspace.ts#L140), [`resolveHandle`](../../../packages/runner/src/runner-workspace.ts#L143), [`redactor`](../../../packages/runner/src/runner-workspace.ts#L157), [`redact`](../../../packages/runner/src/runner-workspace.ts#L163),
  [`binding`](../../../packages/runner/src/runner-workspace.ts#L169), [`reviewer`](../../../packages/runner/src/runner-workspace.ts#L174), [`workspaceDirs`](../../../packages/runner/src/runner-workspace.ts#L192), [`resolveShellWorkspace`](../../../packages/runner/src/runner-workspace.ts#L212), [`settlePatch`](../../../packages/runner/src/runner-workspace.ts#L223), [`key`](../../../packages/runner/src/runner-workspace.ts#L225),
  [`settled`](../../../packages/runner/src/runner-workspace.ts#L226), [`tool`](../../../packages/runner/src/runner-workspace.ts#L229), [`answerCommitted`](../../../packages/runner/src/runner-workspace.ts#L231), [`approve`](../../../packages/runner/src/runner-workspace.ts#L242), [`tool`](../../../packages/runner/src/runner-workspace.ts#L248), [`registeredTool`](../../../packages/runner/src/runner-workspace.ts#L278),
  [`installMcpTools`](../../../packages/runner/src/runner-workspace.ts#L279), [`projectQuestions`](../../../packages/runner/src/runner-workspace.ts#L285), [`existingQuestion`](../../../packages/runner/src/runner-workspace.ts#L286), [`open`](../../../packages/runner/src/runner-workspace.ts#L293), [`resolved`](../../../packages/runner/src/runner-workspace.ts#L294), [`close`](../../../packages/runner/src/runner-workspace.ts#L295),
  [`closeInteraction`](../../../packages/runner/src/runner-workspace.ts#L305), [`prepareKey`](../../../packages/runner/src/runner-workspace.ts#L308), [`installPolicy`](../../../packages/runner/src/runner-workspace.ts#L323), [`persist`](../../../packages/runner/src/runner-workspace.ts#L358), [`shell`](../../../packages/runner/src/runner-workspace.ts#L365), [`planReview`](../../../packages/runner/src/runner-workspace.ts#L408),
  [`questions`](../../../packages/runner/src/runner-workspace.ts#L409), [`commandSignal`](../../../packages/runner/src/runner-workspace.ts#L415), [`allowDefault`](../../../packages/runner/src/runner-workspace.ts#L416), [`measure`](../../../packages/runner/src/runner-workspace.ts#L419), [`redactText`](../../../packages/runner/src/runner-workspace.ts#L423), [`sanitizeResult`](../../../packages/runner/src/runner-workspace.ts#L424),
  [`registerRedactedSecret`](../../../packages/runner/src/runner-workspace.ts#L427), [`parentName`](../../../packages/runner/src/runner-workspace.ts#L436), [`recordEffect`](../../../packages/runner/src/runner-workspace.ts#L457), [`guestEnvironment`](../../../packages/runner/src/runner-workspace.ts#L465), [`read`](../../../packages/runner/src/runner-workspace.ts#L472), [`put`](../../../packages/runner/src/runner-workspace.ts#L473),
  [`register`](../../../packages/runner/src/runner-workspace.ts#L474), [`resolveSecret`](../../../packages/runner/src/runner-workspace.ts#L478), [`prepare`](../../../packages/runner/src/runner-workspace.ts#L493), [`skillContext`](../../../packages/runner/src/runner-workspace.ts#L527), [`path`](../../../packages/runner/src/runner-workspace.ts#L537), [`workspaceSetup`](../../../packages/runner/src/runner-workspace.ts#L555),
  [`redact`](../../../packages/runner/src/runner-workspace.ts#L576).
- **Hudson, Pi and local dependencies** [`./command-output-source.ts`](../../../packages/runner/src/command-output-source.ts), [`./stock-hosted-search.ts`](../../../packages/runner/src/stock-hosted-search.ts), [`./mount-point.ts`](../../../packages/runner/src/mount-point.ts), [`./standing-grant-review.ts`](../../../packages/runner/src/standing-grant-review.ts),
  `@hudson/project/client/documents`, `@hudson/protocol/project`, [`./workspace-actions.ts`](../../../packages/runner/src/workspace-actions.ts), [`./workspace-review.ts`](../../../packages/runner/src/workspace-review.ts), `@earendil-works/chord/context`, [`./workspace-publication.ts`](../../../packages/runner/src/workspace-publication.ts), [`./workspace-review-command.ts`](../../../packages/runner/src/workspace-review-command.ts),
  [`./after-run-checks.ts`](../../../packages/runner/src/after-run-checks.ts), [`./workspace-checks.ts`](../../../packages/runner/src/workspace-checks.ts), [`./workspace-setup.ts`](../../../packages/runner/src/workspace-setup.ts), [`./thread-settings-authority.ts`](../../../packages/runner/src/thread-settings-authority.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts),
  `@earendil-works/pi-durable`, `@hudson/policy/extension`, [`./stock-policy-hooks.ts`](../../../packages/runner/src/stock-policy-hooks.ts),
  `@earendil-works/pi-ai/models`, `@hudson/agent/tools/discovery`, `@hudson/agent/tools/files`, `@hudson/agent/workspace`, `@hudson/agent/runtime`, `@hudson/protocol/inference`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, `@hudson/policy/types`, [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts),
  [`./project-interaction-correlation.ts`](../../../packages/runner/src/project-interaction-correlation.ts), [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts), `@hudson/agent/tools/questions`, [`./interactions.ts`](../../../packages/runner/src/interactions.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./pin-catalogue.ts`](../../../packages/runner/src/pin-catalogue.ts),
  [`./runner-diagnostics.ts`](../../../packages/runner/src/runner-diagnostics.ts), [`./runner-telemetry.ts`](../../../packages/runner/src/runner-telemetry.ts), [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts), [`./commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts), `@hudson/telemetry/recorder`, [`./secret-expand.ts`](../../../packages/runner/src/secret-expand.ts),
  [`./command-checkpoint.ts`](../../../packages/runner/src/command-checkpoint.ts), `@hudson/policy/effect`, [`./stock-held-actions.ts`](../../../packages/runner/src/stock-held-actions.ts), `@hudson/policy/held`, [`./stock-policy.ts`](../../../packages/runner/src/stock-policy.ts), [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts), [`./stock-command-runtime.ts`](../../../packages/runner/src/stock-command-runtime.ts),
  [`./tools-workspace.ts`](../../../packages/runner/src/tools-workspace.ts), [`./runner-workspace-patch.ts`](../../../packages/runner/src/runner-workspace-patch.ts), [`./thread-timers.ts`](../../../packages/runner/src/thread-timers.ts), [`./runner-workspace-catalogue.ts`](../../../packages/runner/src/runner-workspace-catalogue.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts),
  [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts), [`./tool-result-recovery.ts`](../../../packages/runner/src/tool-result-recovery.ts), [`./tool-effects.ts`](../../../packages/runner/src/tool-effects.ts), [`./tool-origins.ts`](../../../packages/runner/src/tool-origins.ts), `@hudson/protocol/bp1`.

#### [runner.ts](../../../packages/runner/src/runner.ts)

- **Exports** [`requestDiscoveryCompaction`](../../../packages/runner/src/runner.ts#L43) → [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts), [`admitRunnerInput`](../../../packages/runner/src/runner.ts#L44) → [`./run-state.ts`](../../../packages/runner/src/run-state.ts), [`RunnerInput`](../../../packages/runner/src/runner.ts#L44) → [`./run-state.ts`](../../../packages/runner/src/run-state.ts),
  [`storedToolPins`](../../../packages/runner/src/runner.ts#L45) → [`./agent-admission.ts`](../../../packages/runner/src/agent-admission.ts), [`StoredRunnerOptions`](../../../packages/runner/src/runner.ts#L46) → [`./store-lifecycle.ts`](../../../packages/runner/src/store-lifecycle.ts), [`RunnerPrompt`](../../../packages/runner/src/runner.ts#L48), [`createRunnerRegistry`](../../../packages/runner/src/runner.ts#L73),
  [`openRunnerHarness`](../../../packages/runner/src/runner.ts#L125), [`openStoredRunner`](../../../packages/runner/src/runner.ts#L182), [`moveActivation`](../../../packages/runner/src/runner.ts#L272) → [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`MoveActivation`](../../../packages/runner/src/runner.ts#L272) → [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts).
- **File-level declarations** [`clockNow`](../../../packages/runner/src/runner.ts#L69).
- **Methods and local callables** [`conversationCreated`](../../../packages/runner/src/runner.ts#L166), [`commit`](../../../packages/runner/src/runner.ts#L199), [`setAccess`](../../../packages/runner/src/runner.ts#L254), [`submitInput`](../../../packages/runner/src/runner.ts#L256).
- **Persisted names, identifiers and wire literals** [`hudson-checkpoint-retention`](../../../packages/runner/src/runner.ts#L83), [`hudson-core`](../../../packages/runner/src/runner.ts#L87), [`hudson-checkpoint-placement`](../../../packages/runner/src/runner.ts#L106), [`hudson-prompt`](../../../packages/runner/src/runner.ts#L114).
- **Hudson, Pi and local dependencies** [`./result-registry.ts`](../../../packages/runner/src/result-registry.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/hooks`, `@hudson/agent/prompt/sections`, `@hudson/agent/registry/documents`, `@hudson/inference/usage-report`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./creation-core.ts`](../../../packages/runner/src/creation-core.ts), [`./pin-writer-rpc.ts`](../../../packages/runner/src/pin-writer-rpc.ts),
  [`./checkpoint-receipts.ts`](../../../packages/runner/src/checkpoint-receipts.ts), [`./inference-retry.ts`](../../../packages/runner/src/inference-retry.ts), [`./move-rpc.ts`](../../../packages/runner/src/move-rpc.ts), [`./prompt-pin.ts`](../../../packages/runner/src/prompt-pin.ts), [`./run-state.ts`](../../../packages/runner/src/run-state.ts), [`./thread-maintenance.ts`](../../../packages/runner/src/thread-maintenance.ts),
  [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./store-lifecycle.ts`](../../../packages/runner/src/store-lifecycle.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./work-admission.ts`](../../../packages/runner/src/work-admission.ts), [`./thread-timers.ts`](../../../packages/runner/src/thread-timers.ts).
- **Schema and registration sites**
  [`defineExtension hudson-core`](../../../packages/runner/src/runner.ts#L86), [`hook GenerationTask`](../../../packages/runner/src/runner.ts#L92), [`beforeProviderRequest hook binding`](../../../packages/runner/src/runner.ts#L92), [`hook CompactionTask`](../../../packages/runner/src/runner.ts#L96), [`beforeCompact hook binding`](../../../packages/runner/src/runner.ts#L97),
  [`defineExtension hudson-prompt`](../../../packages/runner/src/runner.ts#L116).

#### [runtime.ts](../../../packages/runner/src/runtime.ts)

- **Exports** [`RunnerRuntime`](../../../packages/runner/src/runtime.ts#L4), [`RunnerRuntimeError`](../../../packages/runner/src/runtime.ts#L11), [`initialiseRunnerRuntime`](../../../packages/runner/src/runtime.ts#L13), [`initialiseNativeRunnerRuntime`](../../../packages/runner/src/runtime.ts#L25).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-ai/bun-oauth`, `@hudson/shared/toolchain`.

#### [sandbox-budget-decision.ts](../../../packages/runner/src/sandbox-budget-decision.ts)

- **Exports** [`openSandboxBudgetDecision`](../../../packages/runner/src/sandbox-budget-decision.ts#L9).
- **Persisted names, identifiers and wire literals** [`sandbox.budgetDecision`](../../../packages/runner/src/sandbox-budget-decision.ts#L41).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/shared/ids`, `@hudson/store/thread-storage`, [`./interactions.ts`](../../../packages/runner/src/interactions.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [scheduled-thread-startup.ts](../../../packages/runner/src/scheduled-thread-startup.ts)

- **Exports** [`scheduledThreadStartup`](../../../packages/runner/src/scheduled-thread-startup.ts#L9).
- **Methods and local callables** [`initialise`](../../../packages/runner/src/scheduled-thread-startup.ts#L32).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/project/roles`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./staff-role.ts`](../../../packages/runner/src/staff-role.ts).

#### [secret-expand.ts](../../../packages/runner/src/secret-expand.ts)

- **Exports** [`createToolSecretExpander`](../../../packages/runner/src/secret-expand.ts#L62).
- **File-level declarations** [`secretPlaceholderPattern`](../../../packages/runner/src/secret-expand.ts#L5), [`collectHandles`](../../../packages/runner/src/secret-expand.ts#L7), [`substituteHandles`](../../../packages/runner/src/secret-expand.ts#L24), [`redactValue`](../../../packages/runner/src/secret-expand.ts#L43).
- **Methods and local callables** [`redact`](../../../packages/runner/src/secret-expand.ts#L83), [`cleanup`](../../../packages/runner/src/secret-expand.ts#L84), [`redact`](../../../packages/runner/src/secret-expand.ts#L116), [`cleanup`](../../../packages/runner/src/secret-expand.ts#L117).
- **Hudson, Pi and local dependencies** `@hudson/protocol/bp1`, `@hudson/protocol/ids`, [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts).

#### [set-epoch.ts](../../../packages/runner/src/set-epoch.ts)

- **Exports** [`EpochAdmissionError`](../../../packages/runner/src/set-epoch.ts#L17), [`authenticateMaintenance`](../../../packages/runner/src/set-epoch.ts#L36), [`runSetEpoch`](../../../packages/runner/src/set-epoch.ts#L90).
- **File-level declarations** [`Record`](../../../packages/runner/src/set-epoch.ts#L25).
- **Methods and local callables** [`constructor`](../../../packages/runner/src/set-epoch.ts#L19), [`prepareRestore`](../../../packages/runner/src/set-epoch.ts#L111), [`now`](../../../packages/runner/src/set-epoch.ts#L127), [`now`](../../../packages/runner/src/set-epoch.ts#L140).
- **Persisted names, identifiers and wire literals** [`runner.hello`](../../../packages/runner/src/set-epoch.ts#L60), [`runner.summary`](../../../packages/runner/src/set-epoch.ts#L151).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/inference/runner`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/store/patch-thread`, `@hudson/store/process`, [`./restore-export.ts`](../../../packages/runner/src/restore-export.ts), [`./release-version.ts`](../../../packages/runner/src/release-version.ts),
  [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts), [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [settings-tool-evidence.ts](../../../packages/runner/src/settings-tool-evidence.ts)

- **Exports** [`readSettingsToolEvidence`](../../../packages/runner/src/settings-tool-evidence.ts#L76).
- **File-level declarations** [`inputSource`](../../../packages/runner/src/settings-tool-evidence.ts#L15), [`source`](../../../packages/runner/src/settings-tool-evidence.ts#L31).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/settings-tool-evidence.ts#L40), [`hudson.effect-key`](../../../packages/runner/src/settings-tool-evidence.ts#L94).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, [`./entry-origins.ts`](../../../packages/runner/src/entry-origins.ts).
- **Schema and registration sites**
  [`inputSource schema`](../../../packages/runner/src/settings-tool-evidence.ts#L15).

#### [settings.ts](../../../packages/runner/src/settings.ts)

- **Exports** [`defaultRunnerSettings`](../../../packages/runner/src/settings.ts#L13), [`withRunnerHarnessDefaults`](../../../packages/runner/src/settings.ts#L117).
- **File-level declarations** [`HarnessSettingsSource`](../../../packages/runner/src/settings.ts#L102), [`HarnessSettings`](../../../packages/runner/src/settings.ts#L103), [`mergeHarnessSettings`](../../../packages/runner/src/settings.ts#L105).
- **Hudson, Pi and local dependencies** `@hudson/inference/models`, `@hudson/protocol/ssp/timing`, `@hudson/protocol/rp1/limits`, `@earendil-works/pi-durable`, `@hudson/agent/settings`, `@hudson/store/settings`.

#### [settlement-channel.ts](../../../packages/runner/src/settlement-channel.ts)

- **Exports** [`stockSettlementChannel`](../../../packages/runner/src/settlement-channel.ts#L11).
- **File-level declarations** [`producingTask`](../../../packages/runner/src/settlement-channel.ts#L9).
- **Methods and local callables** [`deliver`](../../../packages/runner/src/settlement-channel.ts#L15).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).
- **Schema and registration sites**
  [`producingTask schema`](../../../packages/runner/src/settlement-channel.ts#L9).

#### [signals.ts](../../../packages/runner/src/signals.ts)

- **Exports** [`Resolution`](../../../packages/runner/src/signals.ts#L13), [`interactionSignal`](../../../packages/runner/src/signals.ts#L18), [`resumeSignal`](../../../packages/runner/src/signals.ts#L25), [`commandExitedSignal`](../../../packages/runner/src/signals.ts#L33), [`settledSignal`](../../../packages/runner/src/signals.ts#L38), [`externalSignal`](../../../packages/runner/src/signals.ts#L43),
  [`inputArrivedSignal`](../../../packages/runner/src/signals.ts#L48), [`inferenceHoldSignals`](../../../packages/runner/src/signals.ts#L53), [`InferenceHoldReason`](../../../packages/runner/src/signals.ts#L66), [`signalVersions`](../../../packages/runner/src/signals.ts#L76), [`signalAudiences`](../../../packages/runner/src/signals.ts#L82), [`deliverRegisteredSignal`](../../../packages/runner/src/signals.ts#L86).
- **File-level declarations** [`resolution`](../../../packages/runner/src/signals.ts#L12), [`interactionWake`](../../../packages/runner/src/signals.ts#L14), [`registry`](../../../packages/runner/src/signals.ts#L67), [`tokens`](../../../packages/runner/src/signals.ts#L75).
- **Persisted names, identifiers and wire literals** [`hudson.interaction`](../../../packages/runner/src/signals.ts#L19), [`hudson.resume`](../../../packages/runner/src/signals.ts#L26), [`hudson.command-exited`](../../../packages/runner/src/signals.ts#L34), [`hudson.settled`](../../../packages/runner/src/signals.ts#L39), [`hudson.external`](../../../packages/runner/src/signals.ts#L44),
  [`hudson.input-arrived`](../../../packages/runner/src/signals.ts#L49), [`hudson.inference-auth-resume`](../../../packages/runner/src/signals.ts#L55), [`hudson.inference-budget-resume`](../../../packages/runner/src/signals.ts#L59), [`hudson.inference-limit-resume`](../../../packages/runner/src/signals.ts#L61).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-schema`, `@hudson/protocol/rp1`.
- **Schema and registration sites**
  [`defineSignal hudson.interaction`](../../../packages/runner/src/signals.ts#L18), [`defineSignal hudson.resume`](../../../packages/runner/src/signals.ts#L25), [`defineSignal hudson.command-exited`](../../../packages/runner/src/signals.ts#L33), [`defineSignal hudson.settled`](../../../packages/runner/src/signals.ts#L38), [`defineSignal hudson.external`](../../../packages/runner/src/signals.ts#L43),
  [`defineSignal hudson.input-arrived`](../../../packages/runner/src/signals.ts#L48), [`defineSignal hudson.inference-auth-resume`](../../../packages/runner/src/signals.ts#L54), [`defineSignal hudson.inference-budget-resume`](../../../packages/runner/src/signals.ts#L59), [`defineSignal hudson.inference-limit-resume`](../../../packages/runner/src/signals.ts#L60).

#### [sleep-small.ts](../../../packages/runner/src/sleep-small.ts)

- **Exports** [`compactBeforeUnload`](../../../packages/runner/src/sleep-small.ts#L49).
- **File-level declarations** [`pinDocument`](../../../packages/runner/src/sleep-small.ts#L23), [`learnedDecision`](../../../packages/runner/src/sleep-small.ts#L25).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai/utils/estimate`, `@earendil-works/pi-durable`, `@hudson/agent/context`, `@hudson/inference/pin-change`, `@hudson/protocol/inference`, [`./cache-cost.ts`](../../../packages/runner/src/cache-cost.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  `@hudson/agent/hooks`, `@hudson/agent/settings`, `@hudson/store/thread-storage`, [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/sleep-small.ts#L23).

#### [spawn-record.ts](../../../packages/runner/src/spawn-record.ts)

- **Exports** [`spawnIdentity`](../../../packages/runner/src/spawn-record.ts#L7), [`viewRecord`](../../../packages/runner/src/spawn-record.ts#L80), [`scheduledThreadRecord`](../../../packages/runner/src/spawn-record.ts#L104) → `@hudson/protocol/runner-spawn`, [`forkSpec`](../../../packages/runner/src/spawn-record.ts#L105), [`moveActivation`](../../../packages/runner/src/spawn-record.ts#L119),
  [`MoveActivation`](../../../packages/runner/src/spawn-record.ts#L182), [`moveActivationIntent`](../../../packages/runner/src/spawn-record.ts#L183), [`workRecord`](../../../packages/runner/src/spawn-record.ts#L193), [`forkMaintenanceRecord`](../../../packages/runner/src/spawn-record.ts#L250), [`WorkRecord`](../../../packages/runner/src/spawn-record.ts#L260).
- **File-level declarations** [`commandPattern`](../../../packages/runner/src/spawn-record.ts#L17), [`executionSettings`](../../../packages/runner/src/spawn-record.ts#L28), [`brokerFields`](../../../packages/runner/src/spawn-record.ts#L33), [`workspaceRequest`](../../../packages/runner/src/spawn-record.ts#L37), [`workspaceBinding`](../../../packages/runner/src/spawn-record.ts#L38),
  [`localWorkFields`](../../../packages/runner/src/spawn-record.ts#L50), [`absolutePath`](../../../packages/runner/src/spawn-record.ts#L118), [`legacyActivation`](../../../packages/runner/src/spawn-record.ts#L189).
- **Methods and local callables** [`decode`](../../../packages/runner/src/spawn-record.ts#L18), [`encode`](../../../packages/runner/src/spawn-record.ts#L26).
- **Hudson, Pi and local dependencies** `@hudson/protocol/canonical`, `@hudson/protocol/ids`, `@hudson/protocol/runner-spawn`.
- **Schema and registration sites**
  [`spawnIdentity schema`](../../../packages/runner/src/spawn-record.ts#L7), [`workspaceBinding schema`](../../../packages/runner/src/spawn-record.ts#L38), [`legacyActivation schema`](../../../packages/runner/src/spawn-record.ts#L189).

#### [staff-role-document.ts](../../../packages/runner/src/staff-role-document.ts)

- **Exports** [`staffRoleDocument`](../../../packages/runner/src/staff-role-document.ts#L7).
- **File-level declarations** [`StaffRoleTools`](../../../packages/runner/src/staff-role-document.ts#L5).
- **Methods and local callables** [`initial`](../../../packages/runner/src/staff-role-document.ts#L23), [`checkpointWhen`](../../../packages/runner/src/staff-role-document.ts#L24).
- **Persisted names, identifiers and wire literals** [`hudson.staff.role`](../../../packages/runner/src/staff-role-document.ts#L18).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/project/roles`, `@hudson/protocol/project`.
- **Schema and registration sites**
  [`defineDoc hudson.staff.role`](../../../packages/runner/src/staff-role-document.ts#L7).

#### [staff-role.ts](../../../packages/runner/src/staff-role.ts)

- **Exports** [`staffRoleDocument`](../../../packages/runner/src/staff-role.ts#L3) → [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts), [`refreshStaffRole`](../../../packages/runner/src/staff-role.ts#L36), [`staffDutyModelClass`](../../../packages/runner/src/staff-role.ts#L139).
- **File-level declarations** [`update`](../../../packages/runner/src/staff-role.ts#L22).
- **Persisted names, identifiers and wire literals** [`hudson.message`](../../../packages/runner/src/staff-role.ts#L68).
- **Hudson, Pi and local dependencies** [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/context`, `@hudson/agent/prompt`, `@hudson/agent/registry/documents`, `@hudson/project/client/documents`, `@hudson/project/roles`, `@hudson/protocol/project`, `@hudson/shared/clock`, [`./project-questions.ts`](../../../packages/runner/src/project-questions.ts).
- **Schema and registration sites**
  [`update schema`](../../../packages/runner/src/staff-role.ts#L22).

#### [staff-run-deadline.ts](../../../packages/runner/src/staff-run-deadline.ts)

- **Exports** [`staffRunDeadline`](../../../packages/runner/src/staff-run-deadline.ts#L11).
- **Methods and local callables** [`clear`](../../../packages/runner/src/staff-run-deadline.ts#L18), [`refresh`](../../../packages/runner/src/staff-run-deadline.ts#L24), [`expire`](../../../packages/runner/src/staff-run-deadline.ts#L44), [`schedule`](../../../packages/runner/src/staff-run-deadline.ts#L51).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/shared/clock`, [`./staff-role-document.ts`](../../../packages/runner/src/staff-role-document.ts).

#### [staff-startup.ts](../../../packages/runner/src/staff-startup.ts)

- **Exports** [`staffStartup`](../../../packages/runner/src/staff-startup.ts#L14).
- **Methods and local callables** [`initialise`](../../../packages/runner/src/staff-startup.ts#L36).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/project/roles`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`./staff-role.ts`](../../../packages/runner/src/staff-role.ts).

#### [standing-grant-review.ts](../../../packages/runner/src/standing-grant-review.ts)

- **Exports** [`ReviewStandingGrant`](../../../packages/runner/src/standing-grant-review.ts#L17), [`standingGrantReview`](../../../packages/runner/src/standing-grant-review.ts#L21).
- **File-level declarations** [`Evidence`](../../../packages/runner/src/standing-grant-review.ts#L11), [`verdict`](../../../packages/runner/src/standing-grant-review.ts#L18), [`instructions`](../../../packages/runner/src/standing-grant-review.ts#L19).
- **Methods and local callables** [`matches`](../../../packages/runner/src/standing-grant-review.ts#L28).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/inference/runner`, `@hudson/inference/routes`, `@hudson/protocol/ids`, `@hudson/protocol/canonical`, `@hudson/protocol/rp1`, [`./message-judge-model.ts`](../../../packages/runner/src/message-judge-model.ts).
- **Schema and registration sites**
  [`verdict schema`](../../../packages/runner/src/standing-grant-review.ts#L18).

#### [start-thread.ts](../../../packages/runner/src/start-thread.ts)

- **Exports** [`ThreadEnvironment`](../../../packages/runner/src/start-thread.ts#L11), [`ThreadBindings`](../../../packages/runner/src/start-thread.ts#L44), [`RunnerBoot`](../../../packages/runner/src/start-thread.ts#L46), [`RunningThread`](../../../packages/runner/src/start-thread.ts#L56), [`startThread`](../../../packages/runner/src/start-thread.ts#L58).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/process`, [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts), [`./commands/process.ts`](../../../packages/runner/src/commands/process.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./native-import.ts`](../../../packages/runner/src/native-import.ts),
  [`./work-runner.ts`](../../../packages/runner/src/work-runner.ts).

#### [stock-command-runtime.ts](../../../packages/runner/src/stock-command-runtime.ts)

- **Exports** [`stockRunnerCommand`](../../../packages/runner/src/stock-command-runtime.ts#L94).
- **File-level declarations** [`CommandRisk`](../../../packages/runner/src/stock-command-runtime.ts#L32), [`CustodyPeer`](../../../packages/runner/src/stock-command-runtime.ts#L35), [`Observation`](../../../packages/runner/src/stock-command-runtime.ts#L36), [`Options`](../../../packages/runner/src/stock-command-runtime.ts#L39), [`environment`](../../../packages/runner/src/stock-command-runtime.ts#L74),
  [`environmentRecord`](../../../packages/runner/src/stock-command-runtime.ts#L78), [`completedRun`](../../../packages/runner/src/stock-command-runtime.ts#L79), [`readToolEnvironment`](../../../packages/runner/src/stock-command-runtime.ts#L83).
- **Methods and local callables** [`stream`](../../../packages/runner/src/stock-command-runtime.ts#L99), [`resolvePeer`](../../../packages/runner/src/stock-command-runtime.ts#L100), [`recordSpawn`](../../../packages/runner/src/stock-command-runtime.ts#L110), [`thread`](../../../packages/runner/src/stock-command-runtime.ts#L133), [`register`](../../../packages/runner/src/stock-command-runtime.ts#L134),
  [`toolEnvironment`](../../../packages/runner/src/stock-command-runtime.ts#L140), [`resolveSecret`](../../../packages/runner/src/stock-command-runtime.ts#L148), [`secureInput`](../../../packages/runner/src/stock-command-runtime.ts#L156), [`confirmEscalation`](../../../packages/runner/src/stock-command-runtime.ts#L168), [`wrapSandbox`](../../../packages/runner/src/stock-command-runtime.ts#L174),
  [`onLaunchError`](../../../packages/runner/src/stock-command-runtime.ts#L179), [`observeStart`](../../../packages/runner/src/stock-command-runtime.ts#L186), [`settlementFor`](../../../packages/runner/src/stock-command-runtime.ts#L194), [`settlement`](../../../packages/runner/src/stock-command-runtime.ts#L205), [`threadActivity`](../../../packages/runner/src/stock-command-runtime.ts#L209),
  [`notice`](../../../packages/runner/src/stock-command-runtime.ts#L225).
- **Persisted names, identifiers and wire literals** [`tools.sock`](../../../packages/runner/src/stock-command-runtime.ts#L119), [`hudson.notice`](../../../packages/runner/src/stock-command-runtime.ts#L228).
- **Hudson, Pi and local dependencies** [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/policy/effect`, `@hudson/agent/tools/command`, `@hudson/policy/types`, `@hudson/protocol/ids`, `@hudson/telemetry/recorder`, `@hudson/shared/clock`, `@hudson/store/fs`, `@hudson/store/thread-storage`, `@hudson/telemetry/redact`, [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts),
  [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts).
- **Schema and registration sites**
  [`completedRun schema`](../../../packages/runner/src/stock-command-runtime.ts#L79).

#### [stock-command.ts](../../../packages/runner/src/stock-command.ts)

- **Exports** [`StockSandboxLauncher`](../../../packages/runner/src/stock-command.ts#L47), [`ScheduleCommandFollow`](../../../packages/runner/src/stock-command.ts#L59), [`createStockCommand`](../../../packages/runner/src/stock-command.ts#L115).
- **File-level declarations** [`Profile`](../../../packages/runner/src/stock-command.ts#L34), [`Launch`](../../../packages/runner/src/stock-command.ts#L35), [`Prepare`](../../../packages/runner/src/stock-command.ts#L36), [`Grant`](../../../packages/runner/src/stock-command.ts#L37), [`StockCommandHost`](../../../packages/runner/src/stock-command.ts#L60), [`StockCommandOptions`](../../../packages/runner/src/stock-command.ts#L62),
  [`literalEnvironment`](../../../packages/runner/src/stock-command.ts#L100), [`absolute`](../../../packages/runner/src/stock-command.ts#L106), [`fingerprint`](../../../packages/runner/src/stock-command.ts#L111).
- **Methods and local callables** [`scope`](../../../packages/runner/src/stock-command.ts#L120), [`redactText`](../../../packages/runner/src/stock-command.ts#L189), [`scope`](../../../packages/runner/src/stock-command.ts#L197), [`policyShell`](../../../packages/runner/src/stock-command.ts#L198), [`authorize`](../../../packages/runner/src/stock-command.ts#L209), [`prepare`](../../../packages/runner/src/stock-command.ts#L369),
  [`spawnPipe`](../../../packages/runner/src/stock-command.ts#L455), [`prepare`](../../../packages/runner/src/stock-command.ts#L463).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/registry/documents`, `@hudson/agent/tools/command`, `@hudson/policy/types`, `@hudson/protocol/canonical`, `@hudson/protocol/crypto`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/store/fs`, `@hudson/store/thread-storage`, `@hudson/telemetry/redact`, [`./tools-workspace.ts`](../../../packages/runner/src/tools-workspace.ts),
  [`./commands/journal.ts`](../../../packages/runner/src/commands/journal.ts), [`./commands/wrapper.ts`](../../../packages/runner/src/commands/wrapper.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./work-command-follow.ts`](../../../packages/runner/src/work-command-follow.ts), [`./work-workspace.ts`](../../../packages/runner/src/work-workspace.ts).

#### [stock-environment.ts](../../../packages/runner/src/stock-environment.ts)

- **Exports** [`StockEnvironmentOptions`](../../../packages/runner/src/stock-environment.ts#L21), [`openStockEnvironment`](../../../packages/runner/src/stock-environment.ts#L602).
- **File-level declarations** [`within`](../../../packages/runner/src/stock-environment.ts#L28), [`resultError`](../../../packages/runner/src/stock-environment.ts#L33), [`gitCommon`](../../../packages/runner/src/stock-environment.ts#L41), [`gitFormatFlags`](../../../packages/runner/src/stock-environment.ts#L42), [`listArguments`](../../../packages/runner/src/stock-environment.ts#L43),
  [`startsWith`](../../../packages/runner/src/stock-environment.ts#L45), [`searchExclusions`](../../../packages/runner/src/stock-environment.ts#L49), [`privateTempFile`](../../../packages/runner/src/stock-environment.ts#L64), [`scopedEnvironment`](../../../packages/runner/src/stock-environment.ts#L81).
- **Methods and local callables** [`isProtectedState`](../../../packages/runner/src/stock-environment.ts#L92), [`containsProtectedState`](../../../packages/runner/src/stock-environment.ts#L95), [`checked`](../../../packages/runner/src/stock-environment.ts#L98), [`policy`](../../../packages/runner/src/stock-environment.ts#L109), [`allows`](../../../packages/runner/src/stock-environment.ts#L116),
  [`checkProfile`](../../../packages/runner/src/stock-environment.ts#L120), [`withinAllowedRoot`](../../../packages/runner/src/stock-environment.ts#L128), [`pathFor`](../../../packages/runner/src/stock-environment.ts#L144), [`file`](../../../packages/runner/src/stock-environment.ts#L187), [`entryPath`](../../../packages/runner/src/stock-environment.ts#L193), [`readonly`](../../../packages/runner/src/stock-environment.ts#L205),
  [`writable`](../../../packages/runner/src/stock-environment.ts#L210), [`validateGitPaths`](../../../packages/runner/src/stock-environment.ts#L215), [`readCommand`](../../../packages/runner/src/stock-environment.ts#L222), [`normalizeOperand`](../../../packages/runner/src/stock-environment.ts#L233), [`treePath`](../../../packages/runner/src/stock-environment.ts#L390),
  [`absolutePath`](../../../packages/runner/src/stock-environment.ts#L400), [`joinPath`](../../../packages/runner/src/stock-environment.ts#L401), [`canonicalPath`](../../../packages/runner/src/stock-environment.ts#L402), [`exists`](../../../packages/runner/src/stock-environment.ts#L403), [`fileInfo`](../../../packages/runner/src/stock-environment.ts#L404), [`readTextFile`](../../../packages/runner/src/stock-environment.ts#L405),
  [`readTextLines`](../../../packages/runner/src/stock-environment.ts#L406), [`openTextLineReader`](../../../packages/runner/src/stock-environment.ts#L407), [`readBinaryFile`](../../../packages/runner/src/stock-environment.ts#L408), [`openBinaryReader`](../../../packages/runner/src/stock-environment.ts#L409), [`listDir`](../../../packages/runner/src/stock-environment.ts#L421),
  [`openDirReader`](../../../packages/runner/src/stock-environment.ts#L428), [`next`](../../../packages/runner/src/stock-environment.ts#L433), [`close`](../../../packages/runner/src/stock-environment.ts#L444), [`listFiles`](../../../packages/runner/src/stock-environment.ts#L448), [`watch`](../../../packages/runner/src/stock-environment.ts#L462), [`writeFile`](../../../packages/runner/src/stock-environment.ts#L481),
  [`appendFile`](../../../packages/runner/src/stock-environment.ts#L482), [`truncateFile`](../../../packages/runner/src/stock-environment.ts#L483), [`flushFile`](../../../packages/runner/src/stock-environment.ts#L484), [`createDir`](../../../packages/runner/src/stock-environment.ts#L485), [`remove`](../../../packages/runner/src/stock-environment.ts#L486), [`renameFile`](../../../packages/runner/src/stock-environment.ts#L493),
  [`createTempDir`](../../../packages/runner/src/stock-environment.ts#L501), [`exec`](../../../packages/runner/src/stock-environment.ts#L510), [`onOutput`](../../../packages/runner/src/stock-environment.ts#L570), [`cleanup`](../../../packages/runner/src/stock-environment.ts#L598), [`ScopedNativeEnvironment`](../../../packages/runner/src/stock-environment.ts#L612).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable/env`, `@hudson/policy/profile`, `@hudson/policy/types`, [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts), `@hudson/policy/action-digest`, `@hudson/store/attachments`, `@hudson/store/fs`, `@hudson/store/thread-storage`.

#### [stock-held-actions.ts](../../../packages/runner/src/stock-held-actions.ts)

- **Exports** [`OriginalHeldOperation`](../../../packages/runner/src/stock-held-actions.ts#L22), [`stockHeldActions`](../../../packages/runner/src/stock-held-actions.ts#L63).
- **File-level declarations** [`Answer`](../../../packages/runner/src/stock-held-actions.ts#L20), [`Options`](../../../packages/runner/src/stock-held-actions.ts#L24), [`localId`](../../../packages/runner/src/stock-held-actions.ts#L47), [`approvalPrincipal`](../../../packages/runner/src/stock-held-actions.ts#L53).
- **Methods and local callables** [`source`](../../../packages/runner/src/stock-held-actions.ts#L65), [`applyStandingGrant`](../../../packages/runner/src/stock-held-actions.ts#L73), [`expired`](../../../packages/runner/src/stock-held-actions.ts#L76), [`context`](../../../packages/runner/src/stock-held-actions.ts#L78), [`newId`](../../../packages/runner/src/stock-held-actions.ts#L82),
  [`read`](../../../packages/runner/src/stock-held-actions.ts#L83), [`effectBarrier`](../../../packages/runner/src/stock-held-actions.ts#L84), [`authenticate`](../../../packages/runner/src/stock-held-actions.ts#L85), [`operation`](../../../packages/runner/src/stock-held-actions.ts#L91), [`reserved`](../../../packages/runner/src/stock-held-actions.ts#L112), [`record`](../../../packages/runner/src/stock-held-actions.ts#L130),
  [`now`](../../../packages/runner/src/stock-held-actions.ts#L138), [`confirm`](../../../packages/runner/src/stock-held-actions.ts#L184), [`answer`](../../../packages/runner/src/stock-held-actions.ts#L190).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools`, `@hudson/policy/checkpoint`, `@hudson/policy/effect`, `@hudson/policy/held`, `@hudson/protocol/canonical`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/shared/ids`, `@hudson/store/thread-storage`, `@hudson/agent/broker-client`, [`./approved-patch.ts`](../../../packages/runner/src/approved-patch.ts),
  [`./card-grants.ts`](../../../packages/runner/src/card-grants.ts), [`./approved-payment.ts`](../../../packages/runner/src/approved-payment.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./interactions.ts`](../../../packages/runner/src/interactions.ts).

#### [stock-hosted-search.ts](../../../packages/runner/src/stock-hosted-search.ts)

- **Exports** [`stockHostedSearch`](../../../packages/runner/src/stock-hosted-search.ts#L9).
- **Methods and local callables** [`ownerAllows`](../../../packages/runner/src/stock-hosted-search.ts#L20), [`identity`](../../../packages/runner/src/stock-hosted-search.ts#L24).
- **Persisted names, identifiers and wire literals** [`inference.hostedSearch.settings`](../../../packages/runner/src/stock-hosted-search.ts#L21), [`inference.hostedSearch.audit`](../../../packages/runner/src/stock-hosted-search.ts#L29).
- **Hudson, Pi and local dependencies** `@hudson/agent/context`, `@hudson/protocol/ids`, `@hudson/inference/capabilities`, `@hudson/protocol/rp1`, `@hudson/shared/ids`, `@hudson/telemetry/redact`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [stock-policy-hooks.ts](../../../packages/runner/src/stock-policy-hooks.ts)

- **Exports** [`stockPolicyHooks`](../../../packages/runner/src/stock-policy-hooks.ts#L12).
- **Methods and local callables** [`scope`](../../../packages/runner/src/stock-policy-hooks.ts#L20), [`origin`](../../../packages/runner/src/stock-policy-hooks.ts#L30), [`settledEffects`](../../../packages/runner/src/stock-policy-hooks.ts#L33), [`recordNested`](../../../packages/runner/src/stock-policy-hooks.ts#L35).
- **Persisted names, identifiers and wire literals** [`hudson.policy-observation`](../../../packages/runner/src/stock-policy-hooks.ts#L45).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/policy/owner-rules`, `@hudson/policy/effect`, `@hudson/policy/extension`, [`./policy-fragment.ts`](../../../packages/runner/src/policy-fragment.ts), `@hudson/protocol/crypto`, [`./stock-policy.ts`](../../../packages/runner/src/stock-policy.ts), [`./runner-diagnostics.ts`](../../../packages/runner/src/runner-diagnostics.ts),
  `@hudson/store/thread-storage`.

#### [stock-policy.ts](../../../packages/runner/src/stock-policy.ts)

- **Exports** [`paymentKey`](../../../packages/runner/src/stock-policy.ts#L52), [`stockPolicyCheckpoint`](../../../packages/runner/src/stock-policy.ts#L70), [`createStockPolicy`](../../../packages/runner/src/stock-policy.ts#L133).
- **File-level declarations** [`Options`](../../../packages/runner/src/stock-policy.ts#L42), [`HostOptions`](../../../packages/runner/src/stock-policy.ts#L98), [`conversationId`](../../../packages/runner/src/stock-policy.ts#L126).
- **Methods and local callables** [`snapshot`](../../../packages/runner/src/stock-policy.ts#L73), [`now`](../../../packages/runner/src/stock-policy.ts#L78), [`spend`](../../../packages/runner/src/stock-policy.ts#L79), [`context`](../../../packages/runner/src/stock-policy.ts#L136), [`receiptKey`](../../../packages/runner/src/stock-policy.ts#L137), [`record`](../../../packages/runner/src/stock-policy.ts#L140),
  [`observation`](../../../packages/runner/src/stock-policy.ts#L173), [`effectDetails`](../../../packages/runner/src/stock-policy.ts#L190), [`activity`](../../../packages/runner/src/stock-policy.ts#L194), [`redactPreview`](../../../packages/runner/src/stock-policy.ts#L298), [`redact`](../../../packages/runner/src/stock-policy.ts#L300), [`recordsAfter`](../../../packages/runner/src/stock-policy.ts#L315),
  [`call`](../../../packages/runner/src/stock-policy.ts#L330), [`notify`](../../../packages/runner/src/stock-policy.ts#L331), [`enqueue`](../../../packages/runner/src/stock-policy.ts#L335), [`workspaceCheckpoint`](../../../packages/runner/src/stock-policy.ts#L342), [`snapshot`](../../../packages/runner/src/stock-policy.ts#L358), [`checkpointDecideFor`](../../../packages/runner/src/stock-policy.ts#L364),
  [`notify`](../../../packages/runner/src/stock-policy.ts#L405), [`judge`](../../../packages/runner/src/stock-policy.ts#L443), [`confirm`](../../../packages/runner/src/stock-policy.ts#L460), [`match`](../../../packages/runner/src/stock-policy.ts#L489), [`observed`](../../../packages/runner/src/stock-policy.ts#L495), [`hookError`](../../../packages/runner/src/stock-policy.ts#L506),
  [`wrapModels`](../../../packages/runner/src/stock-policy.ts#L520), [`[Symbol.dispose]`](../../../packages/runner/src/stock-policy.ts#L523).
- **Persisted names, identifiers and wire literals** [`hudson.policy-observation`](../../../packages/runner/src/stock-policy.ts#L138), [`hudson-stock-policy-records`](../../../packages/runner/src/stock-policy.ts#L514).
- **Hudson, Pi and local dependencies** [`./owner-notice.ts`](../../../packages/runner/src/owner-notice.ts), `@hudson/agent/broker-client`, `@hudson/policy/effect`, `@hudson/policy/checkpoint`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools`, [`./registered-result-effect.ts`](../../../packages/runner/src/registered-result-effect.ts),
  `@hudson/policy/extension`, `@hudson/policy/classify`, `@hudson/policy/daemon-history`, `@hudson/policy/descriptor`, `@hudson/protocol/crypto`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/store/thread-storage`, `@hudson/telemetry/redact`, [`./interactions.ts`](../../../packages/runner/src/interactions.ts), [`./policy-rpc.ts`](../../../packages/runner/src/policy-rpc.ts),
  [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./message-judge.ts`](../../../packages/runner/src/message-judge.ts), [`./message-judge-model.ts`](../../../packages/runner/src/message-judge-model.ts),
  `@earendil-works/pi-ai`, `@hudson/policy/action-digest`, `@hudson/policy/service`, `@hudson/policy/types`, `@hudson/shared/clock`, `@hudson/shared/decisions`, `@hudson/inference/routes`, [`./runner-decisions.ts`](../../../packages/runner/src/runner-decisions.ts).
- **Schema and registration sites**
  [`defineExtension hudson-stock-policy-records`](../../../packages/runner/src/stock-policy.ts#L513).

#### [stock-root.ts](../../../packages/runner/src/stock-root.ts)

- **Exports** [`registerWorkspacePredecessor`](../../../packages/runner/src/stock-root.ts#L15), [`StockRoot`](../../../packages/runner/src/stock-root.ts#L18), [`stockCreateRoot`](../../../packages/runner/src/stock-root.ts#L20), [`storedStockRoot`](../../../packages/runner/src/stock-root.ts#L56), [`initialStockRoot`](../../../packages/runner/src/stock-root.ts#L86),
  [`stockExecutionEnvironment`](../../../packages/runner/src/stock-root.ts#L105).
- **File-level declarations** [`predecessors`](../../../packages/runner/src/stock-root.ts#L14).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, [`./stock-environment.ts`](../../../packages/runner/src/stock-environment.ts), `@hudson/store/thread-storage`, [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts).

#### [stock-sandbox-launcher.ts](../../../packages/runner/src/stock-sandbox-launcher.ts)

- **Exports** [`createStockSandboxLauncher`](../../../packages/runner/src/stock-sandbox-launcher.ts#L40).
- **File-level declarations** [`journalShell`](../../../packages/runner/src/stock-sandbox-launcher.ts#L12), [`supervisedJournal`](../../../packages/runner/src/stock-sandbox-launcher.ts#L13), [`directSeatbelt`](../../../packages/runner/src/stock-sandbox-launcher.ts#L19).
- **Methods and local callables** [`launch`](../../../packages/runner/src/stock-sandbox-launcher.ts#L48), [`prepare`](../../../packages/runner/src/stock-sandbox-launcher.ts#L157), [`[Symbol.asyncDispose]`](../../../packages/runner/src/stock-sandbox-launcher.ts#L163).
- **Hudson, Pi and local dependencies** [`./isolated-sandbox.ts`](../../../packages/runner/src/isolated-sandbox.ts), [`./managed-sandbox-network.ts`](../../../packages/runner/src/managed-sandbox-network.ts), `@hudson/shared/clock`, [`./commands/managed-shell.ts`](../../../packages/runner/src/commands/managed-shell.ts), [`./commands/shell-word.ts`](../../../packages/runner/src/commands/shell-word.ts),
  [`./commands/wrapper.ts`](../../../packages/runner/src/commands/wrapper.ts), [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts).

#### [stop-commands.ts](../../../packages/runner/src/stop-commands.ts)

- **Exports** [`StopOwnedCommands`](../../../packages/runner/src/stop-commands.ts#L15), [`stopRunCommands`](../../../packages/runner/src/stop-commands.ts#L22).
- **File-level declarations** [`RunRange`](../../../packages/runner/src/stop-commands.ts#L9), [`issued`](../../../packages/runner/src/stop-commands.ts#L10).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`./commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts).
- **Schema and registration sites**
  [`issued schema`](../../../packages/runner/src/stop-commands.ts#L10).

#### [storage-diagnostics.ts](../../../packages/runner/src/storage-diagnostics.ts)

- **Exports** [`storageDiagnostic`](../../../packages/runner/src/storage-diagnostics.ts#L48).
- **File-level declarations** [`storageCodes`](../../../packages/runner/src/storage-diagnostics.ts#L3).
- **Hudson, Pi and local dependencies** `@hudson/store/sqlite`.

#### [store-lifecycle.ts](../../../packages/runner/src/store-lifecycle.ts)

- **Exports** [`StoredRunnerOptions`](../../../packages/runner/src/store-lifecycle.ts#L27), [`runnerStoreLifecycle`](../../../packages/runner/src/store-lifecycle.ts#L97).
- **File-level declarations** [`clockNow`](../../../packages/runner/src/store-lifecycle.ts#L23), [`observeResponses`](../../../packages/runner/src/store-lifecycle.ts#L36).
- **Methods and local callables** [`withFirstChunk`](../../../packages/runner/src/store-lifecycle.ts#L42), [`histogram`](../../../packages/runner/src/store-lifecycle.ts#L50), [`record`](../../../packages/runner/src/store-lifecycle.ts#L54), [`wrap`](../../../packages/runner/src/store-lifecycle.ts#L74), [`stream`](../../../packages/runner/src/store-lifecycle.ts#L79), [`complete`](../../../packages/runner/src/store-lifecycle.ts#L80),
  [`streamSimple`](../../../packages/runner/src/store-lifecycle.ts#L82), [`completeSimple`](../../../packages/runner/src/store-lifecycle.ts#L84), [`streamDeferred`](../../../packages/runner/src/store-lifecycle.ts#L86), [`fetchDeferred`](../../../packages/runner/src/store-lifecycle.ts#L88), [`schedule`](../../../packages/runner/src/store-lifecycle.ts#L102), [`checkFailure`](../../../packages/runner/src/store-lifecycle.ts#L124),
  [`discard`](../../../packages/runner/src/store-lifecycle.ts#L127), [`onWake`](../../../packages/runner/src/store-lifecycle.ts#L148), [`attach`](../../../packages/runner/src/store-lifecycle.ts#L153), [`admit`](../../../packages/runner/src/store-lifecycle.ts#L162), [`project`](../../../packages/runner/src/store-lifecycle.ts#L169), [`readWake`](../../../packages/runner/src/store-lifecycle.ts#L186),
  [`summary`](../../../packages/runner/src/store-lifecycle.ts#L190), [`advance`](../../../packages/runner/src/store-lifecycle.ts#L192), [`end`](../../../packages/runner/src/store-lifecycle.ts#L204), [`shutdown`](../../../packages/runner/src/store-lifecycle.ts#L209), [`capture`](../../../packages/runner/src/store-lifecycle.ts#L230), [`sampleStoreMetrics`](../../../packages/runner/src/store-lifecycle.ts#L293),
  [`close`](../../../packages/runner/src/store-lifecycle.ts#L298).
- **Persisted names, identifiers and wire literals** [`pi.ai.first_chunk.duration`](../../../packages/runner/src/store-lifecycle.ts#L52).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-ai/utils/identity`, `@earendil-works/pi-durable`, `@earendil-works/pi-telemetry`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts), [`./close-report.ts`](../../../packages/runner/src/close-report.ts),
  [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).

#### [stored-activity-summary.ts](../../../packages/runner/src/stored-activity-summary.ts)

- **Exports** [`readStoredActivitySummary`](../../../packages/runner/src/stored-activity-summary.ts#L6).
- **Methods and local callables** [`now`](../../../packages/runner/src/stored-activity-summary.ts#L22), [`now`](../../../packages/runner/src/stored-activity-summary.ts#L30).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@hudson/shared/clock`, `@hudson/store/closed-thread`, [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts).

#### [submission-watch.ts](../../../packages/runner/src/submission-watch.ts)

- **Exports** [`conversationViewDocuments`](../../../packages/runner/src/submission-watch.ts#L16), [`viewDocuments`](../../../packages/runner/src/submission-watch.ts#L17), [`watchRecentSubmissions`](../../../packages/runner/src/submission-watch.ts#L19), [`watchConversationDocuments`](../../../packages/runner/src/submission-watch.ts#L34).
- **File-level declarations** [`Documents`](../../../packages/runner/src/submission-watch.ts#L18), [`watchProjection`](../../../packages/runner/src/submission-watch.ts#L54).
- **Methods and local callables** [`projected`](../../../packages/runner/src/submission-watch.ts#L67), [`advance`](../../../packages/runner/src/submission-watch.ts#L72), [`end`](../../../packages/runner/src/submission-watch.ts#L118), [`load`](../../../packages/runner/src/submission-watch.ts#L129).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/delta`, `@earendil-works/chord/watch`, `@earendil-works/pi-durable`, `@hudson/store/submission-projection`, `@hudson/agent/registry/documents`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [subscriptions-view.ts](../../../packages/runner/src/subscriptions-view.ts)

- **Exports** [`conversationWindow`](../../../packages/runner/src/subscriptions-view.ts#L9), [`shareConversationWatch`](../../../packages/runner/src/subscriptions-view.ts#L39), [`shareWatch`](../../../packages/runner/src/subscriptions-view.ts#L69).
- **File-level declarations** [`View`](../../../packages/runner/src/subscriptions-view.ts#L5), [`Publish`](../../../packages/runner/src/subscriptions-view.ts#L6), [`Reader`](../../../packages/runner/src/subscriptions-view.ts#L7).
- **Methods and local callables** [`compose`](../../../packages/runner/src/subscriptions-view.ts#L46), [`flush`](../../../packages/runner/src/subscriptions-view.ts#L80), [`value`](../../../packages/runner/src/subscriptions-view.ts#L100), [`attach`](../../../packages/runner/src/subscriptions-view.ts#L101), [`stop`](../../../packages/runner/src/subscriptions-view.ts#L115).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, [`./submission-watch.ts`](../../../packages/runner/src/submission-watch.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [subscriptions.ts](../../../packages/runner/src/subscriptions.ts)

- **Exports** [`subscriptionDocuments`](../../../packages/runner/src/subscriptions.ts#L90), [`deliveryClass`](../../../packages/runner/src/subscriptions.ts#L106), [`viewBody`](../../../packages/runner/src/subscriptions.ts#L113), [`ViewProjectionCache`](../../../packages/runner/src/subscriptions.ts#L142), [`viewProjection`](../../../packages/runner/src/subscriptions.ts#L199),
  [`createRunnerSubscriptions`](../../../packages/runner/src/subscriptions.ts#L341).
- **File-level declarations** [`settings`](../../../packages/runner/src/subscriptions.ts#L51), [`utf8`](../../../packages/runner/src/subscriptions.ts#L52), [`ROOT`](../../../packages/runner/src/subscriptions.ts#L53), [`Reader`](../../../packages/runner/src/subscriptions.ts#L54), [`Options`](../../../packages/runner/src/subscriptions.ts#L55), [`Stream`](../../../packages/runner/src/subscriptions.ts#L66),
  [`Subscribe`](../../../packages/runner/src/subscriptions.ts#L67), [`Watch`](../../../packages/runner/src/subscriptions.ts#L68), [`SharedDocument`](../../../packages/runner/src/subscriptions.ts#L71), [`document`](../../../packages/runner/src/subscriptions.ts#L76), [`sessionDocument`](../../../packages/runner/src/subscriptions.ts#L83), [`head`](../../../packages/runner/src/subscriptions.ts#L110),
  [`jsonBody`](../../../packages/runner/src/subscriptions.ts#L116), [`tail`](../../../packages/runner/src/subscriptions.ts#L119), [`toolSlots`](../../../packages/runner/src/subscriptions.ts#L130), [`hasUnavailableMedia`](../../../packages/runner/src/subscriptions.ts#L150), [`projectLiveDoc`](../../../packages/runner/src/subscriptions.ts#L189), [`sameEntries`](../../../packages/runner/src/subscriptions.ts#L255),
  [`onlyLiveDocChanged`](../../../packages/runner/src/subscriptions.ts#L263), [`normalizeLiveOps`](../../../packages/runner/src/subscriptions.ts#L278), [`projectedOps`](../../../packages/runner/src/subscriptions.ts#L305), [`liveOnlyOps`](../../../packages/runner/src/subscriptions.ts#L312).
- **Methods and local callables** [`open`](../../../packages/runner/src/subscriptions.ts#L79), [`open`](../../../packages/runner/src/subscriptions.ts#L86), [`nextLive`](../../../packages/runner/src/subscriptions.ts#L353), [`keyFor`](../../../packages/runner/src/subscriptions.ts#L358), [`ordered`](../../../packages/runner/src/subscriptions.ts#L362), [`stop`](../../../packages/runner/src/subscriptions.ts#L370),
  [`subscribe`](../../../packages/runner/src/subscriptions.ts#L376), [`track`](../../../packages/runner/src/subscriptions.ts#L396), [`stop`](../../../packages/runner/src/subscriptions.ts#L404), [`stop`](../../../packages/runner/src/subscriptions.ts#L446), [`frame`](../../../packages/runner/src/subscriptions.ts#L466), [`wait`](../../../packages/runner/src/subscriptions.ts#L487), [`stop`](../../../packages/runner/src/subscriptions.ts#L530),
  [`afterReply`](../../../packages/runner/src/subscriptions.ts#L567), [`handle`](../../../packages/runner/src/subscriptions.ts#L632), [`attach`](../../../packages/runner/src/subscriptions.ts#L646), [`[Symbol.asyncDispose]`](../../../packages/runner/src/subscriptions.ts#L654).
- **Persisted names, identifiers and wire literals** [`pi.live`](../../../packages/runner/src/subscriptions.ts#L208), [`runner.update`](../../../packages/runner/src/subscriptions.ts#L481), [`pi.reset`](../../../packages/runner/src/subscriptions.ts#L608), [`thread.subscribe`](../../../packages/runner/src/subscriptions.ts#L637), [`thread.unsubscribe`](../../../packages/runner/src/subscriptions.ts#L639).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/delta`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/agent/registry/documents`, `@hudson/protocol/rp1`, `@hudson/protocol/ssp`, `@hudson/shared/clock`, `@hudson/store/closed-thread`, [`./submission-watch.ts`](../../../packages/runner/src/submission-watch.ts), [`./light-entry.ts`](../../../packages/runner/src/light-entry.ts),
  [`./provides.ts`](../../../packages/runner/src/provides.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./subscriptions-view.ts`](../../../packages/runner/src/subscriptions-view.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [switch-branch.ts](../../../packages/runner/src/switch-branch.ts)

- **Exports** [`switchThreadBranch`](../../../packages/runner/src/switch-branch.ts#L7).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).

#### [thaw-placement.ts](../../../packages/runner/src/thaw-placement.ts)

- **Exports** [`thawPlacement`](../../../packages/runner/src/thaw-placement.ts#L7).
- **Methods and local callables** [`verify`](../../../packages/runner/src/thaw-placement.ts#L17), [`check`](../../../packages/runner/src/thaw-placement.ts#L50).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [thread-configure.ts](../../../packages/runner/src/thread-configure.ts)

- **Exports** [`configureThread`](../../../packages/runner/src/thread-configure.ts#L45).
- **File-level declarations** [`pinDoc`](../../../packages/runner/src/thread-configure.ts#L31), [`includeExisting`](../../../packages/runner/src/thread-configure.ts#L33), [`invalid`](../../../packages/runner/src/thread-configure.ts#L41).
- **Methods and local callables** [`changeSettings`](../../../packages/runner/src/thread-configure.ts#L143).
- **Hudson, Pi and local dependencies** `@hudson/agent/registry/documents`, [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/inference/pin-change`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./external/handoff.ts`](../../../packages/runner/src/external/handoff.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/thread-configure.ts#L31).

#### [thread-documents.ts](../../../packages/runner/src/thread-documents.ts)

- **Exports** [`Branch`](../../../packages/runner/src/thread-documents.ts#L18), [`threadDocument`](../../../packages/runner/src/thread-documents.ts#L53), [`forwardedCallReceipt`](../../../packages/runner/src/thread-documents.ts#L63), [`scheduledWakeReceipt`](../../../packages/runner/src/thread-documents.ts#L72), [`manualCompactionOrigin`](../../../packages/runner/src/thread-documents.ts#L78),
  [`pinWriteReceipt`](../../../packages/runner/src/thread-documents.ts#L84), [`reasoningBoundary`](../../../packages/runner/src/thread-documents.ts#L90), [`branchSelectionReceipt`](../../../packages/runner/src/thread-documents.ts#L99), [`controlDocument`](../../../packages/runner/src/thread-documents.ts#L105), [`pathsDocument`](../../../packages/runner/src/thread-documents.ts#L114),
  [`ThreadOutboxItem`](../../../packages/runner/src/thread-documents.ts#L121), [`outboxDocument`](../../../packages/runner/src/thread-documents.ts#L143), [`submissionsDocument`](../../../packages/runner/src/thread-documents.ts#L148), [`timersDocument`](../../../packages/runner/src/thread-documents.ts#L161), [`workspaceDocument`](../../../packages/runner/src/thread-documents.ts#L189),
  [`writesDocument`](../../../packages/runner/src/thread-documents.ts#L204), [`interruptDocument`](../../../packages/runner/src/thread-documents.ts#L211), [`checkpointAttemptCostsDocument`](../../../packages/runner/src/thread-documents.ts#L221), [`runAuditDocument`](../../../packages/runner/src/thread-documents.ts#L231), [`runnerDocuments`](../../../packages/runner/src/thread-documents.ts#L253),
  [`recordThreadConversation`](../../../packages/runner/src/thread-documents.ts#L283), [`selectThreadBranch`](../../../packages/runner/src/thread-documents.ts#L292), [`listThreadBranches`](../../../packages/runner/src/thread-documents.ts#L303), [`rebuildThreadDoc`](../../../packages/runner/src/thread-documents.ts#L319).
- **File-level declarations** [`ThreadDoc`](../../../packages/runner/src/thread-documents.ts#L38), [`history`](../../../packages/runner/src/thread-documents.ts#L44), [`latest`](../../../packages/runner/src/thread-documents.ts#L52), [`Creation`](../../../packages/runner/src/thread-documents.ts#L272), [`describe`](../../../packages/runner/src/thread-documents.ts#L273).
- **Methods and local callables** [`checkpointWhen`](../../../packages/runner/src/thread-documents.ts#L49), [`checkpointWhen`](../../../packages/runner/src/thread-documents.ts#L52), [`initial`](../../../packages/runner/src/thread-documents.ts#L56), [`initial`](../../../packages/runner/src/thread-documents.ts#L70), [`initial`](../../../packages/runner/src/thread-documents.ts#L76),
  [`initial`](../../../packages/runner/src/thread-documents.ts#L82), [`initial`](../../../packages/runner/src/thread-documents.ts#L88), [`checkpointWhen`](../../../packages/runner/src/thread-documents.ts#L96), [`initial`](../../../packages/runner/src/thread-documents.ts#L97), [`initial`](../../../packages/runner/src/thread-documents.ts#L103), [`initial`](../../../packages/runner/src/thread-documents.ts#L112),
  [`initial`](../../../packages/runner/src/thread-documents.ts#L119), [`initial`](../../../packages/runner/src/thread-documents.ts#L146), [`initial`](../../../packages/runner/src/thread-documents.ts#L159), [`initial`](../../../packages/runner/src/thread-documents.ts#L187), [`initial`](../../../packages/runner/src/thread-documents.ts#L202), [`initial`](../../../packages/runner/src/thread-documents.ts#L209),
  [`initial`](../../../packages/runner/src/thread-documents.ts#L218), [`checkpointWhen`](../../../packages/runner/src/thread-documents.ts#L227), [`initial`](../../../packages/runner/src/thread-documents.ts#L228), [`checkpointWhen`](../../../packages/runner/src/thread-documents.ts#L249), [`initial`](../../../packages/runner/src/thread-documents.ts#L250), [`now`](../../../packages/runner/src/thread-documents.ts#L351).
- **Persisted names, identifiers and wire literals** [`hudson.thread`](../../../packages/runner/src/thread-documents.ts#L55), [`hudson.forwarded-call`](../../../packages/runner/src/thread-documents.ts#L68), [`hudson.scheduled-wake`](../../../packages/runner/src/thread-documents.ts#L74), [`hudson.manual-compaction-origin`](../../../packages/runner/src/thread-documents.ts#L80),
  [`hudson.pin-write`](../../../packages/runner/src/thread-documents.ts#L86), [`hudson.reasoning-boundary`](../../../packages/runner/src/thread-documents.ts#L95), [`hudson.branch-selection`](../../../packages/runner/src/thread-documents.ts#L101), [`hudson.control`](../../../packages/runner/src/thread-documents.ts#L111), [`hudson.paths`](../../../packages/runner/src/thread-documents.ts#L118),
  [`hudson.outbox`](../../../packages/runner/src/thread-documents.ts#L145), [`hudson.submissions`](../../../packages/runner/src/thread-documents.ts#L158), [`hudson.timers`](../../../packages/runner/src/thread-documents.ts#L186), [`hudson.workspace`](../../../packages/runner/src/thread-documents.ts#L201), [`hudson.writes`](../../../packages/runner/src/thread-documents.ts#L208),
  [`hudson.interrupts`](../../../packages/runner/src/thread-documents.ts#L216), [`hudson.checkpoint-cost`](../../../packages/runner/src/thread-documents.ts#L224), [`hudson.run-audit`](../../../packages/runner/src/thread-documents.ts#L248).
- **Hudson, Pi and local dependencies** `@hudson/protocol/project`, `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/events/schedule`, `@hudson/store/thread-storage`.
- **Schema and registration sites**
  [`defineDoc hudson.thread`](../../../packages/runner/src/thread-documents.ts#L53), [`defineDoc hudson.reasoning-boundary`](../../../packages/runner/src/thread-documents.ts#L90), [`defineDoc hudson.control`](../../../packages/runner/src/thread-documents.ts#L105), [`defineDoc hudson.paths`](../../../packages/runner/src/thread-documents.ts#L114), [`defineDoc hudson.outbox`](../../../packages/runner/src/thread-documents.ts#L143),
  [`defineDoc hudson.submissions`](../../../packages/runner/src/thread-documents.ts#L148), [`defineDoc hudson.timers`](../../../packages/runner/src/thread-documents.ts#L161), [`defineDoc hudson.workspace`](../../../packages/runner/src/thread-documents.ts#L189), [`defineDoc hudson.writes`](../../../packages/runner/src/thread-documents.ts#L204), [`defineDoc hudson.interrupts`](../../../packages/runner/src/thread-documents.ts#L211),
  [`defineDoc hudson.checkpoint-cost`](../../../packages/runner/src/thread-documents.ts#L221), [`defineDoc hudson.run-audit`](../../../packages/runner/src/thread-documents.ts#L231).

#### [thread-maintenance-sources.ts](../../../packages/runner/src/thread-maintenance-sources.ts)

- **Exports** [`readMaintenanceSources`](../../../packages/runner/src/thread-maintenance-sources.ts#L20).
- **File-level declarations** [`Selection`](../../../packages/runner/src/thread-maintenance-sources.ts#L9), [`Source`](../../../packages/runner/src/thread-maintenance-sources.ts#L10), [`answer`](../../../packages/runner/src/thread-maintenance-sources.ts#L11), [`end`](../../../packages/runner/src/thread-maintenance-sources.ts#L15), [`natural`](../../../packages/runner/src/thread-maintenance-sources.ts#L16).
- **Methods and local callables** [`Item`](../../../packages/runner/src/thread-maintenance-sources.ts#L36), [`collect`](../../../packages/runner/src/thread-maintenance-sources.ts#L38).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/thread-maintenance-sources.ts#L40), [`hudson.input`](../../../packages/runner/src/thread-maintenance-sources.ts#L57), [`hudson.run_end`](../../../packages/runner/src/thread-maintenance-sources.ts#L100).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/memory`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`.
- **Schema and registration sites**
  [`answer schema`](../../../packages/runner/src/thread-maintenance-sources.ts#L11), [`end schema`](../../../packages/runner/src/thread-maintenance-sources.ts#L15).

#### [thread-maintenance.ts](../../../packages/runner/src/thread-maintenance.ts)

- **Exports** [`memoryMaintenanceExtensionName`](../../../packages/runner/src/thread-maintenance.ts#L30), [`ThreadMaintenancePorts`](../../../packages/runner/src/thread-maintenance.ts#L44), [`maintenancePurpose`](../../../packages/runner/src/thread-maintenance.ts#L93), [`createThreadMaintenanceChild`](../../../packages/runner/src/thread-maintenance.ts#L205),
  [`createThreadMaintenance`](../../../packages/runner/src/thread-maintenance.ts#L396).
- **File-level declarations** [`kind`](../../../packages/runner/src/thread-maintenance.ts#L29), [`group`](../../../packages/runner/src/thread-maintenance.ts#L31), [`Group`](../../../packages/runner/src/thread-maintenance.ts#L39), [`parked`](../../../packages/runner/src/thread-maintenance.ts#L40), [`State`](../../../packages/runner/src/thread-maintenance.ts#L41), [`Review`](../../../packages/runner/src/thread-maintenance.ts#L42),
  [`SelectedModel`](../../../packages/runner/src/thread-maintenance.ts#L43), [`task`](../../../packages/runner/src/thread-maintenance.ts#L54), [`owner`](../../../packages/runner/src/thread-maintenance.ts#L87), [`submitMemory`](../../../packages/runner/src/thread-maintenance.ts#L103), [`findChild`](../../../packages/runner/src/thread-maintenance.ts#L124), [`modelCall`](../../../packages/runner/src/thread-maintenance.ts#L153),
  [`toolReceipt`](../../../packages/runner/src/thread-maintenance.ts#L158), [`Call`](../../../packages/runner/src/thread-maintenance.ts#L159), [`confirmedCalls`](../../../packages/runner/src/thread-maintenance.ts#L160).
- **Methods and local callables** [`initial`](../../../packages/runner/src/thread-maintenance.ts#L57), [`migrate`](../../../packages/runner/src/thread-maintenance.ts#L58), [`park`](../../../packages/runner/src/thread-maintenance.ts#L63), [`abort`](../../../packages/runner/src/thread-maintenance.ts#L83), [`execute`](../../../packages/runner/src/thread-maintenance.ts#L111), [`bind`](../../../packages/runner/src/thread-maintenance.ts#L213),
  [`checkHome`](../../../packages/runner/src/thread-maintenance.ts#L214), [`start`](../../../packages/runner/src/thread-maintenance.ts#L218), [`verify`](../../../packages/runner/src/thread-maintenance.ts#L223), [`turn`](../../../packages/runner/src/thread-maintenance.ts#L267), [`finish`](../../../packages/runner/src/thread-maintenance.ts#L370), [`bind`](../../../packages/runner/src/thread-maintenance.ts#L398),
  [`recoverOrRun`](../../../packages/runner/src/thread-maintenance.ts#L400), [`availability`](../../../packages/runner/src/thread-maintenance.ts#L414).
- **Registry keys and phases** [`park`](../../../packages/runner/src/thread-maintenance.ts#L63).
- **Persisted names, identifiers and wire literals** [`hudson.maintenance`](../../../packages/runner/src/thread-maintenance.ts#L29), [`hudson-memory-maintenance`](../../../packages/runner/src/thread-maintenance.ts#L30), [`hudson-core`](../../../packages/runner/src/thread-maintenance.ts#L258), [`hudson.input`](../../../packages/runner/src/thread-maintenance.ts#L309).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/project/memory`, `@hudson/project/memory/child-requests`, `@hudson/protocol/project`, [`./signals.ts`](../../../packages/runner/src/signals.ts).
- **Schema and registration sites**
  [`defineTask kind`](../../../packages/runner/src/thread-maintenance.ts#L54), [`defineTool memory_apply`](../../../packages/runner/src/thread-maintenance.ts#L104), [`modelCall schema`](../../../packages/runner/src/thread-maintenance.ts#L153), [`toolReceipt schema`](../../../packages/runner/src/thread-maintenance.ts#L158), [`defineExtension memoryMaintenanceExtensionName`](../../../packages/runner/src/thread-maintenance.ts#L208),
  [`defineDoc`](../../../packages/runner/src/thread-maintenance.ts#L251).

#### [thread-notify.ts](../../../packages/runner/src/thread-notify.ts)

- **Exports** [`requestThreadNotification`](../../../packages/runner/src/thread-notify.ts#L5).
- **Persisted names, identifiers and wire literals** [`thread.notify`](../../../packages/runner/src/thread-notify.ts#L11).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [thread-outbox-tool.ts](../../../packages/runner/src/thread-outbox-tool.ts)

- **Exports** [`stageToolSend`](../../../packages/runner/src/thread-outbox-tool.ts#L35), [`completeToolSends`](../../../packages/runner/src/thread-outbox-tool.ts#L46).
- **File-level declarations** [`memoName`](../../../packages/runner/src/thread-outbox-tool.ts#L16), [`intent`](../../../packages/runner/src/thread-outbox-tool.ts#L17), [`intents`](../../../packages/runner/src/thread-outbox-tool.ts#L28), [`Enqueue`](../../../packages/runner/src/thread-outbox-tool.ts#L29), [`Runtime`](../../../packages/runner/src/thread-outbox-tool.ts#L30).
- **Persisted names, identifiers and wire literals** [`hudson.outbox.result`](../../../packages/runner/src/thread-outbox-tool.ts#L16).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/json`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/canonical`, [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts).

#### [thread-outbox.ts](../../../packages/runner/src/thread-outbox.ts)

- **Exports** [`stageToolSend`](../../../packages/runner/src/thread-outbox.ts#L28) → [`./thread-outbox-tool.ts`](../../../packages/runner/src/thread-outbox-tool.ts), [`ChannelMessage`](../../../packages/runner/src/thread-outbox.ts#L31), [`ThreadOutboxChannel`](../../../packages/runner/src/thread-outbox.ts#L32), [`ThreadOutboxPorts`](../../../packages/runner/src/thread-outbox.ts#L39),
  [`outboxLeaseMs`](../../../packages/runner/src/thread-outbox.ts#L52), [`outboxRetry`](../../../packages/runner/src/thread-outbox.ts#L53), [`createThreadOutbox`](../../../packages/runner/src/thread-outbox.ts#L224), [`listThreadOutbox`](../../../packages/runner/src/thread-outbox.ts#L421).
- **File-level declarations** [`Message`](../../../packages/runner/src/thread-outbox.ts#L30), [`Input`](../../../packages/runner/src/thread-outbox.ts#L47), [`Checkpoint`](../../../packages/runner/src/thread-outbox.ts#L48), [`Runtime`](../../../packages/runner/src/thread-outbox.ts#L49), [`complete`](../../../packages/runner/src/thread-outbox.ts#L50), [`checkpoint`](../../../packages/runner/src/thread-outbox.ts#L51),
  [`inputSchema`](../../../packages/runner/src/thread-outbox.ts#L60), [`checkpointSchema`](../../../packages/runner/src/thread-outbox.ts#L61), [`created`](../../../packages/runner/src/thread-outbox.ts#L62), [`nestedInput`](../../../packages/runner/src/thread-outbox.ts#L63), [`receipt`](../../../packages/runner/src/thread-outbox.ts#L68), [`Doc`](../../../packages/runner/src/thread-outbox.ts#L69),
  [`find`](../../../packages/runner/src/thread-outbox.ts#L70), [`payload`](../../../packages/runner/src/thread-outbox.ts#L73), [`txStore`](../../../packages/runner/src/thread-outbox.ts#L84), [`ready`](../../../packages/runner/src/thread-outbox.ts#L180).
- **Methods and local callables** [`change`](../../../packages/runner/src/thread-outbox.ts#L93), [`due`](../../../packages/runner/src/thread-outbox.ts#L104), [`claim`](../../../packages/runner/src/thread-outbox.ts#L129), [`beginSend`](../../../packages/runner/src/thread-outbox.ts#L145), [`finish`](../../../packages/runner/src/thread-outbox.ts#L155), [`initial`](../../../packages/runner/src/thread-outbox.ts#L228),
  [`migrate`](../../../packages/runner/src/thread-outbox.ts#L229), [`dispatch`](../../../packages/runner/src/thread-outbox.ts#L234), [`send`](../../../packages/runner/src/thread-outbox.ts#L280), [`reconcile`](../../../packages/runner/src/thread-outbox.ts#L281), [`abort`](../../../packages/runner/src/thread-outbox.ts#L312), [`enqueue`](../../../packages/runner/src/thread-outbox.ts#L325),
  [`repair`](../../../packages/runner/src/thread-outbox.ts#L385).
- **Registry keys and phases** [`dispatch`](../../../packages/runner/src/thread-outbox.ts#L234).
- **Persisted names, identifiers and wire literals** [`pi.tool`](../../../packages/runner/src/thread-outbox.ts#L194), [`hudson.outbox-delivery`](../../../packages/runner/src/thread-outbox.ts#L226).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/protocol/canonical`, `@hudson/shared/clock`, `@hudson/shared/outbox`, `@hudson/shared/retry`, [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts).
- **Schema and registration sites**
  [`created schema`](../../../packages/runner/src/thread-outbox.ts#L62), [`nestedInput schema`](../../../packages/runner/src/thread-outbox.ts#L63), [`receipt schema`](../../../packages/runner/src/thread-outbox.ts#L68), [`defineTask hudson.outbox-delivery`](../../../packages/runner/src/thread-outbox.ts#L225).

#### [thread-receipts.ts](../../../packages/runner/src/thread-receipts.ts)

- **Exports** [`ReceiptToolCall`](../../../packages/runner/src/thread-receipts.ts#L40), [`ReceiptPorts`](../../../packages/runner/src/thread-receipts.ts#L41), [`findThreadSubmission`](../../../packages/runner/src/thread-receipts.ts#L72), [`isIdleReceiptWatcher`](../../../packages/runner/src/thread-receipts.ts#L187), [`createThreadReceipts`](../../../packages/runner/src/thread-receipts.ts#L199).
- **File-level declarations** [`batchSize`](../../../packages/runner/src/thread-receipts.ts#L21), [`slots`](../../../packages/runner/src/thread-receipts.ts#L22), [`terminal`](../../../packages/runner/src/thread-receipts.ts#L23), [`reportSchema`](../../../packages/runner/src/thread-receipts.ts#L24), [`Report`](../../../packages/runner/src/thread-receipts.ts#L27), [`Results`](../../../packages/runner/src/thread-receipts.ts#L28),
  [`saved`](../../../packages/runner/src/thread-receipts.ts#L29), [`emitting`](../../../packages/runner/src/thread-receipts.ts#L32), [`Checkpoint`](../../../packages/runner/src/thread-receipts.ts#L39), [`toolCall`](../../../packages/runner/src/thread-receipts.ts#L46), [`toolRead`](../../../packages/runner/src/thread-receipts.ts#L51), [`notice`](../../../packages/runner/src/thread-receipts.ts#L62),
  [`intent`](../../../packages/runner/src/thread-receipts.ts#L69), [`closeRun`](../../../packages/runner/src/thread-receipts.ts#L70), [`isAction`](../../../packages/runner/src/thread-receipts.ts#L84), [`firstEntry`](../../../packages/runner/src/thread-receipts.ts#L90), [`acted`](../../../packages/runner/src/thread-receipts.ts#L121), [`statusOf`](../../../packages/runner/src/thread-receipts.ts#L157),
  [`watch`](../../../packages/runner/src/thread-receipts.ts#L175), [`receiptTaskName`](../../../packages/runner/src/thread-receipts.ts#L185).
- **Methods and local callables** [`initial`](../../../packages/runner/src/thread-receipts.ts#L203), [`migrate`](../../../packages/runner/src/thread-receipts.ts#L204), [`watch`](../../../packages/runner/src/thread-receipts.ts#L209), [`report`](../../../packages/runner/src/thread-receipts.ts#L244), [`abort`](../../../packages/runner/src/thread-receipts.ts#L256), [`nextPage`](../../../packages/runner/src/thread-receipts.ts#L260),
  [`prepare`](../../../packages/runner/src/thread-receipts.ts#L276), [`allocateNotify`](../../../packages/runner/src/thread-receipts.ts#L291), [`submit`](../../../packages/runner/src/thread-receipts.ts#L300), [`status`](../../../packages/runner/src/thread-receipts.ts#L315).
- **Registry keys and phases** [`watch`](../../../packages/runner/src/thread-receipts.ts#L209), [`report`](../../../packages/runner/src/thread-receipts.ts#L244).
- **Persisted names, identifiers and wire literals** [`hudson.input`](../../../packages/runner/src/thread-receipts.ts#L63), [`hudson.message`](../../../packages/runner/src/thread-receipts.ts#L64), [`hudson.wake`](../../../packages/runner/src/thread-receipts.ts#L65), [`hudson.timer`](../../../packages/runner/src/thread-receipts.ts#L66), [`pi.user`](../../../packages/runner/src/thread-receipts.ts#L67),
  [`hudson.run_end`](../../../packages/runner/src/thread-receipts.ts#L70), [`hudson.abort`](../../../packages/runner/src/thread-receipts.ts#L70), [`hudson.turnover`](../../../packages/runner/src/thread-receipts.ts#L70), [`hudson.receipts`](../../../packages/runner/src/thread-receipts.ts#L185).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), `@hudson/store/submission-projection`.
- **Schema and registration sites**
  [`toolCall schema`](../../../packages/runner/src/thread-receipts.ts#L46), [`intent schema`](../../../packages/runner/src/thread-receipts.ts#L69), [`defineTask receiptTaskName`](../../../packages/runner/src/thread-receipts.ts#L200).

#### [thread-settings-authority.ts](../../../packages/runner/src/thread-settings-authority.ts)

- **Exports** [`ThreadSettingsAuthority`](../../../packages/runner/src/thread-settings-authority.ts#L4), [`threadSettingsAuthority`](../../../packages/runner/src/thread-settings-authority.ts#L10).
- **Methods and local callables** [`changeAccess`](../../../packages/runner/src/thread-settings-authority.ts#L14), [`editRule`](../../../packages/runner/src/thread-settings-authority.ts#L24), [`recordPreauthorisation`](../../../packages/runner/src/thread-settings-authority.ts#L29).
- **Hudson, Pi and local dependencies** `@hudson/agent/workspace`, `@hudson/policy/types`.

#### [thread-timers.ts](../../../packages/runner/src/thread-timers.ts)

- **Exports** [`ThreadTimerDefinition`](../../../packages/runner/src/thread-timers.ts#L54), [`threadTimerTask`](../../../packages/runner/src/thread-timers.ts#L163), [`createThreadTimer`](../../../packages/runner/src/thread-timers.ts#L380), [`prepareRewindThreadTimers`](../../../packages/runner/src/thread-timers.ts#L422), [`listThreadTimers`](../../../packages/runner/src/thread-timers.ts#L531),
  [`cancelThreadTimer`](../../../packages/runner/src/thread-timers.ts#L551), [`controlPlacedThreadTimer`](../../../packages/runner/src/thread-timers.ts#L562), [`placedTimerPage`](../../../packages/runner/src/thread-timers.ts#L648), [`stockThreadTimerNamespace`](../../../packages/runner/src/thread-timers.ts#L684).
- **File-level declarations** [`millis`](../../../packages/runner/src/thread-timers.ts#L31), [`queuedLimitMs`](../../../packages/runner/src/thread-timers.ts#L32), [`definition`](../../../packages/runner/src/thread-timers.ts#L33), [`Input`](../../../packages/runner/src/thread-timers.ts#L55), [`checkpoint`](../../../packages/runner/src/thread-timers.ts#L62), [`State`](../../../packages/runner/src/thread-timers.ts#L72),
  [`schedule`](../../../packages/runner/src/thread-timers.ts#L80), [`oneShot`](../../../packages/runner/src/thread-timers.ts#L84), [`settlementKey`](../../../packages/runner/src/thread-timers.ts#L88), [`removeQueuedTimerSubmission`](../../../packages/runner/src/thread-timers.ts#L89), [`appendTimerExpiry`](../../../packages/runner/src/thread-timers.ts#L114), [`options`](../../../packages/runner/src/thread-timers.ts#L130),
  [`following`](../../../packages/runner/src/thread-timers.ts#L138), [`first`](../../../packages/runner/src/thread-timers.ts#L148), [`wakeText`](../../../packages/runner/src/thread-timers.ts#L154), [`scheduleKey`](../../../packages/runner/src/thread-timers.ts#L372).
- **Methods and local callables** [`initial`](../../../packages/runner/src/thread-timers.ts#L166), [`migrate`](../../../packages/runner/src/thread-timers.ts#L171), [`fire`](../../../packages/runner/src/thread-timers.ts#L181), [`now`](../../../packages/runner/src/thread-timers.ts#L263), [`now`](../../../packages/runner/src/thread-timers.ts#L296), [`abort`](../../../packages/runner/src/thread-timers.ts#L361),
  [`ListedTimer`](../../../packages/runner/src/thread-timers.ts#L537), [`get timezone`](../../../packages/runner/src/thread-timers.ts#L691), [`createScheduled`](../../../packages/runner/src/thread-timers.ts#L696), [`list`](../../../packages/runner/src/thread-timers.ts#L699), [`cancel`](../../../packages/runner/src/thread-timers.ts#L700).
- **Registry keys and phases** [`fire`](../../../packages/runner/src/thread-timers.ts#L181).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/thread-timers.ts#L125), [`hudson.timer`](../../../packages/runner/src/thread-timers.ts#L164).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/policy/ingress`, `@hudson/events/time-tools`, `@hudson/events/schedule`, `@hudson/protocol/ssp`, `@hudson/protocol/events`, `@hudson/protocol/canonical`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).
- **Schema and registration sites**
  [`definition schema`](../../../packages/runner/src/thread-timers.ts#L33), [`defineTask hudson.timer`](../../../packages/runner/src/thread-timers.ts#L163).

#### [tool-effects.ts](../../../packages/runner/src/tool-effects.ts)

- **Exports** [`compileReplayClass`](../../../packages/runner/src/tool-effects.ts#L9), [`idempotencyKey`](../../../packages/runner/src/tool-effects.ts#L29), [`runnerToolEffects`](../../../packages/runner/src/tool-effects.ts#L50).
- **File-level declarations** [`Invocation`](../../../packages/runner/src/tool-effects.ts#L23), [`memoName`](../../../packages/runner/src/tool-effects.ts#L25), [`Effect`](../../../packages/runner/src/tool-effects.ts#L44).
- **Methods and local callables** [`effectOnce`](../../../packages/runner/src/tool-effects.ts#L56), [`reconcile`](../../../packages/runner/src/tool-effects.ts#L66).
- **Persisted names, identifiers and wire literals** [`hudson.effect-key`](../../../packages/runner/src/tool-effects.ts#L26).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/chord/json`, `@earendil-works/pi-durable`, `@hudson/agent/tools`, `@hudson/policy/effect`, `@hudson/protocol/crypto`, `@hudson/protocol/ids`.

#### [tool-origins.ts](../../../packages/runner/src/tool-origins.ts)

- **Exports** [`readToolOrigins`](../../../packages/runner/src/tool-origins.ts#L53).
- **File-level declarations** [`stampedOrigin`](../../../packages/runner/src/tool-origins.ts#L13), [`storedOrigin`](../../../packages/runner/src/tool-origins.ts#L25).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@hudson/agent/registry/documents`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/policy/origins`.
- **Schema and registration sites**
  [`stampedOrigin schema`](../../../packages/runner/src/tool-origins.ts#L13).

#### [tool-replay-intent.ts](../../../packages/runner/src/tool-replay-intent.ts)

- **Exports** [`toolReplayPhase`](../../../packages/runner/src/tool-replay-intent.ts#L32).
- **File-level declarations** [`Intent`](../../../packages/runner/src/tool-replay-intent.ts#L14), [`Runtime`](../../../packages/runner/src/tool-replay-intent.ts#L15), [`Record`](../../../packages/runner/src/tool-replay-intent.ts#L16), [`Classify`](../../../packages/runner/src/tool-replay-intent.ts#L17), [`recordedClass`](../../../packages/runner/src/tool-replay-intent.ts#L18),
  [`classifier`](../../../packages/runner/src/tool-replay-intent.ts#L20), [`Phase`](../../../packages/runner/src/tool-replay-intent.ts#L26).
- **Methods and local callables** [`agent`](../../../packages/runner/src/tool-replay-intent.ts#L48), [`get replay`](../../../packages/runner/src/tool-replay-intent.ts#L73), [`replace`](../../../packages/runner/src/tool-replay-intent.ts#L79), [`commit`](../../../packages/runner/src/tool-replay-intent.ts#L85).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/agent/tools`, [`./tool-effects.ts`](../../../packages/runner/src/tool-effects.ts).

#### [tool-result-recovery.ts](../../../packages/runner/src/tool-result-recovery.ts)

- **Exports** [`toolResultRecovery`](../../../packages/runner/src/tool-result-recovery.ts#L11).
- **File-level declarations** [`Recovery`](../../../packages/runner/src/tool-result-recovery.ts#L8), [`Scope`](../../../packages/runner/src/tool-result-recovery.ts#L9).
- **Methods and local callables** [`forCall`](../../../packages/runner/src/tool-result-recovery.ts#L17), [`abort`](../../../packages/runner/src/tool-result-recovery.ts#L19), [`evidence`](../../../packages/runner/src/tool-result-recovery.ts#L39).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@hudson/agent/workspace`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`./commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [tools-workspace.ts](../../../packages/runner/src/tools-workspace.ts)

- **Exports** [`toolsWorkspaceDirectory`](../../../packages/runner/src/tools-workspace.ts#L4), [`toolsProxyLayout`](../../../packages/runner/src/tools-workspace.ts#L26).
- **Persisted names, identifiers and wire literals** [`tools.sock`](../../../packages/runner/src/tools-workspace.ts#L27).
- **Hudson, Pi and local dependencies** `@hudson/store/thread-storage`.

#### [transcript-rpc.ts](../../../packages/runner/src/transcript-rpc.ts)

- **Exports** [`readTranscriptRpc`](../../../packages/runner/src/transcript-rpc.ts#L10).
- **File-level declarations** [`Reader`](../../../packages/runner/src/transcript-rpc.ts#L6).
- **Persisted names, identifiers and wire literals** [`thread.entry`](../../../packages/runner/src/transcript-rpc.ts#L12), [`thread.entries`](../../../packages/runner/src/transcript-rpc.ts#L12).
- **Hudson, Pi and local dependencies** [`./settings.ts`](../../../packages/runner/src/settings.ts), `@hudson/store/closed-thread`, `@hudson/protocol/rp1`, [`./light-entry.ts`](../../../packages/runner/src/light-entry.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [unload.ts](../../../packages/runner/src/unload.ts)

- **Exports** [`reportUnload`](../../../packages/runner/src/unload.ts#L6).
- **Persisted names, identifiers and wire literals** [`runner.unloading`](../../../packages/runner/src/unload.ts#L21).
- **Hudson, Pi and local dependencies** `@hudson/protocol/rp1`, `@hudson/shared/clock`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts).

#### [view-runner.ts](../../../packages/runner/src/view-runner.ts)

- **Exports** [`runView`](../../../packages/runner/src/view-runner.ts#L228).
- **File-level declarations** [`IO`](../../../packages/runner/src/view-runner.ts#L46), [`readView`](../../../packages/runner/src/view-runner.ts#L47).
- **Methods and local callables** [`transaction`](../../../packages/runner/src/view-runner.ts#L79), [`transaction`](../../../packages/runner/src/view-runner.ts#L96), [`stat`](../../../packages/runner/src/view-runner.ts#L210), [`classify`](../../../packages/runner/src/view-runner.ts#L266), [`forward`](../../../packages/runner/src/view-runner.ts#L281), [`afterReply`](../../../packages/runner/src/view-runner.ts#L324),
  [`batch`](../../../packages/runner/src/view-runner.ts#L379), [`now`](../../../packages/runner/src/view-runner.ts#L381), [`run`](../../../packages/runner/src/view-runner.ts#L481), [`stop`](../../../packages/runner/src/view-runner.ts#L505).
- **Persisted names, identifiers and wire literals** [`thread.timers.list`](../../../packages/runner/src/view-runner.ts#L55), [`project.grant.current`](../../../packages/runner/src/view-runner.ts#L106), [`hudson.notes`](../../../packages/runner/src/view-runner.ts#L114), [`hudson.project.binding`](../../../packages/runner/src/view-runner.ts#L118), [`hudson.thread`](../../../packages/runner/src/view-runner.ts#L120),
  [`workspace.mergeStatus`](../../../packages/runner/src/view-runner.ts#L143), [`hudson.change-request-watch`](../../../packages/runner/src/view-runner.ts#L147), [`thread.branches`](../../../packages/runner/src/view-runner.ts#L182), [`thread.entries`](../../../packages/runner/src/view-runner.ts#L186), [`thread.entry`](../../../packages/runner/src/view-runner.ts#L186), [`interaction.get`](../../../packages/runner/src/view-runner.ts#L188),
  [`interaction.list`](../../../packages/runner/src/view-runner.ts#L188), [`thread.search`](../../../packages/runner/src/view-runner.ts#L190), [`thread.toolOutput`](../../../packages/runner/src/view-runner.ts#L204), [`thread.deliver`](../../../packages/runner/src/view-runner.ts#L294), [`thread.resume`](../../../packages/runner/src/view-runner.ts#L299), [`thread.prepare`](../../../packages/runner/src/view-runner.ts#L300),
  [`runner.drain`](../../../packages/runner/src/view-runner.ts#L301), [`thread.configure`](../../../packages/runner/src/view-runner.ts#L304), [`thread.compact`](../../../packages/runner/src/view-runner.ts#L305), [`thread.withdraw`](../../../packages/runner/src/view-runner.ts#L306), [`thread.rewind`](../../../packages/runner/src/view-runner.ts#L307), [`runner.unload`](../../../packages/runner/src/view-runner.ts#L314),
  [`thread.rewind.preview`](../../../packages/runner/src/view-runner.ts#L398), [`runner.hello`](../../../packages/runner/src/view-runner.ts#L434), [`runner.heartbeat`](../../../packages/runner/src/view-runner.ts#L487).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ssp`, [`./thread-timers.ts`](../../../packages/runner/src/thread-timers.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), `@hudson/policy/guard-stats`, `@hudson/protocol/rp1`, `@hudson/protocol/jsonrpc`, [`./forwarded-invocation.ts`](../../../packages/runner/src/forwarded-invocation.ts),
  [`./file-write-proof.ts`](../../../packages/runner/src/file-write-proof.ts), [`./forwarded-reads.ts`](../../../packages/runner/src/forwarded-reads.ts), `@earendil-works/chord/context`, `@hudson/protocol/ids`, `@hudson/store/closed-thread`, `@hudson/store/thread-lock`, [`./release-version.ts`](../../../packages/runner/src/release-version.ts), [`./activity-feed.ts`](../../../packages/runner/src/activity-feed.ts),
  [`./stored-activity-summary.ts`](../../../packages/runner/src/stored-activity-summary.ts), [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts), [`./blob-rpc.ts`](../../../packages/runner/src/blob-rpc.ts), [`./branches.ts`](../../../packages/runner/src/branches.ts), [`./commands/output.ts`](../../../packages/runner/src/commands/output.ts), [`./delivery-codec.ts`](../../../packages/runner/src/delivery-codec.ts),
  [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), [`./forwarded-rewind-view.ts`](../../../packages/runner/src/forwarded-rewind-view.ts), [`./interaction-rpc.ts`](../../../packages/runner/src/interaction-rpc.ts), [`./transcript-rpc.ts`](../../../packages/runner/src/transcript-rpc.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts),
  [`./view-subscriptions.ts`](../../../packages/runner/src/view-subscriptions.ts), [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), [`./unload.ts`](../../../packages/runner/src/unload.ts).

#### [view-subscriptions.ts](../../../packages/runner/src/view-subscriptions.ts)

- **Exports** [`viewSubscriptions`](../../../packages/runner/src/view-subscriptions.ts#L18).
- **File-level declarations** [`Spec`](../../../packages/runner/src/view-subscriptions.ts#L14), [`{ bytes, entries }`](../../../packages/runner/src/view-subscriptions.ts#L15), [`utf8`](../../../packages/runner/src/view-subscriptions.ts#L16).
- **Methods and local callables** [`key`](../../../packages/runner/src/view-subscriptions.ts#L28), [`subscribe`](../../../packages/runner/src/view-subscriptions.ts#L31), [`nextCursor`](../../../packages/runner/src/view-subscriptions.ts#L104), [`afterReply`](../../../packages/runner/src/view-subscriptions.ts#L115), [`send`](../../../packages/runner/src/view-subscriptions.ts#L117),
  [`handle`](../../../packages/runner/src/view-subscriptions.ts#L146), [`attach`](../../../packages/runner/src/view-subscriptions.ts#L154), [`specs`](../../../packages/runner/src/view-subscriptions.ts#L164), [`close`](../../../packages/runner/src/view-subscriptions.ts#L167).
- **Persisted names, identifiers and wire literals** [`runner.update`](../../../packages/runner/src/view-subscriptions.ts#L119), [`thread.subscribe`](../../../packages/runner/src/view-subscriptions.ts#L147), [`thread.unsubscribe`](../../../packages/runner/src/view-subscriptions.ts#L149).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/store/closed-thread`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./submission-watch.ts`](../../../packages/runner/src/submission-watch.ts), [`./subscriptions.ts`](../../../packages/runner/src/subscriptions.ts).

#### [wake-compaction.ts](../../../packages/runner/src/wake-compaction.ts)

- **Exports** [`wakeCompaction`](../../../packages/runner/src/wake-compaction.ts#L29).
- **Methods and local callables** [`beforeRequest`](../../../packages/runner/src/wake-compaction.ts#L49), [`clear`](../../../packages/runner/src/wake-compaction.ts#L55), [`apply`](../../../packages/runner/src/wake-compaction.ts#L64), [`prepareReset`](../../../packages/runner/src/wake-compaction.ts#L140), [`state`](../../../packages/runner/src/wake-compaction.ts#L233), [`decide`](../../../packages/runner/src/wake-compaction.ts#L234),
  [`held`](../../../packages/runner/src/wake-compaction.ts#L235), [`baseline`](../../../packages/runner/src/wake-compaction.ts#L253), [`compact`](../../../packages/runner/src/wake-compaction.ts#L257), [`wait`](../../../packages/runner/src/wake-compaction.ts#L262).
- **Hudson, Pi and local dependencies** `@hudson/inference/models`, `@hudson/events/schedule`, `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/pi-ai/utils/estimate`, `@hudson/agent/context`, `@hudson/agent/hooks`, `@hudson/agent/registry/documents`, `@hudson/agent/settings`, `@hudson/project/client/documents`, `@hudson/store/thread-storage`, [`./work-checkpoint.ts`](../../../packages/runner/src/work-checkpoint.ts),
  [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), [`./request-compaction.ts`](../../../packages/runner/src/request-compaction.ts), [`./discovery-compaction.ts`](../../../packages/runner/src/discovery-compaction.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts).

#### [work-admission.ts](../../../packages/runner/src/work-admission.ts)

- **Exports** [`checkpointRecoveryRegistry`](../../../packages/runner/src/work-admission.ts#L16), [`workAdmission`](../../../packages/runner/src/work-admission.ts#L31).
- **File-level declarations** [`PreparePhase`](../../../packages/runner/src/work-admission.ts#L29).
- **Methods and local callables** [`guardedTask`](../../../packages/runner/src/work-admission.ts#L58), [`invoke`](../../../packages/runner/src/work-admission.ts#L98), [`execute`](../../../packages/runner/src/work-admission.ts#L100), [`check`](../../../packages/runner/src/work-admission.ts#L121), [`extension`](../../../packages/runner/src/work-admission.ts#L142), [`registry`](../../../packages/runner/src/work-admission.ts#L149),
  [`subscribe`](../../../packages/runner/src/work-admission.ts#L152), [`snapshot`](../../../packages/runner/src/work-admission.ts#L153), [`installed`](../../../packages/runner/src/work-admission.ts#L158), [`extension`](../../../packages/runner/src/work-admission.ts#L159), [`tools`](../../../packages/runner/src/work-admission.ts#L163), [`sections`](../../../packages/runner/src/work-admission.ts#L165),
  [`tasks`](../../../packages/runner/src/work-admission.ts#L167), [`task`](../../../packages/runner/src/work-admission.ts#L168), [`hold`](../../../packages/runner/src/work-admission.ts#L180), [`release`](../../../packages/runner/src/work-admission.ts#L183).
- **Hudson, Pi and local dependencies** [`./prompt-pin.ts`](../../../packages/runner/src/prompt-pin.ts), [`./entry-origins.ts`](../../../packages/runner/src/entry-origins.ts), `@earendil-works/pi-durable`, [`./tool-replay-intent.ts`](../../../packages/runner/src/tool-replay-intent.ts), [`./request-compaction.ts`](../../../packages/runner/src/request-compaction.ts).

#### [work-broker.ts](../../../packages/runner/src/work-broker.ts)

- **Exports** [`createWorkBroker`](../../../packages/runner/src/work-broker.ts#L47), [`WorkBroker`](../../../packages/runner/src/work-broker.ts#L159).
- **File-level declarations** [`ClientOptions`](../../../packages/runner/src/work-broker.ts#L12), [`Options`](../../../packages/runner/src/work-broker.ts#L13), [`Method`](../../../packages/runner/src/work-broker.ts#L22), [`CallParams`](../../../packages/runner/src/work-broker.ts#L23), [`connectSocket`](../../../packages/runner/src/work-broker.ts#L25), [`trustedBrokerSocket`](../../../packages/runner/src/work-broker.ts#L37).
- **Methods and local callables** [`connect`](../../../packages/runner/src/work-broker.ts#L64), [`rotate`](../../../packages/runner/src/work-broker.ts#L71), [`available`](../../../packages/runner/src/work-broker.ts#L77), [`ensureAvailable`](../../../packages/runner/src/work-broker.ts#L90), [`call`](../../../packages/runner/src/work-broker.ts#L121), [`call`](../../../packages/runner/src/work-broker.ts#L143),
  [`callForTask`](../../../packages/runner/src/work-broker.ts#L145), [`[Symbol.dispose]`](../../../packages/runner/src/work-broker.ts#L152).
- **Hudson, Pi and local dependencies** `@hudson/agent/broker-client`, `@hudson/protocol/bp1`, `@hudson/protocol/rp1`, `@hudson/store/fs`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [work-checkpoint.ts](../../../packages/runner/src/work-checkpoint.ts)

- **Exports** [`checkpointProfile`](../../../packages/runner/src/work-checkpoint.ts#L42), [`CheckpointServices`](../../../packages/runner/src/work-checkpoint.ts#L55), [`checkpointContextState`](../../../packages/runner/src/work-checkpoint.ts#L59), [`workCheckpoint`](../../../packages/runner/src/work-checkpoint.ts#L149).
- **File-level declarations** [`Scope`](../../../packages/runner/src/work-checkpoint.ts#L40), [`Route`](../../../packages/runner/src/work-checkpoint.ts#L41), [`checkPin`](../../../packages/runner/src/work-checkpoint.ts#L43), [`sessions`](../../../packages/runner/src/work-checkpoint.ts#L52).
- **Methods and local callables** [`state`](../../../packages/runner/src/work-checkpoint.ts#L158), [`liveContext`](../../../packages/runner/src/work-checkpoint.ts#L163), [`complete`](../../../packages/runner/src/work-checkpoint.ts#L168), [`route`](../../../packages/runner/src/work-checkpoint.ts#L177), [`withLeaseOnce`](../../../packages/runner/src/work-checkpoint.ts#L187), [`recompose`](../../../packages/runner/src/work-checkpoint.ts#L223),
  [`estimate`](../../../packages/runner/src/work-checkpoint.ts#L255).
- **Persisted names, identifiers and wire literals** [`hudson.command-sessions`](../../../packages/runner/src/work-checkpoint.ts#L87), [`hudson.checkpoint-send.`](../../../packages/runner/src/work-checkpoint.ts#L188).
- **Hudson, Pi and local dependencies** `@hudson/agent/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/utils/estimate`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/agent/hooks`, `@hudson/agent/registry/documents`, `@hudson/project/client/documents`, `@hudson/inference/routes`, `@hudson/inference/models`, `@hudson/protocol/inference`, `@hudson/store/thread-storage`, [`./activity-summary.ts`](../../../packages/runner/src/activity-summary.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./prompt-pin.ts`](../../../packages/runner/src/prompt-pin.ts).
- **Schema and registration sites**
  [`checkPin schema`](../../../packages/runner/src/work-checkpoint.ts#L43), [`sessions schema`](../../../packages/runner/src/work-checkpoint.ts#L52).

#### [work-command-follow.ts](../../../packages/runner/src/work-command-follow.ts)

- **Exports** [`workCommandFollow`](../../../packages/runner/src/work-command-follow.ts#L29).
- **File-level declarations** [`isConversationId`](../../../packages/runner/src/work-command-follow.ts#L11), [`Delivery`](../../../packages/runner/src/work-command-follow.ts#L15), [`commandWake`](../../../packages/runner/src/work-command-follow.ts#L16), [`Options`](../../../packages/runner/src/work-command-follow.ts#L18).
- **Methods and local callables** [`inspect`](../../../packages/runner/src/work-command-follow.ts#L31), [`exited`](../../../packages/runner/src/work-command-follow.ts#L32), [`deliverExit`](../../../packages/runner/src/work-command-follow.ts#L34), [`repairClosed`](../../../packages/runner/src/work-command-follow.ts#L66), [`deliveryFromHost`](../../../packages/runner/src/work-command-follow.ts#L87).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools/command`, `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/store/thread-storage`, [`./commands/follow.ts`](../../../packages/runner/src/commands/follow.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts).
- **Schema and registration sites**
  [`commandWake schema`](../../../packages/runner/src/work-command-follow.ts#L16).

#### [work-runner.ts](../../../packages/runner/src/work-runner.ts)

- **Exports** [`WorkBindings`](../../../packages/runner/src/work-runner.ts#L262), [`runWork`](../../../packages/runner/src/work-runner.ts#L327).
- **File-level declarations** [`document`](../../../packages/runner/src/work-runner.ts#L171), [`openOptions`](../../../packages/runner/src/work-runner.ts#L172).
- **Methods and local callables** [`moveWakeChanged`](../../../packages/runner/src/work-runner.ts#L348), [`settled`](../../../packages/runner/src/work-runner.ts#L372), [`report`](../../../packages/runner/src/work-runner.ts#L378), [`onReportError`](../../../packages/runner/src/work-runner.ts#L383), [`resolveModel`](../../../packages/runner/src/work-runner.ts#L405), [`traceParent`](../../../packages/runner/src/work-runner.ts#L415),
  [`ensure`](../../../packages/runner/src/work-runner.ts#L423), [`read`](../../../packages/runner/src/work-runner.ts#L436), [`adopt`](../../../packages/runner/src/work-runner.ts#L440), [`profile`](../../../packages/runner/src/work-runner.ts#L478), [`commit`](../../../packages/runner/src/work-runner.ts#L480), [`harness`](../../../packages/runner/src/work-runner.ts#L487), [`exited`](../../../packages/runner/src/work-runner.ts#L491),
  [`sourceAccess`](../../../packages/runner/src/work-runner.ts#L520), [`currentStore`](../../../packages/runner/src/work-runner.ts#L540), [`currentHarness`](../../../packages/runner/src/work-runner.ts#L544), [`onStop`](../../../packages/runner/src/work-runner.ts#L592), [`resume`](../../../packages/runner/src/work-runner.ts#L596), [`unload`](../../../packages/runner/src/work-runner.ts#L599),
  [`deadline`](../../../packages/runner/src/work-runner.ts#L629), [`interrupted`](../../../packages/runner/src/work-runner.ts#L641), [`loadBuiltinSeatRole`](../../../packages/runner/src/work-runner.ts#L673), [`observe`](../../../packages/runner/src/work-runner.ts#L700), [`observeTelemetry`](../../../packages/runner/src/work-runner.ts#L711), [`peer`](../../../packages/runner/src/work-runner.ts#L721),
  [`providesForThread`](../../../packages/runner/src/work-runner.ts#L724), [`traceParent`](../../../packages/runner/src/work-runner.ts#L765), [`peer`](../../../packages/runner/src/work-runner.ts#L766), [`browserCheckpoint`](../../../packages/runner/src/work-runner.ts#L782), [`policy`](../../../packages/runner/src/work-runner.ts#L783), [`skillContext`](../../../packages/runner/src/work-runner.ts#L784),
  [`refreshSkillSet`](../../../packages/runner/src/work-runner.ts#L788), [`cacheLifetime`](../../../packages/runner/src/work-runner.ts#L793), [`workspaceSetup`](../../../packages/runner/src/work-runner.ts#L795), [`reviewStandingGrant`](../../../packages/runner/src/work-runner.ts#L801), [`onClose`](../../../packages/runner/src/work-runner.ts#L818), [`diagnosticRedactor`](../../../packages/runner/src/work-runner.ts#L822),
  [`debugSnapshot`](../../../packages/runner/src/work-runner.ts#L823), [`peer`](../../../packages/runner/src/work-runner.ts#L825), [`daemon`](../../../packages/runner/src/work-runner.ts#L826), [`promptView`](../../../packages/runner/src/work-runner.ts#L827), [`onLiveChanged`](../../../packages/runner/src/work-runner.ts#L859), [`currentRootCwd`](../../../packages/runner/src/work-runner.ts#L862),
  [`currentPolicySnapshot`](../../../packages/runner/src/work-runner.ts#L863), [`currentPolicyCheckpoint`](../../../packages/runner/src/work-runner.ts#L864), [`currentLink`](../../../packages/runner/src/work-runner.ts#L865), [`currentPin`](../../../packages/runner/src/work-runner.ts#L866), [`currentAccounting`](../../../packages/runner/src/work-runner.ts#L867), [`registerRedactedSecret`](../../../packages/runner/src/work-runner.ts#L868),
  [`redact`](../../../packages/runner/src/work-runner.ts#L870), [`logMemoryError`](../../../packages/runner/src/work-runner.ts#L872), [`publishApproval`](../../../packages/runner/src/work-runner.ts#L879), [`markFeedDirty`](../../../packages/runner/src/work-runner.ts#L881), [`daemon`](../../../packages/runner/src/work-runner.ts#L910), [`guestEnvironment`](../../../packages/runner/src/work-runner.ts#L980),
  [`checkpoint`](../../../packages/runner/src/work-runner.ts#L983), [`projectQuestions`](../../../packages/runner/src/work-runner.ts#L994), [`admitAccess`](../../../packages/runner/src/work-runner.ts#L999), [`hostedRoute`](../../../packages/runner/src/work-runner.ts#L1021), [`changed`](../../../packages/runner/src/work-runner.ts#L1026), [`held`](../../../packages/runner/src/work-runner.ts#L1027),
  [`usage`](../../../packages/runner/src/work-runner.ts#L1028), [`ownerTimeZone`](../../../packages/runner/src/work-runner.ts#L1036), [`peer`](../../../packages/runner/src/work-runner.ts#L1042), [`questions`](../../../packages/runner/src/work-runner.ts#L1046), [`onError`](../../../packages/runner/src/work-runner.ts#L1048), [`inference`](../../../packages/runner/src/work-runner.ts#L1049),
  [`mount`](../../../packages/runner/src/work-runner.ts#L1053), [`snapshot`](../../../packages/runner/src/work-runner.ts#L1062), [`scheduleSalienceReport`](../../../packages/runner/src/work-runner.ts#L1098), [`beforeWrite`](../../../packages/runner/src/work-runner.ts#L1219), [`onRunEnd`](../../../packages/runner/src/work-runner.ts#L1220), [`now`](../../../packages/runner/src/work-runner.ts#L1225),
  [`harness`](../../../packages/runner/src/work-runner.ts#L1240), [`revivedCommand`](../../../packages/runner/src/work-runner.ts#L1243), [`onLivePty`](../../../packages/runner/src/work-runner.ts#L1245), [`orphan`](../../../packages/runner/src/work-runner.ts#L1257), [`deliverExit`](../../../packages/runner/src/work-runner.ts#L1258), [`commandStarted`](../../../packages/runner/src/work-runner.ts#L1261),
  [`placedEpoch`](../../../packages/runner/src/work-runner.ts#L1279), [`initial`](../../../packages/runner/src/work-runner.ts#L1281), [`harness`](../../../packages/runner/src/work-runner.ts#L1282), [`models`](../../../packages/runner/src/work-runner.ts#L1286), [`catalogue`](../../../packages/runner/src/work-runner.ts#L1288), [`build`](../../../packages/runner/src/work-runner.ts#L1289),
  [`canParkInference`](../../../packages/runner/src/work-runner.ts#L1295), [`harness`](../../../packages/runner/src/work-runner.ts#L1310), [`register`](../../../packages/runner/src/work-runner.ts#L1312), [`reconcileAuthentication`](../../../packages/runner/src/work-runner.ts#L1331), [`execute`](../../../packages/runner/src/work-runner.ts#L1354), [`scopedWork`](../../../packages/runner/src/work-runner.ts#L1369),
  [`onUnlabelled`](../../../packages/runner/src/work-runner.ts#L1456), [`scriptEnabled`](../../../packages/runner/src/work-runner.ts#L1516), [`currentPrompt`](../../../packages/runner/src/work-runner.ts#L1518), [`models`](../../../packages/runner/src/work-runner.ts#L1635), [`setTimer`](../../../packages/runner/src/work-runner.ts#L1651), [`onWake`](../../../packages/runner/src/work-runner.ts#L1657),
  [`onReport`](../../../packages/runner/src/work-runner.ts#L1671), [`conversationCreated`](../../../packages/runner/src/work-runner.ts#L1679), [`toolsBoundary`](../../../packages/runner/src/work-runner.ts#L1728), [`reportCheckpointUsage`](../../../packages/runner/src/work-runner.ts#L1761), [`cacheLifetimeMs`](../../../packages/runner/src/work-runner.ts#L1794), [`stream`](../../../packages/runner/src/work-runner.ts#L1795),
  [`recompose`](../../../packages/runner/src/work-runner.ts#L1797), [`initial`](../../../packages/runner/src/work-runner.ts#L1811), [`held`](../../../packages/runner/src/work-runner.ts#L1888), [`now`](../../../packages/runner/src/work-runner.ts#L1889), [`cacheLifetimeMs`](../../../packages/runner/src/work-runner.ts#L1890), [`baseline`](../../../packages/runner/src/work-runner.ts#L1891),
  [`resume`](../../../packages/runner/src/work-runner.ts#L1892), [`retryHeldRefresh`](../../../packages/runner/src/work-runner.ts#L1899), [`createRoot`](../../../packages/runner/src/work-runner.ts#L1918), [`init`](../../../packages/runner/src/work-runner.ts#L1928), [`init`](../../../packages/runner/src/work-runner.ts#L1964), [`reportReplay`](../../../packages/runner/src/work-runner.ts#L1980),
  [`changed`](../../../packages/runner/src/work-runner.ts#L2011), [`notifyWaiters`](../../../packages/runner/src/work-runner.ts#L2076), [`mcpForm`](../../../packages/runner/src/work-runner.ts#L2081), [`deliverElicitation`](../../../packages/runner/src/work-runner.ts#L2089), [`deliver`](../../../packages/runner/src/work-runner.ts#L2322), [`apply`](../../../packages/runner/src/work-runner.ts#L2324),
  [`onExternalInterrupt`](../../../packages/runner/src/work-runner.ts#L2340), [`now`](../../../packages/runner/src/work-runner.ts#L2345), [`timezone`](../../../packages/runner/src/work-runner.ts#L2345), [`onUnlabelled`](../../../packages/runner/src/work-runner.ts#L2346), [`stage`](../../../packages/runner/src/work-runner.ts#L2348), [`checkpoint`](../../../packages/runner/src/work-runner.ts#L2351),
  [`commandExit`](../../../packages/runner/src/work-runner.ts#L2371), [`admitted`](../../../packages/runner/src/work-runner.ts#L2378), [`createRoot`](../../../packages/runner/src/work-runner.ts#L2395), [`resumeManagerSetup`](../../../packages/runner/src/work-runner.ts#L2410), [`loadMoveRpc`](../../../packages/runner/src/work-runner.ts#L2423), [`close`](../../../packages/runner/src/work-runner.ts#L2432),
  [`modelClass`](../../../packages/runner/src/work-runner.ts#L2449), [`onExported`](../../../packages/runner/src/work-runner.ts#L2466), [`timezone`](../../../packages/runner/src/work-runner.ts#L2491), [`resumeWork`](../../../packages/runner/src/work-runner.ts#L2501), [`startPreparedWork`](../../../packages/runner/src/work-runner.ts#L2506), [`handle`](../../../packages/runner/src/work-runner.ts#L2513),
  [`batch`](../../../packages/runner/src/work-runner.ts#L2777), [`now`](../../../packages/runner/src/work-runner.ts#L2779), [`daemon`](../../../packages/runner/src/work-runner.ts#L2790), [`lookupTool`](../../../packages/runner/src/work-runner.ts#L2797), [`model`](../../../packages/runner/src/work-runner.ts#L2798), [`allocateNotify`](../../../packages/runner/src/work-runner.ts#L2860),
  [`validatePin`](../../../packages/runner/src/work-runner.ts#L3074), [`onExternalConfigure`](../../../packages/runner/src/work-runner.ts#L3081), [`resolvePiModel`](../../../packages/runner/src/work-runner.ts#L3084), [`busy`](../../../packages/runner/src/work-runner.ts#L3311), [`enter`](../../../packages/runner/src/work-runner.ts#L3411), [`finishConnected`](../../../packages/runner/src/work-runner.ts#L3521),
  [`connection`](../../../packages/runner/src/work-runner.ts#L3646), [`onCount`](../../../packages/runner/src/work-runner.ts#L3647), [`phasePin`](../../../packages/runner/src/work-runner.ts#L3675), [`threadBudget`](../../../packages/runner/src/work-runner.ts#L3689), [`learn`](../../../packages/runner/src/work-runner.ts#L3714), [`context`](../../../packages/runner/src/work-runner.ts#L3724).
- **Persisted names, identifiers and wire literals** [`submission.settled`](../../../packages/runner/src/work-runner.ts#L381), [`broker.ensure`](../../../packages/runner/src/work-runner.ts#L430), [`hudson-cache-observation`](../../../packages/runner/src/work-runner.ts#L499), [`hudson-receipts`](../../../packages/runner/src/work-runner.ts#L511), [`hudson-outbox`](../../../packages/runner/src/work-runner.ts#L512),
  [`pi.submission-settled`](../../../packages/runner/src/work-runner.ts#L514), [`hudson.project.binding`](../../../packages/runner/src/work-runner.ts#L734), [`hudson.thread`](../../../packages/runner/src/work-runner.ts#L808), [`tools.sock`](../../../packages/runner/src/work-runner.ts#L816), [`hudson-project-questions`](../../../packages/runner/src/work-runner.ts#L928), [`inference.decide`](../../../packages/runner/src/work-runner.ts#L960),
  [`hudson.tools`](../../../packages/runner/src/work-runner.ts#L1005), [`hudson.input`](../../../packages/runner/src/work-runner.ts#L1144), [`hudson.wake`](../../../packages/runner/src/work-runner.ts#L1145), [`hudson.message`](../../../packages/runner/src/work-runner.ts#L1146), [`pi.assistant`](../../../packages/runner/src/work-runner.ts#L1147), [`pi.tool-result`](../../../packages/runner/src/work-runner.ts#L1147),
  [`memory.salience`](../../../packages/runner/src/work-runner.ts#L1190), [`command.started`](../../../packages/runner/src/work-runner.ts#L1265), [`inference.hold.current`](../../../packages/runner/src/work-runner.ts#L1300), [`inference.hold.wait`](../../../packages/runner/src/work-runner.ts#L1315), [`hudson.held-action`](../../../packages/runner/src/work-runner.ts#L1362), [`hudson.role`](../../../packages/runner/src/work-runner.ts#L1599),
  [`runner.wake`](../../../packages/runner/src/work-runner.ts#L1664), [`sandbox.toolsBoundary`](../../../packages/runner/src/work-runner.ts#L1739), [`hudson-tools`](../../../packages/runner/src/work-runner.ts#L1991), [`inference.replay.ready`](../../../packages/runner/src/work-runner.ts#L2001), [`interaction.changed`](../../../packages/runner/src/work-runner.ts#L2073), [`memory.standing`](../../../packages/runner/src/work-runner.ts#L2124),
  [`memory.read`](../../../packages/runner/src/work-runner.ts#L2199), [`memory.read.pages`](../../../packages/runner/src/work-runner.ts#L2209), [`harness.orchestrate.inventory`](../../../packages/runner/src/work-runner.ts#L2216), [`memory.read.prefetch`](../../../packages/runner/src/work-runner.ts#L2260), [`hudson-external-`](../../../packages/runner/src/work-runner.ts#L2450),
  [`thread.skills.binding`](../../../packages/runner/src/work-runner.ts#L2534), [`thread.pin.read`](../../../packages/runner/src/work-runner.ts#L2548), [`thread.pin.commit`](../../../packages/runner/src/work-runner.ts#L2548), [`inference.changed`](../../../packages/runner/src/work-runner.ts#L2558), [`broker.ticket`](../../../packages/runner/src/work-runner.ts#L2563), [`thread.deliver`](../../../packages/runner/src/work-runner.ts#L2588),
  [`runner.workspaceRestored`](../../../packages/runner/src/work-runner.ts#L2599), [`memory.child.turn`](../../../packages/runner/src/work-runner.ts#L2608), [`memory.child.finish`](../../../packages/runner/src/work-runner.ts#L2609), [`memory.child.sources`](../../../packages/runner/src/work-runner.ts#L2610), [`thread.prepare`](../../../packages/runner/src/work-runner.ts#L2671),
  [`thread.continue`](../../../packages/runner/src/work-runner.ts#L2676), [`sandbox.budgetDecision`](../../../packages/runner/src/work-runner.ts#L2700), [`thread.tool.stop`](../../../packages/runner/src/work-runner.ts#L2724), [`thread.compact`](../../../packages/runner/src/work-runner.ts#L2739), [`thread.withdraw`](../../../packages/runner/src/work-runner.ts#L2739), [`thread.entries`](../../../packages/runner/src/work-runner.ts#L2774),
  [`thread.search`](../../../packages/runner/src/work-runner.ts#L2774), [`thread.rewind.preview`](../../../packages/runner/src/work-runner.ts#L2783), [`thread.rewind`](../../../packages/runner/src/work-runner.ts#L2783), [`project.grant.install`](../../../packages/runner/src/work-runner.ts#L2811), [`project.grant.observe`](../../../packages/runner/src/work-runner.ts#L2811),
  [`harness.review.dispatch`](../../../packages/runner/src/work-runner.ts#L2823), [`harness.review.dismiss`](../../../packages/runner/src/work-runner.ts#L2823), [`submission.status`](../../../packages/runner/src/work-runner.ts#L2920), [`blob.stat`](../../../packages/runner/src/work-runner.ts#L2924), [`blob.adopt`](../../../packages/runner/src/work-runner.ts#L2924), [`thread.subscribe`](../../../packages/runner/src/work-runner.ts#L2930),
  [`thread.unsubscribe`](../../../packages/runner/src/work-runner.ts#L2930), [`thread.quiesce`](../../../packages/runner/src/work-runner.ts#L2935), [`thread.carry`](../../../packages/runner/src/work-runner.ts#L2936), [`thread.export`](../../../packages/runner/src/work-runner.ts#L2937), [`thread.patch`](../../../packages/runner/src/work-runner.ts#L2992), [`thread.configure`](../../../packages/runner/src/work-runner.ts#L3064),
  [`thread.resume`](../../../packages/runner/src/work-runner.ts#L3126), [`thread.snapshot`](../../../packages/runner/src/work-runner.ts#L3171), [`interaction.get`](../../../packages/runner/src/work-runner.ts#L3183), [`interaction.list`](../../../packages/runner/src/work-runner.ts#L3183), [`thread.entry`](../../../packages/runner/src/work-runner.ts#L3191), [`thread.branches`](../../../packages/runner/src/work-runner.ts#L3211),
  [`thread.toolOutput`](../../../packages/runner/src/work-runner.ts#L3217), [`thread.inspect`](../../../packages/runner/src/work-runner.ts#L3239), [`thread.flush`](../../../packages/runner/src/work-runner.ts#L3257), [`runner.unload`](../../../packages/runner/src/work-runner.ts#L3268), [`runner.drain`](../../../packages/runner/src/work-runner.ts#L3268), [`changeWatch.sweep`](../../../packages/runner/src/work-runner.ts#L3356),
  [`runner.hello`](../../../packages/runner/src/work-runner.ts#L3462), [`thread.timers.list`](../../../packages/runner/src/work-runner.ts#L3476), [`thread.timers.control`](../../../packages/runner/src/work-runner.ts#L3477), [`runner.summary`](../../../packages/runner/src/work-runner.ts#L3633), [`pi.compaction`](../../../packages/runner/src/work-runner.ts#L3834),
  [`hudson.compaction-pin-result`](../../../packages/runner/src/work-runner.ts#L3835), [`hudson.checkpoint-send.`](../../../packages/runner/src/work-runner.ts#L3837), [`runner.superseded`](../../../packages/runner/src/work-runner.ts#L3920).
- **Hudson, Pi and local dependencies** [`./native-import.ts`](../../../packages/runner/src/native-import.ts), [`./external/documents.ts`](../../../packages/runner/src/external/documents.ts), `@hudson/protocol/jsonrpc`, [`./forwarded-tasks.ts`](../../../packages/runner/src/forwarded-tasks.ts), [`./forwarded-invocation.ts`](../../../packages/runner/src/forwarded-invocation.ts),
  [`./file-write-proof.ts`](../../../packages/runner/src/file-write-proof.ts), [`./forwarded-reads.ts`](../../../packages/runner/src/forwarded-reads.ts), `@hudson/store/patch-thread`, [`./start-thread.ts`](../../../packages/runner/src/start-thread.ts), `@hudson/agent/context`, [`./agent-admission.ts`](../../../packages/runner/src/agent-admission.ts),
  `@hudson/agent/settings`, [`./wake-compaction.ts`](../../../packages/runner/src/wake-compaction.ts), [`./work-checkpoint.ts`](../../../packages/runner/src/work-checkpoint.ts), [`./project-rp.ts`](../../../packages/runner/src/project-rp.ts), `@hudson/inference/capabilities`, `@hudson/inference/pin`, [`./commands/output.ts`](../../../packages/runner/src/commands/output.ts),
  [`./runner-telemetry.ts`](../../../packages/runner/src/runner-telemetry.ts), `@hudson/telemetry/recorder`, [`./runner-diagnostics.ts`](../../../packages/runner/src/runner-diagnostics.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/models`, `@earendil-works/pi-durable`, `@hudson/agent/prompt`, `@hudson/agent/registry/documents`, `@hudson/inference/pin-change`, `@hudson/inference/runner`, `@hudson/protocol/ids`, `@hudson/shared/ids`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/store/quick-check`, `@hudson/store/thread-lock`, `@hudson/store/thread-storage`, [`./release-version.ts`](../../../packages/runner/src/release-version.ts),
  [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts), [`./runner-workspace.ts`](../../../packages/runner/src/runner-workspace.ts), [`./git-helper.ts`](../../../packages/runner/src/git-helper.ts), `@hudson/inference/routes`, [`./work-workspace.ts`](../../../packages/runner/src/work-workspace.ts), [`./commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts),
  [`./work-command-follow.ts`](../../../packages/runner/src/work-command-follow.ts), [`./pin-writer-rpc.ts`](../../../packages/runner/src/pin-writer-rpc.ts), [`./mount-point.ts`](../../../packages/runner/src/mount-point.ts), [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts), [`./subscriptions.ts`](../../../packages/runner/src/subscriptions.ts),
  `@hudson/policy/effect`, [`./owner-notice.ts`](../../../packages/runner/src/owner-notice.ts), [`./progress-outbox.ts`](../../../packages/runner/src/progress-outbox.ts), [`./settlement-channel.ts`](../../../packages/runner/src/settlement-channel.ts), [`./thread-outbox.ts`](../../../packages/runner/src/thread-outbox.ts), [`./thread-outbox-tool.ts`](../../../packages/runner/src/thread-outbox-tool.ts),
  [`./channel-output.ts`](../../../packages/runner/src/channel-output.ts), [`./activation.ts`](../../../packages/runner/src/activation.ts), [`./activity-feed.ts`](../../../packages/runner/src/activity-feed.ts), [`./blob-rpc.ts`](../../../packages/runner/src/blob-rpc.ts), [`./restart-notice.ts`](../../../packages/runner/src/restart-notice.ts), [`./stop-commands.ts`](../../../packages/runner/src/stop-commands.ts),
  [`./interrupt.ts`](../../../packages/runner/src/interrupt.ts), [`./interaction-rpc.ts`](../../../packages/runner/src/interaction-rpc.ts), [`./transcript-rpc.ts`](../../../packages/runner/src/transcript-rpc.ts), [`./branches.ts`](../../../packages/runner/src/branches.ts), [`./deliver.ts`](../../../packages/runner/src/deliver.ts), [`./delivery-codec.ts`](../../../packages/runner/src/delivery-codec.ts),
  [`./exit-codes.ts`](../../../packages/runner/src/exit-codes.ts), [`./inference-segments.ts`](../../../packages/runner/src/inference-segments.ts), [`./inference-usage.ts`](../../../packages/runner/src/inference-usage.ts), [`./inference-port.ts`](../../../packages/runner/src/inference-port.ts), [`./inference-retry.ts`](../../../packages/runner/src/inference-retry.ts),
  [`./mounts/inference-suspension.ts`](../../../packages/runner/src/mounts/inference-suspension.ts), [`./interactions.ts`](../../../packages/runner/src/interactions.ts), [`./move-rpc.ts`](../../../packages/runner/src/move-rpc.ts), [`./provides.ts`](../../../packages/runner/src/provides.ts), [`./daemon-session.ts`](../../../packages/runner/src/daemon-session.ts), [`./thaw-placement.ts`](../../../packages/runner/src/thaw-placement.ts),
  [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts), [`./thread-maintenance.ts`](../../../packages/runner/src/thread-maintenance.ts), [`./prefix-boundary.ts`](../../../packages/runner/src/prefix-boundary.ts), [`./thread-configure.ts`](../../../packages/runner/src/thread-configure.ts), [`./pin-catalogue.ts`](../../../packages/runner/src/pin-catalogue.ts),
  [`./input-arrivals.ts`](../../../packages/runner/src/input-arrivals.ts), [`./work-admission.ts`](../../../packages/runner/src/work-admission.ts), `@hudson/policy/held`, [`./runner.ts`](../../../packages/runner/src/runner.ts), [`./settings.ts`](../../../packages/runner/src/settings.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts),
  [`./fork-copy.ts`](../../../packages/runner/src/fork-copy.ts), [`./signals.ts`](../../../packages/runner/src/signals.ts), [`./idle-unload.ts`](../../../packages/runner/src/idle-unload.ts), [`./sleep-small.ts`](../../../packages/runner/src/sleep-small.ts), [`./memory-limit.ts`](../../../packages/runner/src/memory-limit.ts), [`./runner-drain.ts`](../../../packages/runner/src/runner-drain.ts),
  [`./unload.ts`](../../../packages/runner/src/unload.ts), [`./storage-diagnostics.ts`](../../../packages/runner/src/storage-diagnostics.ts).
- **Schema and registration sites**
  [`defineDoc`](../../../packages/runner/src/work-runner.ts#L171), [`defineExtension hudson-cache-observation`](../../../packages/runner/src/work-runner.ts#L498), [`hook GenerationTask`](../../../packages/runner/src/work-runner.ts#L501), [`beforeProviderRequest hook binding`](../../../packages/runner/src/work-runner.ts#L502), [`afterResponse hook binding`](../../../packages/runner/src/work-runner.ts#L503),
  [`defineExtension hudson-receipts`](../../../packages/runner/src/work-runner.ts#L511), [`defineExtension hudson-outbox`](../../../packages/runner/src/work-runner.ts#L512), [`defineExtension hudson-project-questions`](../../../packages/runner/src/work-runner.ts#L928).

#### [work-workspace.ts](../../../packages/runner/src/work-workspace.ts)

- **Exports** [`WorkWorkspace`](../../../packages/runner/src/work-workspace.ts#L10), [`workWorkspace`](../../../packages/runner/src/work-workspace.ts#L18).
- **File-level declarations** [`CommandOptions`](../../../packages/runner/src/work-workspace.ts#L9).
- **Methods and local callables** [`read`](../../../packages/runner/src/work-workspace.ts#L31), [`put`](../../../packages/runner/src/work-workspace.ts#L32), [`stat`](../../../packages/runner/src/work-workspace.ts#L33), [`commandFile`](../../../packages/runner/src/work-workspace.ts#L48), [`blobStatus`](../../../packages/runner/src/work-workspace.ts#L51).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools`, `@earendil-works/pi-durable`, `@hudson/agent/runtime`, `@hudson/store/thread-storage`, [`./command-output-source.ts`](../../../packages/runner/src/command-output-source.ts), [`./commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts), [`./work-broker.ts`](../../../packages/runner/src/work-broker.ts).

#### [workspace-actions.ts](../../../packages/runner/src/workspace-actions.ts)

- **Exports** [`workspaceActionsDocument`](../../../packages/runner/src/workspace-actions.ts#L10), [`workspaceActions`](../../../packages/runner/src/workspace-actions.ts#L21).
- **Methods and local callables** [`initial`](../../../packages/runner/src/workspace-actions.ts#L18), [`checkpointWhen`](../../../packages/runner/src/workspace-actions.ts#L19), [`fail`](../../../packages/runner/src/workspace-actions.ts#L22), [`run`](../../../packages/runner/src/workspace-actions.ts#L30), [`handle`](../../../packages/runner/src/workspace-actions.ts#L61).
- **Persisted names, identifiers and wire literals** [`hudson.workspace-actions`](../../../packages/runner/src/workspace-actions.ts#L13).
- **Hudson, Pi and local dependencies** `@hudson/agent/scm`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, [`./workspace-setup.ts`](../../../packages/runner/src/workspace-setup.ts).
- **Schema and registration sites**
  [`defineDoc hudson.workspace-actions`](../../../packages/runner/src/workspace-actions.ts#L10).

#### [workspace-checkpoint.ts](../../../packages/runner/src/workspace-checkpoint.ts)

- **Exports** [`workspaceRequestId`](../../../packages/runner/src/workspace-checkpoint.ts#L8), [`captureWorkspaceCheckpoint`](../../../packages/runner/src/workspace-checkpoint.ts#L30).
- **Persisted names, identifiers and wire literals** [`hudson.workspace-operation.v1`](../../../packages/runner/src/workspace-checkpoint.ts#L21), [`workspace.checkpoint`](../../../packages/runner/src/workspace-checkpoint.ts#L41).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [workspace-checks.ts](../../../packages/runner/src/workspace-checks.ts)

- **Exports** [`workspaceChecks`](../../../packages/runner/src/workspace-checks.ts#L7), [`beforePublishChecks`](../../../packages/runner/src/workspace-checks.ts#L66).
- **File-level declarations** [`Bound`](../../../packages/runner/src/workspace-checks.ts#L20), [`runChecks`](../../../packages/runner/src/workspace-checks.ts#L21).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/output`, `@hudson/agent/scm`, [`./workspace-setup.ts`](../../../packages/runner/src/workspace-setup.ts), `@earendil-works/pi-durable`.

#### [workspace-handoff.ts](../../../packages/runner/src/workspace-handoff.ts)

- **Exports** [`handoffTool`](../../../packages/runner/src/workspace-handoff.ts#L14).
- **Persisted names, identifiers and wire literals** [`workspace.handoff`](../../../packages/runner/src/workspace-handoff.ts#L27).
- **Hudson, Pi and local dependencies** `@hudson/shared/ids`, `@hudson/protocol/rp1`, `@hudson/agent/scm`, [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts), `@hudson/protocol/ids`, `@hudson/store/thread-storage`, `@hudson/shared/clock`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).

#### [workspace-lsp.ts](../../../packages/runner/src/workspace-lsp.ts)

- **Exports** [`workspaceLanguageServers`](../../../packages/runner/src/workspace-lsp.ts#L246).
- **File-level declarations** [`pos`](../../../packages/runner/src/workspace-lsp.ts#L14), [`range`](../../../packages/runner/src/workspace-lsp.ts#L15), [`issue`](../../../packages/runner/src/workspace-lsp.ts#L16), [`diagnostics`](../../../packages/runner/src/workspace-lsp.ts#L23), [`Issue`](../../../packages/runner/src/workspace-lsp.ts#L24), [`Config`](../../../packages/runner/src/workspace-lsp.ts#L25),
  [`Ports`](../../../packages/runner/src/workspace-lsp.ts#L26), [`location`](../../../packages/runner/src/workspace-lsp.ts#L31), [`documentSymbol`](../../../packages/runner/src/workspace-lsp.ts#L32), [`locationLink`](../../../packages/runner/src/workspace-lsp.ts#L39), [`inside`](../../../packages/runner/src/workspace-lsp.ts#L40), [`language`](../../../packages/runner/src/workspace-lsp.ts#L44),
  [`Doc`](../../../packages/runner/src/workspace-lsp.ts#L63), [`Stop`](../../../packages/runner/src/workspace-lsp.ts#L64), [`workspaceServer`](../../../packages/runner/src/workspace-lsp.ts#L65).
- **Methods and local callables** [`stop`](../../../packages/runner/src/workspace-lsp.ts#L97), [`arm`](../../../packages/runner/src/workspace-lsp.ts#L108), [`update`](../../../packages/runner/src/workspace-lsp.ts#L160), [`run`](../../../packages/runner/src/workspace-lsp.ts#L178), [`abort`](../../../packages/runner/src/workspace-lsp.ts#L188), [`inspect`](../../../packages/runner/src/workspace-lsp.ts#L207),
  [`abort`](../../../packages/runner/src/workspace-lsp.ts#L221), [`request`](../../../packages/runner/src/workspace-lsp.ts#L232), [`selected`](../../../packages/runner/src/workspace-lsp.ts#L252), [`close`](../../../packages/runner/src/workspace-lsp.ts#L327), [`compare`](../../../packages/runner/src/workspace-lsp.ts#L332), [`identity`](../../../packages/runner/src/workspace-lsp.ts#L349),
  [`tool`](../../../packages/runner/src/workspace-lsp.ts#L378), [`fail`](../../../packages/runner/src/workspace-lsp.ts#L381), [`within`](../../../packages/runner/src/workspace-lsp.ts#L432), [`scrub`](../../../packages/runner/src/workspace-lsp.ts#L439), [`coordinates`](../../../packages/runner/src/workspace-lsp.ts#L441), [`visit`](../../../packages/runner/src/workspace-lsp.ts#L488),
  [`compare`](../../../packages/runner/src/workspace-lsp.ts#L520).
- **Hudson, Pi and local dependencies** `@hudson/agent/tools`, `@hudson/agent/scm`, `@earendil-works/pi-durable`, `@hudson/shared/clock`, [`./workspace-process.ts`](../../../packages/runner/src/workspace-process.ts).
- **Schema and registration sites**
  [`pos schema`](../../../packages/runner/src/workspace-lsp.ts#L14), [`range schema`](../../../packages/runner/src/workspace-lsp.ts#L15), [`issue schema`](../../../packages/runner/src/workspace-lsp.ts#L16), [`location schema`](../../../packages/runner/src/workspace-lsp.ts#L31), [`documentSymbol schema`](../../../packages/runner/src/workspace-lsp.ts#L32), [`locationLink schema`](../../../packages/runner/src/workspace-lsp.ts#L39),
  [`edit schema`](../../../packages/runner/src/workspace-lsp.ts#L461).

#### [workspace-process.ts](../../../packages/runner/src/workspace-process.ts)

- **Exports** [`workspaceProcess`](../../../packages/runner/src/workspace-process.ts#L16).
- **File-level declarations** [`Ports`](../../../packages/runner/src/workspace-process.ts#L9).
- **Methods and local callables** [`launch`](../../../packages/runner/src/workspace-process.ts#L35).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/agent/tools/command`, `@hudson/policy/types`, [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts), [`./stock-command-runtime.ts`](../../../packages/runner/src/stock-command-runtime.ts).

#### [workspace-publication.ts](../../../packages/runner/src/workspace-publication.ts)

- **Exports** [`stockPublication`](../../../packages/runner/src/workspace-publication.ts#L54), [`workspaceReviewCommand`](../../../packages/runner/src/workspace-publication.ts#L245) → [`./workspace-review-command.ts`](../../../packages/runner/src/workspace-review-command.ts).
- **File-level declarations** [`publication`](../../../packages/runner/src/workspace-publication.ts#L30), [`Ports`](../../../packages/runner/src/workspace-publication.ts#L45).
- **Methods and local callables** [`binding`](../../../packages/runner/src/workspace-publication.ts#L64), [`read`](../../../packages/runner/src/workspace-publication.ts#L95), [`readConfig`](../../../packages/runner/src/workspace-publication.ts#L103), [`reopen`](../../../packages/runner/src/workspace-publication.ts#L180), [`writtenPaths`](../../../packages/runner/src/workspace-publication.ts#L182),
  [`watchSweep`](../../../packages/runner/src/workspace-publication.ts#L220).
- **Hudson, Pi and local dependencies** [`./workspace-lsp.ts`](../../../packages/runner/src/workspace-lsp.ts), [`./workspace-handoff.ts`](../../../packages/runner/src/workspace-handoff.ts), [`./workspace-status.ts`](../../../packages/runner/src/workspace-status.ts), [`./workspace-actions.ts`](../../../packages/runner/src/workspace-actions.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/scm`, [`./workspace-process.ts`](../../../packages/runner/src/workspace-process.ts), `@hudson/protocol/project`, `@hudson/policy/types`, [`./workspace-checks.ts`](../../../packages/runner/src/workspace-checks.ts), [`./stock-command.ts`](../../../packages/runner/src/stock-command.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts),
  [`./thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./workspace-requests.ts`](../../../packages/runner/src/workspace-requests.ts).
- **Schema and registration sites**
  [`publication schema`](../../../packages/runner/src/workspace-publication.ts#L30).

#### [workspace-requests.ts](../../../packages/runner/src/workspace-requests.ts)

- **Exports** [`forgeRepository`](../../../packages/runner/src/workspace-requests.ts#L35), [`WatchSession`](../../../packages/runner/src/workspace-requests.ts#L49), [`stockChangeRequests`](../../../packages/runner/src/workspace-requests.ts#L56).
- **File-level declarations** [`forge`](../../../packages/runner/src/workspace-requests.ts#L29).
- **Methods and local callables** [`conversation`](../../../packages/runner/src/workspace-requests.ts#L61), [`context`](../../../packages/runner/src/workspace-requests.ts#L66), [`register`](../../../packages/runner/src/workspace-requests.ts#L69), [`sync`](../../../packages/runner/src/workspace-requests.ts#L104), [`link`](../../../packages/runner/src/workspace-requests.ts#L111),
  [`watch`](../../../packages/runner/src/workspace-requests.ts#L137), [`watch`](../../../packages/runner/src/workspace-requests.ts#L151), [`resolve`](../../../packages/runner/src/workspace-requests.ts#L159), [`sweep`](../../../packages/runner/src/workspace-requests.ts#L199), [`managerDigest`](../../../packages/runner/src/workspace-requests.ts#L223), [`read`](../../../packages/runner/src/workspace-requests.ts#L253),
  [`inbox`](../../../packages/runner/src/workspace-requests.ts#L264).
- **Persisted names, identifiers and wire literals** [`changeWatch.register`](../../../packages/runner/src/workspace-requests.ts#L91), [`hudson.change-request-linked`](../../../packages/runner/src/workspace-requests.ts#L125), [`changeWatch.input`](../../../packages/runner/src/workspace-requests.ts#L271).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/agent/runtime`, `@hudson/protocol/rp1`, `@hudson/protocol/ids`, `@hudson/shared/ids`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts).
- **Schema and registration sites**
  [`forge schema`](../../../packages/runner/src/workspace-requests.ts#L29).

#### [workspace-restored.ts](../../../packages/runner/src/workspace-restored.ts)

- **Exports** [`recordWorkspaceRestored`](../../../packages/runner/src/workspace-restored.ts#L16).
- **Persisted names, identifiers and wire literals** [`hudson.notice`](../../../packages/runner/src/workspace-restored.ts#L74).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/canonical`, `@hudson/protocol/crypto`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts),
  [`./thread-receipts.ts`](../../../packages/runner/src/thread-receipts.ts).

#### [workspace-review-command.ts](../../../packages/runner/src/workspace-review-command.ts)

- **Exports** [`workspaceReviewCommand`](../../../packages/runner/src/workspace-review-command.ts#L20).
- **File-level declarations** [`Reviewer`](../../../packages/runner/src/workspace-review-command.ts#L16).
- **Methods and local callables** [`beforeRequest`](../../../packages/runner/src/workspace-review-command.ts#L30).
- **Persisted names, identifiers and wire literals** [`hudson-workspace-review-command`](../../../packages/runner/src/workspace-review-command.ts#L27).
- **Hudson, Pi and local dependencies** `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/protocol/ids`.
- **Schema and registration sites**
  [`defineExtension hudson-workspace-review-command`](../../../packages/runner/src/workspace-review-command.ts#L26), [`hook GenerationTask`](../../../packages/runner/src/workspace-review-command.ts#L29), [`beforeRequest hook binding`](../../../packages/runner/src/workspace-review-command.ts#L30).

#### [workspace-review.ts](../../../packages/runner/src/workspace-review.ts)

- **Exports** [`workspacePublishReviews`](../../../packages/runner/src/workspace-review.ts#L25).
- **File-level declarations** [`Ports`](../../../packages/runner/src/workspace-review.ts#L13).
- **Methods and local callables** [`forTree`](../../../packages/runner/src/workspace-review.ts#L30), [`policy`](../../../packages/runner/src/workspace-review.ts#L42), [`reviewer`](../../../packages/runner/src/workspace-review.ts#L85).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/policy/types`, `@hudson/protocol/ids`, [`./runner-workspace-patch.ts`](../../../packages/runner/src/runner-workspace-patch.ts), [`./spawn-record.ts`](../../../packages/runner/src/spawn-record.ts).

#### [workspace-setup.ts](../../../packages/runner/src/workspace-setup.ts)

- **Exports** [`BoundWorkspaceSetup`](../../../packages/runner/src/workspace-setup.ts#L19), [`boundWorkspaceSetup`](../../../packages/runner/src/workspace-setup.ts#L55).
- **File-level declarations** [`Ports`](../../../packages/runner/src/workspace-setup.ts#L31), [`setupScript`](../../../packages/runner/src/workspace-setup.ts#L44).
- **Methods and local callables** [`journal`](../../../packages/runner/src/workspace-setup.ts#L77), [`start`](../../../packages/runner/src/workspace-setup.ts#L84), [`action`](../../../packages/runner/src/workspace-setup.ts#L179), [`cleanupJournal`](../../../packages/runner/src/workspace-setup.ts#L212).
- **Persisted names, identifiers and wire literals** [`workspace.cleanup`](../../../packages/runner/src/workspace-setup.ts#L118), [`workspace.action`](../../../packages/runner/src/workspace-setup.ts#L184), [`workspace.check`](../../../packages/runner/src/workspace-setup.ts#L210), [`workspace.setup`](../../../packages/runner/src/workspace-setup.ts#L210).
- **Hudson, Pi and local dependencies** [`./commands/shell-word.ts`](../../../packages/runner/src/commands/shell-word.ts), `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/scm`, `@hudson/agent/tools/command`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/thread-storage`, [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts),
  [`./stock-command-runtime.ts`](../../../packages/runner/src/stock-command-runtime.ts), [`./work-command-follow.ts`](../../../packages/runner/src/work-command-follow.ts).

#### [workspace-status.ts](../../../packages/runner/src/workspace-status.ts)

- **Exports** [`daemonWorkspaceStatus`](../../../packages/runner/src/workspace-status.ts#L46), [`workspaceStatusReader`](../../../packages/runner/src/workspace-status.ts#L69).
- **File-level declarations** [`checkpointRevision`](../../../packages/runner/src/workspace-status.ts#L27), [`postRunCheckpoint`](../../../packages/runner/src/workspace-status.ts#L28), [`preRunCheckpoint`](../../../packages/runner/src/workspace-status.ts#L34), [`diffContract`](../../../packages/runner/src/workspace-status.ts#L35), [`Ports`](../../../packages/runner/src/workspace-status.ts#L37),
  [`Inspection`](../../../packages/runner/src/workspace-status.ts#L43).
- **Methods and local callables** [`read`](../../../packages/runner/src/workspace-status.ts#L70), [`binding`](../../../packages/runner/src/workspace-status.ts#L236), [`diffLastRun`](../../../packages/runner/src/workspace-status.ts#L239), [`beforeRequest`](../../../packages/runner/src/workspace-status.ts#L305).
- **Persisted names, identifiers and wire literals** [`workspace.diff`](../../../packages/runner/src/workspace-status.ts#L35), [`workspace.status`](../../../packages/runner/src/workspace-status.ts#L55), [`hudson.checkpoint`](../../../packages/runner/src/workspace-status.ts#L150), [`hudson-workspace-context`](../../../packages/runner/src/workspace-status.ts#L302).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/context`, `@hudson/agent/scm`, `@hudson/protocol/jsonrpc`, `@hudson/protocol/rp1`, `@hudson/agent/workspace`, [`./rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./stock-root.ts`](../../../packages/runner/src/stock-root.ts),
  `@hudson/store/thread-storage`, [`./workspace-actions.ts`](../../../packages/runner/src/workspace-actions.ts).
- **Schema and registration sites**
  [`postRunCheckpoint schema`](../../../packages/runner/src/workspace-status.ts#L28), [`preRunCheckpoint schema`](../../../packages/runner/src/workspace-status.ts#L34), [`defineExtension hudson-workspace-context`](../../../packages/runner/src/workspace-status.ts#L301), [`hook GenerationTask`](../../../packages/runner/src/workspace-status.ts#L304), [`beforeRequest hook binding`](../../../packages/runner/src/workspace-status.ts#L305).

### build

#### [build/discovery-mounts.ts](../../../packages/runner/src/build/discovery-mounts.ts)

- **Exports** [`channelTools`](../../../packages/runner/src/build/discovery-mounts.ts#L1) → [`../mounts/channel-tools.ts`](../../../packages/runner/src/mounts/channel-tools.ts), [`personalMail`](../../../packages/runner/src/build/discovery-mounts.ts#L2) → [`../mounts/personal-mail.ts`](../../../packages/runner/src/mounts/personal-mail.ts),
  [`applePersonal`](../../../packages/runner/src/build/discovery-mounts.ts#L3) → [`../mounts/apple-personal.ts`](../../../packages/runner/src/mounts/apple-personal.ts), [`spacesTools`](../../../packages/runner/src/build/discovery-mounts.ts#L4) → [`../mounts/spaces.ts`](../../../packages/runner/src/mounts/spaces.ts),
  [`skillLibrary`](../../../packages/runner/src/build/discovery-mounts.ts#L5) → [`../mounts/skill-library.ts`](../../../packages/runner/src/mounts/skill-library.ts), [`harnessOrchestration`](../../../packages/runner/src/build/discovery-mounts.ts#L6) → [`../mounts/harness-orchestration.ts`](../../../packages/runner/src/mounts/harness-orchestration.ts).

#### [build/posix-sandbox-build.ts](../../../packages/runner/src/build/posix-sandbox-build.ts)

- **Exports** [`posixSandboxBuild`](../../../packages/runner/src/build/posix-sandbox-build.ts#L5).
- **Methods and local callables** [`setup`](../../../packages/runner/src/build/posix-sandbox-build.ts#L14).
- **Persisted names, identifiers and wire literals** [`hudson-posix-sandbox`](../../../packages/runner/src/build/posix-sandbox-build.ts#L13).

#### [build/unsupported-windows-mxc.ts](../../../packages/runner/src/build/unsupported-windows-mxc.ts)

- **Exports** [`MXC_SDK_MISSING`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L1), [`isMxcSdkInstalled`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L3), [`unavailable as buildMxcRequest`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L12), [`unavailable as resolveMxcSdk`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L13),
  [`unavailable as spawnMxcRequest`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L14), [`unavailable as verifyMxcBackend`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L15).
- **File-level declarations** [`unavailable`](../../../packages/runner/src/build/unsupported-windows-mxc.ts#L7).

#### [build/upstream-bun.ts](../../../packages/runner/src/build/upstream-bun.ts)

- **Exports** [`verifyUpstreamRun`](../../../packages/runner/src/build/upstream-bun.ts#L93), [`adaptAssertionDisplay`](../../../packages/runner/src/build/upstream-bun.ts#L151), [`adaptPinnedGc`](../../../packages/runner/src/build/upstream-bun.ts#L171).
- **File-level declarations** [`known`](../../../packages/runner/src/build/upstream-bun.ts#L5), [`name`](../../../packages/runner/src/build/upstream-bun.ts#L6), [`recognize`](../../../packages/runner/src/build/upstream-bun.ts#L8), [`observer`](../../../packages/runner/src/build/upstream-bun.ts#L23), [`inventory`](../../../packages/runner/src/build/upstream-bun.ts#L80), [`result`](../../../packages/runner/src/build/upstream-bun.ts#L81).
- **Schema and registration sites**
  [`result schema`](../../../packages/runner/src/build/upstream-bun.ts#L81).

### commands

#### [commands/collect.ts](../../../packages/runner/src/commands/collect.ts)

- **Exports** [`saveCommandOutput`](../../../packages/runner/src/commands/collect.ts#L20), [`collectCommandJournals`](../../../packages/runner/src/commands/collect.ts#L43).
- **File-level declarations** [`Journal`](../../../packages/runner/src/commands/collect.ts#L14), [`Redactor`](../../../packages/runner/src/commands/collect.ts#L15), [`Row`](../../../packages/runner/src/commands/collect.ts#L16), [`session`](../../../packages/runner/src/commands/collect.ts#L17), [`notice`](../../../packages/runner/src/commands/collect.ts#L18).
- **Methods and local callables** [`bytes`](../../../packages/runner/src/commands/collect.ts#L27).
- **Persisted names, identifiers and wire literals** [`hudson.command-sessions`](../../../packages/runner/src/commands/collect.ts#L94), [`hudson.notice`](../../../packages/runner/src/commands/collect.ts#L120).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/store/attachments`, `@hudson/store/fs`, `@hudson/store/tables`, `@hudson/store/thread-storage`, [`./journal.ts`](../../../packages/runner/src/commands/journal.ts).
- **Schema and registration sites**
  [`session schema`](../../../packages/runner/src/commands/collect.ts#L17), [`notice schema`](../../../packages/runner/src/commands/collect.ts#L18).

#### [commands/fifo.ts](../../../packages/runner/src/commands/fifo.ts)

- **Exports** [`errorCode`](../../../packages/runner/src/commands/fifo.ts#L16), [`makeCommandFifo`](../../../packages/runner/src/commands/fifo.ts#L34), [`writeCommandFifo`](../../../packages/runner/src/commands/fifo.ts#L46).
- **File-level declarations** [`mkfifo`](../../../packages/runner/src/commands/fifo.ts#L13), [`encoder`](../../../packages/runner/src/commands/fifo.ts#L14), [`privateFifo`](../../../packages/runner/src/commands/fifo.ts#L25).

#### [commands/follow.ts](../../../packages/runner/src/commands/follow.ts)

- **Exports** [`commandFollowId`](../../../packages/runner/src/commands/follow.ts#L42), [`isCleanupCommandFollow`](../../../packages/runner/src/commands/follow.ts#L48), [`commandFollowSignalKey`](../../../packages/runner/src/commands/follow.ts#L54), [`createCommandFollow`](../../../packages/runner/src/commands/follow.ts#L61).
- **File-level declarations** [`kind`](../../../packages/runner/src/commands/follow.ts#L15), [`inputSchema`](../../../packages/runner/src/commands/follow.ts#L16), [`checkpointSchema`](../../../packages/runner/src/commands/follow.ts#L23), [`Input`](../../../packages/runner/src/commands/follow.ts#L30), [`Checkpoint`](../../../packages/runner/src/commands/follow.ts#L31), [`TaskRecord`](../../../packages/runner/src/commands/follow.ts#L32),
  [`Ports`](../../../packages/runner/src/commands/follow.ts#L33), [`signalKey`](../../../packages/runner/src/commands/follow.ts#L38).
- **Methods and local callables** [`initial`](../../../packages/runner/src/commands/follow.ts#L65), [`migrate`](../../../packages/runner/src/commands/follow.ts#L66), [`follow`](../../../packages/runner/src/commands/follow.ts#L70), [`abort`](../../../packages/runner/src/commands/follow.ts#L99), [`create`](../../../packages/runner/src/commands/follow.ts#L104), [`schedule`](../../../packages/runner/src/commands/follow.ts#L113),
  [`ensure`](../../../packages/runner/src/commands/follow.ts#L120).
- **Registry keys and phases** [`follow`](../../../packages/runner/src/commands/follow.ts#L70).
- **Persisted names, identifiers and wire literals** [`hudson.command-follow`](../../../packages/runner/src/commands/follow.ts#L15), [`hudson-command-follow`](../../../packages/runner/src/commands/follow.ts#L112).
- **Hudson, Pi and local dependencies** `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/agent/tools/command`, `@hudson/protocol/ids`, [`../signals.ts`](../../../packages/runner/src/signals.ts).
- **Schema and registration sites**
  [`defineTask kind`](../../../packages/runner/src/commands/follow.ts#L62), [`defineExtension hudson-command-follow`](../../../packages/runner/src/commands/follow.ts#L112).

#### [commands/journal-profile.ts](../../../packages/runner/src/commands/journal-profile.ts)

- **Exports** [`darwinCommandJournalProfile`](../../../packages/runner/src/commands/journal-profile.ts#L22).
- **File-level declarations** [`Profile`](../../../packages/runner/src/commands/journal-profile.ts#L6), [`controls`](../../../packages/runner/src/commands/journal-profile.ts#L8), [`atomicControls`](../../../packages/runner/src/commands/journal-profile.ts#L20).
- **Hudson, Pi and local dependencies** `@hudson/policy/types`, `@hudson/store/fs`.

#### [commands/journal.ts](../../../packages/runner/src/commands/journal.ts)

- **Exports** [`commandInterruption`](../../../packages/runner/src/commands/journal.ts#L44), [`CommandInterruption`](../../../packages/runner/src/commands/journal.ts#L48), [`PolicyExecutionEnv`](../../../packages/runner/src/commands/journal.ts#L70), [`CommandRecord`](../../../packages/runner/src/commands/journal.ts#L135), [`observeCommandExit`](../../../packages/runner/src/commands/journal.ts#L210),
  [`stopRetiredThreadCommands`](../../../packages/runner/src/commands/journal.ts#L364), [`createCommandJournal`](../../../packages/runner/src/commands/journal.ts#L459).
- **File-level declarations** [`AgentJournal`](../../../packages/runner/src/commands/journal.ts#L43), [`Snapshot`](../../../packages/runner/src/commands/journal.ts#L49), [`CommandEnd`](../../../packages/runner/src/commands/journal.ts#L53), [`Launch`](../../../packages/runner/src/commands/journal.ts#L54), [`EndOutcome`](../../../packages/runner/src/commands/journal.ts#L59), [`StopReason`](../../../packages/runner/src/commands/journal.ts#L60),
  [`count`](../../../packages/runner/src/commands/journal.ts#L90), [`retirementMember`](../../../packages/runner/src/commands/journal.ts#L91), [`metadata`](../../../packages/runner/src/commands/journal.ts#L96), [`PhysicalState`](../../../packages/runner/src/commands/journal.ts#L137), [`Settings`](../../../packages/runner/src/commands/journal.ts#L138), [`Options`](../../../packages/runner/src/commands/journal.ts#L146),
  [`readPrivate`](../../../packages/runner/src/commands/journal.ts#L177), [`readPid`](../../../packages/runner/src/commands/journal.ts#L192), [`readExit`](../../../packages/runner/src/commands/journal.ts#L201), [`outputInfo`](../../../packages/runner/src/commands/journal.ts#L254), [`readOutput`](../../../packages/runner/src/commands/journal.ts#L264), [`rfc32`](../../../packages/runner/src/commands/journal.ts#L276),
  [`crockford32`](../../../packages/runner/src/commands/journal.ts#L277), [`commandId`](../../../packages/runner/src/commands/journal.ts#L279), [`watchChanges`](../../../packages/runner/src/commands/journal.ts#L288), [`untilEvent`](../../../packages/runner/src/commands/journal.ts#L306), [`finishGroupStop`](../../../packages/runner/src/commands/journal.ts#L342).
- **Methods and local callables** [`[Symbol.dispose]`](../../../packages/runner/src/commands/journal.ts#L299), [`aborted`](../../../packages/runner/src/commands/journal.ts#L318), [`look`](../../../packages/runner/src/commands/journal.ts#L319), [`directoryOf`](../../../packages/runner/src/commands/journal.ts#L472), [`readMeta`](../../../packages/runner/src/commands/journal.ts#L476),
  [`updateMeta`](../../../packages/runner/src/commands/journal.ts#L490), [`initialize`](../../../packages/runner/src/commands/journal.ts#L494), [`lostTerminal`](../../../packages/runner/src/commands/journal.ts#L543), [`readState`](../../../packages/runner/src/commands/journal.ts#L551), [`snapshot`](../../../packages/runner/src/commands/journal.ts#L618), [`finish`](../../../packages/runner/src/commands/journal.ts#L632),
  [`clearTimer`](../../../packages/runner/src/commands/journal.ts#L682), [`track`](../../../packages/runner/src/commands/journal.ts#L687), [`inspectRecord`](../../../packages/runner/src/commands/journal.ts#L700), [`enforce`](../../../packages/runner/src/commands/journal.ts#L709), [`stopActual`](../../../packages/runner/src/commands/journal.ts#L722), [`stop`](../../../packages/runner/src/commands/journal.ts#L760),
  [`expireBeforeSpawn`](../../../packages/runner/src/commands/journal.ts#L770), [`startOrAttach`](../../../packages/runner/src/commands/journal.ts#L779), [`reportDenial`](../../../packages/runner/src/commands/journal.ts#L850), [`releaseAtExit`](../../../packages/runner/src/commands/journal.ts#L870), [`closed`](../../../packages/runner/src/commands/journal.ts#L872), [`identify`](../../../packages/runner/src/commands/journal.ts#L970),
  [`inspect`](../../../packages/runner/src/commands/journal.ts#L977), [`follow`](../../../packages/runner/src/commands/journal.ts#L986), [`emit`](../../../packages/runner/src/commands/journal.ts#L997), [`writeOnce`](../../../packages/runner/src/commands/journal.ts#L1050), [`stopGroup`](../../../packages/runner/src/commands/journal.ts#L1087), [`tail`](../../../packages/runner/src/commands/journal.ts#L1090),
  [`closeTerminals`](../../../packages/runner/src/commands/journal.ts#L1104), [`watchExit`](../../../packages/runner/src/commands/journal.ts#L1108), [`observe`](../../../packages/runner/src/commands/journal.ts#L1112), [`cancel`](../../../packages/runner/src/commands/journal.ts#L1124), [`[Symbol.dispose]`](../../../packages/runner/src/commands/journal.ts#L1132).
- **Persisted names, identifiers and wire literals** [`hudson.command.id.v1`](../../../packages/runner/src/commands/journal.ts#L280), [`hudson.command.input.v1`](../../../packages/runner/src/commands/journal.ts#L1058).
- **Hudson, Pi and local dependencies** `@hudson/agent/runtime`, `@hudson/protocol/crypto`, `@hudson/protocol/ids`, `@hudson/shared/clock`, `@hudson/store/file-lock`, `@hudson/store/fs`, `@hudson/store/process`, [`../command-checkpoint.ts`](../../../packages/runner/src/command-checkpoint.ts), [`../settings.ts`](../../../packages/runner/src/settings.ts), [`./fifo.ts`](../../../packages/runner/src/commands/fifo.ts),
  [`./process.ts`](../../../packages/runner/src/commands/process.ts), [`./wrapper.ts`](../../../packages/runner/src/commands/wrapper.ts).
- **Schema and registration sites**
  [`commandInterruption schema`](../../../packages/runner/src/commands/journal.ts#L44), [`retirementMember schema`](../../../packages/runner/src/commands/journal.ts#L91), [`metadata schema`](../../../packages/runner/src/commands/journal.ts#L96).

#### [commands/managed-descriptors.ts](../../../packages/runner/src/commands/managed-descriptors.ts)

- **Exports** [`managedDescriptors`](../../../packages/runner/src/commands/managed-descriptors.ts#L4).
- **Methods and local callables** [`closeOnExec`](../../../packages/runner/src/commands/managed-descriptors.ts#L14), [`frame`](../../../packages/runner/src/commands/managed-descriptors.ts#L18), [`pair`](../../../packages/runner/src/commands/managed-descriptors.ts#L31), [`send`](../../../packages/runner/src/commands/managed-descriptors.ts#L44), [`receive`](../../../packages/runner/src/commands/managed-descriptors.ts#L50),
  [`[Symbol.dispose]`](../../../packages/runner/src/commands/managed-descriptors.ts#L72).

#### [commands/managed-shell-worker.ts](../../../packages/runner/src/commands/managed-shell-worker.ts)

- **Exports** [`managedShellWorker`](../../../packages/runner/src/commands/managed-shell-worker.ts#L15).
- **File-level declarations** [`request`](../../../packages/runner/src/commands/managed-shell-worker.ts#L6), [`childScript`](../../../packages/runner/src/commands/managed-shell-worker.ts#L14).
- **Methods and local callables** [`reply`](../../../packages/runner/src/commands/managed-shell-worker.ts#L18).
- **Hudson, Pi and local dependencies** [`./managed-descriptors.ts`](../../../packages/runner/src/commands/managed-descriptors.ts), `@hudson/protocol/frame`.
- **Schema and registration sites**
  [`request schema`](../../../packages/runner/src/commands/managed-shell-worker.ts#L6).

#### [commands/managed-shell.ts](../../../packages/runner/src/commands/managed-shell.ts)

- **Exports** [`ManagedPipeLaunch`](../../../packages/runner/src/commands/managed-shell.ts#L21), [`ManagedPipeSpawn`](../../../packages/runner/src/commands/managed-shell.ts#L23), [`ThreadManagedShell`](../../../packages/runner/src/commands/managed-shell.ts#L151).
- **File-level declarations** [`Argv`](../../../packages/runner/src/commands/managed-shell.ts#L12), [`Request`](../../../packages/runner/src/commands/managed-shell.ts#L13), [`Started`](../../../packages/runner/src/commands/managed-shell.ts#L19), [`Launch`](../../../packages/runner/src/commands/managed-shell.ts#L20), [`ManagedLaunchRefused`](../../../packages/runner/src/commands/managed-shell.ts#L22),
  [`replies`](../../../packages/runner/src/commands/managed-shell.ts#L24), [`workerArgv`](../../../packages/runner/src/commands/managed-shell.ts#L30), [`openWorker`](../../../packages/runner/src/commands/managed-shell.ts#L39).
- **Methods and local callables** [`stop`](../../../packages/runner/src/commands/managed-shell.ts#L60), [`aborted`](../../../packages/runner/src/commands/managed-shell.ts#L95), [`run`](../../../packages/runner/src/commands/managed-shell.ts#L112), [`[Symbol.asyncDispose]`](../../../packages/runner/src/commands/managed-shell.ts#L139), [`prepare`](../../../packages/runner/src/commands/managed-shell.ts#L153),
  [`spawnPipe`](../../../packages/runner/src/commands/managed-shell.ts#L200), [`hold`](../../../packages/runner/src/commands/managed-shell.ts#L209), [`[Symbol.asyncDispose]`](../../../packages/runner/src/commands/managed-shell.ts#L250).
- **Hudson, Pi and local dependencies** `@hudson/protocol/frame`, `@hudson/protocol/canonical`, `@hudson/store/fs`, `@hudson/policy/types`, [`./managed-descriptors.ts`](../../../packages/runner/src/commands/managed-descriptors.ts), [`./wrapper.ts`](../../../packages/runner/src/commands/wrapper.ts).

#### [commands/output.ts](../../../packages/runner/src/commands/output.ts)

- **Exports** [`StoredCommandRow`](../../../packages/runner/src/commands/output.ts#L16), [`readStoredCommandInterruption`](../../../packages/runner/src/commands/output.ts#L36), [`storedCommandSnapshot`](../../../packages/runner/src/commands/output.ts#L54), [`readStoredCommandRange`](../../../packages/runner/src/commands/output.ts#L147), [`readStoredCommandTail`](../../../packages/runner/src/commands/output.ts#L158),
  [`readClosedToolOutput`](../../../packages/runner/src/commands/output.ts#L264), [`readToolOutput`](../../../packages/runner/src/commands/output.ts#L279).
- **File-level declarations** [`Snapshot`](../../../packages/runner/src/commands/output.ts#L17), [`BlobReadOptions`](../../../packages/runner/src/commands/output.ts#L20), [`OutputOptions`](../../../packages/runner/src/commands/output.ts#L24), [`interruptionReason`](../../../packages/runner/src/commands/output.ts#L29), [`rpPageLimit`](../../../packages/runner/src/commands/output.ts#L34),
  [`validateRange`](../../../packages/runner/src/commands/output.ts#L86), [`noOutput`](../../../packages/runner/src/commands/output.ts#L96), [`readRetained`](../../../packages/runner/src/commands/output.ts#L100), [`readRedactedLog`](../../../packages/runner/src/commands/output.ts#L175), [`outputRequest`](../../../packages/runner/src/commands/output.ts#L230), [`outputReply`](../../../packages/runner/src/commands/output.ts#L241),
  [`outputPage`](../../../packages/runner/src/commands/output.ts#L254).
- **Methods and local callables** [`append`](../../../packages/runner/src/commands/output.ts#L194), [`lookup`](../../../packages/runner/src/commands/output.ts#L286).
- **Hudson, Pi and local dependencies** `@hudson/protocol/ids`, `@hudson/protocol/rp1`, `@hudson/store/attachments`, `@hudson/store/fs`, `@hudson/store/tables`, `@hudson/store/thread-storage`, [`../rp-link.ts`](../../../packages/runner/src/rp-link.ts), [`./journal.ts`](../../../packages/runner/src/commands/journal.ts).

#### [commands/process.ts](../../../packages/runner/src/commands/process.ts)

- **Exports** [`commandProcess`](../../../packages/runner/src/commands/process.ts#L61), [`witnessedCommandGroup`](../../../packages/runner/src/commands/process.ts#L97), [`startedGroup`](../../../packages/runner/src/commands/process.ts#L110), [`CommandProcesses`](../../../packages/runner/src/commands/process.ts#L137), [`nativeCommandProcesses`](../../../packages/runner/src/commands/process.ts#L147).
- **File-level declarations** [`env`](../../../packages/runner/src/commands/process.ts#L7), [`Member`](../../../packages/runner/src/commands/process.ts#L8), [`Listing`](../../../packages/runner/src/commands/process.ts#L9), [`list`](../../../packages/runner/src/commands/process.ts#L11), [`identity`](../../../packages/runner/src/commands/process.ts#L39), [`sameProcess`](../../../packages/runner/src/commands/process.ts#L55),
  [`signalGroup`](../../../packages/runner/src/commands/process.ts#L87), [`Launch`](../../../packages/runner/src/commands/process.ts#L130).
- **Methods and local callables** [`remaining`](../../../packages/runner/src/commands/process.ts#L98), [`kill`](../../../packages/runner/src/commands/process.ts#L106), [`spawn`](../../../packages/runner/src/commands/process.ts#L155).
- **Hudson, Pi and local dependencies** `@hudson/store/process`, [`./fifo.ts`](../../../packages/runner/src/commands/fifo.ts), [`./pty.ts`](../../../packages/runner/src/commands/pty.ts).

#### [commands/pty.ts](../../../packages/runner/src/commands/pty.ts)

- **Exports** [`spawnCommandTerminal`](../../../packages/runner/src/commands/pty.ts#L6).
- **Methods and local callables** [`save`](../../../packages/runner/src/commands/pty.ts#L16), [`openTerminalProcess`](../../../packages/runner/src/commands/pty.ts#L24), [`data`](../../../packages/runner/src/commands/pty.ts#L29), [`exit`](../../../packages/runner/src/commands/pty.ts#L38), [`write`](../../../packages/runner/src/commands/pty.ts#L78), [`close`](../../../packages/runner/src/commands/pty.ts#L81).
- **Hudson, Pi and local dependencies** [`../git-output.ts`](../../../packages/runner/src/git-output.ts), `@hudson/store/fs`.

#### [commands/shell-word.ts](../../../packages/runner/src/commands/shell-word.ts)

- **Exports** [`shellWord`](../../../packages/runner/src/commands/shell-word.ts#L1).

#### [commands/store-journal.ts](../../../packages/runner/src/commands/store-journal.ts)

- **Exports** [`storedCommandJournal`](../../../packages/runner/src/commands/store-journal.ts#L29), [`attachedCommandJournal`](../../../packages/runner/src/commands/store-journal.ts#L412).
- **File-level declarations** [`Options`](../../../packages/runner/src/commands/store-journal.ts#L27).
- **Methods and local callables** [`finishCheckpoint`](../../../packages/runner/src/commands/store-journal.ts#L51), [`watch`](../../../packages/runner/src/commands/store-journal.ts#L67), [`commandStarted`](../../../packages/runner/src/commands/store-journal.ts#L93), [`captureCheckpoint`](../../../packages/runner/src/commands/store-journal.ts#L98), [`recordStart`](../../../packages/runner/src/commands/store-journal.ts#L106),
  [`recordEnd`](../../../packages/runner/src/commands/store-journal.ts#L157), [`idle`](../../../packages/runner/src/commands/store-journal.ts#L224), [`archived`](../../../packages/runner/src/commands/store-journal.ts#L246), [`inspect`](../../../packages/runner/src/commands/store-journal.ts#L275), [`startOrAttach`](../../../packages/runner/src/commands/store-journal.ts#L278),
  [`follow`](../../../packages/runner/src/commands/store-journal.ts#L290), [`stopGroup`](../../../packages/runner/src/commands/store-journal.ts#L309), [`tail`](../../../packages/runner/src/commands/store-journal.ts#L315), [`prepareReconciliation`](../../../packages/runner/src/commands/store-journal.ts#L323), [`close`](../../../packages/runner/src/commands/store-journal.ts#L369),
  [`stopForExport`](../../../packages/runner/src/commands/store-journal.ts#L393), [`reconcile`](../../../packages/runner/src/commands/store-journal.ts#L405), [`identify`](../../../packages/runner/src/commands/store-journal.ts#L416), [`startOrAttach`](../../../packages/runner/src/commands/store-journal.ts#L417), [`inspect`](../../../packages/runner/src/commands/store-journal.ts#L418),
  [`follow`](../../../packages/runner/src/commands/store-journal.ts#L419), [`writeOnce`](../../../packages/runner/src/commands/store-journal.ts#L420), [`stopGroup`](../../../packages/runner/src/commands/store-journal.ts#L421), [`tail`](../../../packages/runner/src/commands/store-journal.ts#L422).
- **Persisted names, identifiers and wire literals** [`hudson.checkpoint`](../../../packages/runner/src/commands/store-journal.ts#L132).
- **Hudson, Pi and local dependencies** [`./output.ts`](../../../packages/runner/src/commands/output.ts), `@hudson/agent/runtime`, [`./collect.ts`](../../../packages/runner/src/commands/collect.ts), `@hudson/store/attachments`, [`../settings.ts`](../../../packages/runner/src/settings.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@hudson/protocol/ids`, `@hudson/store/thread-storage`, [`../command-checkpoint.ts`](../../../packages/runner/src/command-checkpoint.ts), [`../entry-registry.ts`](../../../packages/runner/src/entry-registry.ts), [`../thread-documents.ts`](../../../packages/runner/src/thread-documents.ts), [`./journal.ts`](../../../packages/runner/src/commands/journal.ts).

#### [commands/wrapper.ts](../../../packages/runner/src/commands/wrapper.ts)

- **Exports** [`WRAPPER`](../../../packages/runner/src/commands/wrapper.ts#L5), [`journalWrapper`](../../../packages/runner/src/commands/wrapper.ts#L6), [`PTY_WRAPPER`](../../../packages/runner/src/commands/wrapper.ts#L16), [`guestCommandWrapper`](../../../packages/runner/src/commands/wrapper.ts#L18), [`boundToolsArguments`](../../../packages/runner/src/commands/wrapper.ts#L26),
  [`commandShell`](../../../packages/runner/src/commands/wrapper.ts#L46), [`wrapperArguments`](../../../packages/runner/src/commands/wrapper.ts#L58).
- **File-level declarations** [`runCommand`](../../../packages/runner/src/commands/wrapper.ts#L3).

### work-runner

#### [work-runner/external-bootstrap.ts](../../../packages/runner/src/work-runner/external-bootstrap.ts)

- **Exports** [`ExternalBootstrapDeps`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L57), [`bootstrapExternalHarness`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L172).
- **File-level declarations** [`resolveExternalBinary`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L140).
- **Methods and local callables** [`canExec`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L146), [`requestExternalInteraction`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L195), [`onAbort`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L254), [`resolveWorkspaceCwd`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L284),
  [`formatExternalMemoryDelta`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L296), [`memoryPrefixForConversation`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L324), [`readBlob`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L381), [`portsForConversation`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L386),
  [`isSealed`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L420), [`currentWorkspace`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L421), [`clockNow`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L433), [`clockNow`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L460), [`checkpoint`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L469),
  [`confirm`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L474), [`ask`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L480), [`accessLevel`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L535), [`browserSignedIn`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L545), [`fetchCredentialToken`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L593),
  [`acquireGovernorLease`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L609), [`reportUsage`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L639), [`renew`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L678), [`release`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L688), [`registerSecretValue`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L699),
  [`requestInteraction`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L704), [`writeBlob`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L712), [`chunks`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L713), [`onTurnComplete`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L728), [`extractEntryText`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L773),
  [`onAfterRun`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L822), [`onRunEnded`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L826), [`flushAppNotices`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L829).
- **Persisted names, identifiers and wire literals** [`memory.standing`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L348), [`memory.standing.external`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L377), [`hudson.input`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L787), [`hudson.wake`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L788),
  [`hudson.message`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L789), [`pi.tool-result`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L790), [`memory.salience`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L805), [`memory.salience.external`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L815),
  [`hudson-external-harness`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L838).
- **Hudson, Pi and local dependencies** [`../external/hudson-mcp-project-documents.ts`](../../../packages/runner/src/external/hudson-mcp-project-documents.ts), [`../project-questions.ts`](../../../packages/runner/src/project-questions.ts),
  `@earendil-works/chord/context`, `@earendil-works/pi-durable`, `@earendil-works/chord/json`, `@hudson/agent/context`, `@hudson/policy/checkpoint`, `@hudson/policy/effect`, `@hudson/protocol/canonical`, `@hudson/protocol/harness`, `@hudson/protocol/ids`, `@hudson/protocol/inference`, `@hudson/protocol/rp1`, `@hudson/shared/clock`, `@hudson/shared/ids`, `@hudson/store/thread-storage`, [`../external/documents.ts`](../../../packages/runner/src/external/documents.ts),
  [`../external/hudson-mcp-tools.ts`](../../../packages/runner/src/external/hudson-mcp-tools.ts), [`../external/mcp-bridge.ts`](../../../packages/runner/src/external/mcp-bridge.ts), [`../external/registry.ts`](../../../packages/runner/src/external/registry.ts), [`../external/rp-orchestration-client.ts`](../../../packages/runner/src/external/rp-orchestration-client.ts), [`../external/task.ts`](../../../packages/runner/src/external/task.ts),
  [`../external/types.ts`](../../../packages/runner/src/external/types.ts), [`../inference-port.ts`](../../../packages/runner/src/inference-port.ts), [`../inference-segments.ts`](../../../packages/runner/src/inference-segments.ts), [`../mounts/channel-mirror.ts`](../../../packages/runner/src/mounts/channel-mirror.ts), [`../external/payments.ts`](../../../packages/runner/src/external/payments.ts),
  [`../payment-screenshots.ts`](../../../packages/runner/src/payment-screenshots.ts), [`../work-broker.ts`](../../../packages/runner/src/work-broker.ts).
- **Schema and registration sites**
  [`defineExtension hudson-external-harness`](../../../packages/runner/src/work-runner/external-bootstrap.ts#L838).

## 3. Exact execution flows and state machines

### Process, registry, and RP/1

1. [`runRunnerCommand`](../../../packages/runner/src/process.ts#L99) combines the caller signal with `runnerInterruption.signal`. [`runRunnerProcess`](../../../packages/runner/src/process.ts#L25) handles `--maint`, validates the single JSON stdin record, checks runtime and directory identity, and calls `startThread`. A `fork-copy` maintenance boot is translated into a work record with a maintenance hello. [`startThread`](../../../packages/runner/src/start-thread.ts) lazily imports work or view. View mode can pass a promoted peer to the work path in the same process. Native runtime enforces the Bun revision and launch environment, then registers Bun OAuth flows. [Runtime](../../../packages/runner/src/runtime.ts), [boot schemas](../../../packages/runner/src/spawn-record.ts), [view promotion](../../../packages/runner/src/view-runner.ts), [signal handling](../../../packages/runner/src/interruption.ts), [exit codes](../../../packages/runner/src/exit-codes.ts)
2. [`runWork`](../../../packages/runner/src/work-runner.ts#L327) binds the store, workspace root, stock or injected workspace implementation, mounted features, role, inference routes, policy/broker client, commands, and project transport. Boot and activation can hold Pi phase entry. The policy setup and initial Pin/Agent/Provider records select the native model and prompt. External harness documents select the external bootstrap and run adapter. [Native bindings](../../../packages/runner/src/native-thread-bindings.ts), [role binding](../../../packages/runner/src/staff-role.ts), [external bootstrap](../../../packages/runner/src/work-runner/external-bootstrap.ts)
3. [`createRunnerRegistry`](../../../packages/runner/src/runner.ts#L67) builds validators and replay hooks, installs checkpoint retention before `hudson-core`, then installs supplied extensions, checkpoint placement when applicable, and the prompt extension if none exists. The core adds move and timer tasks, boundary hooks, reasoning-content filtering, optional durable inference retry, and optional pre-compaction pin handling. [`openRunnerHarness`](../../../packages/runner/src/runner.ts#L121) binds the runtime tool registry before `Harness.open`, wraps it with admission or checkpoint recovery as applicable, and registers the conversation creation transaction: core requirement, Hudson thread record, initial prompt pin, caller hook. Preserve registry order, extension-name uniqueness, and conversation initialization order. [Creation core](../../../packages/runner/src/creation-core.ts), [thread documents](../../../packages/runner/src/thread-documents.ts), [result registry](../../../packages/runner/src/result-registry.ts)
4. [`openStoredRunner`](../../../packages/runner/src/runner.ts#L168) binds storage/model lifecycle, opens the held or ordinary Pi storage, rebuilds the thread document, attaches and recovers checkpoint receipts, and exposes admitted mutations plus a read-only reopen path for shutdown reporting. [`workAdmission`](../../../packages/runner/src/work-admission.ts) wraps exact Pi phases with holding/release, phase-scoped prefix state, native entry stamping, request size checks, and tool replay intent. It checks Pi's task signal before and after the hold and the pre-phase callback. The forced-deadline race rejects only when the task and deadline signals have both aborted.
5. [`RunnerLink`](../../../packages/runner/src/rp-link.ts) handles RP/1 frames and calls, faults, cancellation, and replies. [`DaemonSession`](../../../packages/runner/src/daemon-session.ts) owns readiness and redial. [`runWork`](../../../packages/runner/src/work-runner.ts#L3380) sends `runner.hello` with the spawn secret, runner and thread IDs, mode, process identity, supported RP/features, writer epoch, placement epoch, wake, and summary. The response must pick an offered RP version and name the boot daemon or a verified adopting daemon. Feature negotiation gates addressed forwarding and continue. The accepted response restores policy state and subscriptions and carries the held flag. An initial hello and a reconnect have distinct admission and replay paths. [Daemon identity](../../../packages/runner/src/daemon-identity.ts), [forward envelope](../../../packages/runner/src/forwarded-invocation.ts), [delivery wire](../../../packages/host/src/runners/delivery-wire.ts)
6. Work reserves idle tickets for activity and mutations. The delivery promise chain serializes deliveries, resume, continue, forwarded withdrawal, configured mounted mutations, rewind, patch, configuration, compaction, export, workspace restore, and review dispatch/dismissal. The chain moves forward on either success or error. The ticket release travels back with the result so the RPC reply can finish before idle teardown. During closing/unload, `thread.deliver` replies with one `closed` result per decoded item. The ordered batch returns a result for each item, marks the feed dirty, and starts prepared work after successful eligible delivery. [RPC dispatch](../../../packages/runner/src/work-runner.ts#L2520), [delivery loop](../../../packages/runner/src/work-runner.ts#L2948), [reservation and hello](../../../packages/runner/src/work-runner.ts#L3380), [subscriptions](../../../packages/runner/src/subscriptions.ts), [activity feed](../../../packages/runner/src/activity-feed.ts)

### Native turn lifecycle

The executable state machine spans the Pi submission row, inbox, `LiveDoc`, generation task checkpoint and scheduler state, and Hudson's projected activity. The user-facing progression covers queued, starting, streaming, tool calls, waiting for input, compacting, and terminal outcomes. The table identifies where each condition actually lives. The ten Pi harness source files linked here were compared byte for byte with `sourcesContent` in the installed 1.5.2 source maps. [Pi live state](../../../.reference/pi/packages/durable/src/harness/live.ts), [Pi generation](../../../.reference/pi/packages/durable/src/harness/generation.ts), [Hudson activity summary](../../../packages/runner/src/activity-summary.ts)

| Condition | Durable transition and exact source |
| --- | --- |
| Queued or placed | [`admitSubmission`](../../../.reference/pi/packages/durable/src/harness/submissions.ts#L220) validates the input entry and deduplicates each conversation request ID, with type checking. An idle input appends its user entry, creates a placed submission, and calls `startRun` in the same transaction. A busy input normally creates a queued submission and an `InboxDoc` item. Idle admission with a backlog passes through a final boundary. The `continue` variant is placed without an input entry, rejects while busy, and carries the failed run's first entry and the previously queued inputs selected at the boundary. Display-only writes bypass the inbox unless a reset is queued. |
| Starting | [`startRun`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1344) creates conversation-owned `pi.generation` v3 with checkpoint `prepare`, attempt 1, and records task ID, placed input IDs, turn count 0, and optional first entry in `pi.live.run`. `prepare` resolves agent, model, thinking level, settings, environment and positional sections. The last non-system message must be user input or a tool result. A missing model or answerable context settles without a provider request. It may wait on blocking threshold compaction or start background compaction. It commits positional `pi.system` entries and a `request` checkpoint with model, options, thinking level, cutoff, attempt, and compaction linkage. |
| Streaming or deferred | The `request` phase materializes context at the cutoff, runs sequential `beforeRequest` replacements, and builds the provider request. Provider-payload hooks can alter the wire payload. The durable `pi.live.generation` holds attempt, throttled partial, retry, or deferred state. A deferred response stores its handle, model, cutoff and next-poll time, sleeps durably, and polls the same handle. Terminal messages pass `afterResponse` except deferred responses that schedule another poll first. [`streamResponse`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L761), [`classify`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L829), [`providerPayload`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L740) |
| Tool calls | The assistant reply and usage, tool slots, turn count, tool tasks, and wait checkpoint are committed together. Slots stay in provider call order. Parallel mode waits for all started tasks, sequential mode creates the next child from the persisted pending suffix. Unoffered slots remain flagged across restarts. Tools can schedule nested tools or sleep on signals. Tool results and control are distinct. `afterTools` can schedule durable tasks such as the tools-boundary coordination hook. On round end, add-tool requests are collected in call order, the last handoff wins, and termination requires all calls to ask for it unless an `afterTools` task asks. Max turns fails the run after the round, leaving results for continue. [`startToolRound`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1159), [`endToolRound`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1247), [Pi tool task](../../../.reference/pi/packages/durable/src/harness/tool.ts), [Hudson tools boundary](../../../packages/runner/src/move-rpc.ts#L111) |
| Waiting on input, a decision, or an owner | An active run can own a sleeping tool, so a queued steer alone does not imply the model is at an inbox boundary. Hudson can signal a waiting question tool when a later submission arrives. Interactions use revisioned rows and registered signal tokens, with signal key and value validation, delivery receipts, expiry and reconciliation. Inference authentication, budget and usage holds have separate resume tokens. [Input arrival bridge](../../../packages/runner/src/input-arrivals.ts), [interaction runtime](../../../packages/runner/src/interactions.ts), [registered signals](../../../packages/runner/src/signals.ts), [inference retry](../../../packages/runner/src/inference-retry.ts), [drain readiness](../../../packages/runner/src/runner-drain.ts) |
| Compaction and retry | A request can start one linked overflow compaction when a cut is available. Blocking compaction requires a successful outcome before the retry where applicable. The `retry` checkpoint persists attempt, deadline, and optional poll state. On wake it either retries `prepare` or resumes the stored deferred poll. Background, idle and manual compaction have separate scheduling. [Pi failure and retry](../../../.reference/pi/packages/durable/src/harness/generation.ts#L555), [Pi compaction](../../../.reference/pi/packages/durable/src/harness/compaction.ts), [Hudson compaction](#prompt-inference-and-compaction) |
| Answer, yield, after-run | An answer can schedule `onYield` work before settling its inputs. `yield` keeps those inputs open, waits all-settled, and selects the first valid continuation in task order. A valid continuation can proceed when the inbox has neither a queued user item nor a reset. It appends new user context, resets the turn count, and hands over the same run. Otherwise finish settles inputs against the committed answer. When `afterRun` hooks request work, `finish` creates children and `drain` waits all-settled. `LiveDoc.run.afterRun` keeps the conversation busy with inputs already settled. Final boundary admission can start a distinct run. [Answer and yield](../../../.reference/pi/packages/durable/src/harness/generation.ts#L933), [hold and hook tasks](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1036), [drain and final boundary](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1107) |
| Terminal or superseded | Pi's successful submission outcome is `done`. Unanswered reasons are `model_error`, `no_model`, `aborted`, `reset`, `faulted`, `orphaned`, `interrupted`, `restart_limit`, `nothing_to_answer`, `turn_limit`. Failure queue handling uses `afterFailedRun` for model error, no model, interruption, restart limit, nothing to answer, and turn limit. The default is `keep`, with `withdraw` and `continue` available. Terminating one generation task can hand over the same run and its submissions to another task. [`endRun`](../../../.reference/pi/packages/durable/src/harness/live.ts#L298), [failure disposition](../../../.reference/pi/packages/durable/src/harness/generation.ts#L702), [handover](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1367) |
| Hudson receipt and audit | [`startRunAudit`](../../../packages/runner/src/run-end.ts) moves its baseline to the new generation task if the same run is handed over, preserves applicable worker and memory evidence, and emits `hudson.run_end` once the run ends. It writes the Pi failure reason or `answered`, first entry, timing, turn count, usage deltas, and optional checkpoint/worker/memory evidence. Receipts and worker progress have their own outboxes and replay keys. [`threadReceipts`](../../../packages/runner/src/thread-receipts.ts), [progress outbox](../../../packages/runner/src/progress-outbox.ts), [submission watch](../../../packages/runner/src/submission-watch.ts) |

The projection computes `streaming` from a committed generation partial with neither retry nor deferred state. It computes `tool` from pending or running top-level or nested slots, `compacting` from live compaction entries, and `retrying` from generation or compaction backoff. These flags can overlap. Owner attention, queued work, and durable sleeping tasks are read separately. [Projected activity](../../../packages/runner/src/activity-summary.ts#L163), [stored activity](../../../packages/runner/src/stored-activity-summary.ts)

### Steers, queued messages, and cancellation

1. **Wire format.** RP/1 carries native steering in `thread.deliver`, with `kind: "input" | "message" | "wake"`, `requestId`, authenticated `sender`, optional `receipt: "settled"`, and an input payload containing optional `conversationId`, `content`, `data`, `uploads`, `whenBusy: "steer" | "followUp"`, and optional `onAbort`. The batch can put payloads inline or in a framed body with `body: "payloads"`. Applied or duplicate replies carry a `submissionId` and `placed: "run" | "steer" | "followUp"`. External review can add a held result and review ID. Preserve the distinction between the wire placement classification and the Pi submission row's current status. [RP schemas](../../../packages/protocol/src/rp1/deliveries.ts), [payload codec](../../../packages/runner/src/delivery-codec.ts), [work receiver](../../../packages/runner/src/work-runner.ts#L2948)
2. **Admission.** [`applyRunnerDelivery`](../../../packages/runner/src/deliver.ts#L401) resolves or creates the conversation as allowed, prepares settlement receipts, stages owner skill rendering and attachments, registers blobs, and applies ingress provenance and standing-memory decisions. Device input checks the active branch in the transaction. `commitEntry` deduplicates by request ID, verifies kind, and reads existing entry or native/external inbox metadata for the duplicate placement result. For an addressed service command with `data.type === "steer"` and a string `commandId`, the thread must match and the active run must match the exact `entry:<first>` or `task:<taskId>` identifier. Missing, idle, replaced, or after-run targets return `stale_target`, and a different thread returns `wrong_target`. Native delivery labels an idle input `run`, an ordinary busy steer `steer`, and all remaining busy inputs `followUp`, including a requested steer during `afterRun`. It passes the effective busy mode to Pi. The direct `admitRunnerInput` helper stamps its own delivery classification and passes its original draft to `submitToConversation`. Preserve the distinction when consolidating ingress paths. Device-style input defaults to withdrawal on abort. Service message and wake default to keep. [`commitEntry`](../../../packages/runner/src/deliver.ts#L121), [internal submission helper](../../../packages/runner/src/run-state.ts)
3. **Placement.** `InboxDoc` persists the mode, content, attributed entry, and keep flag in submission-ID order. Default `steeringMode` and `followUpMode` are each `one-at-a-time`. Either can be set to `all`. `applyBoundary` places every write before users. It then places the selected users in original queue order across both categories. A post-tool boundary normally selects steers only. A final boundary also considers follow-ups, and a queued self-head write upgrades post-tools to final. Later head writes that point outside the new active range settle as stale. A normal post-tool steer appends user input after the tool results, joins `LiveRun.inputs`, and is answered by further generation under the same run. It does not signal provider cancellation or preempt already planned tool calls. At final, the selected submissions can start a new run. A queued reset makes the prior run unanswered with reason `reset` and can start a fresh run with the selected inputs. [Pi queue defaults](../../../.reference/pi/packages/durable/src/harness/agent.ts#L83), [`applyBoundary`](../../../.reference/pi/packages/durable/src/harness/inbox.ts#L80), [Pi post-tool handover](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1247)
4. **Wake effects.** Eligible placed or queued deliveries cancel an idle compaction alarm. Non-`run` deliveries call `relayInputArrival`, whose durable question-wait condition requires an unnotified waiter owned by a smaller submission ID. Startup scans sleeping tasks registered for that token and repairs missed notifications. Receipt projection treats steers differently when finding a submission's run start. [Input arrivals](../../../packages/runner/src/input-arrivals.ts), [alarm cancellation](../../../packages/runner/src/idle-compaction.ts), [run association](../../../packages/runner/src/thread-receipts.ts)
5. **Queue send-now.** The client owns this operation. It persists stable withdrawal and resubmission IDs plus the `withdraw` or `apply` stage. It removes an unsent outbox entry atomically with the stage change when possible. Otherwise it waits for confirmed `thread.withdraw` and stops on `already_placed`. It resubmits the original text and attachments under the new request ID as `steer`, or as `followUp` if any attachment is an image. This gives the new submission a new queue position. Forwarded runner withdrawal only acts on a queued record and removes it in the same commit as its unanswered/aborted settlement. [Client queue action](../../../packages/client/src/thread/composer/queue-actions.ts), [forwarded task mutation](../../../packages/runner/src/forwarded-tasks.ts), [direct withdrawal](../../../packages/runner/src/work-runner.ts#L2891)
6. **Explicit interrupt.** `kind: "abort"` on `thread.deliver` carries the actor, queue policy, and optional run and conversation. The named run check is against the raw string of `LiveRun.first`. The transaction writes a `hudson.interrupt` receipt, queue removals, pending task IDs, and optional owned-command scope through the current transcript entry. `queue: "keep"` targets the current generation and drops affected queued inputs without `onAbort: "keep"`. `queue: "withdraw"` scans live tasks and queued inputs across conversations and withdraws queued inputs even if individually marked keep. Queued Pi writes survive. Replay validates the original actor, run, queue choice and optional conversation. After commit, `applyPending` marks Pi tasks, waits where required, stops scoped commands, and clears the persisted pending record. Recovery repeats this work if the process died between these steps. For one tool, `thread.tool.stop` has its own forwarded receipt and task selection. The external adapter gets a best-effort interrupt callback. [`commitInterrupt`](../../../packages/runner/src/interrupt.ts#L103), [`applyPending`](../../../packages/runner/src/interrupt.ts#L187), [tool stop and recovery](../../../packages/runner/src/interrupt.ts#L218), [command ownership](../../../packages/runner/src/stop-commands.ts)
7. **External handoff.** `submitToConversation` and `commitEntry` delegate inputs to external admission when a harness document selects an external vendor. External writes can still use Pi. The external inbox has its own placement, owner-review, session and steering semantics. The external run drains eligible steers only if the driver exposes mid-turn steering, applies interactive-only human verification, and serializes driver calls. Codex's driver uses its vendor `turn/steer` RPC. Preserve vendor-specific adapter behavior with the external shard. [External admission](../../../packages/runner/src/external/admission.ts), [external drain](../../../packages/runner/src/external/task.ts#L621), [Codex steer](../../../packages/runner/src/external/drivers/codex/index.ts#L847)

### Prompt, inference, and compaction

- **Initial prompt.** [`currentPrompt` and the initial prompt binding](../../../packages/runner/src/work-runner.ts#L1518) reconstruct the prompt from the live conversation, stored settings, previous prompt and inference pins, effective resident/script/discovered mount, and restored or evicted tools. Keep the append/filter ordering of the resident baseline, discoveries, tools subject to memory or subscription, and disabled scripting. Recompose calls the actual agent composer and preserves the previous `hudson.role` section when present. [Prompt composition owner](../../../packages/agent/src/prompt), [runner workspace](../../../packages/runner/src/runner-workspace.ts), [catalogue and projection](../../../packages/runner/src/runner-workspace-catalogue.ts), [prompt and inference pin RPC](../../../packages/runner/src/pin-writer-rpc.ts)
- **Role and operational context.** The live role entry points are `staffStartup`, `refreshStaffRole`, `managerRole`, `managerMount`, `initialiseManager`, `deliverManagerSetup`, and `scheduledThreadStartup`. The writer also has the chief routing assembly and the standing-memory and project assignment admission paths. Standing memory escapes closing tags and tracks stored version changes. Chief routing writes its rendered structured header and selected context into the delivery. Model-facing operational notices use `hudsonEntry` plus an explicit model payload when intended. Inspect the exact templates at source anchors, including move/restore, restart, interrupt, owner, machine, timer, checks, review, workspace status and handoff. Preserve role, text, delimiters, ordering, timestamp source, identity/provenance fields, and participation in the model stream. [Staff startup](../../../packages/runner/src/staff-startup.ts), [staff role](../../../packages/runner/src/staff-role.ts), [manager startup](../../../packages/runner/src/manager-startup.ts), [scheduled startup](../../../packages/runner/src/scheduled-thread-startup.ts), [standing memory and chief routing](../../../packages/runner/src/work-runner.ts#L2107), [entry schemas](../../../packages/runner/src/entry-registry.ts), [entry writes and attribution](../../../packages/runner/src/entry-origins.ts)
- **Positional rendering.** Pi's `renderSections`, `replaySections`, and `planSystemEntries` reconstruct shown sections, render the desired versions, and emit positional changes and tools with model context. Preserve the entry cutoff, order, and resulting provider messages, including previous section revisions, tool schemas and labels, and cache prefix. `prefixBoundary.phase` binds phase-local models via async context. It applies catalogue notices, placed prefix epochs and pending pins at the correct generation prepare boundary subject to head/pin checks. Changing model can initiate the stored reasoning boundary. `projectPinEpoch`, `restoreConversationSettings`, and `filterPinReasoning` cover projection, reopen, and provider-facing reasoning compatibility. [Pi prompt rendering](../../../.reference/pi/packages/durable/src/harness/prompt.ts), [context reconstruction](../../../.reference/pi/packages/durable/src/harness/context.ts), [prefix boundary](../../../packages/runner/src/prefix-boundary.ts), [pin authority](../../../packages/runner/src/thread-settings-authority.ts), [reasoning filter](../../../packages/runner/src/pin-writer-rpc.ts)
- **Request sizing and provider holds.** `sizeCheckedRequest` inspects the actual cutoff context, uses calibration and the negotiated compression capability, and handles the pre-send oversize path. Inference ports carry routing, auth, context feedback and lease work over RP/1. `durableInferenceRetry` handles qualifying responses before normal Pi classification advances, with distinct authentication, budget and usage-limit holds and recovery. Route and segment acquisition, release, hold reconciliation, cache observations and journal acknowledgements carry persisted identity. [Request sizing](../../../packages/runner/src/request-compaction.ts), [inference ports](../../../packages/runner/src/inference-port.ts), [inference retry](../../../packages/runner/src/inference-retry.ts), [segments](../../../packages/runner/src/inference-segments.ts), [usage](../../../packages/runner/src/inference-usage.ts), [cache cost](../../../packages/runner/src/cache-cost.ts), [runner defaults](../../../packages/runner/src/settings.ts)
- **Compaction admission.** Native Pi can schedule threshold/overflow tasks in generation. `requestConversationCompaction` and `requestDiscoveryCompaction` handle discovery requests. Cold admission and coordinator context refresh use `wakeCompaction.beforeRequest` and `refreshCoordinator`. The pending refresh, notice, and applied receipt survive retries. `idleCompactionExtension` uses durable idle-alarm task/documents and cancels on admitted input. Forwarded manual compaction requires the active native conversation and rejects when held, running, or already compacting. Its manual notice, origin mapping and task status share the admission transaction. The direct path in `runWork` also supports manual instructions. [Pi compaction](../../../.reference/pi/packages/durable/src/harness/compaction.ts), [discovery](../../../packages/runner/src/discovery-compaction.ts), [wake](../../../packages/runner/src/wake-compaction.ts), [idle](../../../packages/runner/src/idle-compaction.ts), [forwarded commands](../../../packages/runner/src/forwarded-tasks.ts), [direct compact](../../../packages/runner/src/work-runner.ts#L3096)
- **Summary and pin placement.** `workCheckpoint` reads durable context, workspace and settings, prior assignment/corrections, command evidence, capabilities, and cost/calibration, resolves the checkpoint model/route, and hands them to the agent checkpoint implementation. A stored send response is reused at its checkpoint lease key. `preReturnPin` records `hudson.compaction-base-epoch`, memoizes the produced summary, pin, and `firstKept` under `hudson.compaction-pin-result`, and requires an exact one-epoch advance. It commits the script mount and pin only while the current document still matches the base epoch, and stages receipt-only placement for the same task and cut. A changed cut or explicit overflow/recovery-required memo causes `checkedBuiltinSummary` to record a failed compaction rather than materialize the saved answer against a different cut. An observer recovers and projects placed checkpoint receipts. On boot, the writer joins interrupted compactions with saved response or pin memos before selected new work. [Checkpoint services](../../../packages/runner/src/work-checkpoint.ts), [pin memos and validation](../../../packages/runner/src/prompt-pin.ts), [receipt observer](../../../packages/runner/src/checkpoint-receipts.ts), [compaction recovery join](../../../packages/runner/src/work-runner.ts#L3832)
- **Context changes distinct from compaction.** Queue resets and tool handoffs create new active ranges. Branch selection, file restore, context-dirty projection, explicit setting changes, and maintenance-child context use separate records and eligibility checks. Keep model-view changes distinct from display-only entry writes and projected light transcript changes. [Settings and configuration](../../../packages/runner/src/thread-configure.ts), [memory maintenance](../../../packages/runner/src/thread-maintenance.ts), [tool registry replay](../../../packages/runner/src/tool-replay-intent.ts), [light/full transcript projection](../../../packages/runner/src/light-entry.ts)

### Model-facing content and signal sources

Model-facing text is part of the interface. The file index links the builders. The routes below identify which entry or provider request each builder affects.

| Source | Preserve these inputs and destinations |
| --- | --- |
| Native input and skill | `applyRunnerDelivery` assembles multipart text and rendered owner-only skills, then prepares supported attachments and attribution. Its entry distinguishes input, message, or wake, records source access, sender, delivery and attachment references, and forwards the prepared content into Pi. `run-state.ts` also admits internal inputs. [Delivery](../../../packages/runner/src/deliver.ts#L401), [internal input](../../../packages/runner/src/run-state.ts), [ingress entry stamping](../../../packages/runner/src/entry-origins.ts) |
| Continue | `continueThread` uses the forwarded receipt. On native Pi, an eligible latest length-limited assistant answer with text, no tool calls, and no queued items gets a `hudson.continue` input with its answer entry ID. Otherwise it submits Pi continue. The external adapter turns the request into text explicitly. Preserve the two literal continuation prompts in this file and `submitToConversation`, their distinct metadata, and busy/owner-review behavior. [Forwarded continue](../../../packages/runner/src/forwarded-continue.ts), [internal continue adapter](../../../packages/runner/src/run-state.ts) |
| Standing and role context | Preserve pinned prompt sections, worker and project role documents, duty and role correction notices, standing-memory version checks and routing markup, manager setup, and scheduled or staff startup. A policy fragment can appear as a system message and an attributed `hudson.fragment`. Workspace status can inject a system fragment on a new status boundary. [Role corrections](../../../packages/runner/src/staff-role.ts#L36), [manager setup](../../../packages/runner/src/manager-startup.ts), [scheduled setup](../../../packages/runner/src/scheduled-thread-startup.ts), [worker setup](../../../packages/runner/src/staff-startup.ts), [policy fragment](../../../packages/runner/src/policy-fragment.ts), [workspace context](../../../packages/runner/src/workspace-status.ts#L301) |
| System and user notices | Preserve machine facts and interrupted sessions, model-pin change, memory limit, context refresh, crash restart, move/restore, command completion, rewind/fork, and after-run check outcomes. Inspect the actual entry construction to identify display-only data versus a system/user model message. [Machine notice](../../../packages/runner/src/machine-notice.ts), [pin change](../../../packages/runner/src/pin-writer-rpc.ts#L160), [memory limit](../../../packages/runner/src/memory-limit.ts), [wake content](../../../packages/runner/src/wake-compaction.ts), [restart](../../../packages/runner/src/restart-notice.ts), [activation notice](../../../packages/runner/src/activation.ts#L162), [workspace restore](../../../packages/runner/src/workspace-restored.ts), [command notice](../../../packages/runner/src/stock-command-runtime.ts#L248), [owner notice](../../../packages/runner/src/owner-notice.ts) |
| Auxiliary model jobs | Standing-grant review builds a system instruction and canonical JSON owner/proposal evidence. Message-judge model transport and the chief routing decision have their own inference class, payload, deadline, trace, results and failure paths. Memory maintenance uses purpose-specific prompts, restricted `memory_apply` registration and recorded results. [Standing grant](../../../packages/runner/src/standing-grant-review.ts), [message judge](../../../packages/runner/src/message-judge.ts), [model transport](../../../packages/runner/src/message-judge-model.ts), [chief routing](../../../packages/runner/src/work-runner.ts#L2178), [maintenance](../../../packages/runner/src/thread-maintenance.ts) |
| Timer wake | `hudson.timer` persists the next due time, prior submission, and occurrence and uses a deterministic `timer:<id>:<occurrence>` request key. An older queued/placed occurrence affects recurrence. A one-shot queued behind active work can sleep until the six-hour queue limit and write an expiry entry if still queued. Wake includes the exact generated prompt, ingress scheduler evidence, and native/external route. Rewind transfer revalidates what can be carried, queued occurrence state, and old task retirement. [Timer task](../../../packages/runner/src/thread-timers.ts#L163), [rewind transfer](../../../packages/runner/src/thread-timers.ts#L422) |
| Interaction and tool waiting | `createInteractions.answer` checks answer ID, row/version, audience, expiry and validated resolution. It records the answer before `finish` marks delivery. That delivery may apply plan decisions, use a keyed Pi signal, deliver a broker form, or submit an attributed question-answer notice, depending on the row. `prepareRepair` replays unresolved delivery work. Project questions use their own keys, durable tasks, receipts, and resolution correlation. [Interaction](../../../packages/runner/src/interactions.ts#L284), [project question](../../../packages/runner/src/project-questions.ts), [project receipts](../../../packages/runner/src/project-interaction-receipts.ts), [signal names](../../../packages/runner/src/signals.ts) |

### Rewind, branch, regenerate, fork, and restore

1. [`createRewindRpc`](../../../packages/runner/src/forwarded-rewind-rpc.ts) validates the invocation and selects preview or write. [`readRewindPoint`](../../../packages/runner/src/forwarded-rewind-point.ts) resolves the current branch, target and previous entry, text/attachments, historical workspace, and checkpoint. [`deriveRewindEffects`](../../../packages/runner/src/forwarded-rewind-effects.ts) reconstructs side-effect summaries with tool classifiers, call/results and scripting/nested evidence, reports omissions, and limits output. Preview uses the same source facts and classifier. [Preview](../../../packages/runner/src/forwarded-rewind-view.ts)
2. [`createRewindWriter`](../../../packages/runner/src/forwarded-rewind-write.ts#L46) serializes writes. Replay matches request ID, source, target, mode, activation choice, edit digest, and restore choice. A matching request resumes the finishing step, conflicting material is rejected. It checks current branch or the permitted visible sibling, requires a user entry except for branch mode, prepares edits with attachment/ingress handling, and checks restore availability. Activation stops owned commands where wired and aborts the conversation that was active. Effect inspection and optional workspace restore precede fork initialization. [Edit preparation](../../../packages/runner/src/forwarded-rewind-edit.ts), [runner integration](../../../packages/runner/src/forwarded-rewind-install.ts)
3. Branch and regenerate fork at the target. Rewind and edit fork at the previous entry or create a fresh conversation with historical AgentDoc state when no prior entry exists. The initialization transaction rechecks the active conversation, applies inherited provider session when enabled and eligible, transfers eligible timers, records the rewind receipt and active-branch change, and appends the exact model-visible rewind notice and its structured effects/restore metadata. Branching at an assistant entry with tool calls omits that notice. A separate vendor rewind attempt keeps or clears the copied native session linkage. The finishing step aborts retired timers and idempotently submits the edited input or Pi continue if needed. Plain rewind returns the original text and attachments. [Branch initialization and finish](../../../packages/runner/src/forwarded-rewind-write.ts#L190), [timer transfer](../../../packages/runner/src/thread-timers.ts), [branch projections](../../../packages/runner/src/branches.ts), [branch selection](../../../packages/runner/src/switch-branch.ts)
4. **Fork a thread.** The fork runner sanitizes the copied database before creating the selected destination branch. It resolves destination CWD against the copied binding, aborts ownerless copied runs including background work, reconfigures CWD, resets Hudson usage with its inherited entry floor, retires copied project seat/outbox, and clears source control, pending thread outbox, and timers. `finishFork` switches to the destination conversation, hides siblings, records the forked thread ID, and appends the model-visible fork instruction. Entry zero uses an empty-source check and initializes the existing empty conversation. [Copy sanitation](../../../packages/runner/src/fork-copy.ts#L44), [fork completion](../../../packages/runner/src/fork-copy.ts#L105)
5. **File restore and custody restore.** Rewind file restore uses the historical checkpoint and returns restored, removed, skipped owner edits, and pre-restore evidence. `recordWorkspaceRestored` handles the separate daemon callback and records its own request-keyed notice. Host/database restore and move have independent custody proof, placement epoch, activation intent, paths, carried inputs, notices, and activation receipts. `restoreActivation` constructs the restore activation evidence, `runSetEpoch` authenticates against the closed-state projection before the new epoch is published, and `applyActivation` rewrites eligible paths, replays carry, and delivers migration or restore notices before ordinary work. [Workspace restore callback](../../../packages/runner/src/workspace-restored.ts), [restore export](../../../packages/runner/src/restore-export.ts), [set epoch](../../../packages/runner/src/set-epoch.ts), [move RPC](../../../packages/runner/src/move-rpc.ts), [activation](../../../packages/runner/src/activation.ts)

### Workspace, tools, checkpoints, review, and publication

- **Tool wiring.** [`createRunnerWorkspace`](../../../packages/runner/src/runner-workspace.ts#L135) composes stock/environment or injected execution, projected tools, repository preparation/publication, LSP, checkout changes, approvals, broker and registry. `tool-origins` and `entry-origins` bind results to the exact call/entry. `createResultRegistry` keeps registered result effects and Pi tool completion/recovery in place. `toolReplayPhase` records an intent and uses the resolved tool revision/classifier, including argument-specific replay handling. `toolReplayPhase` resolves the selected model or nested call, stores `hudsonReplay` with the execute checkpoint, and projects the chosen policy as Pi replay semantics. The phase restores the original runtime methods in its finalizer. Trace catalogued versus code-mode tools, pinned and discovered cards, policy and held action lifecycles, patch/file proof, and all receipt paths through these owners. [Workspace tools](../../../packages/runner/src/tools-workspace.ts), [catalogue](../../../packages/runner/src/runner-workspace-catalogue.ts), [stock environment](../../../packages/runner/src/stock-environment.ts), [work broker](../../../packages/runner/src/work-broker.ts), [policy hooks](../../../packages/runner/src/stock-policy-hooks.ts), [held actions](../../../packages/runner/src/stock-held-actions.ts), [origin](../../../packages/runner/src/tool-origins.ts), [replay intent](../../../packages/runner/src/tool-replay-intent.ts), [result effect](../../../packages/runner/src/registered-result-effect.ts), [tool effect records](../../../packages/runner/src/tool-effects.ts)
- **Pre-run file checkpoint.** A new run on an eligible bound workspace obtains a deterministic `workspaceRequestId` from thread, binding, conversation, operation, and cause. `commitEntry` captures outside the Pi writer and retries the admission transaction with the head it observed. It updates the workspace document and input metadata only if the run still qualifies and the head matches. Unavailability clears the stored checkpoint and records the explicit reason. Steers and follow-ups use the busy path. `captureWorkspaceCheckpoint` calls `workspace.checkpoint` and projects the commit, seq, base, skipped files, tree and timestamp. [Admission and capture loop](../../../packages/runner/src/deliver.ts#L121), [workspace checkpoint wire](../../../packages/runner/src/workspace-checkpoint.ts)
- **Pre-action and post-run file checkpoints.** The journal captures and persists pre-action metadata before spawning the command. The stored journal joins command start with the matching durable pre-action entry when that capture is available or unavailable, with a separate observed-command path. Command completion records undo/checkpoint evidence. `postRunCheckpointExtension` schedules a durable `afterRun` task, stores the capture request identity before sending, retries only the disconnected path, memoizes successful captures, and emits a deduplicated `hudson.checkpoint` entry plus done submission. A capture sequence cannot replace a newer checkpoint. `previousTree` is included on a changed tree. The run audit can surface that checkpoint through the progress outbox. [Command checkpoint](../../../packages/runner/src/command-checkpoint.ts), [stored command start](../../../packages/runner/src/commands/store-journal.ts#L106), [post-run checkpoint](../../../packages/runner/src/post-run-checkpoint.ts), [audit](../../../packages/runner/src/run-end.ts)
- **Actions and checks.** `boundWorkspaceSetup` resolves the conversation binding and journal, and authorizes setup execution through the workspace environment. `workspaceActions` reads configured named actions and persists handles and owner conversation in `workspaceActionsDocument`. Handle operations route through the same bound journal. `workspaceChecks` runs matching checks in config order and uses changed-file globs. An after-edit check with no matching changed paths is skipped. Checks are blocking journal commands with a 900-second timeout, and reports preserve the 40-line/32,000-byte tail. The after-turn task gets paths from the run entry range and emits a deduplicated model-visible failure notice. Before-publish returns a stage receipt even for no configured checks, with unavailable binding and failed checks reported distinctly. [Setup](../../../packages/runner/src/workspace-setup.ts), [actions](../../../packages/runner/src/workspace-actions.ts), [checks](../../../packages/runner/src/workspace-checks.ts), [after-turn task](../../../packages/runner/src/after-run-checks.ts)
- **LSP.** `workspaceLanguageServers` selects the workspace config and server by file, keys a server by root, name, command and policy revision, initializes JSON-RPC, and owns shutdown and cancellation. Document text opens once then changes with versions. Pull diagnostics or the push notification path, per-file synchronization, and protocol cancellations matter to visible results. The edit diagnostic comparison uses a multiset keyed by code/source/message/severity and reports only newly introduced occurrences, with source coordinates. `code_intel` resolves real paths within the workspace, converts one-based positions, returns definition/reference/hover/symbol/rename results through typed parsing and path/credential scrubbing, and previews rename edits. Preserve the result caps, abort handling and no-server/error outputs. [Server transport](../../../packages/runner/src/workspace-lsp.ts#L65), [server selection](../../../packages/runner/src/workspace-lsp.ts#L246), [comparison and tool](../../../packages/runner/src/workspace-lsp.ts#L332)
- **SCM, review, and publication.** `stockPublication.binding` resolves the exact stored binding, validates remote status or local Git configuration, and derives repository, branch/base, isolation, publish/merge/watch settings, and scoped process privileges. Written paths come from stored write proof, normalize relative to the checkout, deduplicate and reject outside paths, Git internals, or NULs. `createGitPublishHost` is the agent SCM implementation behind the runner ports. `workspacePublishReviews.forTree` checks binding/repository/thread identity and current project seat, resolves off/advise/require policy, and reviews that exact tree. Change request tools delegate read/write/watch through `stockChangeRequests` with persisted watch state, projected forge identity, and sweeps. Workspace status/diff preserves the run checkpoint and active-branch context. [Publication binding and tools](../../../packages/runner/src/workspace-publication.ts), [review policy](../../../packages/runner/src/workspace-review.ts), [change requests](../../../packages/runner/src/workspace-requests.ts), [status/diff](../../../packages/runner/src/workspace-status.ts), [SCM owner](../../../packages/agent/src/scm)
- **Two kinds of handoff.** Pi tool control may append a user-message `ResetEntry` before queued writes or steers while retaining the run. The last handoff in tool call order wins. The workspace handoff tool instead derives a stable request, calls `workspace.handoff`, validates binding/predecessor in the receipt, verifies the destination, and adopts the workspace in a storage transaction before registering predecessor mapping. [Pi handoff](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1278), [workspace handoff](../../../packages/runner/src/workspace-handoff.ts), [predecessor registration](../../../packages/runner/src/stock-root.ts)

### Commands and build entry points

- **Slash command.** `workspaceReviewCommand` installs a `GenerationTask.beforeRequest` hook. It selects the most recent user/assistant/tool-result message, requires that message to be user input, and triggers only when the trimmed assembled text is exactly `/review`. It prepares a Git tree, calls the reviewer with `review-command/<taskId>` as the cause, validates returned tree and ReviewFindings JSON, and appends the exact contextual system message. Its unbound and invalid-review text paths are observable at the same source. [Review command](../../../packages/runner/src/workspace-review-command.ts)
- **Runner executable.** `--maint capabilities` is handled at process entry. `--maint fork-copy` starts a work runner with the limited maintenance dispatch. `runMaintenance` handles `patch`, `release`, `tombstone`, `check`, `export`, `import-verify`, `inspect-custody`, `salvage`, `owner-export`, `set-epoch`, and `activate`. It validates that stdin reason and payload match the selected command, including placement transitions and restore timestamp restrictions. [CLI runner entry](../../../apps/cli/src/commands/runner.ts), [process routing](../../../packages/runner/src/process.ts), [maintenance](../../../packages/runner/src/maintenance.ts#L130), [capabilities](../../../packages/runner/src/capabilities.ts)
- **Shell and command execution.** The `commands/` directory handles OS process execution, journaling and output. `createStockCommand` binds the command environment, secret expansion and sandbox policy, and routes launch, follow, cancel, and input. `createCommandJournal.startOrAttach` owns identity and disk evidence. `storedCommandJournal` owns the SQLite and transcript coupling. `ThreadManagedShell` and the worker manage descriptors and per-thread process environment. The POSIX wrapper owns process-group identity and exit recording. PTYs and pipes have different ownership and survival semantics. Follow work uses the durable command-exit path to reconnect with the original task. [Stock command](../../../packages/runner/src/stock-command.ts), [runtime](../../../packages/runner/src/stock-command-runtime.ts), [journal](../../../packages/runner/src/commands/journal.ts), [store bridge](../../../packages/runner/src/commands/store-journal.ts), [managed shell](../../../packages/runner/src/commands/managed-shell.ts), [wrapper](../../../packages/runner/src/commands/wrapper.ts), [PTY](../../../packages/runner/src/commands/pty.ts), [follow](../../../packages/runner/src/work-command-follow.ts), [exit wake](../../../packages/runner/src/signals.ts)
- **Build.** The package export map is above. `posixSandboxBuild` matches the canonical sandbox-manager importer and redirects its MXC helper to the Darwin/Linux unsupported stub. Preserve the narrow importer match and explicit unavailable message. `discovery-mounts.ts` exports the channel, mail, Apple, spaces, skills, and orchestration build mounts. `verifyUpstreamRun` checks the full test inventory, exact eligible Bun failure signatures and status consistency. It rejects unexpected, missing, duplicate, interrupted, or unpinned outcomes. `adaptAssertionDisplay` and `adaptPinnedGc` check exact pinned upstream inputs before modifying the temporary test installation or transformed source. [Build plugin](../../../packages/runner/src/build/posix-sandbox-build.ts), [MXC stub](../../../packages/runner/src/build/unsupported-windows-mxc.ts), [build mounts](../../../packages/runner/src/build/discovery-mounts.ts), [upstream Bun checks](../../../packages/runner/src/build/upstream-bun.ts)

### Durability, shutdown, and crash recovery

| Boundary | Order and recovery obligation |
| --- | --- |
| Writer fence | `openThreadStorage` acquires the thread's local writer ownership and binds the expected placement epoch. The store installs `checkWriter` on database writes. It checks `st_runtime.open_count` against writer epoch, `st_placement.generation` against placement epoch, writable placement state, and matching source-move ownership when applicable. Pi storage and Hudson updates share the underlying SQL transaction path. Preserve lock lifetime, before-write fence, release order, and superseded notification. Move preparation uses the quick-check-before-open ordering required for Linux SQLite descriptor locking. [Writer open and Pi store](../../../packages/store/src/thread-storage.ts#L222), [fence predicate](../../../packages/store/src/placement.ts#L137), [superseded runner](../../../packages/runner/src/work-runner.ts#L3910) |
| Pi publication | Pi stages entries, documents, task transitions and submission placement/settlement through the transaction/session writer. Table reads needed by inbox boundaries precede the first table write. A task phase owns its decision commit. Views use commit publication and task wait/abort observers. Progress commits use the built-in separately deferred path. Hudson's SQL durable updates, blob reference flush, and command-start join are separate named boundaries. Preserve where each becomes recoverable. [Pi transaction](../../../.reference/pi/packages/durable/src/session/transaction.ts), [Pi writer](../../../.reference/pi/packages/durable/src/session/writer.ts), [Pi scheduler](../../../.reference/pi/packages/durable/src/harness/scheduler.ts), [SQL/Pi join](../../../packages/store/src/thread-storage.ts#L766) |
| Committed partial | `streamResponse` keeps the latest provider partial and throttles deferred writes to `pi.live.generation`. It snapshots provider-mutated data before the write, tracks text/thinking changes, stops the timer and joins the in-flight commit before classification. An aborted or interrupted attempt converts the last committed partial into an aborted assistant entry and clears generation state when the recovery/abort handler can complete. Volatile provider chunks can be lost. Terminal assistant entries and usage are written in one commit. [Partial capture](../../../.reference/pi/packages/durable/src/harness/generation.ts#L761), [`convertPartial`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L732), [assistant and usage](../../../.reference/pi/packages/durable/src/harness/generation.ts#L1330) |
| SIGKILL during native generation | The reopened Pi scheduler resumes durable phase/task state. A restarted `request` or `poll` takes `interrupted`, accounts for the cut-off attempt, salvages committed partial data, and persists retry/backoff as eligible. Recovery of a deferred job keeps the saved handle for polling. Pi distinguishes `interrupted`, `restart_limit`, and explicit task abort. Abort cleanup cancels deferred work and supplies tool result entries for unstarted sequential slots so context stays coherent. Already answered `afterRun` survives with its submissions settled. At the cutoff of repeatedly interrupted cleanup, Pi can settle without the partial. [Restart handling](../../../.reference/pi/packages/durable/src/harness/generation.ts#L569), [generation abort](../../../.reference/pi/packages/durable/src/harness/generation.ts#L454), [scheduler fallback](../../../.reference/pi/packages/durable/src/harness/live.ts#L423) |
| SIGKILL around commands | `initialize` holds the prepare lock, writes command script, creates FIFO for pipes and opens the log, then records metadata. `startOrAttach` verifies launch identity, then captures and records pre-action evidence and durable start before spawn. The wrapper's no-clobber PID claim stops duplicate execution. PTY ownership uses an exclusive claim and a process-held terminal, so a restart treats a claimed missing PTY as lost rather than spawning again. Pipe commands can attach through PID, boot ID, process-start and journal identity. Exit is recorded by atomic rename or the PTY exit callback. [Preparation](../../../packages/runner/src/commands/journal.ts#L494), [start/attach](../../../packages/runner/src/commands/journal.ts#L779), [wrapper](../../../packages/runner/src/commands/wrapper.ts), [PID checks](../../../packages/runner/src/commands/process.ts) |
| Command stop, input, and terminal output | Stop persists intent before signaling the verified process group. Duplicate requests share the stop. TTL is persisted and rearmed. `writeOnce` derives a lock/receipt key from command and request, records interrupted before sending bytes, and marks written after the write. A crash after send cannot replay bytes. Finish hashes final output in bounded chunks, checks file identity evidence, records terminal SQL state, and publishes exit to the original conversation/task. Collection preserves an eligible terminal log in the blob store and records the reference before retiring the journal directory. Replay and full-output reads validate the task, conversation and command evidence. [Stop](../../../packages/runner/src/commands/journal.ts#L722), [write receipt](../../../packages/runner/src/commands/journal.ts#L1050), [finalize](../../../packages/runner/src/commands/journal.ts#L632), [stored journal](../../../packages/runner/src/commands/store-journal.ts), [collection](../../../packages/runner/src/commands/collect.ts), [stored output](../../../packages/runner/src/commands/output.ts), [command follow](../../../packages/runner/src/work-command-follow.ts) |
| Tool effects, request receipts, and parked work | Preserve the difference among a submission request ID, canonical forwarded mutation digest, tool intent/replay material, and external effect evidence. `forwardedReceipt` hashes canonical method and params, detects conflicting request reuse, and joins the result with its transaction. Registered tool replay writes the intent before uncertain effects and uses registered result/abort/recovery evidence. Parked interactions and signals distinguish prior answers, duplicate and closed signals, withheld or expired work, and missing/invalid task state. A receipt alone cannot prove an outside effect. [Forwarded receipt](../../../packages/runner/src/forwarded-tasks.ts#L32), [tool replay](../../../packages/runner/src/tool-replay-intent.ts), [result recovery](../../../packages/runner/src/tool-result-recovery.ts), [interaction RPC](../../../packages/runner/src/interaction-rpc.ts), [signal schemas](../../../packages/runner/src/signals.ts) |
| Writer boot repair | After hello and before normal prepared work is released, restore conversation settings and replay hints. Reload accounting with stream-lost handling, write an unclean restart notice once for the active unanswered run using writer epoch and run start, reconcile command exits unless the restore path says otherwise, repair closed follows, recover pending interrupts, reconcile external runs/watchdog, repair input arrivals, restore held deadlines, replay pending interactions and repair outbox. Then bind optional maintenance children, join interrupted compactions where needed, evaluate wake policies, run mounted pre-work callbacks, attach subscriptions, and release according to held/prepared state. [Boot reconciliation](../../../packages/runner/src/work-runner.ts#L3760), [restart notice](../../../packages/runner/src/restart-notice.ts), [interactions](../../../packages/runner/src/interactions.ts), [outbox](../../../packages/runner/src/thread-outbox.ts) |
| Root signal, transport signal, and clean shutdown | The runner process handles SIGINT/SIGTERM and ignores SIGHUP/SIGPIPE. Pi task phase work uses its own root signal. RPC calls and lifetime operations use their call/connection/process signals. Owner interruption marks durable task abort before cleanup. Daemon disconnect and process shutdown close admission and resources, with reconnect, boundary drain, deadline, and export paths owning different lifetimes. `runnerStoreLifecycle` stops acceptance, drains admissions and observers, captures close evidence, closes Pi without the caller's aborted signal, waits maintenance, and reopens a read-only view if commits advanced during close. It closes storage with the resulting close report and can retain the lock until the final summary is sent. [Signal wiring](../../../packages/runner/src/interruption.ts), [drain](../../../packages/runner/src/runner-drain.ts), [idle/unload](../../../packages/runner/src/idle-unload.ts), [lifecycle](../../../packages/runner/src/store-lifecycle.ts), [close report](../../../packages/runner/src/close-report.ts), [final cleanup](../../../packages/runner/src/work-runner.ts#L3960) |

## 4. Parity-critical inventory

Use the source anchors above as ground truth for payloads, emitted prose, hook order, and crash behavior. The comparison unit is a recorded owner journey plus the exact provider request and durable follow-through.

| Contract | What must remain identical |
| --- | --- |
| RP/1 | Hello identity and epochs, capability negotiation, route/signal names, argument schemas and binary payload handling, sender evidence, reject codes, batch ordering and result cardinality, addressed forwarded receipts, per-peer view cursors, ack timing, and reconnect/close behavior. |
| Prompt and context | Initial and refreshed pins, role and workspace fragments, positional system entries, prompt order and exact model-facing text, provenance, entry cutoffs and heads, chosen model/effort/route/codability, tool IDs/descriptions/schemas and effective order, tool result roles and context retention, attachment/image placement, reasoning filter, cache and checkpoint boundaries. |
| Generation and tools | Pi prepare/request/poll/retry/tools/afterTools/yield/finish/drain semantics, nested tool slot order, offered tool set, sequential suffix, control order and last handoff, stops, task sleeps, exact terminal/failure reason, usage, audit and progress entries. |
| Steers and queue | The admission result, queued mode, actual placement, wait/notification keys, original queue ordering, write/reset precedence, after-run behavior, send-now identity change, audit run matching, stale-target rejection, normal steering with no provider abort, and explicit interruption with command/task ownership. |
| Native and external | Native Pi context and settings behavior, external adapter admission/review/resume and vendor steer capabilities, and tool/replay semantics at the integration boundary. External behavior is defined in the sibling shard and the referenced implementation. |
| Compaction and recovery | Cut and retained frontier, trigger precedence, pin epoch and lease/response memos, retry/failure/discard behavior, durable summary placement and checkpoint receipts. Provider requests and task/throttle behavior across partial delivery, cancellation, process death and deferred polls. |
| Transcript, commands and workspace | Stable entry/task/submission IDs and types, full vs projected bytes and visibility, checkpoint timing/sequence/receipt identity, command spawn dedupe and late exits, output offsets/redaction, cwd, review tree and policy, action/check outputs, LSP results, fork/rewind mode rules, timers, archived records, workspace restore and custody notices. |
| Persisted effects and closure | Writer, placement and move fences, request and journal keys, report drain and lock release, pending task and action repair, and account/project attachment and review effects. Preserve unknown data fields according to the owning schema. Retain the existing treatment of ambiguous side effects when a caller misses a reply. |

## 5. Architectural smells, duplication, god files and hot-path allocations

These are findings from static inspection. They provide candidates for measurement against the redesign's memory and speed targets. No speedup or allocation reduction has been measured here.

| Location | Evidence and reduction candidate | Invariant to retain |
| --- | --- | --- |
| [`work-runner.ts`](../../../packages/runner/src/work-runner.ts) | `runWork` spans nearly the entire 3,993-line file. Bootstrap, tool binding, subscriptions, inference, route planning, recovery and RPC dispatch share scoped mutable state. Extract explicit lifecycle state and handlers around existing transaction/recovery boundaries. RP reservations and serial dispatch are currently distinct method lists within the same closure. | The accepted/held/ready/serving order, RP gate and serialization decisions, dynamic mounts, lock retention and startup replay. |
| [`commands/journal.ts`](../../../packages/runner/src/commands/journal.ts) and [`commands/store-journal.ts`](../../../packages/runner/src/commands/store-journal.ts) | The 1,139-line journal combines durable metadata, process-group identity, reconciliation, output hashing/follow, and command input. The SQLite bridge mirrors physical and archived branches in read/start/follow/stop/tail. Consolidation can reduce repeated metadata reads and classification, with filesystem hashing and range reads profiled first. | Wrapper PID dedupe, PTY ownership, boot/process identity, irreversible input receipt order, stale exit reconciliation, and both archived/live output behavior. |
| [Pi `streamResponse`](../../../.reference/pi/packages/durable/src/harness/generation.ts#L761) and [`subscriptions.ts`](../../../packages/runner/src/subscriptions.ts#L189) | Pi snapshots growing provider partials with `copyJson` before commit, while emitting incremental text/thinking changes. Hudson's live-only branch skips transcript projection, yet still rebuilds/project-copies live data, diffs it, creates prefixed op arrays, normalizes tool output appends, and serializes a frame for each attached consumer. Profile large growing responses, tool output and simultaneous delivery classes. The known Bun timing case in `upstream-bun.ts` is an existing signal to remeasure that path. | Durable throttled snapshots, text/thinking offsets and op order, bounded tool preview, cursor/epoch/gap handling, and equivalent frames for consumers. |
| [`createRunnerSubscriptions`](../../../packages/runner/src/subscriptions.ts#L341), [`publishActivity`](../../../packages/runner/src/activity-feed.ts#L129), and [`projectRunnerSummary`](../../../packages/runner/src/activity-summary.ts) | Pi watches are shared by class and document, but projections/encoders and entry caches are allocated for each subscriber. The local cache keys entry plus preview width, retains entry/projected bytes, excludes unavailable media and clears on reset. Activity has a separate dirty path and per-peer deep equality of top-level summary fields. Profile cache lifetime, duplicate projections, and event-loop cost before sharing immutable projected data by view spec or introducing incremental summary fields. | Projection visibility and option differences, live-only fast path, restored/gap/state handling, owner/relayed timing, final summary baseline and observer disposal. |
| [`readRedactedLog`](../../../packages/runner/src/commands/output.ts#L175), [`collectCommandJournals`](../../../packages/runner/src/commands/collect.ts), and [`finish`](../../../packages/runner/src/commands/journal.ts#L632) | A live deep range replays the redactor from offset zero. It retains sliced chunks and copies them into a contiguous range. Completion can scan again to hash and archive. Keep bounded streaming and profile repeated deep reads and large logs independently of the raw file size. Journal collection groups terminal rows and scans entry history for matching notices/results. | Byte offsets are in redacted output. Preserve split-pattern redaction, bounds, terminal-ownership proofs, blob durability and the pre-retirement reference. |
| [`workspaceStatusReader`](../../../packages/runner/src/workspace-status.ts), [`stockPublication`](../../../packages/runner/src/workspace-publication.ts), and [`workspaceLanguageServers`](../../../packages/runner/src/workspace-lsp.ts) | Repository subprocess output becomes text projections, diff/check reports and review data. Publication resolves written paths with per-file async realpaths, intermediate arrays and sets. LSP keeps one child per selector key plus per-document state, and diagnostics compare full before/after parser results through multiset keys. Measure large diffs, edit storms and multi-root working sets, including child RSS. | Realpath and repo identity checks, redaction, response caps, deterministic path order, process policy scoping, correct diagnostic multiplicity and cancellation. |
| [`deliver.ts`](../../../packages/runner/src/deliver.ts), [`run-state.ts`](../../../packages/runner/src/run-state.ts), and [external admission](../../../packages/runner/src/external/admission.ts) | Native placement classification appears in two adapters, and both bridge to external admission. Compare their callers and effective after-run behavior before changing the contracts. Deliveries stage copy/parse operations, content, attachment registration, optional memory/assignment, and repeated head checks. Profile image and text batches separately. Each image preparation copies the bytes into a transferable buffer and starts a worker that loads the Photon WASM. | Keep stage ordering, origin, attachment lifetimes, duplicate result reconstruction, capture race handling and exact native/vendor placement. |
| [`interactions.ts`](../../../packages/runner/src/interactions.ts), [`thread-timers.ts`](../../../packages/runner/src/thread-timers.ts), [`view-runner.ts`](../../../packages/runner/src/view-runner.ts), and [`move-rpc.ts`](../../../packages/runner/src/move-rpc.ts) | Long policy/wait, timer, RP view/work and move paths bundle distinct state transitions with result shaping. Reuse invocation validators and read projections where both callers already share a contract. Compare path-specific state before extracting dispatch or resource ownership. | Revisioned answers, notice and wake ordering, one-shot timing, move source exceptions, held imports, and separate view/write permissions. |

The measurement entry points are [runner diagnostics](../../../packages/runner/src/runner-diagnostics.ts), [activity and child RSS sampling](../../../packages/runner/src/activity-feed.ts), [store metrics](../../../packages/runner/src/store-lifecycle.ts), and [configured budgets](../../../packages/runner/src/settings.ts).
