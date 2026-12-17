# Hudson protocol, wire, and cryptography

## 1. Wire and cryptography architecture

This atlas follows the files in the current checkout at `ee847b2dd`. It includes the working-tree change that adds `spawn_thread` to the SSP event rule schema and shares the existing `event-rule-spawn.v1` check with `spawn_errand`. Section 2 records the source bytes used for the inventory. The companion protocol shard covers the top-level protocol modules and `project/` and `hub/`. Links into those modules locate framing, signing, and routing boundaries shared by both shards. [Protocol domain schemas](03-protocol-domain-schemas.md)

| Contract | Boundary and implementation entry points |
| --- | --- |
| SSP/1 | Clients and hosts exchange application envelopes for hello, calls, channel subscriptions, snapshots, updates, and bulk parts. Start with [handshake](../../../packages/protocol/src/ssp/handshake.ts), [session](../../../packages/protocol/src/ssp/session.ts), [method catalogue](../../../packages/protocol/src/ssp/method-table.ts), and [dispatch](../../../packages/protocol/src/ssp/dispatch.ts). Follow through to [client session](../../../packages/client/src/session.ts), [host publisher](../../../packages/host/src/session/publisher.ts), and [local transport](../../../packages/host/src/local/ssp.ts). |
| RP/1 | The daemon and its runners exchange JSON-RPC 2.0 headers and optional byte bodies. The contract covers runner admission, reads, submission and delivery, wake/heartbeat/drain, inference, tools, project and memory operations, and forwarding. Follow [runner schemas](../../../packages/protocol/src/rp1/runner.ts), [method catalogue](../../../packages/protocol/src/rp1/method-table.ts), [host listener](../../../packages/host/src/runners/listener.ts), and [runner link](../../../packages/runner/src/rp-link.ts). |
| BP/1 | The broker socket gates a runner's tool capabilities by its broker ticket, peer identity, and thread. Follow [wire](../../../packages/protocol/src/bp1/wire.ts), [method schemas](../../../packages/protocol/src/bp1/methods.ts), [call phases](../../../packages/protocol/src/bp1/method-table.ts), [broker server](../../../packages/broker/src/server.ts), and [call lifecycle and recovery](../../../packages/broker/src/calls.ts). The daemon helper protocols in this directory include their own JSON-line contracts. |
| Noise | The IK handshake binds peer identities and a membership head to the account route. Each direction has its own sequential cipher and record codec. Follow [IK](../../../packages/protocol/src/noise/ik.ts), [peer handshake](../../../packages/protocol/src/noise/handshake.ts), [link](../../../packages/protocol/src/noise/link.ts), and [records](../../../packages/protocol/src/noise/records.ts). The Hub transports route ciphertext. LAN and RTC have separate transport lifecycles. |
| Trust, pairing, and HPKE | A pinned signed membership log supplies the identities and key epochs used by Noise, HTTP credentials, device enrollment, and custody. Start with [membership entries](../../../packages/protocol/src/trust/entry.ts), [log replay](../../../packages/protocol/src/trust/chain.ts), [tokens](../../../packages/protocol/src/trust/tokens.ts), [pairing](../../../packages/protocol/src/trust/device-pairing.ts), and [sealing](../../../packages/protocol/src/trust/seal.ts). |
| Keeper | The Keeper contract describes provider-backed sandbox custody, enrollment/grants, lifecycle requests, guest-signed callbacks, and turnover generation proofs. Start with [routes and rows](../../../packages/protocol/src/keeper/index.ts), [signed requests](../../../packages/protocol/src/keeper/authorization.ts), and [generation](../../../packages/protocol/src/keeper/generation.ts). |
| Arbiter | The pure placement transition function consumes a resource or dependent snapshot, command, identity evidence, time, and optional stored receipt. It returns an expected snapshot, current snapshot, receipt, and ordered effects for the owning system to apply. Follow [placement records](../../../packages/protocol/src/arbiter/records.ts), [transition](../../../packages/protocol/src/arbiter/index.ts), and [source status proof](../../../packages/protocol/src/arbiter/source-status.ts). |

Follow these schema-to-runtime paths when preserving agent behavior.

- Submission, interrupt, withdrawal, continuation, and client read semantics start at `sessionCallShapes`. Creation, review, tool stop, rewind/edit/regenerate/branch, and prompt or file preview contracts are in `threadManagementShapes` and `RpThreadRewindParams`. RP delivery carries explicit placement `run`, `steer`, or `followUp`, review-held identifiers, and applied/duplicate/closed distinctions. Track `runner.update`, `submission.settled`, and the conversation view schemas for observable changes. [SSP calls](../../../packages/protocol/src/ssp/methods/session-calls.ts) · [SSP thread management](../../../packages/protocol/src/ssp/methods/thread-management.ts) · [RP forwarding](../../../packages/protocol/src/rp1/forwarded-methods.ts) · [RP delivery](../../../packages/protocol/src/rp1/deliveries.ts) · [runner receipts](../../../packages/runner/src/thread-receipts.ts)
- Preserve the transport fields for profiles, capability evidence, reasoning epochs, model rebinding, replay readiness, budget/hold/availability, and durable usage reports. A model rebind has distinct `rebound` and `suspended` outcomes. The rebound result explicitly drops encrypted reasoning and names the preceding and new model. Follow the method declarations through to the provider and runner shards for actual prompt assembly and compaction behavior. [SSP inference](../../../packages/protocol/src/ssp/methods/inference.ts) · [RP inference](../../../packages/protocol/src/rp1/inference.ts) · [RP inference pin](../../../packages/protocol/src/rp1/pin.ts) · [Prompts, context, and compaction](06-agent-prompts-context-compaction.md)
- Tool behavior crosses BP/1 through method schemas, phase declarations, and receipts. MCP callbacks, answer/resume/cancel/ack, sampling, resources, and owner-server configuration have separate contracts. The broker method catalogue coexists with daemon channel/event/speech messages and RP-delivered tool observations. Preserve control calls, intermediate results, byte bodies, and uncertainty after a disconnect. [Broker methods](../../../packages/protocol/src/bp1/methods.ts) · [Broker phases](../../../packages/protocol/src/bp1/method-table.ts) · [Pending calls and receipts](../../../packages/broker/src/calls.ts)
- A placement move can change the conversation delivery epoch even when the committed history is intact. Join SSP prepare/verify/transfer/status, upload proof matching, RP carry/stage, signed source status, the Arbiter receipt/effects, and the subsequent subscription replay or snapshot. [Move calls](../../../packages/protocol/src/ssp/methods/move.ts) · [Upload proof](../../../packages/protocol/src/ssp/migration-upload.ts) · [RP move](../../../packages/protocol/src/rp1/move.ts) · [Arbiter](../../../packages/protocol/src/arbiter/index.ts) · [Resume](../../../packages/protocol/src/ssp/resume.ts)

## 2. Complete file-by-file index

**Coverage.** 201 indexed paths, including 196 TypeScript or JavaScript files (22 fixture modules), one Grit rule, three licenses, and one provenance manifest. The inventory reads every file and parses every TypeScript and JavaScript file with the repository's TypeScript 5.9.3 parser. Source line numbers refer to the reviewed checkout. Each file links to its directory-relative source. `Values` include schemas, constants, tables, and callable expressions. Named internal functions and classes identify additional implementation entry points.

Run the inventory command from the repository root.

```sh
rg --files --hidden packages/protocol/src/{ssp,rp1,bp1,noise,trust,keeper,arbiter} packages/protocol/vendor | LC_ALL=C sort
```

Snapshot SHA-256 is `3c48befc390a04900dd563c73d8afb45e40537397fbfd43daced82ea23e2a2f8`. The input is each sorted relative path, a NUL byte, its file bytes, and a NUL byte.

### `ssp/`

- [audit-checkpoint.ts](../../../packages/protocol/src/ssp/audit-checkpoint.ts)
  - Functions. `verifyAuditCheckpoint` L34.
  - Types. `SignedAuditCheckpoint` L19.
  - Values. `auditCheckpointDomain` L6, `auditCheckpointHash` L7, `auditCheckpointSignature` L8, `signedAuditCheckpoint` L14, `auditCheckpointBatch` L20, `auditCheckpointPage` L28.
- [budget.ts](../../../packages/protocol/src/ssp/budget.ts)
  - Values. `capScope` L5, `cap` L24, `capSetArgs` L25.
- [calls.ts](../../../packages/protocol/src/ssp/calls.ts)
  - Classes. `InFlightSspCalls` L13 (`constructor L19`, `count L32`, `start L36`, `cancel L68`, `[Symbol.dispose] L75`).
  - Functions. `sspMutationIdentity` L88, `readThreadEntriesPage` L197, `committedTextSwap` L294.
  - Types. `SspCallSlot` L8, `SspMutationIdentity` L83, `ThreadPageOptions` L121, `ThreadPageRead` L130, `ThreadPageReader` L138, `ThreadEntriesPage` L146.
  - Values. `threadPageLimits` L115.
  - Internal callables. `suffix` L163, `bytesForPage` L173.
- [channel-call.ts](../../../packages/protocol/src/ssp/channel-call.ts)
  - Functions. `invokeChannelCall` L44.
  - Types. `ChannelCallName` L7, `ChannelCall` L8, `ChannelReply` L24, `ChannelCarrier` L26.
- [compression.ts](../../../packages/protocol/src/ssp/compression.ts)
  - Classes. `SspBodyPublication` L50 (`constructor L57`, `forPeer L69`).
  - Functions. `sspBodyCanCompress` L33, `browserSspCompression` L41.
  - Types. `SspCompression` L4, `SspBodyKind` L5, `SspEncodedBody` L10, `SspCompressor` L15.
- [dependent.ts](../../../packages/protocol/src/ssp/dependent.ts)
  - Types. `Dependent` L22.
  - Values. `dependentMethodName` L6, `dependentParams` L7, `dependentResult` L21.
- [directory-class.ts](../../../packages/protocol/src/ssp/directory-class.ts)
  - Functions. `directoryClass` L9.
- [directory-publisher.ts](../../../packages/protocol/src/ssp/directory-publisher.ts)
  - Classes. `HostDirectoryPublisher` L44 (`constructor L62`, `start L66`, `update L88`, `activityChanged L103`, `reject L109`, `receive L114`, `[Symbol.dispose] L212`).
  - Internal callables. `liveInterval` L40.
- [directory-shell.ts](../../../packages/protocol/src/ssp/directory-shell.ts)
  - Classes. `DeviceThreadShellReader` L344 (`constructor L349`, `forget L361`, `openLive L371`, `openRecord L426`, `open L456`).
  - Functions. `sealDirectoryRecord` L176, `openDirectoryRecord` L208, `openDirectoryRecordWith` L233, `openSandboxDirectoryRecord` L278, `sealThreadShell` L295, `sealLiveLine` L496, `openLiveLine` L511, `sealLiveLines` L548, `openLiveLines` L580, `openLiveLinesWith` L599.
  - Types. `DirectoryRecordAddress` L50, `DirectorySealKeys` L58, `DirectoryOpenKeys` L65, `ThreadShellKey` L288, `ThreadShellReaderOptions` L328, `ActivityLine` L495.
  - Re-exports. `HostDirectoryPublisher` from `./directory-publisher.ts` L624.
  - Internal callables. `padShellBody` L24, `shellBody` L39, `sharedKey` L71, `validateSubject` L87, `shellAad` L154, `compress` L166, `decodeDirectoryRecord` L250, `shellKeyId` L340, `decodeThreadShell` L470, `openLiveLineWith` L531.
- [dispatch.ts](../../../packages/protocol/src/ssp/dispatch.ts)
  - Functions. `dispatchSspCall` L291.
  - Types. `SspDevicePrincipal` L35, `SspHostPrincipal` L49, `SspCaller` L59, `SspCall` L71, `SspProjectGrantContext` L97, `SspInvocation` L99, `SspEvidence` L124, `SspDispatchContext` L142, `SspCallError` L151.
  - Internal callables. `hostEvidence` L162, `projectGrantContextForProject` L272, `hasAttachments` L281.
- [handshake.ts](../../../packages/protocol/src/ssp/handshake.ts)
  - Functions. `negotiateHello` L29, `encodeHello` L107, `encodeFramedHello` L115.
  - Types. `HelloCarrier` L10, `NegotiatedSession` L13.
- [index.ts](../../../packages/protocol/src/ssp/index.ts)
  - Re-exports. `threadCompactionResult` from `./methods/session-calls.ts` L1, `projectMoveAddress`, `projectMoveIdentity`, `projectMoveManifest`, `projectMoveResult`, `projectMoveStage`, `projectMoveStageReply` from `./methods/project-move.ts` L2, `dependentMethodName`, `dependentParams`, `dependentResult`, `Dependent` from `./dependent.ts` L10, `*` from `./methods/staff-lifecycle.ts` L16, `harnessMethodShapes`, `harnessThreadCreateParams` from `./methods/harness.ts` L17, `eventRuleFeature`, `eventRuleSpawnFeature`, `harnessV1Feature` from `./session.ts` L18, `recoveryChunkBytes`, `recoveryChunkRequest`, `recoveryChunkResult` from `./methods/host-operations.ts` L19, `signedOwnerCapabilityMutate`, `signedOwnerMcpInstall`, `signedOwnerMcpRemoval`, `signedOwnerMcpSave`, `signedOwnerMcpUpdate`, `signedOwnerOAuthGroupRemove`, `signedOwnerOAuthGroupSave`, `signedOwnerOperationRemove`, `signedOwnerOperationToggle`, `signedOwnerSkillInstall`, `signedOwnerSkillRemove`, `signedOwnerSkillToggle`, `verifyOwnerCapabilityGesture`, `OwnerCapabilityMutateInput`, `OwnerMcpServerSaveInput`, `OwnerOAuthGroupRemoveInput`, `OwnerOAuthGroupSaveInput` from `./owner-skill-install.ts` L24, `projectHomeMailTarget`, `projectHomeStaffMailEvidence`, `ProjectHomeMailTarget`, `ProjectHomeStaffDelivery` from `./project-home-mail.ts` L43, `clientBehaviour`, `errorCode` from `../errors.ts` L49, `Header` from `../header.ts` L50, `decodeHeader`, `headerSchema` from `../header.ts` L51, `*` from `./calls.ts` L52, `accountMemoryForgetRegisterParams`, `accountMemoryForgetRegisterResult`, `chiefApprovalPage`, `chiefApprovalFacts`, `capabilityCoverageObservation`, `projectHireCatalogueResult`, `projectMemoryForgetEraseParams`, `projectMemoryForgetEraseResult`, `projectMemoryV2ReadParams`, `projectMemoryV2ReadResult`, `projectMemoryV2SalienceParams`, `projectMemoryV2SalienceResult`, `projectMemoryV2StandingParams`, `projectMemoryV2StandingResult`, `projectMemoryV2WriteParams`, `projectMemoryV2WriteResult` from `./methods/project.ts` L53, `*` from `./transcript-page.ts` L71, `*` from `./methods/project-staff.ts` L72, `*` from `./channel-call.ts` L73, `*` from `./compression.ts` L74, `nextSspOutput`, `SspOutput` from `./output.ts` L75, `HostCursor`, `HostDelta`, `HostSnapshot`, `HostUpdate`, `hostCursor`, `hostDelta`, `hostSnapshot`, `hostUpdate`, `hostAttentionItem`, `hostWorkspace`, `notifyRecord`, `threadSummaryPatch` from `./channels/host.ts` L76, `canSubscribeToSspChannel`, `decodeSspChannelBody`, `inferenceRelayRequest`, `sspChannelKind`, `sspChannels`, `traceTailSnapshot`, `terminalSnapshot`, `terminalUpdate` from `./channels/index.ts` L90, `directoryClass` from `./directory-class.ts` L100, `*` from `./directory-shell.ts` L101, `dispatchSspCall`, `SspCall`, `SspCallError`, `SspCaller`, `SspDevicePrincipal`, `SspDispatchContext`, `SspEvidence`, `SspHostPrincipal`, `SspInvocation`, `SspProjectGrantContext` from `./dispatch.ts` L102, `encodeFramedHello`, `encodeHello`, `HelloCarrier`, `NegotiatedSession`, `negotiateHello` from `./handshake.ts` L114, `sspBlobLimits`, `sspClockSkewMs`, `sspCompressionLimits`, `sspFlowLimits`, `sspMessageLimits` from `./limits.ts` L121, `deviceMailMethods`, `hostMailMethods` from `./mail-methods.ts` L128, `SspMethodShape` from `./method-table.ts` L129, `createSspMethodTable`, `registerSspMethods`, `sspMethodTable` from `./method-table.ts` L130, `sealedSessionTransfer`, `sessionTransferAcknowledgement` from `./methods/credential.ts` L135, `guardConfirmationFact`, `guardRefusalFact` from `./methods/guard-history.ts` L139, `decodeDiagnosticsBundleChunk`, `ownerAccessScope`, `auditCheckpointRow`, `stoppedEffect`, `stopReceipt`, `guardStatsHistory`, `policySettings` from `./methods/quality.ts` L140, `eventReadShapes`, `eventReceiptShapes` from `./methods/events.ts` L149, `isSspMethodName`, `SspMethodName`, `sspMethodNames` from `./names.ts` L150, `*` from `./resume.ts` L155, `DeliveryClass`, `Hello`, `Snapshot`, `Subscription` from `./session.ts` L156, `conversationCursorSchema`, `deliveryIntervalMs`, `deliveryIntervalsMs`, `helloSchema`, `planLimits`, `sessionDefaults`, `snapshotSchema`, `subscriptionCursorSchema`, `subscriptionSchema`, `accountHaltProofFeature`, `conversationFreshHeadFeature`, `updateSchema` from `./session.ts` L162, `Activity`, `DecodedThreadSummary`, `DirectoryRecordKind`, `ThreadSummary` from `./thread-summary.ts` L176, `activitySchema`, `directoryRecordKindSchema`, `directoryRecordKinds`, `threadDeparture`, `threadSummarySchema` from `./thread-summary.ts` L182, `hostConfigApplyParams`, `localRunnerRegistration`, `removalTarget`, `removalInspection`, `removalPreparation` from `./methods/session-calls.ts` L190, `threadCreateParams`, `threadForkParams`, `workspaceSource` from `./methods/thread-management.ts` L197, `*` from `./audit-checkpoint.ts` L203, `exportReceipt`, `exportScope` from `./methods/export-receipt.ts` L205, `migrationUploadProof`, `MigrationUploadProof` from `./migration-upload.ts` L207, `*` from `./methods/move.ts` L209, `threadTimerShapes`, `scheduleListParams`, `scheduleListResult`, `timerControlParams`, `timerControlResult` from `./methods/schedule-rows.ts` L211, `DirectoryThreadKeyParams`, `DirectoryThreadKeyResult` from `./methods/coordination.ts` L218.
- [limits.ts](../../../packages/protocol/src/ssp/limits.ts)
  - Types. `DeliveryClass` L22.
  - Values. `sspMessageLimits` L4, `sessionDefaults` L9, `deliveryIntervalsMs` L14, `sspClockSkewMs` L24, `sspFlowLimits` L29, `sspBlobLimits` L41, `sspCompressionLimits` L48.
- [mail-methods.ts](../../../packages/protocol/src/ssp/mail-methods.ts)
  - Values. `deviceMailMethods` L1, `hostMailMethods` L11.
- [method-table.ts](../../../packages/protocol/src/ssp/method-table.ts)
  - Functions. `createSspMethodTable` L140, `registerSspMethods` L150.
  - Types. `SspMethodShape` L35.
  - Values. `sspMethodTable` L213.
  - Internal callables. `declare` L115.
  - Wire names and configuration keys.
    - `commerce.handoff.get` read L156, `commerce.identity.get` read L164, `commerce.identity.sign` read L169, `events.report.submit` mutation L181, `events.routes.declare` mutation L186.
- [migration-upload.ts](../../../packages/protocol/src/ssp/migration-upload.ts)
  - Functions. `isMigrationUpload` L20, `matchesMigrationUpload` L24.
  - Types. `MigrationUploadProof` L18.
  - Values. `migrationUploadProof` L7.
- [names.ts](../../../packages/protocol/src/ssp/names.ts)
  - Functions. `isSspMethodName` L308.
  - Types. `SspMethodName` L300.
  - Values. `sspMethodNames` L1, `projectBlobMethods` L301.
  - SSP name registry.
    - `access.get` L2, `access.set` L3, `project.staff.lifecycle.apply` L4, `project.staff.lifecycle.observe` L5, `account.op` L6, `account.read` L7, `apple.calendar.create` L8, `apple.calendar.list` L9, `apple.contacts.search` L10, `apple.notes.search` L11, `apple.reminders.list` L12, `apple.reminders.write` L13, `apple.status` L14, `apps.request` L15, `audit.checkpoints` L16, `audit.explain` L17.
    - `audit.export.record` L18, `audit.purge` L19, `audit.query` L20, `audit.verify` L21, `blob.get` L22, `blob.put.begin` L23, `blob.put.end` L24, `blob.put.part` L25, `browser.hosts.list` L26, `browser.input` L27, `browser.pair.begin` L28, `browser.pair.list` L29, `browser.pair.revoke` L30, `browser.preferences.set` L31, `payments.preferences.set` L32, `payments.status` L33.
    - `capability.auth.begin` L34, `capability.auth.cancel` L35, `capability.auth.signOut` L36, `capability.auth.status` L37, `capability.history` L38, `capability.item.mutate` L39, `capability.list` L40, `capability.oauthGroup.auth.begin` L41, `capability.oauthGroup.auth.signOut` L42, `capability.oauthGroup.remove` L43, `capability.oauthGroup.save` L44, `personal.mail.google.connect` L45, `personal.mail.google.read` L46, `personal.mail.google.send` L47, `personal.mail.google.setup` L48, `personal.mail.imap.register` L49.
    - `personal.mail.imap.read` L50, `personal.mail.smtp.send` L51, `personal.mail.connect` L52, `personal.mail.list` L53, `personal.mail.read` L54, `personal.mail.sync` L55, `personal.mail.microsoft.send` L56, `capability.secret.delete` L57, `capability.secret.list` L58, `capability.secret.set` L59, `capability.server.probe` L60, `capability.server.restart` L61, `capability.server.save` L62, `capability.server.undo` L63, `capability.skill.find` L64, `capability.skill.install` L65.
    - `capability.tools` L66, `caps.list` L67, `caps.set` L68, `channel.binding.check` L69, `channel.binding.create` L70, `channel.binding.remove` L71, `channel.binding.update` L72, `channel.bindings.list` L73, `channel.identities.list` L74, `channel.identity.approve` L75, `channel.identity.remove` L76, `channel.link.begin` L77, `channel.notices.list` L78, `channel.route.put` L79, `channel.route.remove` L80, `channel.routes.list` L81.
    - `commerce.handoff.get` L82, `commerce.identity.get` L83, `commerce.identity.sign` L84, `container.create` L85, `container.destroy` L86, `container.engines` L87, `container.recreate` L88, `container.start` L89, `container.stop` L90, `control.halt` L91, `control.pause` L92, `control.resume` L93, `control.stop` L94, `control.undo` L95, `credential.lease.acquire` L96, `device.call` L97.
    - `diagnostics.bundle.create` L98, `diagnostics.bundle.read` L99, `diagnostics.crashes.get` L100, `diagnostics.crashes.list` L101, `diagnostics.doctor.run` L102, `diagnostics.logs.tail` L103, `diagnostics.metrics.find` L104, `diagnostics.tools.failures` L105, `diagnostics.trace.find` L106, `diagnostics.trace.get` L107, `directory.page` L108, `events.batch.get` L109, `events.group.ack` L110, `events.group.get` L111, `events.groups.list` L112, `events.policy.get` L113.
    - `events.schedules.control` L114, `events.schedules.list` L115, `events.policy.set` L116, `events.rule.put` L117, `events.rule.remove` L118, `events.rules.list` L119, `events.report.submit` L120, `events.routes.declare` L121, `events.source.create` L122, `events.source.remove` L123, `events.source.rotate` L124, `events.source.test` L125, `events.source.update` L126, `events.sources.list` L127, `fs.list` L128, `guard.stats` L129.
    - `harness.auth.cancel` L130, `harness.auth.complete` L131, `harness.auth.start` L132, `harness.list` L133, `harness.probe` L134, `harness.review.dismiss` L135, `harness.review.dispatch` L136, `harness.thread.create` L137, `host.addresses` L138, `host.config.apply` L139, `host.drain` L140, `host.env.refresh` L141, `host.facts` L142, `host.storage` L143, `host.logs` L144, `host.membership.initialize` L145.
    - `host.pause` L146, `host.placement.commit` L147, `host.placement.freeze` L148, `host.power` L149, `host.removal.inspect` L150, `host.removal.prepare` L151, `host.resolveDependent` L152, `host.resume` L153, `host.settings.get` L154, `host.settings.set` L155, `host.update` L156, `inference.consent.grant` L157, `inference.limit.probe` L158, `inference.models.list` L159, `inference.notice.ack` L160, `inference.preflight` L161.
    - `inference.profile.borrow` L162, `inference.profile.registration` L163, `inference.profile.tombstone` L164, `inference.qualification.run` L165, `inference.profile.update` L166, `inference.profiles.list` L167, `inference.session.import` L168, `inference.signin.cancel` L169, `inference.signin.complete` L170, `inference.signin.start` L171, `inference.signout` L172, `inference.transfer.acknowledge` L173, `inference.transfer.seal` L174, `inference.transfer.start` L175, `inference.usage.query` L176, `interaction.answer` L177.
    - `interaction.secrets.put` L178, `keys.threads` L179, `ledger.query` L180, `log.entries` L181, `log.push` L182, `mcp.complete` L183, `mcp.prompts.get` L184, `mcp.prompts.list` L185, `message.deliver` L186, `policy.settings.get` L187, `policy.settings.put` L188, `preauth.list` L189, `preauth.remove` L190, `preauth.set` L191, `project.list` L192, `account.memory.read` L193.
    - `account.memory.apply` L194, `account.memory.citation` L195, `account.memory.preference` L196, `account.memory.forget.register` L197, `project.memory.v2.read` L198, `project.memory.v2.write` L199, `project.memory.v2.standing` L200, `project.memory.v2.salience` L201, `project.memory.forget.erase` L202, `account.coverage.observe` L203, `account.approvals.read` L204, `project.hire.catalogue` L205, `project.op` L206, `project.read` L207, `project.move` L208, `project.move.stage` L209.
    - `project.move.adopt` L210, `project.staff.activity` L211, `project.staff.create` L212, `project.staff.creation` L213, `project.staff.grant.install` L214, `project.staff.grant.observe` L215, `project.staff.grant.renew` L216, `rtc.cancel` L217, `rtc.candidate` L218, `rtc.offer` L219, `rules.list` L220, `rules.remove` L221, `rules.set` L222, `run_observed` L223, `recovery.snapshot.read` L224, `sandbox.preflight` L225.
    - `sandbox.provider.remove` L226, `sandbox.provider.replica` L227, `sandbox.provider.set` L228, `sandbox.resume` L229, `move.prepare` L230, `move.transfer` L231, `move.verify` L232, `move.status` L233, `sandbox.release` L234, `sandbox.reclaim` L235, `sandbox.resize` L236, `secrets.1password.configure` L237, `secrets.1password.refresh` L238, `secrets.list` L239, `secrets.providers.status` L240, `spaces.create` L241.
    - `spaces.delete` L242, `spaces.get` L243, `spaces.list` L244, `spaces.mutate` L245, `spaces.query` L246, `spaces.update` L247, `speech.transcribe` L248, `terminal.close` L249, `terminal.open` L250, `terminal.resize` L251, `terminal.write` L252, `thread.adopt` L253, `thread.archive` L254, `thread.unarchive` L255, `thread.compact` L256, `thread.configure` L257.
    - `thread.continue` L258, `thread.create` L259, `thread.delete` L260, `thread.entries` L261, `thread.export` L262, `thread.export.file` L263, `thread.import` L264, `thread.fork` L265, `thread.interrupt` L266, `thread.move` L267, `thread.move.plan` L268, `thread.move.cancel` L269, `thread.move.bridge` L270, `thread.move.partsReady` L271, `thread.pin` L272, `thread.prepare` L273.
    - `thread.recover` L274, `thread.rename` L275, `thread.resume` L276, `thread.rewind` L277, `thread.rewind.preview` L278, `thread.runner` L279, `thread.search` L280, `thread.setInference` L281, `thread.submit` L282, `thread.suspend` L283, `thread.timers.control` L284, `thread.timers.list` L285, `thread.title.regenerate` L286, `thread.skill.undo` L287, `thread.tool.stop` L288, `thread.visit` L289.
    - `thread.withdraw` L290, `usage.forward` L291, `workspace.checkpoint` L292, `workspace.restore` L293, `workspace.diff` L294, `workspace.list` L295, `workspace.read` L296, `workspace.ports` L297, `workspace.search` L298.
- [output.ts](../../../packages/protocol/src/ssp/output.ts)
  - Functions. `nextSspOutput` L8.
  - Types. `SspOutput` L1.
- [owner-skill-install.ts](../../../packages/protocol/src/ssp/owner-skill-install.ts)
  - Functions. `signedOwnerSkillInstall` L39, `signedOwnerMcpRemoval` L72, `signedOwnerMcpSave` L97, `signedOwnerOAuthGroupSave` L140, `signedOwnerOAuthGroupRemove` L173, `signedOwnerCapabilityMutate` L203, `signedOwnerSkillToggle` L234, `signedOwnerSkillRemove` L254, `signedOwnerOperationToggle` L274, `signedOwnerOperationRemove` L294, `verifyOwnerCapabilityGesture` L314.
  - Types. `OwnerMcpServerSaveInput` L92, `OwnerOAuthGroupSaveInput` L135, `OwnerOAuthGroupRemoveInput` L168, `OwnerCapabilityMutateInput` L198.
  - Values. `signedOwnerMcpInstall` L132, `signedOwnerMcpUpdate` L133.
  - Internal callables. `sha256Hex` L22, `signedIntent` L63.
- [project-home-mail.ts](../../../packages/protocol/src/ssp/project-home-mail.ts)
  - Functions. `projectHomeMailTarget` L29, `projectHomeStaffMailEvidence` L91.
  - Types. `ProjectHomeMailTarget` L16, `ProjectHomeStaffDelivery` L23.
- [resume.ts](../../../packages/protocol/src/ssp/resume.ts)
  - Functions. `conversationCursorInScope` L63, `conversationEpoch` L70, `conversationResumeCursor` L89, `planConversationSnapshot` L96, `planConversationResume` L132.
  - Types. `ConversationResumeCursor` L13, `ConversationPosition` L14, `ConversationScope` L16, `ConversationHistory` L21, `ConversationSnapshotPlan` L26, `ConversationResumePlan` L47, `ConversationResumeInput` L120.
  - Values. `conversationReplayLimits` L5.
  - Internal callables. `scopeKey` L59.
- [session.ts](../../../packages/protocol/src/ssp/session.ts)
  - Functions. `eventRuleFeature` L41.
  - Types. `Hello` L85, `Subscription` L86, `Snapshot` L87.
  - Schemas. `conversationCursorSchema` L12, `subscriptionCursorSchema` L17, `helloSchema` L24, `subscriptionSchema` L53, `snapshotSchema` L70, `updateSchema` L78.
  - Values. `accountHaltProofFeature` L38, `conversationFreshHeadFeature` L39, `eventRuleSpawnFeature` L40, `harnessV1Feature` L52.
  - Re-exports. `planLimits` from `../hub/limits.ts` L6, `DeliveryClass`, `deliveryIntervalsMs`, `sessionDefaults` from `./limits.ts` L7, `deliveryIntervalMs` from `./timing.ts` L9.
- [thread-summary.ts](../../../packages/protocol/src/ssp/thread-summary.ts)
  - Types. `DirectoryRecordKind` L219, `ThreadSummary` L220, `DecodedThreadSummary` L221, `Activity` L222.
  - Schemas. `activitySchema` L34, `threadSummarySchema` L115, `directoryRecordKindSchema` L218.
  - Values. `directoryRecordKinds` L97, `threadDeparture` L110.
  - Internal callables. `futureKind` L26.
- [timing.ts](../../../packages/protocol/src/ssp/timing.ts)
  - Functions. `deliveryIntervalMs` L6.
  - Re-exports. `DeliveryClass`, `deliveryIntervalsMs` from `./limits.ts` L4.
- [transcript-page.ts](../../../packages/protocol/src/ssp/transcript-page.ts)
  - Functions. `groupedTranscriptPage` L43.
  - Values. `transcriptPageEntry` L6.
  - Internal callables. `trackCalls` L19.

### `ssp/channels/`

- [dependents.ts](../../../packages/protocol/src/ssp/channels/dependents.ts)
  - Values. `credentialUpdate` L11, `credentialSnapshot` L12, `inferenceRelayRequest` L23, `inferenceRelaySnapshot` L71, `inferenceRelayUpdate` L76.
- [host.ts](../../../packages/protocol/src/ssp/channels/host.ts)
  - Types. `HostUpdate` L130, `HostSnapshot` L131, `HostDelta` L132, `HostCursor` L133.
  - Values. `hostCursor` L14, `notifyRecord` L16, `hostWorkspace` L41, `hostAttentionItem` L43, `threadSummaryPatch` L65, `hostSnapshot` L86, `hostDelta` L99, `hostUpdate` L117.
- [index.ts](../../../packages/protocol/src/ssp/channels/index.ts)
  - Functions. `sspChannelKind` L146, `canSubscribeToSspChannel` L166, `decodeSspChannelBody` L189.
  - Types. `SspChannelKind` L144.
  - Values. `browserSnapshot` L54, `browserDelta` L55, `terminalCursor` L56, `terminalSnapshot` L59, `terminalUpdate` L63, `sspChannels` L65.
  - Re-exports. `*` from `./dependents.ts` L28, `*` from `./host.ts` L29, `*` from `./runner.ts` L30, `traceTailSnapshot` from `./trace.ts` L31.
- [runner.ts](../../../packages/protocol/src/ssp/channels/runner.ts)
  - Values. `revisionCursor` L13, `sequenceCursor` L14, `threadSnapshot` L17, `threadDelta` L23, `conversationSnapshot` L58, `chordUpdate` L77, `taskGraphSnapshot` L141.
- [trace.ts](../../../packages/protocol/src/ssp/channels/trace.ts)
  - Functions. `isThreadTraceChannel` L5.
  - Values. `traceTailSnapshot` L28.

### `ssp/events/`

- [channel-read.ts](../../../packages/protocol/src/ssp/events/channel-read.ts)
  - Types. `ChannelReadArgs` L30.
  - Values. `channelReadArgs` L6, `channelReadResult` L14.
- [hook-request.ts](../../../packages/protocol/src/ssp/events/hook-request.ts)
  - Functions. `hookControlAccount` L41.
  - Types. `EnrolledHookRequest` L40.
  - Values. `hookDeclaration` L6, `hookDeclarationCall` L12, `enrolledHookRequest` L23.
- [index.ts](../../../packages/protocol/src/ssp/events/index.ts)
  - Types. `Severity` L27, `Urgency` L29, `EventDraft` L100, `HeldGroup` L129, `GroupSummary` L172, `EventWakePolicy` L230, `WakeSnapshot` L278, `WakeDecision` L304.
  - Values. `targetId` L25, `severity` L26, `urgency` L28, `wakeClass` L30, `eventDraft` L99, `receivedEventDraft` L110, `heldGroup` L113, `heldGroupsFrame` L130, `groupStates` L132, `eventHistoryFilter` L133, `eventPageSize` L144, `eventToolQuery` L145, `eventToolPage` L152, `eventToolCursor` L153, `groupSummary` L159, `eventWakePolicy` L227, `policyBounds` L231, `policyPatch` L246, `wakeSnapshot` L261, `wakeDecision` L280, `eventManagementArgs` L307, `projectEventReport` L351, `projectEventReportResult` L360.
  - Re-exports. `channelStatusArgs`, `channelMethodShapes` from `../methods/channels.ts` L362, `AgentNotice`, `agentNotice`, `agentNoticeCall`, `accountNoticePushRequest`, `agentNoticeEnvelope`, `gatewayNoticeReceipt`, `noticeBriefingPage`, `noticeBriefingRequest`, `BriefingNotices`, `channelNotifyFrame`, `channelPreferenceProjection`, `NotifyPrefs`, `noticeFromFrame`, `noticeToFrame`, `notifyArgs`, `notifyPreferences` from `./notifications.ts` L363, `createScheduleArgs`, `eventScheduleSpec`, `recordScheduleOutcomeArgs`, `ScheduleAction`, `ScheduleOutcome`, `scheduleAction`, `scheduleControlArgs`, `scheduleOutcome` from `./schedules.ts` L381, `eventSourceList` from `./source-list.ts` L392, `hookHealth`, `hookHealthGet`, `hookHealthResult`, `HookHealth`, `HookHealthGet`, `HookHealthResult` from `./source-health.ts` L393, `ChannelReadArgs`, `channelReadArgs`, `channelReadResult` from `./channel-read.ts` L402, `hookDeclaration`, `hookDeclarationCall`, `enrolledHookRequest`, `hookControlAccount`, `EnrolledHookRequest` from `./hook-request.ts` L403.
  - Internal callables. `payload` L67.
- [notifications.ts](../../../packages/protocol/src/ssp/events/notifications.ts)
  - Functions. `noticeToFrame` L50, `noticeFromFrame` L59.
  - Types. `NotifyPrefs` L38, `AgentNotice` L39, `BriefingNotices` L104.
  - Values. `notifyPreferences` L8, `channelPreferenceProjection` L15, `notifyArgs` L20, `agentNoticeCall` L26, `agentNotice` L32, `channelNotifyFrame` L40, `accountNoticePushRequest` L68, `agentNoticeEnvelope` L76, `gatewayNoticeReceipt` L81, `noticeBriefingRequest` L87, `noticeBriefingPage` L93.
- [schedules.ts](../../../packages/protocol/src/ssp/events/schedules.ts)
  - Types. `ScheduleAction` L56, `ScheduleOutcome` L57.
  - Values. `eventScheduleSpec` L12, `storedEventScheduleSpec` L19, `scheduleAction` L27, `scheduleOutcome` L35, `createScheduleArgs` L39, `scheduleControlArgs` L50, `recordScheduleOutcomeArgs` L51.
- [source-health.ts](../../../packages/protocol/src/ssp/events/source-health.ts)
  - Types. `HookHealth` L27, `HookHealthGet` L28, `HookHealthResult` L29.
  - Values. `hookHealth` L13, `hookHealthGet` L21, `hookHealthResult` L22.
- [source-list.ts](../../../packages/protocol/src/ssp/events/source-list.ts)
  - Values. `eventSourceList` L32.

### `ssp/events/fixtures/`

- [held-group-wire.ts](../../../packages/protocol/src/ssp/events/fixtures/held-group-wire.ts)
  - Functions. `checkHeldGroupWire` L37.

### `ssp/fixtures/`

- [browser-input.ts](../../../packages/protocol/src/ssp/fixtures/browser-input.ts)
  - Values. `browserInputFixtures` L3.
- [capability-methods.ts](../../../packages/protocol/src/ssp/fixtures/capability-methods.ts)
  - Values. `capabilityMethodFixtures` L16.
- [channel-methods.ts](../../../packages/protocol/src/ssp/fixtures/channel-methods.ts)
  - Values. `channelMethodFixtures` L24.
- [commerce-and-export.ts](../../../packages/protocol/src/ssp/fixtures/commerce-and-export.ts)
  - Values. `commerceFixtures` L2, `exportReceiptFixture` L7.
- [coordination.ts](../../../packages/protocol/src/ssp/fixtures/coordination.ts)
  - Values. `coordinationMethodFixtures` L48.
- [errors.ts](../../../packages/protocol/src/ssp/fixtures/errors.ts)
  - Types. `ErrorConformanceCase` L66.
  - Values. `errorConformanceCases` L1.
- [event-methods.ts](../../../packages/protocol/src/ssp/fixtures/event-methods.ts)
  - Values. `eventMethodFixtures` L45.
- [fake-method-peer.ts](../../../packages/protocol/src/ssp/fixtures/fake-method-peer.ts)
  - Functions. `replayMethodCall` L46.
  - Values. `fakeMethodTable` L19, `methodFixtures` L21.
- [harness-methods.ts](../../../packages/protocol/src/ssp/fixtures/harness-methods.ts)
  - Values. `harnessMethodFixtures` L38.
- [headers.ts](../../../packages/protocol/src/ssp/fixtures/headers.ts)
  - Values. `headerFixtures` L7.
- [host-operations.ts](../../../packages/protocol/src/ssp/fixtures/host-operations.ts)
  - Values. `hostOperationFixtures` L41.
- [index.ts](../../../packages/protocol/src/ssp/fixtures/index.ts)
  - Re-exports. `checkHeldGroupWire` from `../events/fixtures/held-group-wire.ts` L1, `exportSchemas` from `../../export.ts` L2, `channelMethodFixtures` from `./channel-methods.ts` L3, `fakeMethodTable`, `methodFixtures`, `replayMethodCall` from `./fake-method-peer.ts` L4, `headerFixtures` from `./headers.ts` L9, `fakeConversationSubscription`, `fakeDaemonHello`, `fakeResumeSnapshots` from `./session.ts` L10, `fakeThreadSummary`, `queuedSummaryFixtures`, `threadSummaryFixture` from `./thread-summary.ts` L15, `interactionViewFixture` from `./thread-management.ts` L17.
- [inference-methods.ts](../../../packages/protocol/src/ssp/fixtures/inference-methods.ts)
  - Values. `inferenceMethodFixtures` L4, `leaseFixture` L122.
- [move.ts](../../../packages/protocol/src/ssp/fixtures/move.ts)
  - Values. `moveFixtures` L13.
- [project-account.ts](../../../packages/protocol/src/ssp/fixtures/project-account.ts)
  - Values. `projectAccountFixtures` L28.
- [quality-methods.ts](../../../packages/protocol/src/ssp/fixtures/quality-methods.ts)
  - Values. `qualityMethodFixtures` L52.
  - Internal callables. `pair` L49.
- [session-calls.ts](../../../packages/protocol/src/ssp/fixtures/session-calls.ts)
  - Values. `sessionCallFixtures` L11.
- [session.ts](../../../packages/protocol/src/ssp/fixtures/session.ts)
  - Values. `fakeDaemonHello` L15, `fakeConversationSubscription` L26, `fakeResumeSnapshots` L34.
- [staff-lifecycle.ts](../../../packages/protocol/src/ssp/fixtures/staff-lifecycle.ts)
  - Values. `staffLifecycleFixtures` L2.
- [thread-management.ts](../../../packages/protocol/src/ssp/fixtures/thread-management.ts)
  - Values. `interactionViewFixture` L12, `threadManagementFixtures` L38.
- [thread-summary.ts](../../../packages/protocol/src/ssp/fixtures/thread-summary.ts)
  - Values. `threadSummaryFixture` L3, `fakeThreadSummary` L42, `queuedSummaryFixtures` L47.

### `ssp/guards/`

- [thread-summary.grit](../../../packages/protocol/src/ssp/guards/thread-summary.grit). Biome Grit rule. Rejects locally redeclared `ThreadSummary` and `Activity` type aliases and interfaces and points callers to the SSP import.

### `ssp/methods/`

- [account.ts](../../../packages/protocol/src/ssp/methods/account.ts)
  - Values. `accountMethodShapes` L10.
  - Wire names and configuration keys.
    - `account.op` mutation L11, `account.read` read L12.
- [browser-input.ts](../../../packages/protocol/src/ssp/methods/browser-input.ts)
  - Types. `BrowserControlState` L6, `BrowserInputModifiers` L15, `BrowserInputEvent` L70, `BrowserInputParams` L77, `BrowserInputResult` L83.
  - Values. `browserControlState` L5, `browserInputModifiers` L8, `browserInputEvent` L23, `browserInputParams` L72, `browserInputResult` L79, `browserInputShapes` L85.
  - Wire names and configuration keys.
    - `browser.input` mutation L86.
- [capabilities.ts](../../../packages/protocol/src/ssp/methods/capabilities.ts)
  - Values. `capabilityMethodShapes` L291.
  - Wire names and configuration keys.
    - `capability.list` read L292, `capability.tools` read L301, `capability.server.probe` read L315, `capability.server.undo` mutation L333, `capability.server.save` mutation L343, `capability.item.mutate` mutation L354, `capability.server.restart` mutation L366, `capability.oauthGroup.save` mutation L371, `capability.oauthGroup.remove` mutation L380, `capability.oauthGroup.auth.begin` mutation L389, `capability.oauthGroup.auth.signOut` mutation L399, `capability.auth.begin` mutation L406, `capability.auth.status` read L416, `capability.auth.cancel` mutation L424, `capability.auth.signOut` mutation L429, `capability.secret.list` read L436.
    - `capability.secret.set` mutation L447, `capability.secret.delete` mutation L452, `capability.skill.install` mutation L457, `capability.skill.find` read L470, `capability.history` read L483, `secrets.list` read L492, `secrets.providers.status` read L503, `browser.pair.begin` mutation L539, `browser.pair.list` read L554, `browser.pair.revoke` mutation L569, `browser.hosts.list` read L574, `browser.preferences.set` mutation L598, `payments.status` read L611, `payments.preferences.set` mutation L639.
- [channels.ts](../../../packages/protocol/src/ssp/methods/channels.ts)
  - Values. `channelStatusArgs` L17, `channelMethodShapes` L95.
  - Wire names and configuration keys.
    - `channel.bindings.list` read L96, `channel.binding.create` mutation L101, `channel.binding.update` mutation L121, `channel.binding.remove` mutation L135, `channel.binding.check` mutation L140, `channel.link.begin` mutation L148, `channel.identities.list` read L153, `channel.identity.approve` mutation L161, `channel.identity.remove` mutation L171, `channel.routes.list` read L176, `channel.route.put` mutation L181, `channel.route.remove` mutation L186, `channel.notices.list` read L195.
- [containers.ts](../../../packages/protocol/src/ssp/methods/containers.ts)
  - Values. `containerOperations` L66.
  - Wire names and configuration keys.
    - `container.engines` read L67, `container.create` mutation L72, `container.start` mutation L81, `container.stop` mutation L82, `container.recreate` mutation L87, `container.destroy` mutation L92.
- [coordination.ts](../../../packages/protocol/src/ssp/methods/coordination.ts)
  - Types. `DirectoryThreadKeyParams` L130, `DirectoryThreadKeyResult` L131.
  - Values. `projectShell` L46, `coordinationMethodShapes` L133.
  - Re-exports. `projectTotals` L115.
  - Wire names and configuration keys.
    - `host.membership.initialize` L134, `host.placement.commit` L135, `host.placement.freeze` L136, `directory.page` read L137, `keys.threads` L146, `log.entries` read L147, `log.push` mutation L156, `project.list` read L164, `message.deliver` mutation L174, `interaction.secrets.put` mutation L193, `apps.request` mutation L198.
- [credential.ts](../../../packages/protocol/src/ssp/methods/credential.ts)
  - Types. `LeaseAcquire` L72, `LeaseGrant` L73, `LeaseDenied` L74, `LeaseRevoked` L75.
  - Values. `leaseAcquire` L22, `leaseGrant` L41, `leaseDenied` L48, `leaseRevoked` L66, `sealedSessionTransfer` L77, `sessionTransferAcknowledgement` L82, `sessionTransferStart` L90, `sealedSessionTransferOffer` L97, `credentialMethodShapes` L106, `runnerReplayObservation` L149, `runnerInferenceParams` L162.
  - Wire names and configuration keys.
    - `inference.transfer.start` mutation L107, `inference.transfer.seal` read L118, `inference.transfer.acknowledge` mutation L123, `credential.lease.acquire` mutation L128, `inference.session.import` mutation L133, `inference.replay.ready` L163, `inference.stream.begin` L164, `inference.stream.finish` L165, `inference.availability` L166, `inference.hold.current` L167, `inference.hold.wait` L171, `inference.accessDenied` L176, `inference.limitExceeded` L182, `inference.unavailable` L192, `inference.model.rebind` L202, `inference.reasoning.epoch` L207.
    - `inference.capability.epoch` L208, `credential.token` L212, `credential.unauthorized` L217, `inference.context` L218, `capability.learned` L223, `inference.acquire` L232, `inference.renew` L246, `inference.release` L252, `usage.report` L257.
- [events.ts](../../../packages/protocol/src/ssp/methods/events.ts)
  - Functions. `eventReceiptShapes` L164.
  - Values. `eventReadShapes` L83.
  - Wire names and configuration keys.
    - `events.schedules.list` read L84, `events.batch.get` read L89, `events.sources.list` read L110, `events.source.rotate` mutation L115, `events.source.test` mutation L120, `events.groups.list` read L133, `events.group.get` read L143, `events.rules.list` read L153, `events.policy.get` read L158, `events.schedules.control` mutation L167, `events.source.create` mutation L172, `events.source.update` mutation L195, `events.source.remove` mutation L206, `events.group.ack` mutation L211, `events.rule.put` mutation L221, `events.rule.remove` mutation L234.
    - `events.policy.set` mutation L239.
- [export-receipt.ts](../../../packages/protocol/src/ssp/methods/export-receipt.ts)
  - Values. `exportScope` L5, `exportReceipt` L10.
  - Wire names and configuration keys.
    - `audit.export.record` mutation L11.
- [guard-history.ts](../../../packages/protocol/src/ssp/methods/guard-history.ts)
  - Functions. `guardHistorySchema` L36.
  - Values. `guardConfirmationFact` L6, `guardRefusalFact` L19, `guardCounters` L29.
- [harness.ts](../../../packages/protocol/src/ssp/methods/harness.ts)
  - Values. `harnessThreadCreateParams` L16, `harnessMethodShapes` L25.
  - Wire names and configuration keys.
    - `harness.list` read L26, `harness.probe` read L34, `harness.thread.create` mutation L46, `harness.auth.start` mutation L55, `harness.auth.complete` mutation L73, `harness.auth.cancel` mutation L86, `harness.review.dispatch` mutation L96, `harness.review.dismiss` mutation L110.
- [host-operations.ts](../../../packages/protocol/src/ssp/methods/host-operations.ts)
  - Values. `hostFacts` L89, `sharedBrowserSites` L192, `recoveryChunkBytes` L504, `recoveryChunkRequest` L505, `recoveryChunkResult` L512, `hostOperationShapes` L519.
  - Wire names and configuration keys.
    - `inference.proxy` L215, `inference.projectReportIntervalMs` L216, `commerce.signatureTags` L217, `release.advisoryOrigin` L219, `runSlots.limit` L224, `directory.padShells` L226, `events.alwaysOn` L227, `toolenv.exclude` L228, `move.excludeSecretFiles` L229, `guard.local` L230, `capabilities.browser.shared_sites` L231, `capabilities.browser.preferred_owner_host` L232, `capabilities.payments.rail_order` L233, `capabilities.web.hosted_search` L241, `capabilities.web.local_origins` L242, `capabilities.computer.enabled` L256.
    - `capabilities.computer.runtime_path` L257, `capabilities.computer.service_path` L258, `capabilities.computer.codex_home` L259, `admission.ageingMs` L261, `scheduler.tickMs` L262, `checkpoint.maxPerThread` L263, `checkpoint.largeFileBytes` L264, `checkpoint.idleRetentionMs` L265, `checkpoint.storeLimitBytes` L266, `scheduler.sleepJumpTicks` L267, `scheduler.jitterPercent` L268, `disk.pauseBelowBytes` L269, `disk.resumeAboveBytes` L270, `runner.maintenanceDeadlineMs` L271, `runner.heartbeatTimeoutMs` L272, `runner.concurrentLoads` L273.
    - `runner.viewCapacity` L274, `runner.idleWithoutSubscribersMs` L275, `runner.idleWithSubscribersMs` L276, `sleep.inhibitorGraceMs` L277, `commands.maxTtlMs` L278, `commands.serverPatterns` L279, `runner.memoryHigh` L280, `runner.memoryMax` L281, `runner.tasksMax` L282, `sandbox.pauseWhileLimited` L283, `sandbox.releaseAfterIdleDays` L284, `container.docker.endpoint` L285, `container.apple.path` L286, `sandbox.idlePauseMin` L287, `sandbox.budgets` L288, `harnesses.codex.enabled` L289.
    - `harnesses.codex.binary_path` L290, `harnesses.codex.auth_mode` L291, `harnesses.codex.profiles` L292/L305, `harnesses.antigravity.enabled` L293, `harnesses.antigravity.binary_path` L294, `harnesses.antigravity.profiles` L295/L306, `harnesses.antigravity.allow_prompt_append` L296, `harnesses.claude.enabled` L297, `harnesses.claude.binary_path` L298, `harnesses.claude.profiles` L299/L307, `recovery.snapshot.read` read L520, `host.env.refresh` mutation L525, `host.facts` read L537, `host.storage` read L538, `thread.export.file` mutation L554, `host.addresses` read L564.
    - `host.settings.get` read L574, `host.settings.set` mutation L579, `fs.list` read L584, `workspace.list` read L593, `workspace.ports` read L609, `workspace.search` read L616, `workspace.read` read L621, `workspace.checkpoint` L626, `workspace.restore` L627, `workspace.diff` L628, `terminal.open` mutation L629, `terminal.write` mutation L634, `terminal.resize` mutation L639, `terminal.close` mutation L644, `sandbox.preflight` read L645, `sandbox.resume` mutation L668.
    - `sandbox.release` mutation L669, `sandbox.reclaim` mutation L670, `sandbox.resize` mutation L671, `sandbox.provider.replica` mutation L684, `sandbox.provider.remove` mutation L693, `sandbox.provider.set` mutation L694, `device.call` mutation L700.
- [inference.ts](../../../packages/protocol/src/ssp/methods/inference.ts)
  - Functions. `usageIdMatchesThread` L116.
  - Types. `PublicSignInAttempt` L248.
  - Values. `usageEnumerations` L81, `helperUsageName` L141, `inferenceMethodShapes` L249.
  - Re-exports. `publicInferenceFieldsOnly` from `../../public-inference-fields.ts` L3, `siwcIssuer`, `firstRegistrationClient`, `suspensionDetail`, `inferencePlanTiers`, `inferenceLimitSnapshot`, `profilePublic`, `profileEntry`, `profileRegistration`, `profileTombstone`, `signedProfileTombstone`, `profileTombstoneSigningDomain`, `verifyProfileTombstoneSignature`, `inferencePin`, `sessionRecord`, `signInAttempt`, `sessionTransfer`, `ProfilePublic`, `SuspensionDetail`, `ProfileEntry`, `ProfileRegistration`, `ProfileTombstone`, `InferencePin`, `SessionRecord`, `SessionTransfer`, `Attempt`, `inferenceProfileUpdated`, `inferenceChanged` from `../../inference-records.ts` L23.
  - Wire names and configuration keys.
    - `usage.forward` mutation L250, `inference.profiles.list` read L257, `inference.profile.borrow` mutation L262, `inference.profile.registration` read L267, `inference.profile.update` mutation L272, `inference.qualification.run` mutation L284, `inference.profile.tombstone` mutation L300, `inference.consent.grant` mutation L305, `inference.notice.ack` mutation L310, `inference.signout` mutation L315, `inference.models.list` read L320, `inference.limit.probe` mutation L330, `inference.usage.query` read L335, `inference.preflight` read L360, `inference.signin.start` mutation L393, `inference.signin.complete` mutation L406.
    - `inference.signin.cancel` mutation L411.
- [move.ts](../../../packages/protocol/src/ssp/methods/move.ts)
  - Types. `WorkspaceArtifact` L124, `MigrationManifest` L150.
  - Schemas. `needsSchema` L27.
  - Values. `snapshotPeerKey` L8, `sharedBinding` L15, `sharedTree` L21, `destinationReport` L56, `moveChunkBytes` L79, `moveArtifactChunk` L81, `moveArtifact` L86, `workspaceArtifact` L116, `signedManifest` L151, `forwardedDelivery` L179, `moveAddress` L190, `moveNeeds` L195, `moveCallShapes` L201.
  - Wire names and configuration keys.
    - `move.prepare` read L202, `move.verify` mutation L207, `move.transfer` mutation L216, `move.status` read L229.
- [project-move.ts](../../../packages/protocol/src/ssp/methods/project-move.ts)
  - Values. `projectMoveAddress` L10, `projectMoveIdentity` L15, `projectMoveManifest` L23, `projectMoveStage` L28, `projectMoveStageReply` L32, `projectMoveResult` L33, `projectMoveMethods` L35.
  - Wire names and configuration keys.
    - `project.move` mutation L36, `project.move.stage` mutation L37, `project.move.adopt` mutation L38.
- [project-staff.ts](../../../packages/protocol/src/ssp/methods/project-staff.ts)
  - Values. `remoteStaffWorkspace` L14, `remoteStaffCreation` L19, `remoteStaffCreationObservation` L32, `remoteStaffThread` L36, `remoteStaffGrant` L37, `remoteStaffGrantObservation` L41, `remoteStaffGrantRenewal` L46, `renewedRemoteStaffGrant` L53, `remoteStaffActivity` L57, `remoteStaffActivityReply` L66, `projectStaffMethodShapes` L72.
  - Wire names and configuration keys.
    - `project.staff.activity` read L73, `project.staff.grant.renew` read L78, `project.staff.create` mutation L83, `project.staff.creation` read L88, `project.staff.grant.install` mutation L93, `project.staff.grant.observe` read L98.
- [project.ts](../../../packages/protocol/src/ssp/methods/project.ts)
  - Values. `projectMemoryV2ReadParams` L29, `projectMemoryV2ReadResult` L37, `projectMemoryV2WriteParams` L40, `projectMemoryV2WriteResult` L51, `projectMemoryV2StandingParams` L54, `projectMemoryV2StandingResult` L62, `projectMemoryV2SalienceParams` L68, `projectMemoryV2SalienceResult` L83, `projectMemoryForgetEraseParams` L88, `projectMemoryForgetEraseResult` L94, `accountMemoryForgetRegisterParams` L100, `accountMemoryForgetRegisterResult` L105, `capabilityCoverageObservation` L110, `chiefApprovalPage` L118, `chiefApprovalFacts` L123, `projectHireCatalogueResult` L134, `projectMethodShapes` L144.
  - Wire names and configuration keys.
    - `account.memory.read` mutation L145, `account.memory.apply` mutation L146, `account.memory.citation` mutation L151, `account.memory.preference` mutation L156, `account.memory.forget.register` mutation L161, `project.memory.v2.read` read L166, `project.memory.v2.write` mutation L171, `project.memory.v2.standing` read L176, `project.memory.v2.salience` mutation L181, `project.memory.forget.erase` mutation L186, `account.approvals.read` read L191, `account.coverage.observe` mutation L196, `project.hire.catalogue` read L201, `project.op` mutation L206, `project.read` read L211.
- [quality.ts](../../../packages/protocol/src/ssp/methods/quality.ts)
  - Functions. `decodeDiagnosticsBundleChunk` L295.
  - Types. `PreauthorisationUsage` L138.
  - Values. `guardStatsHistory` L129, `policySettings` L140, `ownerAccessScope` L184, `stoppedEffect` L212, `stopReceipt` L220, `auditCheckpointRow` L226, `qualityMethodShapes` L305.
  - Internal callables. `read` L262, `change` L265.
  - Wire names and configuration keys.
    - `policy.settings.get` L306, `policy.settings.put` L307, `rules.list` L308, `rules.set` L316, `rules.remove` L317, `preauth.list` L318, `preauth.set` L322, `preauth.remove` L331, `caps.list` L332, `caps.set` L333, `access.get` L334, `access.set` L338, `control.stop` L347, `control.undo` L348, `control.pause` L352, `control.resume` L353.
    - `control.halt` L354, `audit.purge` L358, `audit.query` L362, `audit.explain` L375, `audit.verify` L376, `audit.checkpoints` L385, `ledger.query` L389, `guard.stats` L422, `diagnostics.logs.tail` L426, `diagnostics.trace.find` L437, `diagnostics.trace.get` L442, `diagnostics.metrics.find` L447, `diagnostics.crashes.list` L452, `diagnostics.crashes.get` L457, `diagnostics.tools.failures` L458, `diagnostics.doctor.run` L463.
    - `diagnostics.bundle.create` L468, `diagnostics.bundle.read` L479.
- [schedule-rows.ts](../../../packages/protocol/src/ssp/methods/schedule-rows.ts)
  - Values. `scheduleListParams` L7, `scheduleControl` L8, `scheduleListResult` L9, `timerControlParams` L26, `timerControlResult` L27, `threadTimerShapes` L33.
  - Wire names and configuration keys.
    - `thread.timers.list` read L34, `thread.timers.control` mutation L39.
- [session-calls.ts](../../../packages/protocol/src/ssp/methods/session-calls.ts)
  - Values. `removalTarget` L16, `removalInspection` L17, `removalPreparation` L22, `submissionReference` L57, `hostConfigApplyParams` L77, `localRunnerRegistration` L82, `threadCompactionResult` L91, `sessionCallShapes` L96.
  - Wire names and configuration keys.
    - `thread.submit` mutation L97, `thread.interrupt` mutation L117, `thread.withdraw` mutation L128, `thread.continue` mutation L135, `thread.visit` mutation L140, `thread.entries` read L149, `thread.search` read L158, `thread.runner` read L178, `thread.prepare` mutation L184, `thread.rename` mutation L189, `thread.title.regenerate` mutation L194, `thread.archive` mutation L199, `thread.unarchive` mutation L204, `thread.tool.stop` mutation L209, `thread.compact` mutation L219, `thread.rewind` mutation L224.
    - `blob.get` read L236, `blob.put.begin` mutation L247, `blob.put.part` mutation L255, `blob.put.end` mutation L260, `rtc.offer` mutation L261, `rtc.candidate` mutation L267, `rtc.cancel` mutation L273, `host.config.apply` mutation L279, `host.update` mutation L280, `host.drain` mutation L291, `host.power` mutation L296, `host.removal.inspect` read L301, `host.removal.prepare` mutation L307, `host.pause` mutation L313, `host.resume` mutation L314, `host.logs` read L315.
- [staff-lifecycle.ts](../../../packages/protocol/src/ssp/methods/staff-lifecycle.ts)
  - Values. `staffHostEffect` L5, `remoteStaffLifecycle` L20, `staffLifecycleReceipt` L25, `staffLifecycleMethods` L29.
  - Wire names and configuration keys.
    - `project.staff.lifecycle.apply` mutation L30, `project.staff.lifecycle.observe` read L35.
- [thread-management.ts](../../../packages/protocol/src/ssp/methods/thread-management.ts)
  - Values. `workspaceSource` L35, `interactionResolution` L114, `interactionView` L203, `interactionAnswerResult` L282, `threadManagementShapes` L391, `threadCreateParams` L572, `threadForkParams` L573.
  - Wire names and configuration keys.
    - `thread.create` mutation L393, `interaction.answer` mutation L424, `thread.pin` mutation L434, `thread.delete` mutation L443, `thread.skill.undo` mutation L444, `thread.configure` mutation L449, `thread.suspend` mutation L456, `thread.recover` mutation L457, `thread.resume` mutation L472, `thread.setInference` mutation L473, `thread.rewind.preview` read L485, `thread.fork` mutation L491, `thread.adopt` mutation L502, `thread.move.plan` read L524, `thread.move.cancel` mutation L529, `thread.move` mutation L534.
    - `thread.move.bridge` mutation L545, `thread.move.partsReady` mutation L562.

### `rp1/`

- [account-questions.ts](../../../packages/protocol/src/rp1/account-questions.ts)
  - Values. `RpAccountQuestionApply` L6, `RpAccountQuestionInteraction` L14, `RpAccountQuestionInteractionResult` L15.
- [advisories.ts](../../../packages/protocol/src/rp1/advisories.ts)
  - Values. `RpAdvisoryCapabilities` L5, `RpAdvisoryMatches` L9.
- [blobs.ts](../../../packages/protocol/src/rp1/blobs.ts)
  - Values. `RpBlobAdoptParams` L6, `RpBlobAdoptResult` L13.
- [change-watch.ts](../../../packages/protocol/src/rp1/change-watch.ts)
  - Values. `RpChangeWatchRegister` L10, `RpChangeWatchSweep` L16, `RpChangeWatchState` L17, `RpChangeWatchInput` L18.
- [configure.ts](../../../packages/protocol/src/rp1/configure.ts)
  - Values. `RpThreadConfigureParams` L6, `RpThreadConfigureResult` L29.
- [deliveries.ts](../../../packages/protocol/src/rp1/deliveries.ts)
  - Types. `InboxDeliveryKind` L78, `DeliverItem` L87, `DeliverResult` L134.
  - Values. `DeliveryPayloads` L26, `InboxDelivery` L65, `DeliverItem` L80, `DeliverItemHeader` L89, `DeliverResult` L95, `RpThreadDeliverParams` L136, `RpThreadDeliverResult` L140.
  - Re-exports. `submissionReference` L14, `interactionAnswerResult`, `interactionView` from `../ssp/methods/thread-management.ts` L15.
- [diagnostics.ts](../../../packages/protocol/src/rp1/diagnostics.ts)
  - Types. `DiagnosticsThreadQuery` L27, `DiagnosticsThreadBody` L28.
  - Values. `RpDiagnosticsRingParams` L5, `RpDiagnosticsRingResult` L6, `RpDiagnosticsThreadParams` L7, `RpDiagnosticsThreadResult` L12, `RpDiagnosticsThreadBody` L18.
- [errors.ts](../../../packages/protocol/src/rp1/errors.ts)
  - Functions. `invalidParamsPath` L68, `brokerToolError` L78.
  - Values. `RpError` L44.
- [event-source-tool.ts](../../../packages/protocol/src/rp1/event-source-tool.ts)
  - Values. `eventSourceToolCall` L5, `RpEventSourceToolParams` L12, `RpEventSourceToolResult` L17, `eventDispositionToolCall` L19, `RpEventDispositionToolParams` L24, `RpEventDispositionToolResult` L29.
- [forwarded-methods.ts](../../../packages/protocol/src/rp1/forwarded-methods.ts)
  - Values. `RpForwardedThreadEntriesParams` L14, `RpForwardedThreadSearchParams` L15, `RpThreadContinueParams` L16, `RpThreadContinueResult` L17, `RpThreadSkillUndoParams` L18, `RpThreadSkillUndoResult` L19, `RpThreadToolStopParams` L20, `RpThreadToolStopResult` L21, `RpThreadTimersListParams` L22, `RpThreadTimersListResult` L23, `RpThreadTimersControlParams` L24, `RpThreadTimersControlResult` L25, `RpThreadTitleRegenerateParams` L26, `RpThreadTitleRegenerateResult` L27, `RpThreadRewindPreviewParams` L28, `RpThreadRewindPreviewResult` L29, `RpThreadRewindParams` L33, `RpThreadRewindResult` L39, `rpForwardedMethodNames` L46, `rpForwardedMethodTable` L50.
  - Re-exports. `rpThreadContinueFeature` from `../forwarding.ts` L11.
- [harness-orchestration.ts](../../../packages/protocol/src/rp1/harness-orchestration.ts)
  - Values. `RpHarnessOrchestrateInventoryParams` L11, `RpHarnessOrchestratePeerHost` L19, `RpHarnessOrchestrateWorkspace` L26, `RpHarnessOrchestrateProject` L33, `RpHarnessOrchestrateResolved` L43, `RpHarnessOrchestrateInventoryResult` L57, `RpHarnessOrchestrateWorkerSpec` L68, `RpHarnessOrchestrateSpawnParams` L86, `RpHarnessOrchestrateSpawnedWorker` L110, `RpHarnessOrchestrateSpawnResult` L126, `RpHarnessOrchestrateInspectParams` L132, `RpHarnessOrchestrateThreadView` L147, `RpHarnessOrchestrateEntry` L171, `RpHarnessOrchestrateInspectResult` L178, `RpHarnessOrchestrateMessageParams` L185, `RpHarnessOrchestrateMessageResult` L193, `RpHarnessOrchestrateControlParams` L202, `RpHarnessOrchestrateControlResult` L215, `RpHarnessOrchestrateInfoParams` L226, `RpHarnessOrchestrateInfoResult` L231, `RpMemoryReadParams` L244, `RpMemoryReadResult` L250, `RpMemoryWriteParams` L254, `RpMemoryWriteResult` L263, `RpMemoryStandingParams` L267, `RpMemoryStandingResult` L273, `RpMemorySalienceParams` L282, `RpMemorySalienceResult` L293, `RpInferenceDecideParams` L299, `RpInferenceDecideResult` L303.
- [hosted-search.ts](../../../packages/protocol/src/rp1/hosted-search.ts)
  - Values. `RpHostedSearchAudit` L4, `RpHostedSearchAck` L11, `RpHostedSearchSettingsParams` L13, `RpHostedSearchSettings` L14.
- [index.ts](../../../packages/protocol/src/rp1/index.ts)
  - Re-exports. `rpLimits` from `./limits.ts` L1, `*` from `./tool-output.ts` L2, `*` from `./configure.ts` L3, `*` from `./blobs.ts` L4, `*` from `./deliveries.ts` L5, `*` from `./move.ts` L6, `*` from `./reads.ts` L7, `*` from `./records.ts` L8, `*` from `./runner.ts` L9, `*` from `./progress.ts` L10, `*` from `./hosted-search.ts` L11, `*` from `./subscriptions.ts` L12, `*` from `./policy.ts` L13, `*` from `./usage.ts` L14, `*` from `./workspace.ts` L15, `*` from `./forwarded-methods.ts` L16, `*` from `./project.ts` L17, `*` from `./account-questions.ts` L18, `*` from `./memory-child.ts` L19, `rpMethodTable` from `./method-table.ts` L20, `*` from `./pin.ts` L21, `*` from `./inference.ts` L22, `*` from `./diagnostics.ts` L23, `*` from `./otlp.ts` L24, `*` from `./advisories.ts` L25, `*` from `./thread-notify.ts` L26, `*` from `./errors.ts` L27, `*` from `./change-watch.ts` L28, `*` from `./named-shapes.ts` L29, `eventSourceToolCall`, `eventDispositionToolCall`, `RpEventDispositionToolParams`, `RpEventDispositionToolResult`, `RpEventSourceToolParams`, `RpEventSourceToolResult` from `./event-source-tool.ts` L31, `rpPlacedTimersFeature` from `./placed-timers.ts` L40, `*` from `./harness-orchestration.ts` L41.
- [inference.ts](../../../packages/protocol/src/rp1/inference.ts)
  - Values. `RpCredentialTokenParams` L58, `RpCredentialTokenResult` L59, `RpCredentialUnauthorizedParams` L60, `RpCredentialUnauthorizedResult` L64, `RpInferenceContextParams` L69, `RpCacheForecast` L70, `RpInferenceContextResult` L79, `RpInferenceHoldParams` L101, `RpInferenceHoldWaitParams` L102, `RpInferenceHoldResult` L103, `RpInferenceAvailabilityParams` L107, `RpInferenceAvailabilityResult` L108, `RpInferenceAcquireParams` L109, `RpInferenceAcquireResult` L113, `RpInferenceRenewParams` L114, `RpInferenceRenewResult` L118, `RpInferenceReleaseParams` L122, `RpInferenceReleaseResult` L126, `RpCapabilityLearnedParams` L127, `RpCapabilityLearnedResult` L131, `RpInferenceModelRebindParams` L132, `RpInferenceModelRebindResult` L136, `RpInferenceReasoningEpochParams` L149, `RpInferenceReasoningEpochResult` L153, `RpInferenceCapabilityEpochParams` L154, `RpInferenceCapabilityEpochResult` L158, `RpInferenceReplayReadyParams` L159, `RpInferenceReplayReadyResult` L163, `RpInferenceStreamBeginParams` L164, `RpInferenceStreamBeginResult` L168, `RpInferenceStreamFinishParams` L169, `RpInferenceStreamFinishResult` L173, `RpInferenceLimitExceededParams` L174, `RpInferenceLimitExceededResult` L178, `RpInferenceAccessDeniedParams` L179, `RpInferenceAccessDeniedResult` L183, `RpInferenceUnavailableParams` L184, `RpInferenceUnavailableResult` L188, `RpInferenceChangedParams` L189.
- [limits.ts](../../../packages/protocol/src/rp1/limits.ts)
  - Values. `rpLimits` L1.
- [memory-child.ts](../../../packages/protocol/src/rp1/memory-child.ts)
  - Values. `RpMemoryChildTurnParams` L13, `RpMemoryChildTurnResult` L19, `RpMemoryChildFinishParams` L25, `RpMemoryChildFinishResult` L30, `RpMemoryChildSourcesParams` L32, `RpMemoryChildSourcesResult` L51.
- [method-table.ts](../../../packages/protocol/src/rp1/method-table.ts)
  - Values. `rpMethodTable` L83.
  - Internal callables. `read` L68, `mutation` L71, `notice` L80.
  - RPC declarations.
    - `channel.file.stage` mutation L84, `channel.mirror.origin` read L85, `personal.mail.agent` mutation L86, `apple.personal.agent` mutation L87, `spaces.agent` mutation L88, `channel.output` mutation L89, `events.disposition.tool` mutation L90, `events.source.tool` mutation L91, `channel.tool` mutation L92, `changeWatch.register` mutation L93, `changeWatch.sweep` mutation L94, `changeWatch.input` mutation L95, `commerce.cart.undo.inspect` read L96, `commerce.cart.undo.apply` mutation L97, `commerce.handoff.put` mutation L98, `commerce.identity.get` read L99.
    - `commerce.identity.sign` read L100, `account.question.apply` mutation L102, `account.question.interaction` read L103, `errand.finish` mutation L108, `account.chief.read` read L109, `account.chief.apply` mutation L110, `policy.progress.run` mutation L111, `policy.guard.history` read L112, `release.advisories.match` mutation L113, `telemetry.export.settings` read L114, `telemetry.export.content` read L115, `diagnostics.ring` read L116, `diagnostics.thread` read L121, `project.op` declaration L127, `project.read` declaration L132, `thread.prepare` declaration L137.
    - `workspace.handoff` mutation L141, `inference.hostedSearch.settings` read L146, `inference.hostedSearch.audit` mutation L147, `workspace.status` read L148, `workspace.checkpoint` declaration L150, `workspace.diff` declaration L155, `workspace.restore` declaration L160, `credential.token` declaration L165, `credential.unauthorized` declaration L172, `inference.context` declaration L179, `inference.hold.current` read L185, `inference.hold.wait` mutation L186, `inference.availability` declaration L192, `inference.acquire` declaration L199, `inference.renew` declaration L206, `inference.release` declaration L213.
    - `capability.learned` declaration L220, `inference.model.rebind` declaration L227, `inference.reasoning.epoch` declaration L234, `inference.capability.epoch` declaration L241, `inference.replay.ready` declaration L248, `inference.stream.begin` declaration L255, `inference.stream.finish` declaration L262, `inference.limitExceeded` declaration L269, `inference.accessDenied` declaration L276, `inference.unavailable` declaration L283, `inference.changed` notice L289, `policy.snapshot.get` read L290, `policy.snapshot.changed` notice L291, `policy.record` notice L292, `policy.settlement.apply` mutation L293, `policy.access.set` mutation L298.
    - `policy.rules.evidence` read L299, `policy.rules.set` mutation L304, `policy.preauth.card.evidence` read L305, `policy.preauth.card.apply` mutation L306, `policy.preauth.evidence` read L307, `policy.preauth.set` mutation L308, `policy.spend.evidence` read L309, `policy.spend.authorise` mutation L314, `memory.child.sources` read L319, `memory.child.turn` mutation L324, `memory.child.finish` mutation L329, `project.observe` read L334, `project.grant.current` read L335, `project.grant.observe` read L340, `project.grant.install` mutation L341, `thread.pin.read` read L346.
    - `thread.pin.commit` declaration L348, `runner.hello` read L354, `runner.unloading` read L355, `runner.unload` mutation L356, `runner.drain` mutation L357, `runner.workspaceRestored` mutation L358, `sandbox.budgetDecision` mutation L363, `broker.ensure` read L368, `sandbox.toolsBoundary` declaration L370, `placement.check` read L377, `thread.notify` mutation L378, `thread.activationHead` read L379, `thread.branches` read L384, `thread.entry` read L385, `thread.toolOutput` read L386, `thread.inspect` read L387.
    - `thread.subscribe` read L388, `thread.unsubscribe` read L393, `thread.flush` read L398, `thread.mcpSecrets` mutation L399, `thread.mcpPrompt` read L400, `thread.viewAction` mutation L401, `thread.snapshot` mutation L402, `thread.patch` mutation L403, `thread.switchBranch` declaration L405, `agent.notify` mutation L411, `interaction.get` read L412, `interaction.list` read L413, `submission.status` read L414, `blob.stat` read L415, `blob.adopt` mutation L416, `thread.quiesce` mutation L417.
    - `thread.export` declaration L419, `runner.wake` notice L423, `runner.update` notice L424, `runner.superseded` notice L425, `runner.heartbeat` notice L426, `runner.summary` notice L427, `interaction.changed` notice L428, `submission.settled` notice L429, `command.started` notice L430, `broker.ticket` notice L431, `usage.ack` notice L432, `usage.report` notice L433, `thread.deliver` mutation L434, `thread.carry` mutation L435, `harness.orchestrate.inventory` read L436, `harness.orchestrate.spawn` mutation L441.
    - `harness.orchestrate.inspect` read L446, `harness.orchestrate.message` mutation L451, `harness.orchestrate.control` mutation L456, `harness.orchestrate.info` read L461, `memory.read` read L466, `memory.write` mutation L471, `memory.standing` read L476, `memory.salience` mutation L481, `inference.decide` read L486.
- [move.ts](../../../packages/protocol/src/rp1/move.ts)
  - Values. `RpThreadQuiesceParams` L8, `RpThreadQuiesceResult` L24, `RpThreadCarryParams` L34, `RpThreadCarryResult` L40, `RpThreadExportParams` L41, `RpThreadExportResult` L46, `RpThreadActivationHeadParams` L50, `RpThreadActivationHeadResult` L54.
- [mutation-params.ts](../../../packages/protocol/src/rp1/mutation-params.ts)
  - Functions. `mutationParams` L14.
- [named-shapes.ts](../../../packages/protocol/src/rp1/named-shapes.ts)
  - Values. `RpChannelFileStageParams` L67, `RpChannelFileStageResult` L68, `RpChannelMirrorOriginParams` L69, `RpChannelMirrorOriginResult` L70, `RpPersonalMailAgentParams` L71, `RpPersonalMailAgentResult` L72, `RpChannelToolParams` L73, `RpChannelToolResult` L74, `RpChangeWatchRegisterParams` L75, `RpChangeWatchRegisterResult` L76, `RpChangeWatchSweepParams` L77, `RpChangeWatchSweepResult` L78, `RpChangeWatchInputParams` L79, `RpChangeWatchInputResult` L80, `RpCommerceCartUndoInspectParams` L81, `RpCommerceCartUndoInspectResult` L82, `RpCommerceCartUndoApplyParams` L83, `RpCommerceCartUndoApplyResult` L84, `RpCommerceIdentityGetParams` L85, `RpCommerceIdentityGetResult` L86, `RpCommerceIdentitySignParams` L87, `RpCommerceIdentitySignResult` L88, `RpAccountQuestionApplyParams` L89, `RpAccountQuestionApplyResult` L90, `RpAccountQuestionInteractionParams` L91, `RpErrandFinishParams` L92, `RpErrandFinishResult` L93, `RpAccountChiefReadParams` L94, `RpAccountChiefReadResult` L95, `RpAccountChiefApplyParams` L96, `RpAccountChiefApplyResult` L97, `RpPolicyProgressRunParams` L98, `RpPolicyProgressRunResult` L99, `RpPolicyGuardHistoryParams` L100, `RpPolicyGuardHistoryResult` L101, `RpReleaseAdvisoriesMatchParams` L102, `RpReleaseAdvisoriesMatchResult` L103, `RpTelemetryExportSettingsParams` L104, `RpTelemetryExportSettingsResult` L105, `RpTelemetryExportContentParams` L106, `RpTelemetryExportContentResult` L107, `RpInferenceHostedSearchSettingsParams` L108, `RpInferenceHostedSearchSettingsResult` L109, `RpInferenceHostedSearchAuditParams` L110, `RpInferenceHostedSearchAuditResult` L111, `RpWorkspaceDiffParams` L112, `RpWorkspaceDiffResult` L113, `RpInferenceHoldCurrentParams` L114, `RpInferenceHoldCurrentResult` L115, `RpInferenceHoldWaitResult` L116, `RpPolicySettlementApplyParams` L117, `RpPolicySettlementApplyResult` L118, `RpPolicyRulesEvidenceParams` L119, `RpPolicyRulesEvidenceResult` L120, `RpPolicyPreauthCardEvidenceParams` L121, `RpPolicyPreauthCardEvidenceResult` L122, `RpPolicyPreauthCardApplyParams` L123, `RpPolicyPreauthCardApplyResult` L124, `RpPolicyPreauthEvidenceParams` L125, `RpPolicyPreauthEvidenceResult` L126, `RpProjectGrantObserveResult` L127, `RpProjectGrantInstallResult` L128, `RpThreadMcpSecretsParams` L129, `RpThreadMcpSecretsResult` L130, `RpThreadMcpPromptParams` L131, `RpThreadMcpPromptResult` L132, `RpAgentNotifyResult` L133, `RpEventsSourceToolParams` L135, `RpEventsSourceToolResult` L136, `RpEventsDispositionToolParams` L137, `RpEventsDispositionToolResult` L138, `RpCommerceHandoffPutParams` L139, `RpCommerceHandoffPutResult` L140.
  - Re-exports. `RpChannelOutputParams`, `RpChannelOutputResult` L134.
- [otlp.ts](../../../packages/protocol/src/rp1/otlp.ts)
  - Types. `ContentKind` L23.
  - Values. `OtlpCaptureMode` L4, `OtlpContentKind` L10, `otlpContentLimit` L16, `RpOtlpSettings` L17, `RpOtlpEmpty` L18, `RpOtlpContent` L19, `otlpHostSettingShapes` L36.
- [pin.ts](../../../packages/protocol/src/rp1/pin.ts)
  - Values. `RpThreadPinReadParams` L25, `RpThreadPinReadResult` L26, `RpThreadPinCommitParams` L30, `RpThreadPinCommitResult` L40.
- [placed-timers.ts](../../../packages/protocol/src/rp1/placed-timers.ts)
  - Values. `rpPlacedTimersFeature` L1.
- [policy.ts](../../../packages/protocol/src/rp1/policy.ts)
  - Values. `RpAgentPreauthProposal` L71, `RpPolicyRecordCursor` L127, `RpPolicyActionRecord` L130, `RpPolicySnapshotGetParams` L182, `RpPolicySnapshotGetResult` L190, `RpPolicySnapshotChangedParams` L222, `RpPolicyRecordParams` L223, `RpCommandAccessNeeds` L233, `RpPolicyAccessSetParams` L252, `RpPolicyAccessSetResult` L272, `RpPolicyRuleEvidenceParams` L280, `RpPolicyRuleEvidenceResult` L287, `RpAgentRuleProposal` L297, `RpPolicyRulesSetParams` L298, `RpAgentPreauthRequest` L312, `RpPolicyPreauthSetParams` L317, `RpAgentPreauthEvidence` L327, `RpPolicyRulesSetResult` L340, `RpPolicyPreauthSetResult` L344, `RpPaymentTerms` L345, `RpPolicySpendEvidenceParams` L351, `RpPolicySpendEvidenceResult` L355, `RpCardGrantParams` L359, `RpCardGrantEvidenceResult` L360, `RpCardGrantApplied` L372, `RpPolicySpendAuthoriseParams` L373, `RpPolicySpendAuthoriseResult` L379, `RpGuardHistoryParams` L389, `RpGuardHistoryResult` L393, `RpPolicySettlementParams` L395, `RpPolicySettlementResult` L402.
- [progress.ts](../../../packages/protocol/src/rp1/progress.ts)
  - Values. `RpProgressEvidence` L8, `RpProgressRunParams` L20, `RpProgressRunResult` L29.
- [project.ts](../../../packages/protocol/src/rp1/project.ts)
  - Values. `RpAgentNotifyParams` L30, `RpProjectOpParams` L52, `RpProjectOpResult` L53, `RpProjectObserveParams` L54, `RpProjectObserveResult` L55, `RpProjectReadParams` L59, `RpProjectReadResult` L67, `RpProjectGrantInstallParams` L68, `RpProjectGrantCurrentParams` L73, `RpProjectGrantCurrentResult` L77, `RpProjectGrantObserveParams` L81, `RpProjectGrantResult` L82, `RpManagerCreation` L93, `RpChiefReadParams` L100, `RpChiefApplyParams` L110, `RpChiefToolResult` L126, `RpStaffCreation` L146.
- [reads.ts](../../../packages/protocol/src/rp1/reads.ts)
  - Values. `RpThreadBranchesParams` L10, `RpThreadBranchesResult` L11, `RpThreadEntryParams` L21, `RpThreadEntryResult` L26, `RpThreadEntriesParams` L30, `RpThreadEntriesResult` L40, `RpThreadSearchParams` L46, `RpThreadSearchResult` L52, `RpBlobStatParams` L56, `RpBlobStatResult` L57, `RpThreadSnapshotParams` L63, `RpThreadSnapshotResult` L67, `RpThreadCompactParams` L83, `RpThreadCompactResult` L84, `RpThreadResumeParams` L85, `RpThreadResumeResult` L88, `RpThreadInspectParams` L89, `RpThreadInspectResult` L90, `RpSandboxProfileName` L96, `RpAccessSetting` L97, `RpThreadPatchParams` L108, `RpThreadPatchResult` L131, `RpSubmissionStatusParams` L137, `RpSubmissionStatusResult` L138, `RpThreadWithdrawParams` L148, `RpThreadWithdrawResult` L149, `RpInteractionGetParams` L175, `RpInteractionGetResult` L176, `RpInteractionListParams` L180, `RpInteractionListResult` L184, `RpThreadSwitchBranchParams` L186, `RpThreadSwitchBranchResult` L187.
- [records.ts](../../../packages/protocol/src/rp1/records.ts)
  - Types. `RunnerSummary` L183.
  - Values. `count` L7, `duration` L8, `text` L9, `flag` L10, `pid` L11, `empty` L12, `unknownRecord` L13, `Wake` L15, `channelApprovalPlatforms` L16, `ChannelApprovalPlatform` L24, `Sender` L25, `DeliveryClass` L33, `Cursor` L37, `Subscription` L38, `PlacementState` L48, `ContentPart` L52, `Upload` L57, `InteractionStatus` L64, `InteractionHeader` L78, `RunnerSummary` L101.
- [runner.ts](../../../packages/protocol/src/rp1/runner.ts)
  - Values. `RpSandboxBudgetDecisionParams` L21, `RpSandboxBudgetDecisionResult` L34, `toolsBoundaryFeature` L36, `RpSandboxToolsBoundaryParams` L37, `RpSandboxToolsBoundaryResult` L38, `RpRunnerHelloParams` L40, `RpRunnerHelloResult` L61, `RpRunnerWakeParams` L72, `RpThreadPrepareParams` L73, `RpThreadPrepareResult` L74, `RpRunnerSummaryParams` L75, `RpRunnerUpdateParams` L76, `RpInteractionChangedParams` L84, `RpRunnerHeartbeatParams` L88, `RpCommandStartedParams` L102, `SettlementStatus` L103, `RpSubmissionSettledParams` L107, `RpRunnerUnloadingParams` L112, `RpRunnerUnloadingResult` L117, `RpRunnerSupersededParams` L118, `RpBrokerTicketParams` L123, `RpBrokerEnsureParams` L124, `RpBrokerEnsureResult` L125, `RpPlacementCheckParams` L126, `RpPlacementCheckResult` L127, `RpThreadFlushParams` L136, `RpThreadFlushResult` L137, `RpRunnerUnloadParams` L138, `RpRunnerUnloadResult` L142, `RunnerMemoryLimit` L146, `RpRunnerDrainParams` L151, `RpRunnerDrainResult` L158, `RpThreadViewActionParams` L160, `RpThreadViewActionResult` L165.
- [subscriptions.ts](../../../packages/protocol/src/rp1/subscriptions.ts)
  - Values. `RpThreadSubscribeParams` L6, `RpThreadSubscribeResult` L11, `RpThreadUnsubscribeParams` L17, `RpThreadUnsubscribeResult` L22.
- [thread-notify.ts](../../../packages/protocol/src/rp1/thread-notify.ts)
  - Values. `RpThreadNotifyParams` L11, `RpThreadNotifyResult` L31.
- [tool-output.ts](../../../packages/protocol/src/rp1/tool-output.ts)
  - Values. `RpThreadToolOutputParams` L4, `RpThreadToolOutputResult` L10.
- [usage.ts](../../../packages/protocol/src/rp1/usage.ts)
  - Values. `RpUsageReportParams` L6, `RpUsageAckParams` L7.
- [workspace.ts](../../../packages/protocol/src/rp1/workspace.ts)
  - Values. `RpWorkspaceCheckpointParams` L6, `RpWorkspaceCheckpointResult` L12, `RpWorkspaceRestoreParams` L23, `RpWorkspaceRestoreResult` L32, `RpRunnerWorkspaceRestoredParams` L39, `RpRunnerWorkspaceRestoredResult` L46, `RpWorkspaceStatusParams` L48, `RpWorkspaceStatusResult` L53, `RpWorkspaceHandoffParams` L85, `RpWorkspaceHandoffResult` L91.

### `bp1/`

- [browser-control.ts](../../../packages/protocol/src/bp1/browser-control.ts)
  - Values. `brokerBrowserControlParams` L6, `brokerBrowserControlRequest` L23, `brokerBrowserControlReply` L27.
- [cards.ts](../../../packages/protocol/src/bp1/cards.ts)
  - Values. `JsonValue` L10, `JsonObject` L11, `ErrorClass` L12, `builtinSourceId` L24, `CatalogueHostRequirement` L25, `CardKind` L26, `Availability` L35, `ViewSpec` L44, `CapabilityCard` L93, `McpServerEntry` L125, `ComputerUnavailable` L177.
- [config-record.ts](../../../packages/protocol/src/bp1/config-record.ts)
  - Functions. `mcpSaveSource` L110, `parseMcpSave` L113, `oauthGroupSaveSource` L130, `parseOAuthGroupSave` L133, `oauthGroupRemoveSource` L150, `parseOAuthGroupRemove` L157, `capabilityMutateSource` L179, `parseCapabilityMutate` L188.
  - Schemas. `OAuthGrantGroupMemberSchema` L29, `OAuthGrantGroupSchema` L35, `CapabilitySubjectSchema` L54, `CapabilityAuthorSchema` L60, `OwnerSkillGestureSchema` L70, `OwnerThreadMcpUndoGestureSchema` L78, `CapabilitySkillUndoSchema` L209, `CapabilityChangeSchema` L320, `CapabilityConfigSchema` L324.
  - Values. `skillRecordSource` L77, `skillRemovalSource` L103, `parseSkillRemoval` L105, `mcpRemovalSource` L106, `parseMcpRemoval` L108.
  - Internal callables. `validScope` L47, `removalSource` L82, `parseRemoval` L85, `validBody` L228.
- [daemon-event-source.ts](../../../packages/protocol/src/bp1/daemon-event-source.ts)
  - Types. `DaemonEventStream` L53, `DaemonEventNotice` L54.
  - Values. `daemonEventSourceParams` L7, `daemonEventStreamParams` L28, `daemonEventNotice` L52, `daemonEventSourceRequest` L55, `daemonEventSourceReply` L66.
  - Re-exports. `*` from `./webhook-connector.ts` L6.
- [daemon-speech.ts](../../../packages/protocol/src/bp1/daemon-speech.ts)
  - Functions. `encodeDaemonSpeechRequest` L41.
  - Values. `daemonSpeechRequest` L23, `daemonSpeechReply` L32, `daemonPrecheckParams` L52, `deviceCallControlParams` L69, `deviceCallControlRequest` L79, `deviceCallControlReply` L87, `brokerRemoteHostInfo` L104, `brokerRemoteBrowserRequest` L114, `brokerRemoteBrowserReply` L138, `daemonBrokerRequest` L163, `daemonBrokerReply` L177.
  - Re-exports. `*` from `./mcp-callback.ts` L2, `*` from `./owner-secret.ts` L4, `*` from `./daemon-event-source.ts` L7, `*` from `./mcp-owner-server.ts` L10, `*` from `./mcp-named-secret.ts` L11, `*` from `./daemon-watch.ts` L13, `*` from `./secrets.ts` L15, `*` from `./browser-control.ts` L17.
- [daemon-watch.ts](../../../packages/protocol/src/bp1/daemon-watch.ts)
  - Values. `daemonWatchParams` L47, `daemonWatchResult` L67, `daemonWatchRequest` L68, `daemonWatchReply` L72, `daemonControlBytes` L76.
- [index.ts](../../../packages/protocol/src/bp1/index.ts)
  - Re-exports. `*` from `./cards.ts` L1, `*` from `./methods.ts` L2, `*` from `./wire.ts` L3, `*` from `./method-table.ts` L4, `*` from `./config-record.ts` L5, `*` from `./daemon-speech.ts` L6, `*` from `./organisation-snapshot.ts` L7, `McpObservation`, `mcpTraceParent` from `./mcp-observation.ts` L9, `*` from `./skill-binding.ts` L11, `*` from `./mcp-sampling.ts` L12.
- [mcp-callback.ts](../../../packages/protocol/src/bp1/mcp-callback.ts)
  - Values. `mcpCallbackParams` L7, `mcpCallbackResult` L18, `mcpCallbackRequest` L21, `mcpCallbackReply` L25.
- [mcp-named-secret.ts](../../../packages/protocol/src/bp1/mcp-named-secret.ts)
  - Values. `mcpNamedSecretParams` L8, `mcpNamedSecretResult` L13, `mcpNamedSecretRequest` L19, `mcpNamedSecretReply` L23.
- [mcp-observation.ts](../../../packages/protocol/src/bp1/mcp-observation.ts)
  - Values. `mcpTraceParent` L6, `McpObservation` L7.
- [mcp-owner-server.ts](../../../packages/protocol/src/bp1/mcp-owner-server.ts)
  - Values. `mcpOwnerServerParams` L10, `mcpOwnerServerFailure` L30, `mcpOwnerServerRequest` L36, `mcpOwnerServerReply` L40.
- [mcp-sampling.ts](../../../packages/protocol/src/bp1/mcp-sampling.ts)
  - Types. `McpSamplingContentBlock` L8, `McpSamplingMessage` L14, `McpSamplingModelPreferences` L22, `McpSamplingWireRequest` L31, `McpSamplingRequest` L37, `McpSamplingResult` L45.
  - Schemas. `McpSamplingContentBlockSchema` L4, `McpSamplingMessageSchema` L10, `McpSamplingModelPreferencesSchema` L16, `McpSamplingWireRequestSchema` L24, `McpSamplingRequestSchema` L33, `McpSamplingResultSchema` L39.
  - Values. `mcpSamplingRequestFrame` L47, `mcpSamplingCancelFrame` L56, `mcpSamplingReplyFrame` L62.
- [method-table.ts](../../../packages/protocol/src/bp1/method-table.ts)
  - Values. `bpCallPhases` L12, `bpMethodTable` L75.
  - Internal callables. `usesCallRef` L48, `declare` L51.
  - BP call phases.
    - `skills.draft` start L13, `skills.submit` start L14, `skills.install` start L15, `servers.add` start L16, `servers.remove` start L17, `servers.auth` start L18, `mcp.call` start L19, `mcp.resources.read` start L20, `apps.request` start L21, `web.search` start L22, `web.fetch` start L23, `web.structured` start L24, `browser.run` start L25, `browser.extract` start L26, `browser.login` start L27, `browser.code` start L28.
    - `browser.handoff` start L29, `browser.close` start L30, `browser.call` start L31, `browser.execute` start L32, `browser.tabs` start L33, `browser.settings` start L34, `browser.demonstrate` start L35, `browser.pay` start L36, `secrets.resolveAndFill` start L37, `secrets.resolveForRemoteFill` start L38, `computer.call` start L39, `computer.reset` start L40, `website.call` start L41, `mcp.resume` control L42, `mcp.answer` control L43, `mcp.cancel` control L44.
    - `mcp.ack` control L45.
- [methods.ts](../../../packages/protocol/src/bp1/methods.ts)
  - Functions. `ownerRailOrder` L728.
  - Types. `PaymentRail` L719, `OrderedPaymentRail` L727, `PaymentEscalation` L752, `BrokerMethod` L1116.
  - Values. `CallRef` L27, `Content` L28, `Elicitation` L33, `PageFact` L37, `CallOutcome` L51, `SearchRow` L78, `BpHelloParams` L88, `BpHelloResult` L94, `BpCatalogViewParams` L95, `BpCatalogViewResult` L96, `BpCatalogSearchParams` L97, `BpCatalogSearchResult` L102, `BpCatalogCardParams` L108, `BpCatalogCardResult` L113, `BpCatalogSummaryParams` L120, `BpCatalogSummaryResult` L121, `BpCatalogChangesParams` L137, `BpCatalogChangesResult` L138, `BpSkillsResolveParams` L144, `BpSkillsResolveResult` L148, `BpSkillsReadParams` L181, `BpSkillsReadResult` L187, `BpSkillsEnsureParams` L193, `BpSkillsEnsureResult` L194, `BpSkillsDraftParams` L199, `BpSkillsDraftResult` L221, `BpSkillsSubmitParams` L222, `BpSkillsSubmitResult` L231, `BpSkillsFindParams` L232, `BpSkillsFindResult` L237, `BpSkillsInstallParams` L242, `BpSkillsInstallResult` L255, `BpServersAddParams` L262, `BpServersAddResult` L277, `BpServersRemoveParams` L290, `BpServersRemoveResult` L291, `BpServersAuthParams` L292, `BpServersAuthResult` L296, `McpStagedFile` L300, `BpMcpCallParams` L308, `BpMcpCallResult` L325, `BpMcpResumeParams` L326, `BpMcpResumeResult` L336, `BpMcpAnswerParams` L337, `BpMcpAnswerResult` L346, `BpMcpCancelParams` L347, `BpMcpCancelResult` L348, `BpMcpAckParams` L351, `BpMcpAckResult` L352, `BpMcpResourcesListParams` L353, `BpMcpResourcesListResult` L359, `BpMcpResourcesReadParams` L365, `BpMcpResourcesReadResult` L369, `BpMcpPromptsListParams` L370, `BpMcpPromptsListResult` L371, `BpMcpPromptsGetParams` L385, `BpMcpPromptsGetResult` L392, `BpMcpCompleteParams` L400, `BpMcpCompleteResult` L407, `BpAppsRequestParams` L409, `BpAppsRequestResult` L424, `BpWebSearchParams` L425, `BpWebSearchResult` L429, `BpWebFetchParams` L430, `BpWebFetchResult` L443, `BpWebStructuredParams` L444, `BpWebStructuredResult` L445, `BpBrowserRunParams` L446, `BpBrowserRunResult` L457, `BpBrowserExtractParams` L468, `BpBrowserExtractResult` L472, `BpSecretMatchSummary` L473, `BpBrowserLoginParams` L506, `BpBrowserLoginResult` L517, `BpBrowserCodeParams` L536, `BpBrowserCodeResult` L547, `BpBrowserHandoffParams` L566, `BpBrowserHandoffResult` L579, `BpBrowserSessionsParams` L583, `BpBrowserSessionsResult` L584, `BpBrowserCloseParams` L589, `BpBrowserCloseResult` L590, `BpBrowserStepPartial` L592, `BpBrowserCallOutcome` L599, `BpBrowserCallParams` L616, `BpBrowserCallResult` L631, `BpBrowserExecuteParams` L632, `BpBrowserExecuteResult` L644, `BpBrowserTabsParams` L645, `BpBrowserTabsResult` L667, `BpBrowserStatusParams` L668, `BpBrowserStatusResult` L672, `BpBrowserSettingsParams` L682, `BpBrowserSettingsResult` L691, `BpBrowserDemonstrateParams` L692, `BpBrowserDemonstrateResult` L704, `paymentRails` L710, `PaymentRail` L718, `orderedPaymentRails` L720, `OrderedPaymentRail` L726, `PaymentEscalation` L744, `BpCheckoutSummary` L753, `BpPaymentRailPlan` L783, `BpPaymentQuote` L792, `BpPaymentSubmission` L803, `BpBrowserPayParams` L839, `BpBrowserPayResult` L863, `BpPaymentLinkTokenParams` L864, `BpPaymentLinkTokenResult` L874, `BpComputerStatusParams` L881, `BpComputerStatusResult` L882, `BpComputerToolsParams` L900, `BpComputerToolsResult` L901, `BpComputerCallParams` L908, `BpComputerCallResult` L912, `BpComputerResetParams` L916, `BpComputerResetResult` L917, `BpWebsiteCallParams` L918, `BpWebsiteCallResult` L919, `BpGitCredentialParams` L920, `BpGitCredentialResult` L921, `BpTranscribeParams` L925, `BpTranscribeResult` L930, `BpPrecheckRunParams` L938, `BpPrecheckRunResult` L943, `BpSecretHandleForNameParams` L945, `BpSecretsListParams` L948, `BpSecretsListResult` L965, `BpSecretsResolveAndFillParams` L968, `BpSecretsResolveAndFillResult` L984, `BpSecretsResolveForRemoteFillParams` L1007, `BpSecretsResolveForRemoteFillField` L1020, `BpSecretsResolveForRemoteFillResult` L1025, `brokerMethods` L1048.
  - Wire names and configuration keys.
    - `secrets.list` L1049, `secrets.resolveAndFill` L1050, `secrets.resolveForRemoteFill` L1054, `secrets.resolveForCommand` L1058, `payment.linkToken` L1059, `secrets.handleForName` L1060, `hello` L1061, `catalog.view` L1062, `catalog.search` L1063, `catalog.card` L1064, `catalog.summary` L1065, `catalog.changes` L1066, `skills.resolve` L1067, `skills.read` L1068, `skills.ensure` L1069, `skills.draft` L1070.
    - `skills.submit` L1071, `skills.find` L1072, `skills.install` L1073, `servers.add` L1074, `servers.remove` L1075, `servers.auth` L1076, `mcp.call` L1077, `mcp.resume` L1078, `mcp.elicitation.form` L1079, `mcp.elicitation.secrets` L1080, `mcp.answer` L1081, `mcp.cancel` L1082, `mcp.ack` L1083, `mcp.resources.list` L1084, `mcp.resources.read` L1085, `mcp.prompts.list` L1086.
    - `mcp.prompts.get` L1087, `mcp.complete` L1088, `apps.request` L1089, `web.search` L1090, `web.fetch` L1091, `web.structured` L1092, `browser.run` L1093, `browser.extract` L1094, `browser.login` L1095, `browser.code` L1096, `browser.handoff` L1097, `browser.sessions` L1098, `browser.close` L1099, `browser.call` L1100, `browser.execute` L1101, `browser.tabs` L1102.
    - `browser.status` L1103, `browser.settings` L1104, `browser.demonstrate` L1105, `browser.pay` L1106, `computer.status` L1107, `computer.tools` L1108, `computer.call` L1109, `computer.reset` L1110, `website.call` L1111, `git.credential` L1112, `transcribe` L1113, `precheck.run` L1114.
- [organisation-snapshot.ts](../../../packages/protocol/src/bp1/organisation-snapshot.ts)
  - Types. `OrganisationCatalogueSnapshot` L38.
  - Values. `organisationCatalogueDirectory` L5, `organisationCatalogueSnapshot` L22.
- [owner-secret.ts](../../../packages/protocol/src/bp1/owner-secret.ts)
  - Values. `ownerSecretHandle` L5, `privateOwnerSecret` L6, `ownerSecretRequest` L11, `ownerSecretReply` L15.
- [secrets.ts](../../../packages/protocol/src/bp1/secrets.ts)
  - Values. `brokerSecretsControlParams` L5, `brokerSecretsControlRequest` L29, `brokerSecretsControlReply` L33.
- [skill-binding.ts](../../../packages/protocol/src/bp1/skill-binding.ts)
  - Values. `skillBindingInput` L31, `skillBindingOutput` L50, `brokerSkillBindingRequest` L71, `brokerSkillBindingReply` L79, `skillUndoNotice` L85, `skillUndoNoticeCall` L91, `skillUndoNoticeReceipt` L92.
- [vendor.ts](../../../packages/protocol/src/bp1/vendor.ts)
  - Types. `VendorOperations` L22.
  - Values. `VendorOperations` L20, `VendorOperationsInput` L21.
- [webhook-connector.ts](../../../packages/protocol/src/bp1/webhook-connector.ts)
  - Values. `webhookProvider` L4, `webhookManagement` L6, `webhookManagementInput` L10, `webhookManagementWire` L11, `linearWebhookQueries` L16, `webhookApiRequest` L24.
- [wire.ts](../../../packages/protocol/src/bp1/wire.ts)
  - Classes. `BrokerFault` L80 (`code L81`, `detail L82`, `constructor L83`).
  - Functions. `brokerFrame` L61.
  - Values. `bpUnknownComputerScript` L7, `bpVersion` L12, `bpInlineBytes` L13, `bpContentMethods` L14, `bpSecretBodyMethods` L28, `BpStaged` L32, `BpRequest` L38, `BpResponse` L46, `BpErrorCode` L65.

### `noise/`

- [browser-rtc.ts](../../../packages/protocol/src/noise/browser-rtc.ts)
  - Classes. `BrowserRtcOffers` L53 (`constructor L57`, `open L61`).
  - Types. `RtcHostPort` L7, `RtcSignalling` L10.
  - Internal callables. `browserPeer` L40.
- [dependent.ts](../../../packages/protocol/src/noise/dependent.ts)
  - Functions. `dependentNoiseAddress` L23, `dependentNoiseScope` L43, `resolveEnrolledNoiseDependent` L47, `receivingHostPolicy` L102, `dependentNoiseTarget` L127, `verifiedSessionRecipient` L170, `readSessionRecipients` L202.
  - Types. `DependentNoiseAddress` L19, `LocalDependentAdmission` L93.
  - Values. `dependentNoiseEnrollment` L10, `sessionRecipientPage` L166.
- [handshake.ts](../../../packages/protocol/src/noise/handshake.ts)
  - Functions. `startNoiseInitiator` L154, `acceptNoiseInitiator` L210.
  - Types. `NoiseHead` L27, `NoiseRoute` L29, `NoisePeerClaim` L35, `VerifiedNoisePeer` L43, `NoiseTrust` L49, `NoiseEndpoint` L64, `NoiseInitiator` L73.
  - Internal callables. `staticNoiseKey` L78, `prefixed` L89, `prologue` L96, `authenticate` L108, `fail` L149.
- [history.ts](../../../packages/protocol/src/noise/history.ts)
  - Classes. `VerifiedNoiseHistory` L41 (`static open L60`, `chain L79`, `localHead L83`, `headAt L87`, `confirmed L94`, `observeAttestations L102`, `resolvePeer L106`, `synchronize L127`, `catchUp L156`, `reportFork L160`).
  - Types. `MembershipForkNotice` L13, `MembershipHistoryPorts` L22.
- [hub-route.ts](../../../packages/protocol/src/noise/hub-route.ts)
  - Functions. `startNoiseHubRoute` L75, `acceptNoiseHubRoute` L121.
  - Types. `NoiseHubRouteWriter` L15, `NoiseHubLink` L19.
  - Internal callables. `hubLink` L28, `authenticateRoute` L60.
- [ik.ts](../../../packages/protocol/src/noise/ik.ts)
  - Classes. `NoiseCipher` L63 (`static import L71`, `extractable L81`, `seal L92`, `open L98`).
  - Functions. `concatenate` L10, `noiseKey` L44, `ephemeralNoiseKey` L57, `writeNoiseOne` L182, `readNoiseOne` L234.
  - Types. `NoiseBytes` L4, `NoiseKey` L35, `NoiseStaticKey` L37, `NoiseSplit` L172.
  - Internal callables. `expand` L20, `SymmetricState` L105 (`constructor L110`, `mixHash L115`, `mixDh L119`, `crypt L146`, `split L153`, `discard L166`), `initialize` L174.
- [inbound-hub-routes.ts](../../../packages/protocol/src/noise/inbound-hub-routes.ts)
  - Classes. `InboundNoiseHubRoutes` L37 (`constructor L45`, `receive L72`, `invalidateSessions L160`, `[Symbol.dispose] L168`).
  - Types. `HubSessionReceiver` L10, `InboundHubSession` L14, `InboundHubFailure` L26.
- [index.ts](../../../packages/protocol/src/noise/index.ts)
  - Re-exports. `*` from `./dependent.ts` L1, `acceptNoiseInitiator`, `NoiseEndpoint`, `NoiseHead`, `NoiseInitiator`, `NoisePeerClaim`, `NoiseRoute`, `NoiseTrust`, `startNoiseInitiator`, `VerifiedNoisePeer` from `./handshake.ts` L2, `acceptNoiseHubRoute`, `NoiseHubRouteWriter`, `NoiseHubLink`, `startNoiseHubRoute` from `./hub-route.ts` L13, `NoiseBytes` from `./ik.ts` L19, `NoiseClock`, `NoiseClose`, `NoiseLimits`, `NoiseLink`, `NoiseRehandshake` from `./link.ts` L20, `NoiseMembershipOptions`, `NoiseMembershipPeer`, `resolveNoiseMembershipPeer` from `./membership.ts` L27, `noiseCiphertextLimit`, `noisePlaintextLimit` from `./records.ts` L32, `MembershipForkNotice`, `MembershipHistoryPorts`, `VerifiedNoiseHistory` from `./history.ts` L34, `InboundNoiseHubRoutes`, `InboundHubSession`, `HubSessionReceiver` from `./inbound-hub-routes.ts` L40, `discoverRoutes`, `discoveryTiming`, `discoveryCarrierOrder`, `routeFailureCooldown`, `routeHasExpectedPeer`, `DiscoveryCarrier`, `DiscoveryRoute` from `./route-discovery.ts` L45, `lanPeerAddress`, `openNoiseLanPort`, `LanHostPort` from `./lan.ts` L55, `BoundRtcChannel`, `rtcLimits`, `RtcDataWire` from `./rtc.ts` L57, `BrowserRtcOffers`, `RtcHostPort`, `RtcSignalling` from `./browser-rtc.ts` L59.
- [lan.ts](../../../packages/protocol/src/noise/lan.ts)
  - Functions. `lanPeerAddress` L9, `openNoiseLanPort` L44.
  - Types. `LanHostPort` L36.
- [link.ts](../../../packages/protocol/src/noise/link.ts)
  - Classes. `NoiseClose` L16 (`name L17`, `code L19`, `constructor L21`), `NoiseRehandshake` L27 (`name L28`).
  - Functions. `noiseLink` L50.
  - Types. `NoiseClock` L9, `NoiseLimits` L10, `NoiseLink` L31.
  - Internal callables. `bounded` L43.
- [membership.ts](../../../packages/protocol/src/noise/membership.ts)
  - Functions. `resolveNoiseMembershipPeer` L36.
  - Types. `NoiseMembershipPeer` L14, `NoiseMembershipOptions` L23.
- [records.ts](../../../packages/protocol/src/noise/records.ts)
  - Classes. `RecordPacker` L40 (`constructor L45`, `write L57`), `RecordUnpacker` L118 (`constructor L122`, `discard L126`, `read L131`).
  - Values. `noisePlaintextLimit` L5, `noiseCiphertextLimit` L6.
  - Internal callables. `varintLength` L14, `writeLength` L20, `chunkSize` L30, `maximumBody` L34.
- [route-discovery.ts](../../../packages/protocol/src/noise/route-discovery.ts)
  - Functions. `routeFailureCooldown` L19, `routeHasExpectedPeer` L32, `discoverRoutes` L41.
  - Types. `DiscoveryCarrier` L4, `DiscoveryRoute` L13.
  - Values. `discoveryCarrierOrder` L3, `discoveryTiming` L6.
  - Internal callables. `hasNoise` L28.
- [rtc.ts](../../../packages/protocol/src/noise/rtc.ts)
  - Classes. `BoundRtcChannel` L15 (`constructor L26`, `ready L37`, `signal L40`, `open L43`, `receive L49`, `send L70`, `[Symbol.dispose] L87`).
  - Types. `RtcDataWire` L11.
  - Values. `rtcLimits` L5.

### `trust/`

- [account-halt.ts](../../../packages/protocol/src/trust/account-halt.ts)
  - Functions. `signAccountHaltRequest` L18, `verifyAccountHaltRequest` L26.
- [account-keys.ts](../../../packages/protocol/src/trust/account-keys.ts)
  - Functions. `encodeAccountKeyWrap` L14, `decodeAccountKeyWrap` L27, `generateHostAccountKeyMaterial` L36, `importHostAccountKey` L50, `wrapHostAccountKey` L64, `openHostAccountKey` L80, `rotateHostAccountKey` L121, `derivePasskeyDirectoryWrapKey` L160.
  - Types. `HostAccountKeyRecipient` L100.
  - Internal callables. `checkAddress` L40, `receivesHostAccountKey` L109.
- [blob-relay.ts](../../../packages/protocol/src/trust/blob-relay.ts)
  - Classes. `BlobRelayHttpError` L257 (`constructor L258`, `code L263`, `status L264`).
  - Functions. `blobPartCount` L108, `blobPartLength` L111, `blobCiphertextLength` L115, `sealBlobParts` L127, `openBlobParts` L145, `blobPartHash` L160, `openVerifiedBlobParts` L163, `prepareBlobRelay` L221, `uploadPreparedBlob` L277, `downloadRelayBlob` L337, `receiveRelayAttachment` L378, `forgetRelayBlob` L409, `selectBlobRoute` L414.
  - Types. `KeptBlobDescriptor` L36, `BlobGrant` L52, `BlobManifest` L62, `BlobRequest` L94, `BlobReceipt` L95, `BlobOperation` L96, `BlobRelayDescriptor` L201, `PreparedBlobRelay` L202, `BlobRelayPartStore` L206, `BlobRelayHttp` L215.
  - Values. `blobPartBytes` L8, `blobMaxBytes` L9, `blobAccountBytes` L10, `blobLifetimeSeconds` L11, `blobPartOverhead` L14, `blobId` L15, `keptBlobDescriptor` L21, `blobGrant` L37, `blobPartIndex` L47, `blobManifest` L60, `blobRequest` L64, `blobReceipt` L75, `blobRelayDescriptor` L196, `storedBlobRelayDescriptor` L197.
  - Internal callables. `validPartCount` L57, `relayResponseError` L266, `readRelayPart` L311.
- [chain-operations.ts](../../../packages/protocol/src/trust/chain-operations.ts)
  - Types. `MembershipOperation` L93, `OperationBody` L94, `MembershipPublicKey` L98.
  - Values. `membershipOperation` L70.
  - Wire names and configuration keys.
    - `account.create` L23, `principal.add` L24, `principal.update` L25, `principal.revoke` L36, `passkey.add` L37, `passkey.remove` L43, `recovery.set` L44, `delegation.add` L45, `delegation.revoke` L54, `identity.link` L55, `datakey.rotate` L60, `controlplane.set` L65, `entry.countersign` L66, `entry.veto` L67.
- [chain-passkey.ts](../../../packages/protocol/src/trust/chain-passkey.ts)
  - Functions. `decodeMembershipBase64` L17, `passkeyCosePublicKey` L31, `verifyMembershipPasskey` L113.
  - Values. `controlPlaneBinding` L93.
  - Internal callables. `base64url` L24.
- [chain.ts](../../../packages/protocol/src/trust/chain.ts)
  - Classes. `MembershipChainError` L79 (`name L80`, `seq L81`, `constructor L82`).
  - Functions. `hasPasskeyOnlyAdmission` L91, `membershipRotationBytes` L124, `verifyChain` L521.
  - Types. `MembershipPrincipal` L28, `MembershipPasskey` L34, `PendingMembershipEntry` L40, `MembershipObservation` L46, `MembershipChain` L50.
  - Internal callables. `requireRule` L87, `active` L98, `principalKeyInUse` L103, `activeAdmins` L112, `delegateKey` L120, `validRotation` L135, `requiresCountersign` L166, `allowedOperation` L177, `authorize` L199, `apply` L248, `pendingOperation` L497, `applyAged` L507.
- [delegation-renewal.ts](../../../packages/protocol/src/trust/delegation-renewal.ts)
  - Functions. `renewDelegationsOnConnect` L48.
  - Types. `DelegationRenewal` L18.
  - Internal callables. `candidate` L32.
- [dependent-pairing.ts](../../../packages/protocol/src/trust/dependent-pairing.ts)
  - Functions. `beginDependentPairing` L26.
- [desktop-signin.ts](../../../packages/protocol/src/trust/desktop-signin.ts)
  - Functions. `isLoopbackRedirect` L59, `desktopSignInSecret` L74, `desktopSignInChallenge` L78, `desktopSignInUrl` L85, `readDesktopSignInUrl` L94, `sealDesktopSignInSecret` L110, `openDesktopSignInSecret` L129.
  - Types. `DesktopSignInRequest` L32, `DesktopSignInSealed` L38.
  - Values. `desktopSignInParameter` L13, `desktopSignInRequest` L15, `desktopSignInSealed` L34, `desktopSignInGrant` L40, `desktopSignInExchange` L45, `desktopSignInExchangeResult` L51.
  - Internal callables. `address` L106.
- [device-access.ts](../../../packages/protocol/src/trust/device-access.ts)
  - Classes. `PairedDeviceAccessError` L57 (`name L58`, `status L60`, `code L61`, `serverTime L62`, `retryAt L64`, `constructor L65`), `HostRemovalReceiptError` L78 (`unverifiedRemovalProof L79`, `constructor L80`).
  - Functions. `acquirePairedDeviceAccess` L212, `acquirePairedDeviceHubTicket` L240.
  - Types. `DependentDeviceAccess` L11, `PairedDeviceAccessIdentity` L32, `PairedDeviceAccessPorts` L38, `PairedDeviceAccess` L47, `PairedDeviceHubTicket` L52.
  - Internal callables. `responseJson` L103, `readFailure` L109, `checkAllowance` L151, `deviceEndpoint` L161, `provedRequest` L174.
- [device-keys.ts](../../../packages/protocol/src/trust/device-keys.ts)
  - Functions. `devicePublicCoordinates` L54, `deviceKeyOperations` L67.
  - Types. `DevicePublicPoint` L11, `DevicePublicKeys` L17, `DeviceObjectKey` L26, `DeviceKeys` L41.
  - Values. `accountAttentionInfo` L10.
- [device-pairing.ts](../../../packages/protocol/src/trust/device-pairing.ts)
  - Functions. `takeDevicePairingInvite` L63, `joinDevicePairing` L137, `joinDevicePairing` L143, `joinDevicePairing` L149.
  - Types. `DevicePairingInvite` L54, `PairedDevice` L94, `DevicePairingProgress` L105, `DevicePairingCustody` L123.
  - Internal callables. `pair` L190.
- [entry.ts](../../../packages/protocol/src/trust/entry.ts)
  - Functions. `membershipSigningBytes` L151, `membershipSigningDigest` L161, `membershipEntryHash` L171, `createMembershipGenesis` L179, `createNextMembershipEntry` L199, `signMembershipEntry` L230, `signMembershipEntryWith` L239, `attachMembershipPasskeyAssertion` L252, `verifyMembershipEntrySignature` L264.
  - Types. `MembershipDraft` L131, `MembershipEntry` L132.
  - Values. `membershipPublicKey` L12, `membershipOperations` L20, `membershipPrincipalAdmission` L48, `membershipEpochKey` L63, `membershipGenesisBody` L68, `membershipDraft` L124, `membershipEntry` L126.
  - Internal callables. `base64url` L144, `isEs256` L221.
- [first-attach.ts](../../../packages/protocol/src/trust/first-attach.ts)
  - Functions. `signFirstAttachEntry` L80, `runFirstAttach` L116.
  - Types. `PreparedFirstAttach` L18, `FirstAttachDevice` L25, `LocalPlacementCutover` L31, `FirstAttachPorts` L55.
  - Internal callables. `responseRecord` L64, `firstAttachOrigin` L69.
- [head-attestation.ts](../../../packages/protocol/src/trust/head-attestation.ts)
  - Classes. `HeadAttestationSigner` L80 (`constructor L86`, `issue L100`), `HostHeadGuard` L132 (`constructor L138`, `observeAttestations L145`, `observeAdministratorHandshake L158`, `check L172`).
  - Functions. `parseHeadAttestation` L8, `verifyHeadAttestation` L43.
  - Types. `HeadAttestation` L7, `HeadAgeStatus` L125.
  - Values. `headAttestationDomain` L20, `headAttestationIntervalSeconds` L21, `defaultHeadMaxAgeDays` L22, `headWarningDays` L23.
  - Internal callables. `nowSeconds` L25, `unsigned` L29, `administrator` L33.
- [host-join.ts](../../../packages/protocol/src/trust/host-join.ts)
  - Functions. `verifyHostJoinOffer` L6.
- [identity.ts](../../../packages/protocol/src/trust/identity.ts)
  - Functions. `jkt` L26, `newPrincipalId` L34, `hostIdFromFirstSigningKey` L37, `accountIdFromGenesis` L43.
- [index.ts](../../../packages/protocol/src/trust/index.ts)
  - Re-exports. `accountAttentionInfo`, `deviceKeyOperations`, `devicePublicCoordinates`, `DeviceKeys`, `DevicePublicKeys`, `DeviceObjectKey` from `./device-keys.ts` L1, `signAccountHaltRequest`, `verifyAccountHaltRequest` from `./account-halt.ts` L9, `acquirePairedDeviceAccess`, `acquirePairedDeviceHubTicket`, `PairedDeviceAccessError`, `HostRemovalReceiptError`, `PairedDeviceAccess`, `PairedDeviceAccessIdentity`, `DependentDeviceAccess`, `PairedDeviceAccessPorts`, `PairedDeviceHubTicket` from `./device-access.ts` L10, `takeDevicePairingInvite`, `joinDevicePairing`, `DevicePairingInvite`, `PairedDevice`, `DevicePairingCustody`, `DevicePairingProgress` from `./device-pairing.ts` L21, `*` from `./account-keys.ts` L29, `*` from `./delegation-renewal.ts` L30, `*` from `./first-attach.ts` L31, `*` from `./host-join.ts` L32, `*` from `./local-account.ts` L33, `localPlacementCommit`, `localPlacementFreeze` from `./local-placement.ts` L34, `*` from `./blob-relay.ts` L35, `*` from `./kept-client.ts` L36, `hasPasskeyOnlyAdmission`, `MembershipChain`, `MembershipChainError`, `MembershipObservation`, `MembershipPrincipal`, `membershipRotationBytes`, `verifyChain` from `./chain.ts` L37, `passkeyCosePublicKey` from `./chain-passkey.ts` L46, `attachMembershipPasskeyAssertion`, `createMembershipGenesis`, `createNextMembershipEntry`, `membershipDraft`, `MembershipEntry`, `membershipEntry`, `membershipEntryHash`, `membershipEpochKey`, `membershipGenesisBody`, `membershipOperations`, `membershipPrincipalAdmission`, `membershipPublicKey`, `membershipSigningBytes`, `membershipSigningDigest`, `signMembershipEntry`, `signMembershipEntryWith`, `verifyMembershipEntrySignature` from `./entry.ts` L47, `*` from `./head-attestation.ts` L66, `accountIdFromGenesis`, `hostIdFromFirstSigningKey`, `jkt`, `newPrincipalId` from `./identity.ts` L67, `createThreadKey`, `DirectoryKeyAddress`, `generateDirectoryKey`, `generatePrincipalKeys`, `InboundRecipient`, `openDirectoryKey`, `openInboundKey`, `openThreadKey`, `PrincipalKeys`, `rewrapDirectoryKey`, `rewrapPasskeyDirectoryKey`, `openPasskeyDirectoryKeyTo`, `rotateInboundKey`, `ThreadKeyAddress`, `unsupportedNoiseKey`, `wrapDirectoryKey`, `wrapInboundKey`, `wrapThreadKey` from `./keys.ts` L73, `openPasskeyDirectoryKey`, `passkeyDirectoryInput`, `wrapPasskeyDirectoryKey` from `./recovery-passkey.ts` L93, `decodeTokenBytes`, `encodeTokenBytes` from `./tokens-jws.ts` L98, `*` from `./tokens.ts` L99, `*` from `./tokens-delegation.ts` L100, `*` from `./tokens-pairing.ts` L101, `issueSnapshotKey`, `openSnapshotKey`, `snapshotEncryption`, `SnapshotEncryption`, `SnapshotKeyAddress` from `./snapshot-key.ts` L102, `beginDependentPairing` from `./dependent-pairing.ts` L110, `sandboxRestoreDigest`, `signSandboxBootClaim`, `verifySandboxBootClaim` from `./sandbox-boot.ts` L112, `readPasskeyDiscoveryProof` from `./passkey-discovery.ts` L117, `*` from `./desktop-signin.ts` L118.
- [kept-client.ts](../../../packages/protocol/src/trust/kept-client.ts)
  - Functions. `keptExportMemberSizes` L118, `prepareKeptExport` L172, `prepareKeptConfiguration` L231, `uploadPreparedKept` L270, `openKeptBlob` L360, `downloadKeptBlob` L385.
  - Types. `KeptOptions` L42, `KeptExportOptions` L49, `PreparedKeptBlob` L55.
  - Internal callables. `unwrapJson` L73, `associatedData` L77, `bareDescriptor` L80, `bundleId` L84, `validateDescriptor` L87, `attachDescriptor` L93, `wrapPart` L102, `boundedSource` L133, `unwrapMember` L295, `readExportManifest` L316.
- [keys.ts](../../../packages/protocol/src/trust/keys.ts)
  - Functions. `unsupportedNoiseKey` L39, `generatePrincipalKeys` L45, `generateDirectoryKey` L73, `exportDirectoryKeyMaterial` L77, `importDirectoryKeyMaterial` L118, `wrapDirectoryKey` L142, `openDirectoryKey` L150, `rewrapDirectoryKey` L164, `rewrapPasskeyDirectoryKey` L194, `openPasskeyDirectoryKeyTo` L216, `wrapInboundKey` L242, `rotateInboundKey` L251, `openInboundKey` L275, `wrapThreadKey` L284, `createThreadKey` L303, `openThreadKey` L321.
  - Types. `PrincipalKeys` L13, `DirectoryKeyAddress` L62, `ThreadKeyAddress` L67, `InboundRecipient` L238.
  - Internal callables. `isKeyPair` L18, `keyPair` L21, `exportJwk` L25, `generateNoiseKey` L30, `wrapKeyPair` L88, `openKeyPair` L103.
- [local-account.ts](../../../packages/protocol/src/trust/local-account.ts)
  - Functions. `prepareLocalAccount` L39.
  - Types. `LocalAccountDraft` L30.
  - Values. `localMembershipInitialize` L19.
- [local-placement.ts](../../../packages/protocol/src/trust/local-placement.ts)
  - Values. `localPlacementFreeze` L14, `localPlacementCommit` L21.
- [passkey-discovery.ts](../../../packages/protocol/src/trust/passkey-discovery.ts)
  - Functions. `readPasskeyDiscoveryProof` L21.
- [recovery-passkey.ts](../../../packages/protocol/src/trust/recovery-passkey.ts)
  - Functions. `passkeyDirectoryInput` L11, `wrapPasskeyDirectoryKey` L15, `openPasskeyDirectoryKey` L30.
- [recovery.ts](../../../packages/protocol/src/trust/recovery.ts)
  - Functions. `newRecoveryCode` L30, `formatRecoveryCode` L34, `parseRecoveryCode` L39, `deriveRecoveryKeys` L122, `recoveryRecipient` L145, `verifyRecoveryMembership` L149, `signRecoveryAdmission` L170, `signRecoveryReplacement` L190.
  - Types. `RecoveryKeys` L23.
  - Internal callables. `reduceScalar` L60, `derivePair` L72.
- [sandbox-boot.ts](../../../packages/protocol/src/trust/sandbox-boot.ts)
  - Functions. `sandboxRestoreDigest` L12, `signSandboxBootClaim` L30, `verifySandboxBootClaim` L47.
  - Values. `sandboxBootProof` L25.
- [seal.ts](../../../packages/protocol/src/trust/seal.ts)
  - Functions. `hpkeSeal` L14, `hpkeOpen` L34, `sealObject` L95, `openObject` L111, `sealStream` L171, `openStream` L197.
  - Types. `HpkeBox` L10, `SealedStreamOptions` L131.
  - Internal callables. `requireAes256` L59, `encrypt` L67, `decrypt` L81, `requireChunkSize` L135, `chunks` L143, `streamNonce` L162.
- [snapshot-key.ts](../../../packages/protocol/src/trust/snapshot-key.ts)
  - Functions. `issueSnapshotKey` L29, `openSnapshotKey` L55.
  - Types. `SnapshotKeyAddress` L18, `SnapshotEncryption` L27.
  - Values. `snapshotEncryption` L19.
- [tokens-delegation.ts](../../../packages/protocol/src/trust/tokens-delegation.ts)
  - Functions. `signDelegateCertificate` L39, `signDelegateCertificateWith` L64, `issueFiniteDelegateCertificate` L90, `verifyDelegateCertificate` L148.
  - Types. `DelegateCertificate` L31, `SignedDelegateCertificate` L32, `StandingDelegateCertificate` L34, `DelegateVerification` L135, `VerifiedDelegateCertificate` L141.
  - Values. `delegateCertificate` L15, `signedDelegateCertificate` L26, `finiteDelegateRenewalSeconds` L82.
- [tokens-jws.ts](../../../packages/protocol/src/trust/tokens-jws.ts)
  - Functions. `encodeTokenBytes` L7, `decodeTokenBytes` L14, `publicTokenJwk` L25, `parseCompactJws` L35, `compactJwsInput` L53, `signCompactEs256` L57.
  - Values. `tokenEs256` L23.
- [tokens-pairing.ts](../../../packages/protocol/src/trust/tokens-pairing.ts)
  - Functions. `pairingCommitment` L24, `pairingJoinCommitment` L35, `pairingMac` L76, `verifyPairingMac` L88, `pairingConfirmationCode` L97, `deriveTypedDeviceCode` L126, `verifyTypedDeviceCodeOffer` L152.
  - Types. `PairingProof` L45.
  - Values. `typedDeviceCodeTiming` L122.
  - Internal callables. `concatenate` L9, `checkSecret` L19, `checkHash` L55, `proofBytes` L59.
- [tokens.ts](../../../packages/protocol/src/trust/tokens.ts)
  - Functions. `parseHubTicketClaims` L130, `normalizeDpopUri` L136, `dpopAuthorization` L165, `createDpopProof` L177, `verifyDpopProof` L219, `issueDpopNonce` L298, `dpopNonceChallenge` L311, `consumeDpopProof` L324, `deriveAccessScopes` L355, `issueAccessToken` L417, `verifyAccessToken` L450, `issueHubTicket` L487, `verifyHubTicket` L516, `signDeviceHubChallenge` L547, `signHubChallenge` L567, `verifyHubChallenge` L588.
  - Types. `AccessTokenClaims` L128, `HubTicketClaims` L129, `TokenPrincipalKind` L134, `DpopProofInput` L169, `VerifiedDpopProof` L199, `DpopFailure` L207, `DpopResult` L212, `DpopVerification` L214, `DpopNonceRecord` L281, `DpopProofStore` L289, `AccessTokenAuthority` L340.
  - Values. `accessTokenLifetimeSeconds` L118.
  - Internal callables. `dependentKind` L60, `validEpoch` L63, `issuerOrigin` L146, `assertTime` L153, `mintJti` L157, `tokenHash` L161, `hubChallengeBytes` L538.

### `keeper/`

- [authorization.ts](../../../packages/protocol/src/keeper/authorization.ts)
  - Functions. `sealKeeperGrant` L36, `withKeeperGrant` L47, `signKeeperRequest` L91, `verifyKeeperRequest` L109.
  - Types. `KeeperGrantSubject` L24, `KeeperSignedRequest` L70.
  - Re-exports. `SealedKeeperGrant` from `./grant.ts` L8.
  - Internal callables. `grantAad` L29, `validPath` L75, `signedRequest` L88.
- [checkpoint.ts](../../../packages/protocol/src/keeper/checkpoint.ts)
  - Types. `RestoredCheckpoint` L10.
  - Values. `shortProviderId` L3, `snapshotId` L4, `restoredCheckpoint` L9.
- [deposit.ts](../../../packages/protocol/src/keeper/deposit.ts)
  - Functions. `keeperDepositPath` L10, `keeperDepositStatusPath` L13, `sealKeeperDeposit` L22, `withKeeperDeposit` L36.
  - Internal callables. `subject` L16.
- [enrollment.ts](../../../packages/protocol/src/keeper/enrollment.ts)
  - Functions. `sealKeeperEnrollment` L18, `withKeeperEnrollment` L31.
  - Internal callables. `aad` L10.
- [generation.ts](../../../packages/protocol/src/keeper/generation.ts)
  - Functions. `generationAddress` L45, `parseGenerationAddress` L51, `proveGeneration` L57, `readGenerationProof` L71, `signGenerationAnswer` L91, `verifyGenerationAnswer` L104.
  - Types. `GenerationQuery` L28, `GenerationAnswer` L42.
  - Values. `generationQuery` L19, `generationProof` L30.
- [grant.ts](../../../packages/protocol/src/keeper/grant.ts)
  - Functions. `boxBytes` L4.
  - Types. `SealedKeeperEnrollment` L24, `SealedKeeperGrant` L25.
  - Values. `keeperGrant` L19, `keeperEnrollmentBox` L20.
- [index.ts](../../../packages/protocol/src/keeper/index.ts)
  - Functions. `verifiedSandboxDirectoryState` L540, `parseFlyKeeperEnrollment` L577, `sealFlyKeeperGrant` L612.
  - Types. `KeeperPhoneEnrollment` L228, `KeeperSizing` L324, `KeeperResizeReceipt` L325, `KeeperRoute` L517, `KeeperBody` L518, `KeeperAnswer` L519, `KeeperAppointmentRow` L522, `KeeperCheckpointRow` L523, `KeeperRow` L524, `OwnedKeeperRow` L525, `SandboxEntry` L526, `SandboxHandle` L527, `SandboxRecipe` L528, `FlyKeeperEnrollment` L610.
  - Values. `sandboxProvider` L29, `keeperProvider` L39, `sandboxHandle` L72, `sandboxSpec` L102, `sandboxRecipe` L133, `sandboxState` L138, `sandboxSubstate` L154, `keeperProviderLast` L165, `keeperPhoneEnrollment` L207, `keeperHostKey` L229, `sandboxReadiness` L230, `sandboxEntry` L238, `keeperTurnoverId` L284, `keeperAppointmentRow` L292, `keeperCheckpointRow` L296, `keeperSizing` L297, `keeperResizeIntent` L303, `keeperResizeReceipt` L308, `keeperReleaseAuthorized` L327, `keeperReleaseAccepted` L332, `keeperRow` L337, `ownedKeeperRow` L362, `keeperStatus` L380, `keeperAppointmentReceipt` L404, `keeperPaused` L409, `keeperRenewal` L413, `keeperCapture` L414, `keeperRoutes` L415, `keeperRoute` L502.
  - Re-exports. `*` from `./generation.ts` L1, `restoredCheckpoint`, `RestoredCheckpoint` from `./checkpoint.ts` L17, `keeperDepositPath`, `keeperDepositStatusPath`, `sealKeeperDeposit`, `withKeeperDeposit` from `./deposit.ts` L18, `keeperEnrollmentBox`, `keeperGrant`, `SealedKeeperEnrollment` from `./grant.ts` L25, `sealKeeperEnrollment`, `withKeeperEnrollment` from `./enrollment.ts` L26, `KeeperGrantSubject`, `KeeperSignedRequest`, `SealedKeeperGrant`, `sealKeeperGrant`, `signKeeperRequest`, `verifyKeeperRequest`, `withKeeperGrant` from `./authorization.ts` L530.
  - Internal callables. `checkEnrollment` L574.
  - Keeper routes.
    - `arm` L416, `beat` L435, `checkpoint` L445, `appoint` L449, `mail` L457, `status` L461, `resume` L465, `destroy` L466, `disarm` L474, `renew` L475, `pause` L479, `capture` L480, `create` L484.

### `arbiter/`

- [index.ts](../../../packages/protocol/src/arbiter/index.ts)
  - Functions. `arbiterReceiptKey` L183, `arbiterTransition` L631.
  - Types. `ArbiterCommand` L63, `ResourceSnapshot` L65, `DependentSnapshot` L73, `ArbiterSnapshot` L80, `ArbiterInvocation` L82, `ArbiterEffect` L101, `ArbiterResult` L146.
  - Re-exports. `*` from `./source-status.ts` L14, `ArbiterCaller`, `ArbiterReceipt`, `DependentRow`, `PlacementRow`, `VerifiedStorage` from `./records.ts` L15, `arbiterCaller`, `arbiterReceipt`, `dependentRow`, `placementResourceId`, `placementRow`, `storageHolder`, `verifiedStorage` from `./records.ts` L22.
  - Internal callables. `actorKey` L168, `isHost` L192, `hasHostIdentity` L196, `write` L208, `retargetedSnapshot` L212, `deadlineRef` L217, `clearDeadlines` L225, `cancel` L233, `matchesProof` L247, `store` L259, `promote` L292, `handleDeadline` L340, `transitionMigration` L380, `transitionSettled` L429, `transitionResource` L507, `resumeAuthority` L539, `transitionDependent` L549.
- [records.ts](../../../packages/protocol/src/arbiter/records.ts)
  - Types. `PlacementRow` L59, `DependentRow` L71, `ArbiterCaller` L87, `VerifiedStorage` L97, `ArbiterReceipt` L100.
  - Values. `placementResourceId` L5, `storageHolder` L21, `placementRow` L26, `dependentRow` L61, `arbiterCaller` L73, `verifiedStorage` L89, `arbiterReceipt` L99.
- [source-status.ts](../../../packages/protocol/src/arbiter/source-status.ts)
  - Functions. `signMigrationSourceStatus` L14, `verifyMigrationSourceStatus` L27.
  - Types. `MigrationSourceDecision` L6.

### `vendor/canonicalize/`

- [LICENSE](../../../packages/protocol/vendor/canonicalize/LICENSE). Apache License 2.0 for canonicalize.
- [canonicalize.d.ts](../../../packages/protocol/vendor/canonicalize/canonicalize.d.ts). TypeScript declaration for the canonicalizer's default export.
  - Exports. `default serialize` L5.
  - Internal callables. `serialize` L4.
- [canonicalize.js](../../../packages/protocol/vendor/canonicalize/canonicalize.js). Vendored JSON canonicalization, with recursive key sorting and the number, string, array, undefined and `toJSON` rules in `canonicalize`. Read this before changing signed bytes.
  - Functions. `canonicalize` L87.
  - Internal callables. `serializeString` L4, `serializePrimitive` L11, `enterValue` L42.
- [source.json](../../../packages/protocol/vendor/canonicalize/source.json). Pins canonicalize 5.1.0, upstream revision, tarball URL, and integrity.

### `vendor/hpke/`

- [LICENSE-common](../../../packages/protocol/vendor/hpke/LICENSE-common). MIT terms for @hpke/common.
- [LICENSE-core](../../../packages/protocol/vendor/hpke/LICENSE-core). MIT terms for @hpke/core.
- [suite.d.ts](../../../packages/protocol/vendor/hpke/suite.d.ts). Typed vendored suite interface exposing `seal` and `open`.
  - Values. `p256Hpke` L10.
- [suite.js](../../../packages/protocol/vendor/hpke/suite.js). Generated browser/host-compatible HPKE bundle, built from @hpke/common 1.13.0 and @hpke/core 1.10.1 with global WebCrypto. The `p256Hpke` instance selects DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, and AES-256-GCM.
  - Re-exports. `p256Hpke` L1428.
  - Internal callables. `HpkeError` L22 (`constructor L23`), `InvalidParamError` L37, `SerializeError` L39, `DeserializeError` L42, `EncapError` L45, `DecapError` L48, `ExportError` L51, `SealError` L54, `OpenError` L57, `MessageLimitReachedError` L60, `DeriveKeyPairError` L63, `NotSupportedError` L66, `createMergeProxy` L71, `loadSubtleCrypto` L126, `NativeAlgorithm` L138 (`constructor L139`, `_setup L147`), `i2Osp` L171, `concat` L185, `base64UrlToBytes` L197, `xor` L206, `toUint8Array` L227, `toArrayBuffer` L230, `HkdfNative` L240 (`constructor L241`, `init L279`, `buildLabeledIkm L282`, `buildLabeledInfo L286`, `extract L290`, `expand L302`, `extractAndExpand L326`, `labeledExtract L337`, `labeledExpand L340`, `_checkInit L343`), `HkdfSha256Native` L350 (`constructor L351`), `Dhkem` L404 (`constructor L405`, `serializePublicKey L455`, `deserializePublicKey L458`, `serializePrivateKey L461`, `deserializePrivateKey L464`, `importKey L467`, `generateKeyPair L470`, `deriveKeyPair L473`, `encap L480`, `decap L521`, `_generateSharedSecret L551`), `bigIntToBytes` L628, `lessThan` L640, `isZero` L648, `EcDhkemPrimitives` L656 (`constructor L657`, `serializePublicKey L695`, `deserializePublicKey L703`, `serializePrivateKey L711`, `deserializePrivateKey L723`, `importKey L731`, `generateKeyPair L745`, `deriveKeyPair L753`, `derivePublicKey L779`, `dh L796`, `_importRawKey L808`, `_importJWK L820`, `_deserializePkcs8Key L835`), `AesGcmContext` L850 (`constructor L851`, `seal L867`, `open L877`, `_setupKey L887`, `_importKey L897`), `Aes128Gcm` L902 (`constructor L903`, `createEncryptionContext L929`), `Aes256Gcm` L934 (`constructor L935`), `ExporterContextImpl` L966 (`constructor L967`, `seal L983`, `open L986`, `export L989`), `RecipientExporterContextImpl` L1002, `SenderExporterContextImpl` L1005 (`constructor L1006`), `EncryptionContextImpl` L1019 (`constructor L1020`, `computeNonce L1034`, `incrementSeq L1038`), `Mutex` L1066 (`constructor L1067`, `lock L1070`), `RecipientContextImpl` L1102 (`constructor L1103`, `open L1107`), `SenderContextImpl` L1143 (`constructor L1144`, `seal L1155`), `checkAuthSupport` L1173, `CipherSuiteNative` L1232 (`constructor L1233`, `kem L1277`, `kdf L1280`, `aead L1283`, `createSenderContext L1286`, `createRecipientContext L1296`, `seal L1306`, `open L1313`, `_keySchedule L1317`, `_keyScheduleS L1342`, `_keyScheduleR L1349`, `_validateInputLength L1356`), `DhkemP256HkdfSha256Native` L1376 (`constructor L1377`), `CipherSuite` L1415, `DhkemP256HkdfSha256` L1418, `HkdfSha256` L1420.

## 3. Framing formats, handshakes, and state machines

### Shared envelope and stream framing

An application envelope starts with one flag byte. Values `0`, `1`, and `2` mean plain, deflate-raw, and zstd respectively. The next field is the byte length of the UTF-8 JSON header, encoded as a canonical unsigned base-128 varint with the least significant group first. The decoder accepts up to five length bytes and permits only 0–15 in the fifth byte. The header must be a JSON object. The remaining bytes are the body. The decoder rejects invalid flags, malformed UTF-8 or JSON, a non-minimal or truncated length, and an encoded or decoded size outside its budget. For stream carriers using `FrameDecoder`, prepend a four-byte unsigned big-endian envelope length, excluding the four prefix bytes. Zero-length and over-limit frames close that decoder. End of stream with a partial prefix or frame is an error. Datagram/message carriers already delimit the envelope. [Envelope codec](../../../packages/protocol/src/codec.ts) · [Frame decoder](../../../packages/protocol/src/frame.ts)

`FrameDecoder.push` returns a view for contiguous frames and assembles fragmented frames. `pushFirst` reports consumed bytes and can leave the remainder to the next protocol stage. `pushBorrowed` limits the view to the callback lifetime. `retain()` creates a disposable lease and may copy a view of the input chunk into decoder-owned storage. Fragment storage can be reused after the final lease is released. `JsonLineDecoder` instead uses LF-delimited UTF-8 JSON, removes one CR immediately before LF, enforces a byte limit, and rejects a partial final line. Daemon-side helper contracts are in `bp1/daemon-*.ts`.

### SSP/1 session and channels

| Frame `t` | Header fields in addition to `t` |
| --- | --- |
| `hello` | `protocol=1`, `minor`, `role=client\|daemon`, optional `principal` and `epoch`, `features[]`, `compression[]`, `calls`, `limits={message,decoded}`, `time`, optional carrier-bound `auth`. |
| `sub` | `sid`, `channel`, optional `view={bodies,previewChars}`, `from`, `freshFromHead`, and `delivery`. |
| `snap` | `sid`, `mode=fresh\|continue\|tail\|window\|reset`, `cursor`, optional `reason`, `restored={headEntryId}`. |
| `upd`, `ack` | Both carry `sid,n`. `upd` includes `cursor` and optional `replay`. |
| `unsub`, `end` | Both carry `sid`. `end` includes `reason`, optional `movedTo` and `retryAfterMs`. |
| `call` | `id,method,params`, optional `projectGrant,migrationUploadProof,accountHaltProof,requestId,trace`. |
| `res` | `id,ok=true,result` and optional `parts`, or `id,ok=false,error={code,message,retryAfterMs?,details?}`. |
| `cancel`, `part`, `pack` | `cancel` carries `id`. `part` carries `id,seq,last`. `pack` carries `id,seq`. |
| `ping`, `pong`, `bye` | `ping/pong` carry `n` and echo the same value. `bye` carries `reason,retryAfterMs?`. |

Source for field defaults, type discrimination, and consume-mode feature projection. [Header codec](../../../packages/protocol/src/header.ts) · [Session schemas](../../../packages/protocol/src/ssp/session.ts)

- **Hello.** `negotiateHello` requires a plain bodyless hello and the opposite role. Major 1 and implementation minor 2 currently support minors 0–2. Choose the highest compatible minor after bounding the daemon's two-minor lookback by both hello offers and the implementation window. Validate the daemon boot epoch as canonical 16-byte base64url. Only the Unix client's hello gets local auth. The daemon compares encoded token bytes in constant time. Negotiate the intersection of features, prefer zstd when both sides advertise the codec and feature, otherwise select deflate-raw if shared. Use positive minima for calls, encoded bytes, and decoded bytes. Defaults are 64 calls, 16 MiB encoded, 64 MiB decoded. Clock difference is peer minus local time. Warn above 60 seconds absolute skew, cap token issuance at 300 seconds absolute skew. Failure returns `4400` protocol, `4401` authentication, or `4426` version. [Negotiation](../../../packages/protocol/src/ssp/handshake.ts) · [Version window](../../../packages/protocol/src/version.ts) · [Limits](../../../packages/protocol/src/ssp/limits.ts)
- **Call lifecycle.** `InFlightSspCalls.start` rejects an invalid or duplicate transport ID. A closed table admits nothing, and a full window replies `overloaded` with a default 250 ms retry. Cancellation aborts the registered controller and keeps its slot until `finish`. Disposal aborts all active calls. Durable mutation identity uses the canonical pair of caller key and `requestId`. The digest includes the domain, method, canonical wire parameters, and the base32 SHA-256 of a nonempty body. `id` is the response correlation key for this connection. [Calls](../../../packages/protocol/src/ssp/calls.ts)
- **Admission and forwarding.** `declare` attaches method minor, feature, caller, local-only, and mailbox metadata. `dispatchSspCall` applies account and passkey policy, feature and transport checks, caller eligibility, schema and request ID validation, then route-specific evidence and head age. Preserve the legacy `thread.create` parent field removal, the structured `events.policy.set` invalid details, and the `usage.forward` body prohibition. Provider replication expects a body for set only and disallows project grants. Profile tombstones require the matching device and empty body. Migration upload proof matches source, destination, and hash. Begin requires declared size and signed manifest, with an empty body and no relay. Part requires a nonempty body within the remaining range. End requires an empty body. Part and end omit the signed manifest. Preserve stale-placement `fenced` from host evidence. Project grants are scoped to the project, while mailbox calls require inline content and check relayed capability bundles when applicable. Account halt separately validates a signed owner request, scope, device/host identity, set value, body, and request ID. [Method catalogue](../../../packages/protocol/src/ssp/method-table.ts) · [Dispatch](../../../packages/protocol/src/ssp/dispatch.ts) · [Upload proof](../../../packages/protocol/src/ssp/migration-upload.ts)
- **Channel decode and admission.** `sspChannels` has trace, host, thread, conversation, tasks, terminal, account, project, browser, credential, and inference-relay contracts. Terminal carries bytes and caps snapshots at 64 KiB. Conversation and task updates carry chord operations. The decoder validates that trace and account payloads belong to the named subscription. Account subscriptions allow local and same-account session devices. Trace permits local or device sessions. Credential and inference-relay require a host-side session with `inference.lease`. Ordinary public channels exclude mailbox callers. Preserve browser agent/handoff/owner state and the browser snapshot versus partial update. [Channel registry](../../../packages/protocol/src/ssp/channels/index.ts) · [Trace contract](../../../packages/protocol/src/ssp/channels/trace.ts)
- **Resume and snapshots.** Cursors are `{epoch,live,head}`, `{epoch,seq}`, `{rev}`, `{offset}`, or `{seq}`. Conversation epochs are `conversation/<threadId>/<conversationId>/<placementEpoch>.<writerEpoch>.<delivery>`. Legacy unscoped strings pass the scope check. A scoped foreign cursor causes `reset/foreign_conversation`. A matching epoch with a nonfuture live counter may `continue` if `replayAt` finds coverage. Otherwise a known committed head uses `tail` for at most 100 following entries or `window` with 50 newest plus the gap marker. Missing or null heads reset. A restored history starts fresh and passes the restored head hint. `freshFromHead` requires a conversation without `from`; it always selects the fresh window, keeping restored/missing metadata. Retained live replay is bounded to 256 updates, 256 KiB, and five minutes. [Session](../../../packages/protocol/src/ssp/session.ts) · [Resume planning](../../../packages/protocol/src/ssp/resume.ts) · [Subscriber](../../../packages/host/src/session/subscriber.ts)
- **Backpressure.** Per subscriber, `n` increases on each update and at most two updates are in flight. The subscriber tracks the cursor and generation per flight slot so acknowledgements affect the matching snapshot generation. The host recovers a lagged subscriber via retained updates or a new snapshot. Live-only notices stay live-only on replay. Bulk part sequence begins at zero. Each part's `pack` releases its matching credit; duplicate or unknown acknowledgements release no credit. The host allows four parts in flight. Local parts cap at 1 MiB and network parts cap at 60 KiB, with adaptive credit against a 250 ms window and 4 KiB slow-part target. Buffer thresholds are 1 MiB stale and 8 MiB maximum, with a 30-second drain timeout. The channel delivery defaults in milliseconds are 33 interactive, 50 relayed, 100 visible, 500 warm, 250 metered, with plan-specific relay timing where applied. [Limits](../../../packages/protocol/src/ssp/limits.ts) · [Timing](../../../packages/protocol/src/ssp/timing.ts) · [Subscriber](../../../packages/host/src/session/subscriber.ts) · [Part sender](../../../packages/host/src/session/blob-part-sender.ts) · [Publisher](../../../packages/host/src/session/publisher.ts)
- **Heartbeat and close.** The client sends numbered pings after 15 seconds of direct silence or 60 seconds of Hub-carried silence. It closes at 30 or 120 seconds respectively with `4408`. Matching pongs update RTT. The Hub connection's textual ping/pong keepalive is independent and uses its plan interval of 25 seconds paid or 45 seconds free. The close code table also defines `4403` revoked, `4409` replaced, and `4429` quota. [Client timing](../../../packages/client/src/link/constants.ts) · [Host link](../../../packages/client/src/link/host-link.ts) · [Carrier](../../../packages/client/src/link/carrier.ts) · [Hub limits](../../../packages/protocol/src/hub/limits.ts)
- **Projection and transcript.** `groupedTranscriptPage` follows assistant tool-call IDs and matching tool results across fetch batches in both directions. It verifies cursor progress and limits whole groups. `readThreadEntriesPage` defaults to 50 rows, caps at 200 and 256 KiB, and serializes whole admitted groups in chronological order. Preserve light previews, reverse traversal, a zero backwards cursor, `before`, `more`, the restored head, and `too_large` for an initial group that cannot fit. `committedTextSwap` publishes the entry splice and replacement of `docs/pi.live` together. Directory shell revisions, sidecar keys, and padding are owned by the shell and publisher modules. [Transcript grouping](../../../packages/protocol/src/ssp/transcript-page.ts) · [Page encoding](../../../packages/protocol/src/ssp/calls.ts) · [Directory shells](../../../packages/protocol/src/ssp/directory-shell.ts) · [Directory publisher](../../../packages/protocol/src/ssp/directory-publisher.ts)

### RP/1 runner link

RP/1 uses the shared stream prefix and envelope, with both byte limits set to 64 MiB. Headers use `jsonrpc:"2.0"`, optional numeric nonnegative safe-integer `id` for requests versus notifications, `method,params`, and either `result` or `error` for replies. Body placement is method-specific. `thread.deliver` has both inline delivery and `body:"payloads"` header-only variants. The runner uses a contiguous write through 8 KiB body size and a serialized prefix/header/body write above it. Its receive side borrows frame data and retains bodies across asynchronous work. Host notification delivery is ordered, `runner.unloading` follows pending notifications and records acknowledgement after a write callback, and selected policy calls wait for the latest summary delivery. The listener bounds queued work at 128 and limits retained request-body bytes by frame budget. Link close aborts active I/O and fails pending requests. The RP method catalogue declares reads, mutations, and notifications. Native mutations carry the request ID in params, while shared forwarded operations inherit the SSP shapes, request-ID and forwarding conventions. RP subscription cursors use numeric `{epoch,live,head}`, while SSP conversation cursors use a scope string and nullable committed head. RP reads cap pages at 200 entries and 1 MiB. [Host listener](../../../packages/host/src/runners/listener.ts) · [Runner link](../../../packages/runner/src/rp-link.ts) · [Method catalogue](../../../packages/protocol/src/rp1/method-table.ts) · [Forwarded methods](../../../packages/protocol/src/rp1/forwarded-methods.ts)

The first message is a plain bodyless `runner.hello` request. `RpRunnerHelloParams` includes the secret, version offers, thread, runner instance, mode, PID and boot/process-start identity, both epochs, wake, summary, and negotiated capability fields. The host verifies peer PID where available, verifies the reservation or live-owner identity, compares the stored secret hash in constant time, checks summary/hello epoch agreement, and preserves separate custody, view, work and maintenance admission branches. The registry binds one admitting/admitted peer to the thread. The response selects RP version `1.0` and provides daemon instance, subscriptions, optional policy cursor, accepted features, and hold. Hold covers view mode, source-move ownership, and the host's hold predicate. Thread continuation depends on forwarding, work mode and absence of custody. Placed timers and the tools boundary have their own mode and capability checks. Preserve `runner.superseded`, `placement.check`, `runner.drain`, `runner.unload`, and `runner.unloading` distinctions, including boundary-only drain, running command receipts, `cleanClose`, and busy unload. `runner.heartbeat` defaults to a 10-second runner interval. Its committed storage sample is available even while a write holds the store, and the host uses an independent watchdog. [Runner schemas](../../../packages/protocol/src/rp1/runner.ts) · [Registry](../../../packages/host/src/runners/registry.ts) · [Runner heartbeat sample](../../../packages/runner/src/activity-feed.ts) · [Host watchdog](../../../packages/host/src/runners/heartbeat.ts)

`RpError` maps `-32700` to `parse_error`, `-32600` to `invalid_request`, `-32601` to `unsupported`, `-32602` to `invalid` with a field path, and `-32000` to typed application errors. The latter include auth/session/availability, superseded/closed, busy/commands, not-found/conflict/too-large, storage class including fenced, retryable limits, internal reference, idempotency and migration conflict, stale owner, authorization, and read-only. Preserve the broker adapter's 1-second unavailable/overloaded retry, transient for timeout/interrupted, and unknown-class internal reference. [RP errors](../../../packages/protocol/src/rp1/errors.ts)

### BP/1 broker link

BP uses the shared stream prefix and a plain envelope, with the default 16 MiB frame/encoded limit. The request header has `jsonrpc:"2.0",id,method,params,runnerTaskId?,traceparent?`, where ID may be a string or a nonnegative safe integer and the optional task ID is positive. Replies have either `result` or `error` and the error form accepts `id:null`. The server requires plain bodyless requests and gates all subsequent frames behind its first handshake. `hello` verifies operating-system peer evidence against the claimed thread and instance, checks the ticket in constant time, and negotiates offered `1.0`. It returns `protocol,brokerEpoch,catalogueRev`. The server audits bad ticket/peer failures and closes. A second hello is a conflict. Dispatch validates params, enforces the admitted thread when it appears in args, and validates the result. It emits `-32600` for an invalid frame shape, `-32601` for an unknown method, and `-32000` with the stable application fault vocabulary in `BpErrorCode`. [Wire and errors](../../../packages/protocol/src/bp1/wire.ts) · [Server](../../../packages/broker/src/server.ts)

Allowlisted response content is inline up to 256 KiB. Larger ordinary content stages atomically in the private thread tmp directory and returns `staged={path,sha256,bytes}`. The secret-body list is separate. Secret bytes are limited to inline, cleared after the write path has copied the frame, and omitted for the permitted `payment.linkToken` result with no body. `bpCallPhases` assigns each `callId` method a start or control role. Preserve replay and pending receipts through the broker lifecycle. The explicit uncertain computer-script outcome after a disconnect is `bpUnknownComputerScript`. Its message directs the user to read the screen before repeating any step. The parallel daemon helper protocols have their own schemas for watch, event-source, speech, and browser control. [Wire](../../../packages/protocol/src/bp1/wire.ts) · [Phases](../../../packages/protocol/src/bp1/method-table.ts) · [Broker lifecycle](../../../packages/broker/src/calls.ts)

### Noise IK, records, and route binding

1. `startNoiseInitiator` and `acceptNoiseInitiator` implement `Noise_IK_25519_AESGCM_SHA256`. Initialize the transcript with the protocol name and mix the prologue `hudson-ssp/1` followed by the account, initiator, and responder UTF-8 IDs, each with a four-byte big-endian length. Mix the responder's 32-byte static key. Initiator message one has a 32-byte ephemeral key, 48-byte encrypted static key, and encrypted greeting with a 16-byte tag. The DH operations are `es` then `ss`. Responder message two has a 32-byte ephemeral key and encrypted greeting with a 16-byte tag. Its DH operations are `ee` then `se`. The messages have minima of 96 and 48 bytes and each caps at 65,535 bytes. The handshake uses the running transcript hash as AEAD additional data and incorporates the encrypted bytes. The greeting is canonical JSON with `v:1,head:{seq,hash},cert?`, plus `jkt` in message one. Both completion methods consume their pending state once, and shared secrets and chaining material are cleared on disposal. [IK](../../../packages/protocol/src/noise/ik.ts) · [Handshake](../../../packages/protocol/src/noise/handshake.ts)
2. The peer resolver matches the route principal with verified chain/delegate material, compares the advertised X25519 public key against the handshake key in constant time, checks the initiating signing thumbprint, and enforces session permission. An unknown peer with a newer head can trigger synchronization before re-resolution. A recognized newer head requires catch-up, followed by re-resolution because the new membership may change the peer. Compare same-sequence heads, including historical heads when available. A fork triggers a fork notice and `4403`. Other credential failures collapse to `4401`; permission failures use `4403`, and cancellation retains its reason. The initiator confirms upon finishing; the responder calls the confirmation hook only after the first authenticated transport record. `VerifiedNoiseHistory.synchronize` serializes updates, validates lengths and the pinned log, and durably commits the expected head and suffix before publishing the new chain. [Handshake](../../../packages/protocol/src/noise/handshake.ts) · [History](../../../packages/protocol/src/noise/history.ts) · [Membership resolution](../../../packages/protocol/src/noise/membership.ts)
3. The split uses independent directional AES-GCM keys. Each cipher has its own implicit counter starting at zero. The nonce is four zero bytes and a big-endian uint64 counter. Transport records have a 16-byte GCM tag, no explicit wire counter, and a 65,535-byte ciphertext limit with a 65,519-byte plaintext limit. The same direction permits one in-progress operation. The receive path rejects invalid lengths and authentication/record errors, discards fragment state, and closes. The sender closes on packing, sealing or emission failure. A route becomes due for replacement when its monotonic age reaches 24 hours or either direction reaches 2³² records, with caller-configured maxima that can only lower these limits. Expired I/O throws `NoiseRehandshake`. [Cipher](../../../packages/protocol/src/noise/ik.ts) · [Link](../../../packages/protocol/src/noise/link.ts)
4. Each authenticated plaintext record is a sequence of chunks. A chunk has a one-byte opcode, canonical base-128 length, then its bytes. Opcodes are `0` complete, `1` first, `2` middle, `3` last, and `0x7f` padding accepted between messages. A first chunk puts the total message length varint before its initial payload. A message fits in one complete chunk when possible; a fragmented message has exactly one outstanding reassembly state. Middle chunks must fall short of the declared total. Last must hit it exactly. Reject empty payload chunks, misordered or interleaved fragments, invalid totals, and oversized messages. The packer reuses and clears its scratch buffer. The unpacker gives a view for complete chunks and owns an exact-size allocation for fragments. [Records](../../../packages/protocol/src/noise/records.ts) · [Hub reader](../../../packages/protocol/src/hub/fields.ts)

| Carrier | Adapter, ordering, and close behavior |
| --- | --- |
| Hub | Outer binary `OPEN` and `OPEN_FOR_PEER` share `0x02` with direction-specific fields. `DATA=0x05` has the one-byte bounded route ID then record bytes. `CLOSE=0x06` has the ID and one-byte reason. The initiator writes OPEN then the first Noise record, which is message one. The responder writes message two before the session proceeds. Only after completion does the initiator send the initial SSP hello followed by any initial subscriptions. `InboundNoiseHubRoutes` keys routes by ID with a cap of 64, tears down duplicate and unknown routing cases, and disposes both session and cipher on close. Route failures distinguish handshake, decrypt, session-open, and dispatch. [Hub frame codec](../../../packages/protocol/src/hub/binary.ts) · [Hub adapter](../../../packages/protocol/src/noise/hub-route.ts) · [Inbound routes](../../../packages/protocol/src/noise/inbound-hub-routes.ts) |
| LAN | `openNoiseLanPort` uses a private `ws:` address at `/ssp`. It sends a canonical account/principal greeting and then IK message one. It requires the verified host to match the expected host, serializes reads/writes, limits queued bytes in both directions, and stops on invalid data or congestion. `lanPeerAddress` is the exact allowlist, including IPv4-mapped IPv6 handling. [LAN adapter](../../../packages/protocol/src/noise/lan.ts) |
| RTC | `BrowserRtcOffers` creates an ordered `hudson` channel, negotiates offer/answer/ICE over the already authenticated route, resolves a per-attempt binding and enforces an 8-second deadline and 60-second cooldown. `noiseLink.rtcBinding` derives 32 bytes with HKDF-SHA256 from the Noise transcript and `hudson-ssp/1 rtc` plus attempt ID. Both ends send the binding first and compare all bytes and the length before accepting RTC chunks. `BoundRtcChannel` uses the shared record packer at 60 KiB, then delegates confidentiality to the WebRTC data channel. Channel closure or binding failure tears down queued work. [RTC offer](../../../packages/protocol/src/noise/browser-rtc.ts) · [RTC binding and chunks](../../../packages/protocol/src/noise/rtc.ts) · [Binding derivation](../../../packages/protocol/src/noise/link.ts) |
| Selection | Discovery prefers Unix, SSH, LAN, RTC, then Hub. Hub falls back after 1.5 seconds when a direct route is eligible. Noise routes require a pinned expected 32-byte `nx` and constant-time proof match. Failed routes cool down exponentially from 60 seconds to 600 seconds. The route inventory refresh interval is 60 seconds. [Route discovery](../../../packages/protocol/src/noise/route-discovery.ts) |

### Trust, pairing, and key rotation

- **Membership bytes and transitions.** Genesis is a self-signed ES256 entry with version 1, `seq:0,prev:null,op:"account.create"`, no account field, an unexpiring admin, and epoch-1 directory and inbound keys. Subsequent entries bind account, increment sequence exactly by one, and link to the hash of the complete preceding entry. Entry signing bytes are canonical JSON with only top-level `sig` removed. Entry hash includes the complete original record, including signature and extra fields. Keep the local monotonically ordered `firstSeen` evidence when replaying. Passkey signers can directly admit a member or revoke a principal. Admin promotion/admission, delegation add, passkey add, and recovery set require the passkey pending path. After 24 hours of observation, pending entries apply or become superseded. A matching sequence/hash may be countersigned or vetoed earlier. A recently passkey-revoked admin has the narrow veto exception. A recovery signer has its own allowlist. Admin and host identity, active expiration, last-admin protection, principal uniqueness, and key reuse checks must survive porting. [Entry format](../../../packages/protocol/src/trust/entry.ts) · [Operation bodies](../../../packages/protocol/src/trust/chain-operations.ts) · [Replay rules](../../../packages/protocol/src/trust/chain.ts) · [Passkey verification](../../../packages/protocol/src/trust/chain-passkey.ts)
- **Rotation and freshness.** A principal key rotation presents `self_sig` from the existing device signing key over canonical changed `sig,kx,nx` fields. Role must match principal kind and a finite expiry can only shorten. Directory key rotation appends the next epoch. Changing the control-plane relying party removes obsolete passkeys, and a pending passkey for the old RP cannot apply. A verified admin attestation or confirmed matching admin handshake refreshes head age. The default warning is at seven days and default staleness at 30 days. A stale head restricts mutations for callers other than the matching admin, while reads remain available. Delegation renewal scans eligible expiring grants within 15 days, extends the grant for 30 days, and performs bounded conflict recovery against the verified log. [Membership transition](../../../packages/protocol/src/trust/chain.ts) · [Head guard](../../../packages/protocol/src/trust/head-attestation.ts) · [Delegation renewal](../../../packages/protocol/src/trust/delegation-renewal.ts)
- **Device pairing.** `takeDevicePairingInvite` consumes a strict URL fragment with `v,a,p,g,d,k`; `joinDevicePairing` uses non-extractable browser keys or the supplied custody interface. The joining device posts the join-field commitment and receipt under `/v1/pairings/<id>/commit`, waits for the creator nonce and proof, verifies the desktop MAC, posts the join and MAC, and shows the confirmation code. It polls result to a 120-second deadline with at most eight seconds between polls, stopping on cancel/expire and reporting refused/expired progress as applicable. The welcome is opened with the custody key, independently MAC-verified, and checked against pinned genesis, admission index, same-device key material, current membership and published directory-key epoch. Only then acquire paired access and retain the directory key. `tokens-pairing.ts` implements distinct commit, desktop, join, and welcome MAC forms, a host-join commitment, confirmation code, and typed device-code offer. The typed flow uses a 600-second lifetime and 7-second poll interval. Dependent pairing uses a distinct join/result path and verifies that the returned certificate matches the signing and enrollment identity. Desktop sign-in has a strict loopback redirect, verifier challenge, HPKE response, and exchange schema. [Device pairing](../../../packages/protocol/src/trust/device-pairing.ts) · [Pairing proofs](../../../packages/protocol/src/trust/tokens-pairing.ts) · [Dependent pairing](../../../packages/protocol/src/trust/dependent-pairing.ts) · [Desktop sign-in](../../../packages/protocol/src/trust/desktop-signin.ts) · [Host join](../../../packages/protocol/src/trust/host-join.ts)
- **Delegates and first attach.** Finite delegate certificates and standing self-kept credentials require a verified issuer and capability ceiling. Finite certificates use inference leases and bounded expiry, with an eight-hour renewal horizon. A standing self-kept sandbox uses its own inference session, includes `sandbox.self`, has null expiry, and only survives an expired grant with matching previously verified certificate evidence. Preserve `host_id` derivation, epoch, certificate signature and thumbprint, exclusions for containers, capability uniqueness, and revocation. Local-to-Hub first attach verifies or signs the control-plane entry and validates the hosted head or a verified extension. It registers, obtains DPoP access, uploads the directory wrap when needed, freezes and exports local placement, submits signed placement and checks the matching receipt before completing local cutover. Recovery retains its separate admission and replacement signing path. [Delegate checks](../../../packages/protocol/src/trust/tokens-delegation.ts) · [First attach](../../../packages/protocol/src/trust/first-attach.ts) · [Recovery](../../../packages/protocol/src/trust/recovery.ts)
- **Compact credentials and replay.** JWS must have three nonempty canonical unpadded base64url segments and a total length of at most 16,384 characters. Verify the original encoded header/payload pair. DPoP verifies ES256, exact method, normalized URI without query/fragment, thumbprint, and either the matching access token hash or an unauthenticated proof without token hash. Its clock window is 300 seconds. Nonce consumption and remembering the proof use one store operation; preserve `use_dpop_nonce`, `dpop_replay`, and `clock_skew` outcomes and token/resource challenge status differences. Access is ES256 with a 15-minute lifetime. A Hub ticket is HS256, uses a key of at least 32 bytes and a maximum 60-second lifetime bounded by the access token, and verifies the MAC in constant time. Hub challenge binds `hudson-hub-auth/1`, account, ticket JTI, and the 32-byte nonce. Paired access handles authoritative removal evidence and caches daily-cap timing via its allowance port. [Compact JWS](../../../packages/protocol/src/trust/tokens-jws.ts) · [Tokens](../../../packages/protocol/src/trust/tokens.ts) · [Device access](../../../packages/protocol/src/trust/device-access.ts)
- **Encryption and custody.** HPKE uses P-256 DHKEM, HKDF-SHA256 and AES-256-GCM. Preserve domain strings and canonical additional data at each caller, the 65-byte uncompressed encapsulation in binary wraps, and dedicated key import sizes/usages. `sealObject` writes 12-byte nonce then ciphertext plus 16-byte tag. Sealed streams start with a seven-byte random prefix. Each nonce is the same prefix, four-byte big-endian chunk index and one final-bit byte. A full final chunk and an empty input both use a final tag. Changing the final flag or order fails authentication. Snapshot key wraps bind their address and random key ID. Host account key rotation wraps one fresh 32-byte key for the eligible recipient set, rejects duplicate eligible IDs, and clears raw material. Passkey directory wrapping derives a key from a 32-byte PRF output and account/epoch/recipient address. [Sealing](../../../packages/protocol/src/trust/seal.ts) · [Key domains](../../../packages/protocol/src/trust/keys.ts) · [Account keys](../../../packages/protocol/src/trust/account-keys.ts) · [Snapshot keys](../../../packages/protocol/src/trust/snapshot-key.ts) · [Passkey wrap](../../../packages/protocol/src/trust/recovery-passkey.ts)
- **Directory and relay content.** Directory shells authenticate account/thread/host/key ID/revision/placement epoch/class alongside the routed subject. They use deflate-raw and optionally padded bodies. The padding layout is byte `0x07`, four-byte big-endian compressed length, compressed bytes, then zeroes. It rounds the sealed output to a multiple of 512 bytes after accounting for AES-GCM or HPKE overhead. `decodeThreadShell` checks the decoded identity, placement, revision and class against the shell. Directory live payloads put the length-prefixed host first, followed by repeated length-prefixed thread, key ID varint, length varint and sealed line. Duplicate threads fail. A resolver without the matching key skips that line. The publisher waits for one batch acknowledgement at a time, with up to 50 rows per batch. It preserves per-row rejection and advances persisted publication only for accepted rows. It coalesces unwatched updates at 60 seconds, throttles waiting profiles at 10 seconds, and honors 2- or 5-second watcher cadence. Blob relay splits into 16 MiB plaintext chunks with 23 bytes of part overhead. Only the first part carries the actual seven-byte nonce prefix; subsequent parts use seven zero bytes. Each part authenticates the index, and readers validate manifest sizes, exact count and each ciphertext hash before decrypting. Preserve the 8 GiB single-blob and 20 GiB account budgets, 24-hour lifetime, resumable upload state, and the kept-export member manifest and final attachment integrity checks. [Directory shell](../../../packages/protocol/src/ssp/directory-shell.ts) · [Publisher](../../../packages/protocol/src/ssp/directory-publisher.ts) · [Blob relay](../../../packages/protocol/src/trust/blob-relay.ts) · [Kept bundles](../../../packages/protocol/src/trust/kept-client.ts)

### Keeper lifecycle and sandbox generation

- `sandboxState` describes requested, provisioning, bootstrapping, running, pausing, paused, resuming, turning_over, releasing, released, failed, lost, destroying, and destroyed. The active substates are busy, waiting, idle, and resume_after_pause. Provider observation is distinct and includes the last observation time, optional reason or HTTP status, resize receipt, checkpoint and restore timestamps, and next appointment where applicable. `verifiedSandboxDirectoryState` overlays `lost` only on a self-kept directory record when the loss and Keeper status agree on sandbox, host, epoch, and Keeper identity. [Keeper schemas and cross-check](../../../packages/protocol/src/keeper/index.ts)
- `keeperRoutes` binds arm/beat/checkpoint/appoint/mail/status/resume/destroy/disarm/renew/pause/capture/create to strict request and response contracts. Arm matches provider/handle and sandbox/epoch recipe labels. Create requires epoch 1 and the matching sandbox. Both exclude tool-sandbox recipes. Beat can request resize and return the last resize receipt. An appointment requires `at <= deadline`; turnover IDs require the successor start action and turnover reason. Destroy distinguishes target-only, authorization with host, and epoch/request operation. The problem union preserves `invalid`, `not_authorised`, `unknown_keeper`, `stale_epoch`, `conflict`, `provider_unavailable`, and `no_key_deposited`. These are wire contracts; handlers own progression and durable receipts. [Keeper routes](../../../packages/protocol/src/keeper/index.ts)
- The guest-signed route subset is beat/checkpoint/appoint/disarm/renew/capture/pause/destroy. Require POST and an exact account/Keeper route. The signature header is `t=<decimal>,v1=<ES256-base64url>`. Its signed record binds method, path, base64url SHA-256 of the exact body, and timestamp under `hudson/keeper-request/v1`. Verification allows at most 300 seconds absolute skew. Provider grants use canonical account/sandbox/Keeper additional data and current `hudson/provider-grant/v1`, with a legacy open fallback to `hudson/keeper-grant/v1`. Enrollment uses its own HPKE info and size limit. Provider deposit uses account/provider scope and binary encapsulation followed by ciphertext. These helpers clear opened plaintext after use. [Keeper authorization](../../../packages/protocol/src/keeper/authorization.ts) · [Enrollment](../../../packages/protocol/src/keeper/enrollment.ts) · [Deposit](../../../packages/protocol/src/keeper/deposit.ts)
- `generationQuery` binds account, host, sandbox, Keeper, positive epoch, `requestId`, and operation. The operation is claim, successorCommitted, successorGone with turnover ID, or commit with session and rotation ≥2. Boot proof uses `hudson/sandbox-generation/query/v1`, extracts the signing-key thumbprint, and binds the exact query. Answer uses `hudson/sandbox-generation/receipt/v1`, signing the same query, boot thumbprint, and outcome `active|successor|committed|confirmed|pending|fenced`. Verification resolves the signing key by `kid` and requires canonical query equality and exact boot match. [Generation protocol](../../../packages/protocol/src/keeper/generation.ts)

### Arbiter placement and fencing

`arbiterTransition` derives a canonical receipt key from actor, command, subject, migration ID or request ID, epoch, and deadline stage. Its fingerprint is canonical command JSON after excluding undefined-valued top-level fields. A matching key and fingerprint returns `replayed` with no new effects. A matching key and unequal fingerprint returns `conflict`. Applied decisions include the expected old snapshot for the caller's durable compare-and-swap. Reject codes are `invalid`, `wrong_state`, `not_authorised`, `stale_owner`, `fenced`, `conflict`, `missing_export`, `manifest_mismatch`, and `early_deadline`. [Transition and receipt](../../../packages/protocol/src/arbiter/index.ts) · [Placement and caller records](../../../packages/protocol/src/arbiter/records.ts)

| Source state and command | Transition and effects |
| --- | --- |
| Absent, `placement.register` | Require matching host/dependent identity. Start settled at dependent epoch or 1. |
| Settled, `migration.begin` | Reject an outstanding activation, same-host move, past/due deadline, wrong source, or exhausted epoch. Hold placement/epoch in migrating intent and schedule the first deadline. |
| Intent, `migration.verified` | Require target identity and a real target. Record the target manifest and switch to verified without transferring ownership. |
| Migrating, `migration.commit` | Require source identity. Direct move requires verified phase, target verifier and matching manifest. Advance epoch, retarget, activate, and notify the former placement. A move to storage requires recorded proof for source/resource/epoch, exact manifest and holder/blob match. The storage branch accepts a targetless intent. Custodian storage and self-kept relay storage use different evidence. Advance epoch into stored and clear old routing. |
| Migrating, cancel or first deadline | Source or device can explicitly cancel. A due intent deadline cancels. Cancellation fences the previous placement by incrementing the epoch, clears deadlines, and releases held work. A due verified deadline queries the source and schedules a second deadline for 24 hours later. |
| Verified, source status or second deadline | The source's `released:false` cancels. `released:true` preserves the held state. A due second deadline marks overdue and notifies once. It does not itself promote the target. `source-status.ts` signs account, source, subject, migration, expected epoch and release bit. |
| Settled activation, `migration.activated` | Only the matching host and migration can clear activation. Delete a recorded export only after this acknowledgement. |
| Stored, `thread.adopt` | Device or eligible target host can promote at the next epoch, with activation carrying storage evidence. |
| Settled, `thread.reclaim` | Device supplies nonempty confirmed loss and a different target. Advance epoch, retarget, and emit moved. This path clears the prior activation. |

Every existing resource transition checks the expected epoch before dispatch. The ordinary host and enrolled dependent identities are distinct. A dependent must match host/key/authenticated epoch and the appropriate standing or fresh certificate. For `sandbox.resume`, self-kept requires the matching standing identity at the current epoch. A fresh dependent uses the next epoch. Host-kept/container custody also permits the matching custodian. Resume advances the dependent epoch and each owned settled resource to `max(resourceEpoch, previousDependentEpoch) + 1`. For `sandbox.lost`, a self-kept sandbox requires its Keeper and already recorded relay proof. Custodian loss uses matching custodian proof, rejects duplicate or incomplete submitted proofs, and compares any matching recorded proof for conflict. All listed resources must be settled, uniquely identified, and owned by the dependent. The transition enters stored for each and removes the dependent row, then emits either Keeper attention or a dependent epoch effect. Durable callers must keep the snapshot, receipt and effects consistent. [Dependent transition](../../../packages/protocol/src/arbiter/index.ts) · [Signed source status](../../../packages/protocol/src/arbiter/source-status.ts)

## 4. Parity-critical and wire-compatibility invariants

- **Additive wire and persisted shapes.** Preserve the distinction between `stored`, which retains unknown fields, and strict `args`, which rejects unrecognized keys. Some dedicated contracts deliberately use a strict or stripping object directly. Keep their individual policies. `openEnum` exposes a fallback with the original string and encodes the original string again. `decodeHeader(...,"consume")` selects known, negotiated top-level fields. Forward mode parses the whole record. It passes the raw object to the schema and preserves unknown fields. Unknown header types return undefined, with malformed known frames and invalid response discriminators treated as protocol errors. [Schema policy](../../../packages/protocol/src/schema.ts) · [Header compatibility](../../../packages/protocol/src/header.ts)
- **Identity lives at the relevant layer.** A transport request ID, durable request ID, broker `callId`, conversation live counter, committed history head, membership head, runner instance, writer epoch, placement epoch, Keeper generation and broker epoch each have a distinct scope. Preserve the owner, caller, expected version and receipt key used at each fence. Keep the distinction between live update order and durable replay position. Test a retry that matches an existing receipt, a retry with changed bytes, and an ownership change between validation and commit. [SSP call identity](../../../packages/protocol/src/ssp/calls.ts) · [RP deliveries](../../../packages/protocol/src/rp1/deliveries.ts) · [BP call registry](../../../packages/protocol/src/bp1/method-table.ts) · [Arbiter receipts](../../../packages/protocol/src/arbiter/index.ts)
- **Authentication bytes are protocol.** Preserve canonical versus ordinary JSON, exact UTF-8, normalization, raw-vs-DER ES256 adapters, domain separators, original unknown signed fields, nonce sizes and direction, AAD, strict base64url and expiry boundaries. Preserve constant-time comparisons at the local token, configured peer key, RTC binding, pairing MAC and broker/runner admission boundaries. Keep authenticated replay claims atomic and key custody non-extractable where required. On cancellation or failed verification preserve the distinction between throwing the caller's reason, a protocol refusal, a typed error, and an undefined-result verification API. [Canonical signing](../../../packages/protocol/src/canonical.ts) · [JWS](../../../packages/protocol/src/trust/tokens-jws.ts) · [Key custody](../../../packages/protocol/src/trust/device-keys.ts) · [Pairing MAC](../../../packages/protocol/src/trust/tokens-pairing.ts)
- **Agent-visible wire semantics.** Preserve text part order, attachments, reference ranges, answer data and exact option defaults. `thread.submit` validates reference endpoints against the joined length of text parts. `DeliveryPayloads.input` carries an optional numeric conversation ID, content, references, stored secret handles, uploads, `whenBusy`, and optional `onAbort`. The inbox maps batch to wake and command exit to signal. Preserve review identifiers and `submission.settled`'s acted flag. Interrupt requires a run and queue keep/withdraw. Withdraw distinguishes withdrawn from already placed. RP configure carries instructions, tool adds/removes and options, with `now` or `next_compaction`. SSP compaction reports requested/deferred/applied plus its task and optional detail. MCP sampling keeps its exact system prompt, messages and token/temperature/stop-sequence fields, with distinct upstream context/model preference and broker wire schema. Scheduled and child prompts are carried by schema fields, and actual model-facing text generation belongs to the runner/staff/tool implementation. [SSP session calls](../../../packages/protocol/src/ssp/methods/session-calls.ts) · [RP deliver](../../../packages/protocol/src/rp1/deliveries.ts) · [Configure](../../../packages/protocol/src/rp1/configure.ts) · [Sampling](../../../packages/protocol/src/bp1/mcp-sampling.ts) · [Child memory](../../../packages/protocol/src/rp1/memory-child.ts) · [Schedules](../../../packages/protocol/src/ssp/events/schedules.ts)
- **Compatibility evidence.** Use existing byte corpora and scenarios alongside a cross-version matrix. Compare old/new encode and decode in both directions on recorded inputs for headers, bundled and fragmented records, proofs, legacy Keeper grants, unknown fields, and projected enums. Assert the order and byte contents of outbound frames, application error and close behavior, cancellation, revision monotonicity, commit-before-publication, and effect-once receipts. Keep strict replay-provider evidence for actual agent requests, since matching schema shapes alone cannot prove identical prompts, steers, tool behavior, context, compaction, or durability. [SSP fixtures](../../../packages/protocol/src/ssp/fixtures/index.ts) · [Protocol tests](../../../packages/protocol/test)

## 5. Performance, zero-copy, and Effect v4 candidates

### Architectural smells, duplication, God files, and hot-path allocations

The entries below are source observations and candidate measurements. The requested 50% memory reduction and 100% speed increase are redesign goals. No benchmark ran for this map.

| Location | Observed cost or ownership issue | Parity constraint and candidate |
| --- | --- | --- |
| `groupedTranscriptPage` and `readThreadEntriesPage` | The grouping pass stringifies and UTF-8 encodes every row for byte accounting. The page writer repeats both for accepted rows, makes another typed-array copy, allocates suffix bytes while sizing groups, flattens groups and copies encoded entries into the final page. | Carry encoded rows or byte counts across the existing ownership boundary. Preserve group indivisibility, output bytes, page limits including metadata, cutoff and cursor semantics. Measure allocations per page including tool pairs crossing batch boundaries. [Grouping](../../../packages/protocol/src/ssp/transcript-page.ts) · [Page writer](../../../packages/protocol/src/ssp/calls.ts) |
| Shared frame and header codec | The ASCII JSON path writes directly into the single envelope buffer. The non-ASCII path creates UTF-8 bytes and then copies. `decodeHeader` linearly searches heterogeneous shapes and builds a projected object even when forwarding uses the raw object. | Measure `encodeInto` into the existing output and dispatch tables keyed by `t` and `res.ok`. Keep any forward-specific fast path equivalent on known-field checks and unknown retention. [Codec](../../../packages/protocol/src/codec.ts) · [Header](../../../packages/protocol/src/header.ts) |
| Compressed publication and directory | `decodedBody` constructs a Blob stream, retains decompression chunks, and consolidates into a new output. Directory shell open parses and re-encodes derived open enums; the publisher scans and sorts pending records for each due batch. | Keep the existing per-publication compression-promise reuse and smaller-result check. Compare bounded streaming decode or exact buffers, keeping abort, malformed encoding, expansion cap, payload equality and browser support. Measure directory work independently from transcript updates. [Compression](../../../packages/protocol/src/ssp/compression.ts) · [Decode](../../../packages/protocol/src/codec.ts) · [Shell](../../../packages/protocol/src/ssp/directory-shell.ts) · [Publisher](../../../packages/protocol/src/ssp/directory-publisher.ts) |
| RP write and read | Small writes copy into a framed envelope. Large runner writes already use serialized split writes and a reused four-byte prefix. The runner read path already borrows frames and retains storage when bodies outlive the callback. | Use that lease boundary as the baseline. Benchmark a bounded buffer for fragmented reads or scatter/gather on matching runtimes. Require immutable payload lifetime until the write callback and backpressure drain, and release borrowed storage on every outcome. [Frame decoder](../../../packages/protocol/src/frame.ts) · [Runner link](../../../packages/runner/src/rp-link.ts) · [Host listener](../../../packages/host/src/runners/listener.ts) |
| Noise, Hub, and RTC | The packer copies message bytes into reusable plaintext scratch. AEAD returns new ciphertext/plaintext storage. The Hub encoder joins separate fields into an output with another copy. LAN and browser RTC slice each delivered frame to provide an exact `ArrayBuffer`. The receiver allocates one full buffer for a fragmented application message. | Retain byte views where a consumer can honor their offset and lease. Prefer one bounded record buffer and single-owner fragment assembly. Keep nonce order and authentication timing. Never recycle scratch until emit is complete. Existing subscriber credit has a fixed two-slot ring, and host replay already has an ordered ring. Measure before adding queues or rings elsewhere. [Records](../../../packages/protocol/src/noise/records.ts) · [Hub framing](../../../packages/protocol/src/hub/binary.ts) · [LAN](../../../packages/protocol/src/noise/lan.ts) · [RTC](../../../packages/protocol/src/noise/browser-rtc.ts) · [Subscriber](../../../packages/host/src/session/subscriber.ts) |
| Sealed streams and relay | `chunks` assembles a fresh block for each chunk. Relay packages a new part with a prefix, and download reassembles the ciphertext before decryption. One logical relay chunk can involve several 16 MiB allocations concurrently. | Measure by transfer size, alignment, backpressure and cancellation. Reuse scratch only for data with verified lifetime and zeroing rules. Preserve final-chunk authentication and per-part manifest verification before plaintext publication. [Sealed streams](../../../packages/protocol/src/trust/seal.ts) · [Relay](../../../packages/protocol/src/trust/blob-relay.ts) |
| Membership log and JWS | On suffix sync, `VerifiedNoiseHistory` clones the suffix, copies the entries array, then replays and re-verifies the full log. Chain replay repeatedly parses/hash-canonicalizes entries and scans principal records for signing key and duplicate host identity. Selected passkey operations clone maps for staged application. Compact tokens create decoded segments, verify a canonical encode round trip, and import verification keys. | Compare incremental verified checkpoints with full replay, including pending aging based on persistent first-seen times and fork/cutover semantics. Any key cache needs identity and revocation scope. Any canonical-byte cache must belong to immutable original bytes. [History](../../../packages/protocol/src/noise/history.ts) · [Replay](../../../packages/protocol/src/trust/chain.ts) · [Entry signing](../../../packages/protocol/src/trust/entry.ts) · [JWS](../../../packages/protocol/src/trust/tokens-jws.ts) |
| Large catalogue and coordinator files | `bp1/methods.ts` groups 1,116 lines of tool schemas and the registry table. SSP's host settings, capabilities, and thread-management modules combine many families. `ssp/names.ts`, shape registries, caller sets and the `hostEvidence` switch repeat method identity in several places. `keeper/index.ts` combines routes, provider schemas, directory observations and enrollment. `arbiter/index.ts` combines resource and dependent transitions. | Retain an authoritative descriptor for each wire method and preserve explicit policy differences. Catalogues already express parameter schema, result, mutation carrier, feature and topology. A facade can keep exports stable while implementation families move. Measure load/parse memory separately from runtime dispatch. Keep Arbiter transition pure and preserve effect order and compare-and-swap evidence. [BP methods](../../../packages/protocol/src/bp1/methods.ts) · [SSP names](../../../packages/protocol/src/ssp/names.ts) · [SSP dispatch](../../../packages/protocol/src/ssp/dispatch.ts) · [Keeper](../../../packages/protocol/src/keeper/index.ts) · [Arbiter](../../../packages/protocol/src/arbiter/index.ts) |

### Effect boundaries worth testing

- Use `Effect.Schema` candidates at JSON interpretation boundaries after ordinary wire/header parsing. Compare each stored/strict/stripping object, defaults and discriminants, transform round trip, validation issue paths, and forward-mode extra fields against the current codecs. Keep signed material and the handwritten binary envelope, record, and signature codecs byte-compatible. The current dependency rules prohibit Effect in production packages. A redesign needs an explicit architecture decision before integration.
- Evaluate `Stream`/scoped resource adapters around sockets, record send/receive, compression, and sealed relay transfer. Keep body publication single-owner through write completion, shared compression asynchronous reuse, bounded availability, cancel/disconnect behavior and exactly the current ack release points. Existing async iterators and byte leases form the comparison baseline. Keep cryptographic key handling and WebCrypto cancellation checks inside those lifetimes.
- Measure live text updates, pages with large tool pairs, many concurrent subscriber resumes, fragmented frames, relay upload/download, and deep membership catch-up separately. Capture allocation volume, peak heap and external byte memory, retained memory after drain, throughput and delivery latency. Compare equivalent wire payloads, observed agent behavior and failure ordering before accepting a speed claim.
