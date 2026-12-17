# Hudson protocol domain schemas

This atlas describes the checked-out Hudson source at `ee847b2dd`. The assigned slice has 99 files: 44 TypeScript files directly in `packages/protocol/src`, 30 in `project`, 24 in `hub`, and `package.json`. The TypeScript index includes every direct export and every re-export declaration. File and symbol locations in this document refer to that checkout. The reader should resolve runtime ownership in the source linked below.

Preserve the accepted input, decoded output, re-encoded bytes, field omission, model-facing text, defaults, and failure path for each contract. A schema replacement can change behavior by stripping an unknown field, consuming a future discriminator, rewording a tool description, changing a refinement's execution order, or decoding an open enum into just its fallback. The schemas and their owning runtime code together define parity.

- [Domain overview](#1-domain-protocol-overview)
- [File and symbol index](#2-complete-file-by-file-index)
- [Canonical entity and event taxonomy](#3-canonical-entity-and-event-taxonomy)
- [Parity-critical inventory](#4-parity-critical-inventory)
- [Architecture and performance findings](#5-architectural-smells-schema-duplication-and-optimization-findings)

Related atlas sections cover [wire protocols and crypto](02-protocol-wire-and-crypto.md), [agent prompts, context and compaction](06-agent-prompts-context-compaction.md), [runner and Pi](08-runner-core-and-pi.md), [external harnesses](09-runner-mounts-and-external-harnesses.md), [project memory, staff and Chief](14-project-memory-staff-chief.md), and [project events, storage and lifecycle](15-project-events-storage-and-lifecycle.md).

## 1. Domain protocol overview

| Domain | Start here | Follow the behavior |
| --- | --- | --- |
| Thread directory and runner lifecycle | [Thread exports](../../../packages/protocol/src/thread.ts), [thread summary](../../../packages/protocol/src/ssp/thread-summary.ts), [host channel](../../../packages/protocol/src/ssp/channels/host.ts), [runner creation](../../../packages/protocol/src/runner-spawn.ts) | A directory summary tracks lifecycle, residency, placement, activity, attention, usage, and ownership independently. Host patches and per-thread streams carry different views. Runner creation binds the thread identity, workspace, affiliation, role and inference to the appropriate creation path. |
| Conversation, turns, items and steers | [Conversation exports](../../../packages/protocol/src/conversation.ts), [runner channel](../../../packages/protocol/src/ssp/channels/runner.ts), [SSP session calls](../../../packages/protocol/src/ssp/methods/session-calls.ts), [RP deliveries](../../../packages/protocol/src/rp1/deliveries.ts), [runner entries](../../../packages/runner/src/entry-registry.ts) | A conversation projects durable Pi entries and documents. A request travels as an inbox delivery, then becomes a placed submission, a signal or another typed action. A turn, a run, a task, a submission and an entry have distinct identities. A steer or follow-up choice travels with the input until placement and is reflected in the input entry. |
| Tools, approval and answers | [Interaction schemas](../../../packages/protocol/src/ssp/methods/thread-management.ts), [form validation](../../../packages/protocol/src/form-answer.ts), [MCP elicitation](../../../packages/protocol/src/mcp-elicitation.ts), [MCP prompts](../../../packages/protocol/src/mcp-prompts.ts), [tool routes](../../../packages/protocol/src/forwarding.ts), [runner interactions](../../../packages/runner/src/interactions.ts) | An interaction can block a run and has a revision. An answer can be applied, duplicate, stale, already resolved, invalid, forbidden or absent. MCP secrets travel through a separate handle path. Project questions share the interaction envelope and add authority, provenance, default and form constraints. |
| Checkpoints, compaction, diffs, export and move | [Compaction schemas](../../../packages/protocol/src/compaction.ts), [workspace routes](../../../packages/protocol/src/forwarding.ts), [workspace diff](../../../packages/protocol/src/workspace-diff.ts), [archive manifest](../../../packages/protocol/src/thread-export.ts), [SSP move](../../../packages/protocol/src/ssp/methods/move.ts), [arbiter](../../../packages/protocol/src/arbiter/index.ts), [runner prompt pin](../../../packages/runner/src/prompt-pin.ts) | Context compaction, Git workspace checkpoints, audit checkpoints, keeper checkpoints and exported SQLite heads have separate formats. A migration carries identity, epochs, compatibility, integrity, run state and pending work. A placement summary, a hub placement frame and an arbiter row represent different stages of that contract. |
| Account, projects, PM, Chief, staff and work | [Operations and views](../../../packages/protocol/src/project/operations.ts), [records](../../../packages/protocol/src/project/records.ts), [Chief and manager](../../../packages/protocol/src/project/chief.ts), [role definition](../../../packages/protocol/src/project/roles.ts), [work](../../../packages/protocol/src/project/work.ts), [SSP project methods](../../../packages/protocol/src/ssp/methods/project.ts) | The account supplies inherited settings. A project home applies guarded operations to versioned rows and emits a sequenced event feed, materialized views, registry updates and durable effects. The manager sets direction and makes or routes decisions. Staff have authority, area claims, pinned role and generation, duties, work, evidence and review. |
| Project bus, memory and outbox | [Bus](../../../packages/protocol/src/project/bus.ts), [memory](../../../packages/protocol/src/project/memory.ts), [preference transfer](../../../packages/protocol/src/project/preferences.ts), [consolidation](../../../packages/protocol/src/project/consolidation.ts), [memory transfer](../../../packages/protocol/src/project/memory-transfer.ts), [outbox store](../../../packages/project/src/outbox/store.ts), [bus target](../../../packages/project/src/outbox/bus-target.ts) | A bus envelope carries seat authority, causality, depth, and coordinates, with separately observed routing and terminal receipts. Shared memory schemas cover standing entries, wiki pages, audit evidence, transfer, consolidation and erasure. Project outbox kinds and dispatch state live in the project package. Project protocol schemas represent many of their effect payloads. |
| Hub enrollment, directory and retirement | [Binary frame catalogue](../../../packages/protocol/src/hub/binary.ts), [hub controls](../../../packages/protocol/src/hub/controls.ts), [locator](../../../packages/protocol/src/hub/documents.ts), [host join](../../../packages/protocol/src/trust/host-join.ts), [first attach](../../../packages/protocol/src/trust/first-attach.ts), [Hub request routing](../../../packages/hub/src/hub.ts), [Noise enrollment](../../../packages/hub/src/noise-enrollment.ts) | HELLO, AUTH and READY bootstrap the binary link. Pairing, signed membership and placement transfer authorize identity. Dependent Noise enrollment has separate proofs. Account archive and erase, host departure and individual thread retirement have distinct receipts and matching rules. |
| Hub push, mailbox, connectors and ingress | [Push and mail documents](../../../packages/protocol/src/hub/documents.ts), [thread push](../../../packages/protocol/src/hub/notification-seal.ts), [account push](../../../packages/protocol/src/hub/account-notification.ts), [mailbox](../../../packages/protocol/src/hub/mailbox-envelope.ts), [connector callback](../../../packages/protocol/src/hub/connector-callback.ts), [channel mirror](../../../packages/protocol/src/hub/channel-output.ts), [hook ingress](../../../packages/hub/src/ingress/hook.ts), [channel ingress](../../../packages/hub/src/ingress/channel-webhook.ts), [event drafts](../../../packages/protocol/src/ssp/events/index.ts) | Push has a clear routing header and sealed plaintext. Mailbox delivery verifies an address-bound signed request before dispatch. Hub-owned controls are interpreted at the hub. Forwarded controls preserve raw JSON text for their consumer. Event offers carry bounded opaque drafts. Channel output has independent stream coordinates and acknowledgements. |
| Local and host capabilities | [Capabilities](../../../packages/protocol/src/capabilities.ts), [speech](../../../packages/protocol/src/speech.ts), [Apple personal](../../../packages/protocol/src/apple-personal.ts), [personal mail](../../../packages/protocol/src/personal-mail.ts), [Spaces](../../../packages/protocol/src/spaces.ts), [website](../../../packages/protocol/src/website.ts), [commerce](../../../packages/protocol/src/commerce.ts) | Preserve each method's mutation flag, routing envelope, parameter shape, result shape and model-facing descriptions. Spaces separates read SQL from mutations. Website execution distinguishes recorded steps, published programs, held release, submit, confirmation and reconciliation. Commerce uses separate handoff and undo coordinates. |
| Inference, discovery, release, errors and transport | [Inference records](../../../packages/protocol/src/inference-records.ts), [harnesses](../../../packages/protocol/src/harness.ts), [model resolution](../../../packages/protocol/src/harness-models.ts), [discovery](../../../packages/protocol/src/discovery.ts), [release](../../../packages/protocol/src/release.ts), [errors](../../../packages/protocol/src/errors.ts), [schema semantics](../../../packages/protocol/src/schema.ts), [protocol versions](../../../packages/protocol/src/version.ts) | The package distinguishes local secret-bearing state from publishable views, model shorthand from a pinned selection, and release precedence from wire negotiation. Binary and JSON boundaries distinguish framing errors, unknown extensions, feature-gated fields, declared response errors, and domain refusals. |

## 2. Complete file-by-file index

Each file heading links to source. `T` marks a TypeScript-only declaration or re-export. `L` points to a declaration line. Star re-exports name their origin, and the index lists the origin's declarations separately when it is within the slice. Local declarations locate hidden schemas, JSON conversion, validation, and other implementation details needed for parity.

### Top level

#### [`apple-personal.ts`](../../../packages/protocol/src/apple-personal.ts)

Apple Calendar, Reminders, Contacts, and Notes. The agent wrapper carries request, thread, task and tool call coordinates. The method table is authoritative for each input, output and mutation flag.

- Direct exports. `appleStatusParams` L7, `appleStatusResult` L9, `appleCalendarListParams` L16, `appleCalendarEvent` L38, `appleCalendarListResult` L49, `appleCalendarCreateParams` L56, `appleCalendarCreatedEvent` L82, `appleCalendarCreateResult` L90, `appleRemindersListParams` L98, `appleReminderItem` L113, `appleRemindersListResult` L123, `appleRemindersWriteParams` L130, `appleReminderWritten` L176, `appleRemindersWriteResult` L184, `appleContactsSearchParams` L192, `appleContactItem` L209, `appleContactsSearchResult` L217, `appleNotesSearchParams` L224, `appleNoteItem` L241, `appleNotesSearchResult` L249, `applePersonalMethodShapes` L256, T `ApplePersonalMethod` L294, T `ApplePersonalInput` L295, T `ApplePersonalResult` L298, `applePersonalAgentParams` L312, `applePersonalAgentResult` L321.
- Local and member symbols. `isoDateTime` L5, `applePersonalMethodLiteral` L302.

#### [`canonical.ts`](../../../packages/protocol/src/canonical.ts)

Canonical JSON, equality, signature domains and raw ES256 versus DER conversion. Private validation rejects non-JSON values before canonical serialization.

- Direct exports. `canonicalJson` L43, `equalCanonicalJson` L50, `canonicalBytes` L57, `signedBytes` L61, `signatureToDer` L78, `signatureFromDer` L89, `signES256Bytes` L121, `verifyES256Bytes` L133, `signES256` L153, `verifyES256` L161.
- Local and member symbols. `encoder` L3, `requireJson` L5, `integer` L67, `p256` L111.

#### [`capabilities.ts`](../../../packages/protocol/src/capabilities.ts)

Aliases the real SSP capability list result and its item schema. The SSP capability table owns the operations.

- Direct exports. `capabilityList` L5, `capabilityItem` L6, T `CapabilityItem` L7, T `CapabilityList` L8.
- Re-exports from [`./ssp/methods/capabilities.ts`](../../../packages/protocol/src/./ssp/methods/capabilities.ts). `capabilityMethodShapes` L4.

#### [`channel-file.ts`](../../../packages/protocol/src/channel-file.ts)

Outbound file staging with an exact 25 MiB limit and SHA-256 check. The staged record adds an R2 key and the call adds the request ID.

- Direct exports. `channelOutboundFileLimit` L5, `channelFileStage` L14, `channelFileStageCall` L15, `channelFileStaged` L16, `channelMirrorOrigin` L17.
- Local and member symbols. `attachment` L6.

#### [`channel-name.ts`](../../../packages/protocol/src/channel-name.ts)

Manual allowlist for host, project/account, credential, inference relay, terminal/browser, and thread/task/trace/conversation channel addresses.

- Direct exports. `validChannel` L7.
- Local and member symbols. `validChannelSegment` L3.

#### [`classifier.ts`](../../../packages/protocol/src/classifier.ts)

Schema change classification. Recursive property, required-key, open-enum and union comparison separates compatible additions from breaking changes.

- Direct exports. T `SchemaChange` L3, `classifySchemas` L35.
- Local and member symbols. `object` L9, `annotations` L13, `unionDiscriminator` L22.

#### [`codec.ts`](../../../packages/protocol/src/codec.ts)

Compression flag, canonical varint header length, JSON header and byte body. Also owns bounded decompression and envelope-level `ProtocolError`.

- Direct exports. `defaultLimits` L3, T `WireLimits` L4, T `BodyEncoding` L5, T `WireHeader` L6, T `Envelope` L8, `ProtocolError` L14, `encodeEnvelopeWithPrefix` L54, `readJson` L87, `encodeEnvelope` L103, `decodeEnvelope` L112, `decodedBody` L144.
- Local and member symbols. `decoder` L18, `encoder` L19, `emptyBody` L20, `utf8ByteLength` L22, `varintSize` L46, `readHeader` L95.

#### [`commerce.ts`](../../../packages/protocol/src/commerce.ts)

Commerce signing key, publisher message, origin tags, profile, continuation handoff, and cart undo coordinates.

- Direct exports. `commercePublicKey` L6, T `CommercePublicKey` L15, `publishCommerceKey` L16, `RpCommerceEmpty` L21, `commerceSigningTags` L22, `RpCommerceProfile` L26, `RpCommerceSignature` L32, `commerceContinuationUrl` L35, `RpCommerceHandoffParams` L42, `RpCommerceHandoffResult` L43, `commerceHandoffGet` L44, `commerceHandoffOwnerResult` L45, `RpCartUndoTarget` L52, `RpCartUndoAvailability` L53, `RpCartUndoApply` L54, `RpCartUndoReceipt` L55.
- Local and member symbols. `coordinate` L5, `handoffId` L34, `cartUndoCoordinates` L47.

#### [`compaction.ts`](../../../packages/protocol/src/compaction.ts)

Compaction display details and backward-compatible persisted entry data. The entry keeps arbitrary JSON extension fields.

- Direct exports. `compactionDetails` L6, T `CompactionDetails` L14, `compactionEntryData` L16.
- Local and member symbols. `reason` L3, `count` L4.

#### [`computer-setup.ts`](../../../packages/protocol/src/computer-setup.ts)

Computer Use setup guide, shell command string, and persisted link shape.

- Direct exports. `computerSetupGuide` L4, `computerSetupCommand` L9, `ComputerSetupLink` L10.

#### [`conversation.ts`](../../../packages/protocol/src/conversation.ts)

Convenience exports for runner Chord deltas, conversation snapshots, cursor and delivery timing.

- Re-exports from [`./header.ts`](../../../packages/protocol/src/./header.ts). T `Cursor` L1.
- Re-exports from [`./ssp/channels/runner.ts`](../../../packages/protocol/src/./ssp/channels/runner.ts). `chordUpdate` L2, `conversationSnapshot` L2.
- Re-exports from [`./ssp/session.ts`](../../../packages/protocol/src/./ssp/session.ts). `conversationCursorSchema` L3, T `DeliveryClass` L3, `deliveryIntervalMs` L3, `deliveryIntervalsMs` L3.

#### [`crypto.ts`](../../../packages/protocol/src/crypto.ts)

Incremental SHA-256 adapter and hash re-export.

- Direct exports. `createSha256` L5.
- Re-exports from [`./web-crypto.ts`](../../../packages/protocol/src/./web-crypto.ts). `*` L3.

#### [`discovery.ts`](../../../packages/protocol/src/discovery.ts)

Version descriptor, immutable keeper image references, physical host record, local daemon process coordinates and service-manager update journal.

- Direct exports. `keeperRelease` L10, `versionDescriptor` L31, `hostRecord` L45, `daemonRecord` L53, `serviceState` L64.
- Local and member symbols. `text` L5, `at` L6, `version` L7.

#### [`errors.ts`](../../../packages/protocol/src/errors.ts)

Wire error code catalogue and exact client behavior labels. Process and installer exit names are re-exported.

- Direct exports. `errorCode` L5, T `ErrorCode` L22, T `UserVisibleCode` L24, `clientBehaviour` L30, `protocolCodes` L48.
- Re-exports from [`./process-exits.ts`](../../../packages/protocol/src/./process-exits.ts). `installerExitCodes` L3, `installerExitMessages` L3, `processExitCodes` L3.

#### [`export.ts`](../../../packages/protocol/src/export.ts)

Zod schema registry traversal and JSON Schema draft 2020-12 export in input mode.

- Direct exports. `exportSchemas` L3.

#### [`form-answer.ts`](../../../packages/protocol/src/form-answer.ts)

Cross-checks submitted answers against the question form after wire decoding. The returned field errors are user-visible.

- Direct exports. `validateInteractionFormAnswer` L7.
- Local and member symbols. T `Form` L4, T `Resolution` L5.

#### [`forwarding.ts`](../../../packages/protocol/src/forwarding.ts)

Transport routes shared among SSP, RP and BP, with feature flags and method-specific schemas for forwarding or daemon handling.

- Direct exports. `rpForwardingFeature` L30, `rpThreadContinueFeature` L31, `routesToRunner` L33, `forwardingTransports` L50, T `ForwardedMethod` L57, `sharedMethodRoutes` L66.
- Local and member symbols. `runner` L26, `chiefHost` L27, `broker` L28, `mcpPromptRoute` L59.

#### [`frame.ts`](../../../packages/protocol/src/frame.ts)

Length framing, borrowed buffers, retained lifetime, and JSON lines. Frame bytes and decoder close behavior matter to stream recovery.

- Direct exports. `encodeFramePrefix` L29, `encodeFrame` L36, `encodeFramedEnvelope` L44, T `RetainedFrame` L59, T `BorrowedFrame` L63, `FrameDecoder` L68, `JsonLineDecoder` L226.
- Local and member symbols. `checkLimit` L11, `checkFrameLength` L16, `writeUint32BE` L22, `FrameDecoder.push` L83, `FrameDecoder.pushFirst` L87, `FrameDecoder.pushBorrowed` L94, `FrameDecoder.finish` L218, `JsonLineDecoder.push` L236, `JsonLineDecoder.finish` L263.

#### [`harness-models.ts`](../../../packages/protocol/src/harness-models.ts)

Built-in catalogues and the model shorthand resolver. The resolver and prompt summary feed multiple harness entry points and preserve model, effort and availability choices.

- Direct exports. T `HarnessAvailabilityModelInput` L3, T `HostHarnessAvailabilityLike` L13, T `HarnessModelResolutionInput` L47, T `ResolvedHarnessModelSelection` L54, `defaultModelsForHarness` L511, `defaultModelSlugForHarness` L518, `normalizeHarnessAlias` L522, `parseModelVersionTuple` L531, `compareModelVersionsDesc` L560, `resolveHarnessModelSelection` L860, `latestFamilyModelsForHarness` L1067, `summarizeHostHarnessesForPrompt` L1088.
- Local and member symbols. `EFFORT_LEVELS` L71, `OPENAI_DEFAULT_MODELS` L73, `CLAUDE_DEFAULT_MODELS` L212, `ANTIGRAVITY_DEFAULT_MODELS` L327, `DEFAULT_MODELS_BY_HARNESS` L418, `FAMILY_TO_HARNESS` L425, `HARNESS_FAMILY_HIGHLIGHTS` L445, `EFFORT_RANK` L452, `KNOWN_FAMILIES` L460, `HARNESS_ALIASES` L462, `FILLER_PREFIX_TOKENS` L482, `unwrapEnum` L500, `slugEffortRank` L554, `canonicalSlugKey` L574, `modelFamilyOfSlug` L583, `versionTupleMatches` L593, `versionTupleExact` L602, `pickVersionMatch` L610, `parseVersionToken` L631, T `ParsedShorthand` L638, `parseShorthand` L647, `harnessEntryFor` L749, `isHarnessUsable` L756, `unavailableMessageFor` L764, `mergedModelsForHarness` L824, `synthesizeExplicitVersionSlug` L840.

#### [`harness.ts`](../../../packages/protocol/src/harness.ts)

Harness and Codex auth selectors, probe/auth states, host availability, user profiles, and per-thread harness summaries.

- Direct exports. `harnessKinds` L4, T `HarnessKind` L5, `externalHarnessKinds` L7, T `ExternalHarnessKind` L8, `codexAuthModes` L10, T `CodexAuthMode` L11, `harnessKindInput` L13, `externalHarnessKindInput` L14, `codexAuthModeInput` L15, `harnessKindStored` L17, `codexAuthModeStored` L18, `harnessAutonomyClass` L19, `harnessAuthStatus` L24, `harnessProbeStatus` L29, `harnessModelDescriptor` L45, `harnessModeDescriptor` L55, `harnessProfileDescriptor` L61, `harnessProfileIdSchema` L72, `harnessProfileSetting` L74, `harnessProfileSettingStored` L79, `harnessErrorSummary` L84, `hostHarnessAvailability` L106, `threadHarnessSummary` L145, T `HostHarnessAvailability` L157, T `DecodedHostHarnessAvailability` L158, T `ThreadHarnessSummary` L159, T `DecodedThreadHarnessSummary` L160, T `HarnessErrorSummary` L161, T `HarnessModelDescriptor` L162, T `HarnessModeDescriptor` L163.
- Re-exports from [`./harness-models.ts`](../../../packages/protocol/src/./harness-models.ts). `compareModelVersionsDesc` L165, `defaultModelSlugForHarness` L165, `defaultModelsForHarness` L165, `latestFamilyModelsForHarness` L165, `normalizeHarnessAlias` L165, `parseModelVersionTuple` L165, `resolveHarnessModelSelection` L165, `summarizeHostHarnessesForPrompt` L165, T `HarnessAvailabilityModelInput` L165, T `HarnessModelResolutionInput` L165, T `HostHarnessAvailabilityLike` L165, T `ResolvedHarnessModelSelection` L165.

#### [`header.ts`](../../../packages/protocol/src/header.ts)

Input versus forwarded SSP header parsing, tagged results, feature negotiation, and trace fields.

- Direct exports. T `Cursor` L19, `knownFeatures` L21, `delegationTraceParent` L31, `traceCarrier` L35, `headerSchema` L103, T `Header` L104, `decodeHeader` L106, `negotiateHeaderDecoder` L131.
- Re-exports from [`./channel-name.ts`](../../../packages/protocol/src/./channel-name.ts). `validChannel` L17.
- Local and member symbols. `fieldFeatures` L37, `count` L42, `retry` L43, `trace` L44, `hello` L45, `headers` L53.

#### [`host.ts`](../../../packages/protocol/src/host.ts)

Host discovery and directory exports, setup guide and host operation aliases.

- Re-exports from [`./computer-setup.ts`](../../../packages/protocol/src/./computer-setup.ts). `computerSetupGuide` L1, `computerSetupCommand` L1.
- Re-exports from [`./discovery.ts`](../../../packages/protocol/src/./discovery.ts). `daemonRecord` L2, `hostRecord` L2, `serviceState` L2.
- Re-exports from [`./ids.ts`](../../../packages/protocol/src/./ids.ts). T `HostId` L3, T `WorkspaceId` L3.
- Re-exports from [`./ssp/channels/host.ts`](../../../packages/protocol/src/./ssp/channels/host.ts). T `HostCursor` L4, T `HostDelta` L4, T `HostSnapshot` L4, T `HostUpdate` L4, `hostCursor` L4, `hostDelta` L4, `hostSnapshot` L4, `hostUpdate` L4, `hostWorkspace` L4, `notifyRecord` L4.
- Re-exports from [`./ssp/methods/host-operations.ts`](../../../packages/protocol/src/./ssp/methods/host-operations.ts). `hostFacts` L16, `hostOperationShapes` L16, `sharedBrowserSites` L16.

#### [`ids.ts`](../../../packages/protocol/src/ids.ts)

Branded identifiers and exact format families for UUIDv7, ULID and digest IDs.

- Direct exports. `requestId` L15, T `RequestId` L16, `idSchemas` L17, T `IdPrefix` L67, T `Id` L68, T `AccountId` L69, T `PrincipalId` L70, T `HostId` L71, T `ThreadId` L72, T `InteractionId` L73, T `ProjectId` L74, T `StaffId` L75, T `RoleInstanceId` L76, T `WorkItemId` L77, T `DecisionId` L78, T `EventId` L79, T `EventGroupId` L80, T `BatchId` L81, T `MigrationId` L82, T `RunnerInstanceId` L83, T `DaemonInstanceId` L84, T `CommandId` L85, T `WorkspaceId` L86, T `SandboxId` L87, T `UpdateId` L88, T `KeeperId` L89, T `InferenceProfileId` L90, T `SessionId` L91, T `SignInAttemptId` L92, T `CredentialLeaseId` L93, T `PlanLeaseId` L94, T `NotificationId` L95, T `MessageId` L96, T `HookId` L97, T `EventSourceId` L98, T `RuleId` L99, T `ScheduleId` L100, T `ChannelBindingId` L101, T `InboxRowId` L102, T `OutboundMessageId` L103, T `ChannelAttachmentId` L104, T `CapabilityConfigurationId` L105, T `ErrandId` L106, T `OpenLoopId` L107, T `ActionRecordId` L108, T `PurchaseEnvelopeId` L109, T `OwnerRuleId` L110, T `PreauthorisationId` L111, T `StopBudgetId` L112, T `SecretHandleId` L113, T `AppInstanceId` L114, T `ReviewId` L115.
- Local and member symbols. `ulid` L3, `digest` L4, `uuid7` L5, `prefixed` L8.

#### [`index.ts`](../../../packages/protocol/src/index.ts)

Package-root exports. Most contracts are accessed through package subpaths.

- Re-exports from [`./version.ts`](../../../packages/protocol/src/./version.ts). `sspMajor` L1.
- Re-exports from [`./ssp/methods/quality.ts`](../../../packages/protocol/src/./ssp/methods/quality.ts). T `PreauthorisationUsage` L2.

#### [`inference-records.ts`](../../../packages/protocol/src/inference-records.ts)

SIWC/replay profile, public projections, inference pins, internal session state, registration and transfer, and signed profile tombstone.

- Direct exports. `time` L9, `count` L10, `text` L11, `profileId` L12, `hostId` L13, `sha` L15, `siwcIssuer` L23, `firstRegistrationClient` L24, `suspensionDetail` L26, `inferencePlanTiers` L47, `planTier` L56, `revocation` L57, `inferenceLimitSnapshot` L63, `publicRecord` L129, `profilePublic` L136, `profileEntry` L137, `profileRegistration` L152, `profileTombstone` L160, `signedProfileTombstone` L161, `profileTombstoneSigningDomain` L166, `verifyProfileTombstoneSignature` L167, `inferencePin` L188, `sessionRecord` L210, `signInAttempt` L243, `sessionTransfer` L261, T `ProfilePublic` L272, T `SuspensionDetail` L273, T `ProfileEntry` L274, T `ProfileRegistration` L275, T `ProfileTombstone` L276, T `InferencePin` L277, T `SessionRecord` L278, T `SessionTransfer` L279, T `Attempt` L280, `inferenceProfileUpdated` L282, `inferenceChanged` L286.
- Re-exports from [`./public-inference-fields.ts`](../../../packages/protocol/src/./public-inference-fields.ts). `publicInferenceFieldsOnly` L2.
- Local and member symbols. `scope` L14, `clientId` L16, `hostThumbprint` L20, `issuer` L25, `limitWindow` L58, `profileFields` L73, `pinOptions` L180, `secretNonce` L242.

#### [`jsonrpc.ts`](../../../packages/protocol/src/jsonrpc.ts)

Method and notification declarations, request identity extraction, and validation of registry entries.

- Direct exports. T `Method` L21, `method` L50, `headerMutation` L58, `callRefMutation` L89, `notification` L121, `registry` L136.
- Re-exports from [`./forwarding.ts`](../../../packages/protocol/src/./forwarding.ts). T `ForwardedMethod` L5, `forwardingTransports` L5, `rpForwardingFeature` L5, `sharedMethodRoutes` L5.
- Local and member symbols. `declarationKind` L12, T `Declaration` L14, `checkSchema` L28, `validate` L39, T `BrokerCallRef` L76, T `AppRead` L77, T `CatalogueEntry` L126.

#### [`mcp-elicitation.ts`](../../../packages/protocol/src/mcp-elicitation.ts)

Tool-call and round binding for MCP forms. Owner-mediated secrets return vault handles. Private field recognition depends on flags, format, and exact key/title matching.

- Direct exports. `McpFormBinding` L6, `McpFormDetails` L7, `OwnerMcpSecrets` L14, `OwnerMcpSecretHandles` L19, `RpMcpSecretsParams` L20, `BpMcpSecrets` L21, `mcpPrivateField` L29.
- Local and member symbols. `text` L5.

#### [`mcp-prompts.ts`](../../../packages/protocol/src/mcp-prompts.ts)

Read-only MCP prompt list, get and completion contracts shared across transports.

- Direct exports. `mcpPromptMethods` L12, `RpMcpPromptParams` L30, `RpMcpPromptResult` L45.

#### [`personal-mail.ts`](../../../packages/protocol/src/personal-mail.ts)

Provider connections and reads, sync and send actions, command envelope, cancel/result wire shapes, and agent call routing.

- Direct exports. `microsoftCollection` L13, `personalMailConnect` L30, `mailServerEndpoint` L40, `googleMailConnect` L47, `googlePersonalRead` L63, `personalImapRegister` L72, `personalImapRead` L81, `personalSmtpSend` L96, `personalGoogleSend` L104, `personalMicrosoftSend` L112, `personalMailMethodShapes` L126, `personalMailCommand` L201, `personalMailCall` L249, T `PersonalMailCall` L254, `personalMailRequest` L257, `personalMailReply` L261, `personalMailAgentCall` L270, `personalMailAgentResult` L276.
- Local and member symbols. `name` L5, `folder` L11, `period` L12, `connection` L120, `frameId` L256.

#### [`process-exits.ts`](../../../packages/protocol/src/process-exits.ts)

POSIX exit numbers, installer code mapping and visible installer messages.

- Direct exports. `processExitCodes` L1, `installerExitCodes` L21, `installerExitMessages` L29.

#### [`public-inference-fields.ts`](../../../packages/protocol/src/public-inference-fields.ts)

Manual recursive public-control inspection for JWT-shaped string values and field names.

- Direct exports. `containsJwt` L1, `publicInferenceFieldsOnly` L17.

#### [`release-symbols.ts`](../../../packages/protocol/src/release-symbols.ts)

Build and executable identity, source map index, v3 map payload, and crash input.

- Direct exports. `releaseSymbolIndex` L5, `symbolicationCrash` L14, `releaseSourceMap` L15.
- Local and member symbols. `digest` L4.

#### [`release.ts`](../../../packages/protocol/src/release.ts)

Signed update manifest/feed, evidence gates, capability advisories and deterministic rollout selection.

- Direct exports. `auditUpdateAttempt` L27, T `AuditUpdateAttempt` L33, `releaseManifest` L34, `releaseFeed` L49, `gateRecord` L55, `releaseLedger` L68, `advisoryCapability` L78, `releaseAdvisory` L83, `releaseAdvisoryFeed` L86, T `ReleaseAdvisory` L87, T `AdvisoryCapability` L88, `releaseDomain` L90, `feedDomain` L91, `importUpdatePublicKeys` L93, `verifyUpdateSignature` L117, `verifyRelease` L144, `selectReleaseManifest` L155.
- Re-exports from [`./release-symbols.ts`](../../../packages/protocol/src/./release-symbols.ts). `releaseSourceMap` L178, `releaseSymbolIndex` L178, `symbolicationCrash` L178.
- Local and member symbols. `semver` L8, `sha256` L11, `instant` L12, `evidenceKinds` L13, `updateOutcome` L23, `advisoryName` L75, `advisoryVersion` L76, `advisoryKinds` L77, `verifySignedRecord` L133.

#### [`runner-spawn.ts`](../../../packages/protocol/src/runner-spawn.ts)

Runner create contract for ordinary, manager, staff, Chief and errand threads, including scheduled role pin and a verified owner project affiliation.

- Direct exports. `scheduledThreadRecord` L16, T `RunnerProjectAffiliation` L41, `RunnerCreatePayload` L43.
- Re-exports from [`./project/roles.ts`](../../../packages/protocol/src/./project/roles.ts). `roleDefinitionV1` L11.
- Re-exports from [`./rp1/project.ts`](../../../packages/protocol/src/./rp1/project.ts). `RpManagerCreation` L12, `RpStaffCreation` L12.
- Re-exports from [`./rp1/reads.ts`](../../../packages/protocol/src/./rp1/reads.ts). `RpAccessSetting` L13.
- Re-exports from [`./ssp/methods/thread-management.ts`](../../../packages/protocol/src/./ssp/methods/thread-management.ts). `threadCreateParams` L14.
- Local and member symbols. `recordCreation` L29, `verifiedAffiliation` L37.

#### [`schema.ts`](../../../packages/protocol/src/schema.ts)

Constructors for loose records, strict args and forward-compatible enum codecs, plus catalogue validation.

- Direct exports. `stored` L8, `args` L14, `openEnum` L20, `isOpenEnum` L44, `checkCatalogueSchema` L48.
- Local and member symbols. `objectSchemas` L5, `openEnumDefinitions` L6.

#### [`spaces.ts`](../../../packages/protocol/src/spaces.ts)

Spaces records and SQL and rendering parameters, with separate agent envelope.

- Direct exports. `spaceSlug` L5, T `SpaceSlug` L9, `spaceKind` L11, T `SpaceKind` L14, `spaceTemplate` L16, T `SpaceTemplate` L19, `spaceSqlParam` L21, T `SpaceSqlParam` L24, `spaceColumnSchema` L26, T `SpaceColumnSchema` L32, `spaceTableSchema` L34, T `SpaceTableSchema` L39, `spaceSummarySchema` L41, T `SpaceSummary` L54, `spaceRecordSchema` L56, T `SpaceRecord` L62, `spacesMethodShapes` L64, `spaceMethodName` L251, T `SpaceMethodName` L260, `spacesAgentParams` L262, T `SpacesAgentParams` L269, `spacesAgentResult` L271.

#### [`speech.ts`](../../../packages/protocol/src/speech.ts)

Transcription contract and classifier for permanent capability absence versus transient failure.

- Direct exports. `SPEECH_MAX_AUDIO_BYTES` L4, `SPEECH_CAPABILITY_UNAVAILABLE_REASONS` L6, `SPEECH_TRANSIENT_FAILURE_REASONS` L13, `SPEECH_UNAVAILABLE_REASONS` L23, T `SpeechCapabilityUnavailableReason` L28, T `SpeechTransientFailureReason` L30, T `KnownSpeechUnavailableReason` L31, T `SpeechUnavailableReason` L32, `isSpeechCapabilityUnavailableReason` L37, `isTransientSpeechFailureReason` L43, `speechSegment` L49, `speechTranscribeParams` L55, `speechTranscribeResult` L60, T `SpeechTranscribeParams` L72, T `SpeechTranscribeResult` L73, `speechMethodShapes` L79.
- Local and member symbols. `capabilityUnavailableReasons` L34, `transientFailureReasons` L35.

#### [`thread-export.ts`](../../../packages/protocol/src/thread-export.ts)

Authenticated custody metadata, SQLite export manifest, owner export/import directory contracts and archive limits.

- Direct exports. `threadExportDatabaseFile` L5, `custodyExportProof` L18, `threadExportManifest` L27, `ownerThreadArchiveLimits` L87, `ownerThreadExportMethods` L93.
- Local and member symbols. `sha256` L6, `natural` L7, `positive` L8, `name` L9, `modelClasses` L10, `parkedTaskSchema` L11.

#### [`thread.ts`](../../../packages/protocol/src/thread.ts)

Thread summary, patches, snapshot and delta, activity, task graph and revision cursor exports.

- Re-exports from [`./ids.ts`](../../../packages/protocol/src/./ids.ts). T `ThreadId` L1.
- Re-exports from [`./ssp/channels/host.ts`](../../../packages/protocol/src/./ssp/channels/host.ts). `threadSummaryPatch` L2.
- Re-exports from [`./ssp/channels/runner.ts`](../../../packages/protocol/src/./ssp/channels/runner.ts). `revisionCursor` L3, `taskGraphSnapshot` L3, `threadDelta` L3, `threadSnapshot` L3.
- Re-exports from [`./ssp/thread-summary.ts`](../../../packages/protocol/src/./ssp/thread-summary.ts). T `Activity` L9, `activitySchema` L9, T `DecodedThreadSummary` L9, T `ThreadSummary` L9, `threadSummarySchema` L9.

#### [`transport-proxy.ts`](../../../packages/protocol/src/transport-proxy.ts)

HTTP(S) proxy origin validator with root path, absent credentials/query/fragment and length bound.

- Direct exports. `transportProxyOrigin` L3.

#### [`version.ts`](../../../packages/protocol/src/version.ts)

Wire versions, minor negotiation, epoch/revision precedence and SemVer ordering.

- Direct exports. `sspMajor` L1, `sspMinor` L3, `sspMinMinor` L4, `rpVersion` L5, `hubSubprotocol` L6, `incompatibleVersionCloseCode` L7, T `RecordVersion` L9, `compareVersion` L14, `isNewer` L19, `nextRev` L23, `negotiateMinor` L29, T `ReleaseVersion` L46, `parseReleaseVersion` L54, `precedesReleaseVersion` L62.
- Local and member symbols. `releaseVersionParts` L51.

#### [`web-crypto.ts`](../../../packages/protocol/src/web-crypto.ts)

Portable byte helpers for random, SHA-256, HMAC, constant-time equality, base32 and deterministic cause keys.

- Direct exports. `randomBytes` L9, `sha256` L24, `hmacSha256` L30, `constantTimeEqual` L44, `base32` L51, `derivedKeyDigest` L67, `derivedKey` L86.
- Local and member symbols. T `ByteSource` L1, `alphabet` L3, `encoder` L4, `maxChunk` L5, `hash` L6, `algorithm` L7, T `NativeHasher` L19, `nativeHasher` L22.

#### [`website.ts`](../../../packages/protocol/src/website.ts)

Recorded browser demonstration, authoring and publication, typed program steps, runtime invocation, and job filters.

- Direct exports. `websiteSearchParameters` L3, `demonstrationStep` L26, T `DemonstrationStep` L44, `demonstrationRecording` L46, T `DemonstrationRecording` L53, `websiteSlotDesignation` L55, `websiteBuildParameters` L74, `websitePublishParameters` L144, `websitePaymentCeiling` L150, `websiteRunParameters` L157, `websiteJobsParameters` L175, `websiteJobParameters` L192, T `WebsiteValueRef` L199, `websiteProgramStep` L201, T `WebsiteProgramStep` L211, `websiteProgram` L213, T `WebsiteProgram` L243.
- Local and member symbols. `text` L18, `slotName` L19, `stepIndex` L23, `currency` L24, `valueRef` L194, `target` L200.

#### [`workspace-diff.ts`](../../../packages/protocol/src/workspace-diff.ts)

RP binding diff and SSP binding or thread-scope diff. Blob reference and review coordinates survive decoding.

- Direct exports. `workspaceBlobReference` L9, `workspaceDiffRoutes` L54.
- Local and member symbols. `name` L4, `count` L5, `hash` L6, `commit` L7, `threadId` L8, `nameStatus` L10, `bindingWorkspaceDiff` L18, `workspaceDiff` L33.

### Project domain

#### [`project/areas.ts`](../../../packages/protocol/src/project/areas.ts)

Area assignment changes, checked targets and sequenced claim snapshots. Transfers require removals and a different destination.

- Direct exports. `staffAreaChangeArgs` L6, `checkedAreaTarget` L17, T `CheckedAreaTarget` L22, `claimsSnapshot` L23, T `ClaimsSnapshot` L34.

#### [`project/bus.ts`](../../../packages/protocol/src/project/bus.ts)

Board operations, bus send, stale-target detection and independent delivery and terminal receipt facts.

- Direct exports. `boardQuote` L8, T `BoardQuote` L16, `boardAppendArgs` L36, `boardPostArgs` L37, `boardSubscribeArgs` L38, `boardChannelCreateArgs` L45, `boardChannelArchiveArgs` L46, `messageSendArgs` L47, `messageReceiptArgs` L61, T `BoardPostArgs` L75, T `MessageSendArgs` L76, `messageStaleTargetArgs` L78.
- Local and member symbols. `name` L7, `boardFields` L17.

#### [`project/charter.ts`](../../../packages/protocol/src/project/charter.ts)

Nonempty versioned charter patch, command acknowledgement, stored JSON list.

- Direct exports. `charterReviseArgs` L5, `commandAckArgs` L21, `charterStoredList` L26.

#### [`project/chief.ts`](../../../packages/protocol/src/project/chief.ts)

Setup plan validation, recommendation selection and apply, chief snapshots, and manager thread create/recovery effect.

- Direct exports. `setupPlanPostArgs` L15, T `SetupPlan` L37, `setupPlanApplyArgs` L38, `setupPlanSelectArgs` L39, `chiefApplyArgs` L41, `chiefDirectoryParts` L42, T `ChiefDirectoryPart` L49, `chiefSnapshotArgs` L50, `managerThreadEffect` L60.
- Re-exports from [`./staff-tools.ts`](../../../packages/protocol/src/project/./staff-tools.ts). `notesUpdateArgs` as `chiefNotesArgs` L58.
- Local and member symbols. `key` L14.

#### [`project/consolidation.ts`](../../../packages/protocol/src/project/consolidation.ts)

Standing memory proposal and verification schemas. The nested operation description is part of the model contract.

- Direct exports. `consolidationProposal` L59, `consolidationVerification` L70, T `ConsolidationProposal` L85, T `ConsolidationVerification` L86.
- Local and member symbols. `id` L4, `change` L5, `evidence` L58.

#### [`project/consultation.ts`](../../../packages/protocol/src/project/consultation.ts)

Round 1 or 2 positions, decision, release and withdrawal by decision or question request ID.

- Direct exports. `consultStaffArgs` L15, `consultPositionArgs` L25, `consultDecideArgs` L26, `consultReleaseArgs` L32, `decisionWithdrawArgs` L33.
- Local and member symbols. `text` L6, `threadId` L14.

#### [`project/decision-form.ts`](../../../packages/protocol/src/project/decision-form.ts)

Strict project adaptations of interaction forms, owner/manager routing, and normalized resolution with provenance.

- Direct exports. `projectQuestionField` L10, `projectQuestionForm` L59, `projectDecisionAskArgs` L68, T `ProjectQuestionField` L69, T `ProjectQuestionForm` L70, `projectQuestionAnswer` L73, T `ProjectQuestionAnswer` L78, `projectQuestionDecisions` L81, `projectQuestionResolution` L106.
- Local and member symbols. `field` L7, `option` L8, `preview` L9, `policy` L51, `routedDecision` L80, `resolutionField` L92, `answers` L98, `provenance` L99.

#### [`project/duties.ts`](../../../packages/protocol/src/project/duties.ts)

Duty definition, schedule occurrence, precheck, deadline rung and staff review facts.

- Direct exports. `dutySetArgs` L9, `dutyPauseArgs` L12, `dutyOccurrenceArgs` L13, `dutyPrecheckEffect` L14, `dutyPrecheckArgs` L22, `dutyDeadlineArgs` L23, `staffReviewNoteArgs` L24, `staffReviewWeekArgs` L29, `staffReviewFactArgs` L30.
- Local and member symbols. `text` L6, `instant` L7, `slot` L8.

#### [`project/errand.ts`](../../../packages/protocol/src/project/errand.ts)

Errand brief, bound result JSON Schema, finish tool input and request/task/call-bound finish event.

- Direct exports. `errandBriefFormat` L8, `errandBrief` L10, T `ErrandBrief` L52, `errandStarted` L53, `errandFinishInput` L55, `errandFinishCall` L56.

#### [`project/fold-event.ts`](../../../packages/protocol/src/project/fold-event.ts)

Client replica reducer with version checks, strict continuity, projection updates and snapshot fallback.

- Direct exports. T `ReplicaUpdate` L5, `foldProjectEvent` L27, `receiveProjectEvent` L142.
- Local and member symbols. T `ViewRow` L4, `unaffected` L8, `insertRow` L22.

#### [`project/index.ts`](../../../packages/protocol/src/project/index.ts)

Project barrel. Some definitions are internal or are reached through other subpaths.

- Re-exports from [`./read-rows.ts`](../../../packages/protocol/src/project/./read-rows.ts). `projectReadPage` L1, `projectReadRows` L1, T `ProjectReadPage` L1, T `ProjectReadView` L1, T `ReadRequest` L1, T `ReadRow` L1.
- Re-exports from [`./repository-policy.ts`](../../../packages/protocol/src/project/./repository-policy.ts). `*` L9.
- Re-exports from [`./decision-form.ts`](../../../packages/protocol/src/project/./decision-form.ts). `*` L10.
- Re-exports from [`./errand.ts`](../../../packages/protocol/src/project/./errand.ts). `*` L11.
- Re-exports from [`./inherited-settings.ts`](../../../packages/protocol/src/project/./inherited-settings.ts). `*` L12.
- Re-exports from [`./areas.ts`](../../../packages/protocol/src/project/./areas.ts). `*` L13.
- Re-exports from [`./bus.ts`](../../../packages/protocol/src/project/./bus.ts). `*` L14.
- Re-exports from [`./charter.ts`](../../../packages/protocol/src/project/./charter.ts). `*` L15.
- Re-exports from [`./chief.ts`](../../../packages/protocol/src/project/./chief.ts). `*` L16.
- Re-exports from [`./consultation.ts`](../../../packages/protocol/src/project/./consultation.ts). `*` L17.
- Re-exports from [`./duties.ts`](../../../packages/protocol/src/project/./duties.ts). `*` L18.
- Re-exports from [`./memory.ts`](../../../packages/protocol/src/project/./memory.ts). `*` L19.
- Re-exports from [`./preferences.ts`](../../../packages/protocol/src/project/./preferences.ts). `*` L20.
- Re-exports from [`./operations.ts`](../../../packages/protocol/src/project/./operations.ts). `accountCallParams` L21, `accountUpdateArgs` L21, `appliedReceipt` L21, T `CreateProjectArgs` L21, `decisionAnswerArgs` L21, `expectedVersion` L21, `goalCloseArgs` L21, `goalMeasure` L21, `goalSetArgs` L21, `goalUpdateArgs` L21, `lifecycleReasonArgs` L21, T `OperationReceipt` L21, `operationArgumentSchema` L21, `operationReceipt` L21, `ownerDecisionReceipt` L21, T `ProjectEvent` L21, `projectArchiveArgs` L21, `projectCallParams` L21, `projectCreateArgs` L21, `projectNameAndGoal` L21, `projectDecisionAnswerArgs` L21, `projectDecisionTickArgs` L21, `projectDeleteArgs` L21, `projectDeletionNotice` L21, `projectEvent` L21, `projectProvision` L21, `projectRestoreArgs` L21, `projectSettingsPatch` L21, `projectViews` L21, `updateProjectArgs` L21.
- Re-exports from [`./records.ts`](../../../packages/protocol/src/project/./records.ts). `*` L53.
- Re-exports from [`./refusals.ts`](../../../packages/protocol/src/project/./refusals.ts). T `ProjectRefusalCode` L54, `projectRefusalCodes` L54.
- Re-exports from [`./report.ts`](../../../packages/protocol/src/project/./report.ts). `*` L55.
- Re-exports from [`./report-proof.ts`](../../../packages/protocol/src/project/./report-proof.ts). `*` L56.
- Re-exports from [`./roles.ts`](../../../packages/protocol/src/project/./roles.ts). T `RolePatchStep` L57, T `RoleTemplateSave` L57, `roleName` L57, `roleTemplateSave` L57, `staffCharterReviseArgs` L57, `staffRoleSubscriptions` L57, `staffThreadEffect` L76.
- Re-exports from [`./segment.ts`](../../../packages/protocol/src/project/./segment.ts). `*` L65.
- Re-exports from [`./staff.ts`](../../../packages/protocol/src/project/./staff.ts). `*` L66.
- Re-exports from [`./staff-tools.ts`](../../../packages/protocol/src/project/./staff-tools.ts). `*` L67.
- Re-exports from [`./views.ts`](../../../packages/protocol/src/project/./views.ts). `*` L68.
- Re-exports from [`./work.ts`](../../../packages/protocol/src/project/./work.ts). `*` L69.
- Re-exports from [`./worker-binding.ts`](../../../packages/protocol/src/project/./worker-binding.ts). `*` L70.
- Re-exports from [`./consolidation.ts`](../../../packages/protocol/src/project/./consolidation.ts). `*` L72.
- Re-exports from [`./presentation.ts`](../../../packages/protocol/src/project/./presentation.ts). `*` L73.
- Re-exports from [`./memory-transfer.ts`](../../../packages/protocol/src/project/./memory-transfer.ts). `*` L74.
- Re-exports from [`./fold-event.ts`](../../../packages/protocol/src/project/./fold-event.ts). `foldProjectEvent` L78, `receiveProjectEvent` L78, T `ReplicaUpdate` L78.

#### [`project/inherited-settings.ts`](../../../packages/protocol/src/project/inherited-settings.ts)

Account revision plus access-version consistency, carried alongside home host and epoch.

- Direct exports. `inheritedProjectSettings` L6, T `InheritedProjectSettings` L19, `projectSettingsDelivery` L21.

#### [`project/memory-transfer.ts`](../../../packages/protocol/src/project/memory-transfer.ts)

Import chunks, Markdown position and details, and hashed hard-forget jobs.

- Direct exports. `memoryImportArgs` L5, T `MemoryImportArgs` L18, `memoryMarkdownChunk` L19, `memoryMarkdownCursor` L26, `memoryMarkdownDetails` L37, `memoryForgetTransfer` L48.
- Local and member symbols. `position` L25, `forgetKey` L46, `forgetScope` L47.

#### [`project/memory.ts`](../../../packages/protocol/src/project/memory.ts)

Canonical memory taxonomy, legacy alias normalization, retrieval/write tools, salience, writer origin, private recall and transcript evidence.

- Direct exports. `projectMemoryCitation` L6, T `ProjectMemoryCitation` L13, `memoryUndoArgs` L15, `memoryAccessArgs` L16, `memoryCategories` L18, T `CanonicalMemoryType` L26, `canonicalMemoryTypes` L27, `memoryCategoryLabels` L28, `isCanonicalMemoryCategory` L32, `canonicalMemoryCategory` L56, `memoryPageDraft` L62, T `MemoryPageDraft` L103, `memoryPageWriteArgs` L104, `memoryReadArgs` L109, T `MemoryReadArgs` L147, `memoryWriteArgs` L149, T `MemoryWriteArgs` L240, `memorySalienceRecord` L242, T `MemorySalienceRecord` L256, `memoryWriterOrigin` L258, T `MemoryWriterOrigin` L266, `memoryRecallReceipt` L267, `isMemoryRecallTool` L274, `recallsPrivateMemory` L278, `memoryTranscriptEvidence` L284, T `MemoryTranscriptEvidence` L309.
- Local and member symbols. `memoryCategoryAliases` L36, `memoryRecallTools` L273.

#### [`project/operations.ts`](../../../packages/protocol/src/project/operations.ts)

Project and account operations, receipts, read views/events, settings patches, lifecycle, goal and decision mutations.

- Direct exports. `appliedReceipt` L16, `ownerDecisionReceipt` L21, `operationArgumentSchema` L32, `operationReceipt` L60, T `OperationReceipt` L61, `expectedVersion` L63, `operationFields` L68, `projectCallParams` L77, `projectViews` L79, `readFields` L97, `readResult` L111, `projectEvent` L119, T `ProjectEvent` L132, `goalMeasure` L134, `goalSetArgs` L141, `goalUpdateArgs` L148, `goalCloseArgs` L152, `projectSettingsPatch` L161, `updateProjectArgs` L213, `projectRestoreArgs` L244, `lifecycleReasonArgs` L245, `projectCreateArgs` L249, `projectNameAndGoal` L276, T `CreateProjectArgs` L280, `accountCallParams` L281, `projectProvision` L282, `decisionAnswerArgs` L292, `ownerSettingsPatch` L298, `accountUpdateArgs` L335, `projectDecisionTickArgs` L343, `projectDecisionAnswerArgs` L345, `projectArchiveArgs` L355, `projectDeleteArgs` L356, `projectDeletionNotice` L358.
- Local and member symbols. `text` L12, `count` L13, `record` L14, `knownReceipt` L33, `knownStatuses` L51, `unknownReceipt` L54, `optionalLimit` L157, `localTime` L158, `automationMode` L159, `criterion` L247, `scopeList` L248, `patchAccess` L297.

#### [`project/preferences.ts`](../../../packages/protocol/src/project/preferences.ts)

Home epoch and source revision for preference observations and cross-project account memory calls.

- Direct exports. `preferenceClaim` L7, `projectPreferenceObservation` L12, T `ProjectPreferenceObservation` L20, `projectAccountMemoryRead` L22, T `ProjectAccountMemoryRead` L34, `projectAccountMemoryApply` L36, T `ProjectAccountMemoryApply` L45.

#### [`project/presentation.ts`](../../../packages/protocol/src/project/presentation.ts)

Durable card effect and versioned detail for routing, staff, work, decisions, memory, proposals, plans and reports.

- Direct exports. `presentationCardEffect` L10, `projectPresentationDetail` L29, T `ProjectPresentationDetail` L124.
- Local and member symbols. `text` L18, `count` L19, `base` L20, `status` L28.

#### [`project/read-rows.ts`](../../../packages/protocol/src/project/read-rows.ts)

Page and streaming aggregation of fragmented project JSON rows, both abort aware.

- Direct exports. T `ProjectReadView` L3, T `ReadRequest` L4, T `ReadRow` L15, T `ProjectReadPage` L16, `projectReadPage` L27, `projectReadRows` L82.
- Local and member symbols. T `PagedInput` L24, T `ReadNext` L25.

#### [`project/records.ts`](../../../packages/protocol/src/project/records.ts)

Stored settings, staff and decision records, bus, memory apply, registry and project grants. Its exported args form part of the agent tool schema.

- Direct exports. `budgetTuning` L13, T `BudgetTuning` L18, `orgLimits` L22, T `OrgLimits` L28, `projectSettings` L32, T `ProjectSettings` L86, `accountModelPreferences` L88, `ownerSettings` L94, T `OwnerSettings` L121, `workBrief` L132, T `WorkBrief` L141, `areaClaimInput` L143, T `AreaClaimInput` L159, `staffHire` L161, T `StaffHire` L170, `staffHireResult` L173, T `StaffHireResult` L197, `decisionAsk` L199, T `DecisionAsk` L215, `decisionInteraction` L217, T `DecisionInteraction` L234, `statusUpdateArgs` L236, T `StatusUpdateArgs` L253, `busMessage` L255, T `BusMessage` L298, `staffSelfView` L300, T `StaffSelfView` L346, `threadMemorySearch` L348, `memoryApply` L367, T `MemoryApply` L459, `projectDirectoryOnline` L462, T `ProjectDirectoryOnline` L484, `registryAttentionLimit` L486, `projectRegistryUpdate` L487, `projectGrantClaims` L540, T `ProjectGrantClaims` L551.
- Re-exports from [`./roles.ts`](../../../packages/protocol/src/project/./roles.ts). T `RoleDefinitionV1` L11, `roleDefinitionV1` L11.
- Local and member symbols. `budgetOverride` L20, `automationMode` L30, `workBriefFields` L123, `projectedWeeklyUsage` L172, `directoryCount` L461.

#### [`project/refusals.ts`](../../../packages/protocol/src/project/refusals.ts)

Frozen refusal descriptors and their documentation anchors. The private literal list owns every refusal spelling.

- Direct exports. T `ProjectRefusalCode` L154, `projectRefusalCodes` L156.
- Local and member symbols. `codes` L3.

#### [`project/report-proof.ts`](../../../packages/protocol/src/project/report-proof.ts)

Evidence references to an artifact or an HTTP(S) preview, revision review state and versioned artifact writes.

- Direct exports. `proofLocator` L15, `reportProof` L16, `requestedRevision` L33, `reportReview` L34, `artifactWriteArgs` L41.
- Local and member symbols. `capture` L5, `preview` L11.

#### [`project/report.ts`](../../../packages/protocol/src/project/report.ts)

Filed reports, local slots, status cards, proof badges, active mute undo, card/notification effects.

- Direct exports. `reportFileArgs` L6, `reportSlotArgs` L21, `statusCardBody` L26, T `StatusCardBody` L59, `statusCardEffect` L60, `statusNotificationEffect` L68.

#### [`project/repository-policy.ts`](../../../packages/protocol/src/project/repository-policy.ts)

Stored and patch shapes for repository, branch, publication, merge and submodule behavior.

- Direct exports. `projectRepositoryPolicy` L20, `projectRepositoryPolicyPatch` L21.
- Local and member symbols. `text` L4, `values` L5.

#### [`project/roles.ts`](../../../packages/protocol/src/project/roles.ts)

Role charter schema, tool/model/wake/reporting rules, preauthorisations, template import, patch and pinned staff-role effects.

- Direct exports. `projectWorkKind` L7, `roleName` L15, `roleDefinitionV1` L36, T `RoleDefinitionV1` L129, `roleTemplateSave` L131, T `RoleTemplateSave` L138, `rolePatchStep` L141, T `RolePatchStep` L146, `staffCharterReviseArgs` L147, `staffRoleSubscriptions` L155, `staffThreadEffect` L165.
- Local and member symbols. `text` L16, `amount` L17, `spendRequest` L18, `sendRequest` L25, `pointer` L140.

#### [`project/segment.ts`](../../../packages/protocol/src/project/segment.ts)

Start next staff segment with reason and exact staff generation.

- Direct exports. `segmentStartArgs` L5, `staffSegmentSignal` L6.

#### [`project/staff-tools.ts`](../../../packages/protocol/src/project/staff-tools.ts)

Agent-facing use of the shared project read and operation fields, and notes update.

- Direct exports. `projectToolCall` L5, `projectToolRead` L6, `notesUpdateArgs` L12.

#### [`project/staff.ts`](../../../packages/protocol/src/project/staff.ts)

Pause, replacement, retirement/reassignment, reinstatement, handover and maintenance arguments.

- Direct exports. `staffPauseArgs` L8, `staffReplaceArgs` L13, `staffRetireArgs` L14, T `StaffRetireArgs` L20, `staffReinstateArgs` L21, `staffHandoverArgs` L22, `staffMaintenanceArgs` L29.
- Local and member symbols. `seat` L5, `reason` L6, `destination` L7.

#### [`project/views.ts`](../../../packages/protocol/src/project/views.ts)

Account and project snapshots, broad presentation kinds, legacy status adaptation and owner decision card.

- Direct exports. `accountView` L7, T `AccountView` L19, `projectView` L20, T `ProjectView` L32, `presentationKinds` L33, `projectPresentation` L45, T `ProjectPresentation` L51, `readEntryPresentation` L58, `decisionCard` L76.
- Local and member symbols. `row` L6, `historicalStatusEntry` L52.

#### [`project/work.ts`](../../../packages/protocol/src/project/work.ts)

Work, assignment, outcome, evidence, acceptance, budget, run observation and ordered projection grouping.

- Direct exports. `workEvidenceKind` L10, `workAcceptance` L19, `workCreateArgs` L61, T `WorkCreateArgs` L62, `workAssignArgs` L63, `workRebriefArgs` L70, `workPriorityArgs` L71, `workEndArgs` L72, `workRequestArgs` L77, `backlogUpdateArgs` L86, `runUsageRows` L93, `observedWorkChange` L118, `reviewEvidence` L123, `projectBudgetObservation` L128, T `ProjectBudgetObservation` L137, `workRunFacts` L138, `projectSpendWindow` L172, `reportedProjectSpend` L184, `projectTotals` L188, `reportedProjectPayment` L196, T `ReportedProjectPayment` L208, T `ReportedProjectSpend` L209, T `ProjectSpendWindow` L210, `projectRunObservedArgs` L211, T `ProjectRunObservation` L230, `workOverviewGroups` L231, `workOverviewGroup` L241, `workEvidenceArgs` L257, `workCloseArgs` L272, `workOwnerAcceptArgs` L278, `dutyEvidenceArgs` L283.
- Local and member symbols. `text` L9, `priority` L36, `assignee` L37, `workFields` L38, `count` L92, `budgetScope` L127.

#### [`project/worker-binding.ts`](../../../packages/protocol/src/project/worker-binding.ts)

Worker placement and binding revision, questions and bounded workspace path observations.

- Direct exports. `workerRunBinding` L5, T `WorkerRunBinding` L11, `workerQuestion` L13, `workerWorkspaceObservation` L18, T `WorkerWorkspaceObservation` L25.

### Hub domain

#### [`hub/account-archive.ts`](../../../packages/protocol/src/hub/account-archive.ts)

V1 archive containing membership, key epochs and wraps, directory shells, preferences and placement. Legacy owner is optional and must match when present.

- Direct exports. `accountArchive` L70, `ownedAccountArchive` L73, T `AccountArchiveDocument` L76.
- Re-exports from [`./account-erasure.ts`](../../../packages/protocol/src/hub/./account-erasure.ts). `accountEraseConfirmation` L77.
- Local and member symbols. `count` L6, `namespace` L7, `hex` L8, `host` L9, `text` L10, `jsonText` L11, `archiveFields` L19.

#### [`hub/account-erasure.ts`](../../../packages/protocol/src/hub/account-erasure.ts)

Signed erasure intent, transfer chunks, receipt, local v1 journal and verification against the active admin at the exact chain head.

- Direct exports. `accountErasureHostGraceMs` L10, `accountErasureSandboxGraceMs` L11, `accountEraseClaims` L16, `accountEraseConfirmation` L22, `accountEraseNotice` L26, `accountEraseReceipt` L30, `accountEraseLogChunk` L34, `nativeAccountErasureRecord` L40, T `AccountEraseClaims` L47, T `AccountEraseConfirmation` L48, `signAccountEraseConfirmation` L49, `verifyAccountEraseSignature` L68, `verifyAccountEraseForChain` L96.
- Local and member symbols. `domain` L9, `head` L12.

#### [`hub/account-notification.ts`](../../../packages/protocol/src/hub/account-notification.ts)

Directory-key HPKE for notifications without a thread. Verifies host signatures with active membership or a verified delegate certificate.

- Direct exports. `sealAccountNotificationPush` L35, `openAccountNotificationPush` L114.
- Local and member symbols. T `Push` L18, T `Notice` L19, `label` L20, `assertNotice` L22, T `NotificationTrust` L71, `hostSigningKey` L86.

#### [`hub/binary.ts`](../../../packages/protocol/src/hub/binary.ts)

Directional byte codec, fields/layout table, directory shells, mailbox, push, event offer, and in-place DATA relay.

- Direct exports. `maxDirectoryKeyEpochs` L52, T `ShellRecord` L130, `hubKinds` L291, T `HubFrame` L318, `OversizedMailPut` L324, `decodeHubFrame` L332, `encodeHubFrame` L356, `relayData` L370.
- Local and member symbols. T `Bytes` L10, T `Field` L11, `field` L15, `integer` L18, `byte` L22, `str` L29, `checked` L39, `bounded` L45, `rid` L51, `keyEpochs` L53, `raw` L58, `sized` L62, `atMost` L69, `record` L75, `mail` L76, `id` L77, `host` L78, `optionalThread` L79, `request` L80, `textEncoder` L81, `json` L82, `fields` L90, `directorySubject` L105, `prefix` L117, T `ShellPrefix` L129, `movedTo` L131, `shell` L132, `list` L144, `count` L164, `object` L165, `hello` L166, `shortPoll` L181, `ready` L182, `layouts` L200, T `Name` L317, `names` L321.

#### [`hub/channel-card.ts`](../../../packages/protocol/src/hub/channel-card.ts)

Card output frame and acknowledgement for owner/channel forms.

- Direct exports. `channelCardEnvelope` L5, `channelCardReceipt` L12.

#### [`hub/channel-output.ts`](../../../packages/protocol/src/hub/channel-output.ts)

Mirrored stream start/delta/close and posts, attachment and plan records, output receipt, ledger and edge-source metrics.

- Direct exports. `channelFrameAttachment` L5, `channelPlan` L19, T `ChannelPlan` L20, `mirrorFrame` L23, T `MirrorFrame` L54, `RpChannelOutputParams` L55, `mirrorEnvelope` L60, `mirrorReceipt` L66, `RpChannelOutputResult` L73, `channelLedgerMetric` L78, `channelLedgerMetrics` L83, T `ChannelLedgerMetrics` L88, `edgeSourceMetric` L90, `edgeSourceMetrics` L95, T `EdgeSourceMetric` L100.
- Local and member symbols. `stepSchema` L14, `streamIdentity` L21, `destination` L22.

#### [`hub/channel-tools.ts`](../../../packages/protocol/src/hub/channel-tools.ts)

Read/status/contact/handoff dispatch and typed authenticated thread endpoint address.

- Direct exports. `channelContactArgs` L8, `channelContactResult` L9, `channelHandoffArgs` L21, `channelHandoffResult` L26, `channelAgentTool` L27, `channelAgentToolCall` L33, `channelAgentToolResult` L34, `channelAgentToolAddress` L36.
- Local and member symbols. `binding` L7.

#### [`hub/connector-callback.ts`](../../../packages/protocol/src/hub/connector-callback.ts)

Seals the original query to a host exchange key. The registered address exactly binds HPKE associated data.

- Direct exports. `connectorCallbackLifetimeSeconds` L11, T `ConnectorCallbackAddress` L13, `sealConnectorCallback` L23, `openConnectorCallback` L45.
- Local and member symbols. `label` L7, `utf8` L8, `decoder` L9, `base64url` L10, `associatedData` L19.

#### [`hub/connector-client.ts`](../../../packages/protocol/src/hub/connector-client.ts)

Loopback versus routed OAuth client metadata, fixed and dynamic redirects, and serializing relay state.

- Direct exports. `connectorClientMetadataPath` L4, `connectorRelayClientPrefix` L5, `connectorFixedRelayPath` L6, `connectorRelayAddress` L24, `connectorRelayRedirect` L34, `connectorFixedRelayRedirect` L37, `encodeConnectorRelayState` L40, `decodeConnectorRelayState` L50, `connectorClientMetadata` L58.
- Local and member symbols. `fixedRelayStatePattern` L7, `httpsOrigin` L9, `route` L15.

#### [`hub/controls.ts`](../../../packages/protocol/src/hub/controls.ts)

Hub-owned JSON control union and raw forwarding allowlist. Owns pairing, migration, notification, mail and related control receipts.

- Direct exports. `attestation` L60, `hubControlFrame` L135, `forwardedHubControlTypes` L380, T `HubControlFrame` L419, T `ForwardedHubControlType` L420, T `DecodedHubControl` L421, `decodeHubControl` L425, `encodeHubControl` L446.
- Re-exports from [`../trust/entry.ts`](../../../packages/protocol/src/hub/../trust/entry.ts). `membershipEntry` L11.
- Local and member symbols. `text` L17, `count` L18, `epoch` L19, `time` L20, `digest` L21, `es256Signature` L22, `sha256Hex` L23, `sealed` L24, `hostId` L25, `resourceId` L26, `migrationId` L27, `hostRef` L29, `migration` L30, `sealedMailSet` L31, `expectedMigration` L40, `activatedMigration` L41, `platform` L43, `publicP256` L44, `pairingJoin` L51, `subscriptionFields` L69, `pushSubscription` L72, `hourMinute` L88, `pushPreferences` L89, `notificationOutcome` L94, `placementMigration` L99, `staleOwner` L108, `errorFrame` L122, `forwardedType` L417.

#### [`hub/delivered-push.ts`](../../../packages/protocol/src/hub/delivered-push.ts)

Reconstructs binary PUSH from external delivery data, then projects a host notification record and action kinds.

- Direct exports. `readDeliveredPush` L19, `hostNotificationRecord` L40.
- Local and member symbols. `delivery` L8.

#### [`hub/documents.ts`](../../../packages/protocol/src/hub/documents.ts)

Hub locator, account home, push clear/sealed fields and signed mailbox command.

- Direct exports. `accountHomePlacement` L12, `hubLocator` L25, `ownedHubLocator` L28, T `HubLocator` L31, T `OwnedHubLocator` L32, `readHubLocator` L33, `pushHeader` L37, `pushPlaintext` L47, `mailCommand` L69, T `MailCommand` L80, `canonicalMailCommand` L81.
- Re-exports from [`./owner.ts`](../../../packages/protocol/src/hub/./owner.ts). `accountOwner` L9.
- Local and member symbols. `time` L11, `locatorFields` L17.

#### [`hub/fields.ts`](../../../packages/protocol/src/hub/fields.ts)

Unsigned canonical varint and length-prefixed string encoding and zero-copy input views with bounds checks.

- Direct exports. `encodeVarint` L6, `HubReader` L19, `encodeString` L70.
- Local and member symbols. `utf8` L3, `text` L4, `HubReader.byte` L28, `HubReader.varint` L34, `HubReader.bytes` L49, `HubReader.str` L56, `HubReader.finish` L64.

#### [`hub/first-attach.ts`](../../../packages/protocol/src/hub/first-attach.ts)

Signed placement transfer and proof matching for verified migration or adopted stored state.

- Direct exports. `firstAttachPlacement` L24, `signedFirstAttachPlacement` L25, T `FirstAttachPlacement` L26, T `SignedFirstAttachPlacement` L27, `firstAttachProofMatches` L29, `signFirstAttachPlacement` L46, `verifyFirstAttachPlacement` L57.
- Local and member symbols. `domain` L13, `digest` L14, `signature` L15, `fields` L16.

#### [`hub/free-allowance.ts`](../../../packages/protocol/src/hub/free-allowance.ts)

UTC allowance reset, parsed or raw daily-quota frame handling, and per-locator expiry.

- Direct exports. `nextHubAllowanceReset` L4, `dailyCapUntil` L7, `HubDailyAllowance` L30.
- Local and member symbols. `dayMs` L3, T `Locator` L29, `HubDailyAllowance.observe` L32, `HubDailyAllowance.retryAt` L41.

#### [`hub/git-installation.ts`](../../../packages/protocol/src/hub/git-installation.ts)

GitHub App installation and registration record validation, token request permissions and receipt.

- Direct exports. `gitRepositoryOwner` L3, `gitRepositoryName` L6, `githubNumericId` L10, `gitInstallationRequest` L29, `gitInstallationReceipt` L33, `gitAccountInstallations` L38, T `GitInstallation` L39, `gitAppSlug` L41, `gitSetupSession` L46, `gitSetupCommand` L54, `gitManifestApp` L63, `gitInstalledApp` L70.
- Local and member symbols. `installation` L11, `level` L16, `permissions` L17, `numeric` L45.

#### [`hub/host-departure.ts`](../../../packages/protocol/src/hub/host-departure.ts)

Authenticated placement listing, thread retirement and host departure client with response identity checks.

- Direct exports. `hostLivePlacementList` L12, `hostDepartureRequest` L16, `hostDepartureReceipt` L17, `threadRetirementRequest` L22, `threadRetirementReceipt` L23, `enrolledHostRemovalClient` L35.
- Local and member symbols. T `AuthenticatedHostRequest` L30.

#### [`hub/index.ts`](../../../packages/protocol/src/hub/index.ts)

Public Hub exports for codecs, control schemas, proofs, notification/mail and channel integration.

- Re-exports from [`./placement-frame.ts`](../../../packages/protocol/src/hub/./placement-frame.ts). `placementFrame` L1.
- Re-exports from [`./git-installation.ts`](../../../packages/protocol/src/hub/./git-installation.ts). `*` L2.
- Re-exports from [`./account-notification.ts`](../../../packages/protocol/src/hub/./account-notification.ts). `*` L3.
- Re-exports from [`./connector-callback.ts`](../../../packages/protocol/src/hub/./connector-callback.ts). `*` L4.
- Re-exports from [`./connector-client.ts`](../../../packages/protocol/src/hub/./connector-client.ts). `*` L5.
- Re-exports from [`./account-archive.ts`](../../../packages/protocol/src/hub/./account-archive.ts). `*` L6.
- Re-exports from [`./account-erasure.ts`](../../../packages/protocol/src/hub/./account-erasure.ts). `*` L7.
- Re-exports from [`./binary.ts`](../../../packages/protocol/src/hub/./binary.ts). T `HubFrame` L8, T `ShellRecord` L8, `decodeHubFrame` L9, `encodeHubFrame` L9, `hubKinds` L9, `maxDirectoryKeyEpochs` L9, `OversizedMailPut` L9, `relayData` L9.
- Re-exports from [`./controls.ts`](../../../packages/protocol/src/hub/./controls.ts). T `DecodedHubControl` L17, `decodeHubControl` L17, `encodeHubControl` L17, T `ForwardedHubControlType` L17, `forwardedHubControlTypes` L17, T `HubControlFrame` L17, `hubControlFrame` L17.
- Re-exports from [`./documents.ts`](../../../packages/protocol/src/hub/./documents.ts). `accountOwner` L26, `canonicalMailCommand` L26, T `HubLocator` L26, `accountHomePlacement` L26, `hubLocator` L26, T `OwnedHubLocator` L26, `ownedHubLocator` L26, `readHubLocator` L26, T `MailCommand` L26, `mailCommand` L26, `pushHeader` L26, `pushPlaintext` L26.
- Re-exports from [`./delivered-push.ts`](../../../packages/protocol/src/hub/./delivered-push.ts). `readDeliveredPush` L40, `hostNotificationRecord` L40.
- Re-exports from [`./fields.ts`](../../../packages/protocol/src/hub/./fields.ts). `encodeString` L41, `encodeVarint` L41, `HubReader` L41.
- Re-exports from [`./limits.ts`](../../../packages/protocol/src/hub/./limits.ts). `directoryLiveIntervalsMs` L42, `hubCloseCodes` L42, `hubLimits` L42.
- Re-exports from [`./mailbox-envelope.ts`](../../../packages/protocol/src/hub/./mailbox-envelope.ts). `consumeMailboxItem` L43, T `MailAckStatus` L43, T `MailAddress` L43, T `MailboxIntake` L43, `mailboxLifetimeSeconds` L43, `resealMailboxItem` L43, `sealMailboxCommand` L43, T `UnsignedMail` L43.
- Re-exports from [`./first-attach.ts`](../../../packages/protocol/src/hub/./first-attach.ts). `*` L53.
- Re-exports from [`./owner.ts`](../../../packages/protocol/src/hub/./owner.ts). T `AccountOwned` L55, T `AccountOwner` L55, `accountOwnerFor` L55.
- Re-exports from [`./notification-seal.ts`](../../../packages/protocol/src/hub/./notification-seal.ts). `openThreadNotification` L56, `openThreadNotificationPush` L56, `sealThreadNotification` L56, `sealThreadNotificationPush` L56, T `ThreadNotificationAddress` L56.
- Re-exports from [`./host-departure.ts`](../../../packages/protocol/src/hub/./host-departure.ts). `*` L64.
- Re-exports from [`./free-allowance.ts`](../../../packages/protocol/src/hub/./free-allowance.ts). `*` L66.
- Re-exports from [`./channel-output.ts`](../../../packages/protocol/src/hub/./channel-output.ts). `*` L67.
- Re-exports from [`./channel-tools.ts`](../../../packages/protocol/src/hub/./channel-tools.ts). `*` L68.
- Re-exports from [`./channel-card.ts`](../../../packages/protocol/src/hub/./channel-card.ts). `channelCardEnvelope` L69, `channelCardReceipt` L69.
- Re-exports from [`./request-usage.ts`](../../../packages/protocol/src/hub/./request-usage.ts). `hubRequestUsage` L71, T `HubRequestUsage` L71, `hubUsageCheckpoint` L71, T `HubUsageCheckpoint` L71.

#### [`hub/limits.ts`](../../../packages/protocol/src/hub/limits.ts)

Paid/free timing, directory polling, binary limits and close-code table.

- Direct exports. `planLimits` L2, `directoryLiveIntervalsMs` L7, `hubLimits` L10, `hubCloseCodes` L24.
- Local and member symbols. `recordBytes` L9.

#### [`hub/mailbox-envelope.ts`](../../../packages/protocol/src/hub/mailbox-envelope.ts)

Host-bound HPKE mailbox packing and reseal, signed command admission and durable-dispatch acknowledgement.

- Direct exports. `mailboxLifetimeSeconds` L29, T `MailAckStatus` L36, T `MailAddress` L38, T `UnsignedMail` L43, `resealMailboxItem` L94, `sealMailboxCommand` L120, T `MailboxIntake` L150, `consumeMailboxItem` L225.
- Local and member symbols. `encapsulationLength` L30, `info` L31, `decoder` L32, `signaturePattern` L33, `deviceMethods` L34, `hostMethods` L35, `b64` L53, `unb64` L59, `mailAad` L64, `packSealed` L68, `openSealed` L76, T `DispatchOutcome` L147, `mailboxCaller` L162, `mailThreadMatches` L197, `ackCode` L217.

#### [`hub/notification-seal.ts`](../../../packages/protocol/src/hub/notification-seal.ts)

Thread-key notification sealing and offered action binding.

- Direct exports. T `ThreadNotificationAddress` L10, `sealThreadNotification` L30, `openThreadNotification` L43, `sealThreadNotificationPush` L74, `openThreadNotificationPush` L96.
- Local and member symbols. T `Plaintext` L16, `assertAddress` L18, `pushAad` L22, `assertBodySize` L25, T `Push` L57, T `ThreadPushHeader` L58, `assertAnswerActions` L60.

#### [`hub/owner.ts`](../../../packages/protocol/src/hub/owner.ts)

Canonical account owner handle and ownership type.

- Direct exports. `accountOwner` L5, T `AccountOwner` L9, T `AccountOwned` L10, `accountOwnerFor` L14.

#### [`hub/placement-frame.ts`](../../../packages/protocol/src/hub/placement-frame.ts)

Maps arbiter placement rows to Hub control frames, including project activation and storage metadata.

- Direct exports. `placementFrame` L3.

#### [`hub/request-usage.ts`](../../../packages/protocol/src/hub/request-usage.ts)

Estimated request usage projection and day/month checkpoint counters.

- Direct exports. `hubRequestUsage` L4, T `HubRequestUsage` L14, `hubUsageCheckpoint` L16, T `HubUsageCheckpoint` L23.
- Local and member symbols. `total` L15.

### Package manifest

#### [`package.json`](../../../packages/protocol/package.json)

Public ESM package `@hudson/protocol` at version `0.0.0`. Runtime dependencies use catalogue pins for `zod`, `@noble/curves`, `@noble/hashes`. Development dependencies are `fast-check`, `@hudson/fixtures`, `vitest`, `@cloudflare/vitest-plugin`. The scripts run `bun test test` and `vitest run --config test/workerd/vitest.eviction.config.mjs`. Object entries under `exports` give `types` and `default` the same path. String entries export the source directly.

Direct-name subpaths resolve to the same filename under `src`. `./website`, `./channel-file`, `./commerce`, `./form-answer`, `./version`, `./schema`, `./crypto`, `./ids`, `./jsonrpc`, `./codec`, `./frame`, `./header`, `./runner-spawn`, `./process-exits`, `./errors`, `./harness`, `./discovery`, `./release`, `./classifier`, `./export`, `./canonical`, `./ssp/handshake`, `./ssp/limits`, `./ssp/thread-summary`, `./inference-records`, `./trust/device-keys`, `./trust/seal`, `./personal-mail`, `./speech`, `./apple-personal`, `./spaces`, `./ssp/timing`, `./rp1/limits`, `./trust/identity`, `./hub/fields`, `./host`, `./thread-export`, `./thread`, `./capabilities`, `./compaction`, `./conversation`, `./trust/blob-relay`, `./trust/recovery`, `./mcp-elicitation`, `./mcp-prompts`.

| Other subpath | Target |
| --- | --- |
| `.` | [`./src/index.ts`](../../../packages/protocol/src/index.ts) |
| `./ssp` | [`./src/ssp/index.ts`](../../../packages/protocol/src/ssp/index.ts) |
| `./ssp/fixtures` | [`./src/ssp/fixtures/index.ts`](../../../packages/protocol/src/ssp/fixtures/index.ts) |
| `./trust` | [`./src/trust/index.ts`](../../../packages/protocol/src/trust/index.ts) |
| `./hub` | [`./src/hub/index.ts`](../../../packages/protocol/src/hub/index.ts) |
| `./inference` | [`./src/ssp/methods/inference.ts`](../../../packages/protocol/src/ssp/methods/inference.ts) |
| `./credential` | [`./src/ssp/methods/credential.ts`](../../../packages/protocol/src/ssp/methods/credential.ts) |
| `./errand` | [`./src/project/errand.ts`](../../../packages/protocol/src/project/errand.ts) |
| `./project` | [`./src/project/index.ts`](../../../packages/protocol/src/project/index.ts) |
| `./events` | [`./src/ssp/events/index.ts`](../../../packages/protocol/src/ssp/events/index.ts) |
| `./rp1` | [`./src/rp1/index.ts`](../../../packages/protocol/src/rp1/index.ts) |
| `./arbiter` | [`./src/arbiter/index.ts`](../../../packages/protocol/src/arbiter/index.ts) |
| `./rp` | [`./src/rp1/index.ts`](../../../packages/protocol/src/rp1/index.ts) |
| `./noise` | [`./src/noise/index.ts`](../../../packages/protocol/src/noise/index.ts) |
| `./bp` | [`./src/bp1/index.ts`](../../../packages/protocol/src/bp1/index.ts) |
| `./bp1` | [`./src/bp1/index.ts`](../../../packages/protocol/src/bp1/index.ts) |
| `./keeper` | [`./src/keeper/index.ts`](../../../packages/protocol/src/keeper/index.ts) |
| `./crypto/web` | [`./src/web-crypto.ts`](../../../packages/protocol/src/web-crypto.ts) |

## 3. Canonical entity and event taxonomy

The tables distinguish storage state, wire discriminators, and derived views. The order in a source union or choice list can determine decoding or display. Use the original declaration when recoding an ordered choice.

### Threads, inputs, turns, tools and approvals

| Contract | Wire names, payload and transition | Owner |
| --- | --- | --- |
| Thread identity and summary | `threadId`, `hostId`, `rev`. Kind `thread / staff / manager / chief / errand / unknown`. Lifecycle `creating / live / archived / deleted / unknown`. Residency `unloaded / loading / loaded / unloading / detached / unknown`. Placement `here / migrating_out / released / migrating_in / moved / unknown`, with separately decoded arbiter state `settled / migrating / stored / unknown`, an epoch, and optional destination. Container `ordinary / chief / project / future` has its own payload, with project member `manager / staff / side / unknown`. Title source `none / generated / user` falls back to `none`. Work kind falls back to `general`. Latest run outcome `answered / interrupted / failed / unknown` is nullable. Departure `archived / deleted / future` carries a device name. | [`threadSummarySchema`](../../../packages/protocol/src/ssp/thread-summary.ts#L115) |
| Activity | `idle`. `queued` with since/position/reason. `running` with since and streaming/tool/compacting/retrying/needsUser flags. `waiting_user` with since and approval/question/secret/plan_review/unknown. `waiting_external` with since and optional until/reason. `sleeping` with until. `suspended` with since, optional detail and reason. `failed` with at/errorClass. Future with raw kind. Suspension reasons are `user / budget / auth_required / usage_limit / crash_loop / checkpoint_overflow / sandbox_unavailable / host_pressure / host_stopping / host_paused / migrating / damaged / incompatible / unknown`. | [`activitySchema`](../../../packages/protocol/src/ssp/thread-summary.ts#L34) |
| Conversation snapshot | `v:1`, Pi identifier, conversation ID/parent/owner, ordered entries, documents, pagination and history gaps. Entries carry arbitrary textual `kind`, optional model messages, data, head, context edits and task ID. Edits are `omit` by target or `replace` with messages. The current `afterEntryId/beforeEntryId` and legacy `after/before` gap forms are both accepted. Chord opcodes `r / s / d / a / t / p / m / #` have fixed tuple shapes. Future opcodes retain JSON tuple operands. Task state `pending / running / waiting / sleeping / completing / future`. Waiting policy `failFast / allSettled / any / unknown`. Completing outcome `completed / failed / aborted / orphaned / faulted / unknown`. Blocked reason `missing_task / task_too_old / migration_failed / unknown`. | [`conversationSnapshot`, `chordUpdate`, `taskGraphSnapshot`](../../../packages/protocol/src/ssp/channels/runner.ts) |
| Owner submit and interrupt | `thread.submit` sends `thread`, `content`, optional `data.answers`, `conversationId`, `references`, mandatory `attachments`, and `whenBusy: steer / followUp`. Content is `text{text} / image{data,mimeType} / skill{name,rev}`. Attachment hash/name/mediaType/size plus optional width/height/role/source is separate. Reference `file / folder / thread / agent / project / skill` carries ordered nonempty range within the joined text's JS length and target. Submit/continue result `admitted / queued / duplicate / unknown`. Interrupt selects `run` and `keep / withdraw`, with `interrupted / not_current / unknown`. Withdrawal returns `withdrawn / already_placed / unknown`. | [`sessionCallShapes`](../../../packages/protocol/src/ssp/methods/session-calls.ts#L96) |
| Runner delivery | `InboxDelivery` maps `create` to spawn, `batch` to wake, `command_exit` to signal, `resume` to thread.resume. `DeliverItem` kinds are `input / wake / message / write / signal / answer / abort`, with request ID, sender and optional `settled` receipt. Input payload has optional numeric conversation ID, text/image-by-hash/skill parts, data with references and vault handles, uploads, required busy mode, and optional `onAbort: withdraw / keep`. Write requires an own `data` property, signal an own `value` property. Answer carries interaction ID, revision, answer ID, resolution and resolving principal/surface. Abort carries actor, optional run and conversation, and queue mode. Sender type `device / channel / thread / service / scheduler / unknown` has ID and optional approval platform/local-owner/host/channel verification. Approval platforms `telegram / slack / discord / whatsapp / imessage / github`. | [`DeliveryPayloads`, `InboxDelivery`, `DeliverItem`](../../../packages/protocol/src/rp1/deliveries.ts), [`Sender`](../../../packages/protocol/src/rp1/records.ts#L16) |
| Placement and result | RP accepts inline deliveries or `body: "payloads"` with headers that forbid embedded payload. Applied/duplicate input, wake and message return `submissionId`, `placed: run / steer / followUp` and optional review hold/ID. Write returns submission ID. Signal carries `delivered / duplicate / closed` and may have closed result. Answer carries the interaction answer result. Abort may report interrupted/not_current. Unbound invalid/closed/not_found results have no kind, optional upload_mismatch code, detail and path. | [`RpThreadDeliverParams`, `DeliverResult`](../../../packages/protocol/src/rp1/deliveries.ts) |
| Project and external steers | Project `message.deliver` binds source and target thread, project or delegation proof, text or image hash parts, data as `busMessage` or a generic JSON record without `messageId`, and `whenBusy`. `projectMessageDeliveryTarget` derives the delivery ID from message time and effect ID using `hudson/project-message-delivery/v1`. Only bus type `steer` selects that busy mode. External admission checks for a prior submission by conversation/request and can hold unverified input for owner review. Antigravity turns busy input into `followUp`. Active native external steering requires `midTurnSteer` and `steerTurn`, selects queued/placed eligible submissions, materializes attachments, preserves human verification for interactive-only mode, stops draining at the first failed steer, and records successful placements. `DriverSteerRequest` has `prompt`, optional attachments, and optional human token. `DriverTurnRequest` has prompt, trigger entry, optional attachments, memory prefix, handoff prefix and human token. | [`deliveryInput`](../../../packages/protocol/src/ssp/methods/coordination.ts#L78), [`projectMessageDeliveryTarget`](../../../packages/project/src/outbox/bus-target.ts), [External admission](../../../packages/runner/src/external/admission.ts), [`drainMidTurnSteers`](../../../packages/runner/src/external/task.ts#L620), [Driver types](../../../packages/runner/src/external/types.ts#L169) |
| Durable entries | Pi kinds `pi.user / pi.assistant / pi.system / pi.tool-result / pi.reset / pi.compaction`. Their prompt/tool/context semantics are in the pinned entry definitions and harness. Hudson entry registry kinds `hudson.input / hudson.wake / hudson.message / hudson.notice / hudson.interrupt / hudson.checkpoint / hudson.timer / hudson.run_end / hudson.compaction`. Keep their `visible` bits and catchall JSON. `hudson.input.delivery` records actual placement, with author, origin, attachments, optional request text, references, checkpoint absence and skill revisions. Wake triggers `event_batch / timer / duty` and classes `immediate / routine`. `hudson.run_end` includes exact outcomes `answered / model_error / no_model / aborted / reset / faulted / orphaned / interrupted / restart_limit / nothing_to_answer / turn_limit`, usage and optional checkpoint, memory, private recall, worker binding and files-changed facts. | [Pi durable entry definitions](../../../.reference/pi/packages/durable/src/entries.ts), [`hudsonEntries`](../../../packages/runner/src/entry-registry.ts#L150) |
| Entry notices | `context_refreshed / skill_undone / secret_stored / memory_limit / checks / interaction_answered / approval_declined / approval_expired / command_finished / timer_expired / turnover_due / turned_over / restored / migrated / migration_cancelled / rewound / forked / restored_files / restarted`. Preserve lapsed expiry, killed/finished-command details, optional blob reference versus digest form, move endpoints, rewind restore details, and restart reason `host_restart / upgrade / crash`. | [`noticeData`](../../../packages/runner/src/entry-registry.ts#L97) |
| External turn/item events | `session_bound / text_delta / thinking_delta / tool_start / tool_update / tool_end / nested_tool_start / nested_tool_end / todo_update / plan_update / usage_update / auth_recovery / error / turn_complete`. Tool updates `pending / running / sleeping / waiting`. Nested tool end `done`. Todos `pending / in_progress / completed`. Plans `proposed / approved / rejected`. External turn outcome `answered / aborted / interrupted / model_error`. Retain raw tool name, arguments, call and parent task coordinates, projected media, diff, web evidence, UI and usage fields. `thread.tool.stop` uses thread/conversation/task/call coordinates, returns `stopped / not_current / unknown`. | [`DriverEvent`](../../../packages/runner/src/external/types.ts#L192), [Projector](../../../packages/runner/src/external/projector.ts), [`sessionCallShapes`](../../../packages/protocol/src/ssp/methods/session-calls.ts) |
| Interactions and approval | View kind `question / plan_review / elicitation / decision / approval / unknown`. Status `open / answered / defaulted / expired / withdrawn / declined / cancelled / superseded / unknown`. Urgency `blocking / soon / whenever / unknown`. Resolution branches are question/decision `answered / partial` with keyed `selected / text / note / skipped` and optional memory scope, question/decision `responded` with text, question/decision/plan_review `declined`, approval `allow_once / deny / allow_always` with optional note, plan review `approve / request_changes / reject` with revision and optional feedback, elicitation `accept / decline / cancel` with optional content. Preserve form `single / multi / text / number / boolean / external / unknown`, previews `markdown / code / diff / image / unknown`, follow-up and purchase/confirmation fields. Revision-bound answer reply distinguishes success including duplicates, `already_resolved` with resolution facts, `stale` with current view, `invalid` with field errors, `forbidden / not_found`, and future failure reason. Confirm reason `payment / new_contact / email / risky / unchecked / owner_rule / unknown`. | [`interactionResolution`, `interactionView`, `interactionAnswerResult`](../../../packages/protocol/src/ssp/methods/thread-management.ts#L114), [Form answer validator](../../../packages/protocol/src/form-answer.ts) |
| Checkpoints, diff and restore | Workspace checkpoint kinds `pre_run / post_run / pre_action / pre_restore / migration / pre_remove`, success with commit/tree/seq/time/base/skipped paths or unavailable reason. Restore distinguishes restored, removed and skipped user edits, plus pre-restore ref. Binding diff is commit→commit or `worktree`. SSP additionally accepts `call / turn / thread / uncommitted` scopes, with call ID or submission ID where relevant. Changes use `added / copied / deleted / modified / renamed / type_changed / unmerged / unknown`. Compaction result `requested / deferred / applied / unknown`. Compaction reason `soft / hard / idle / cold_wake / manual / overflow`, method `ride / utility / builtin / reset / handoff` and profile `staff / reader / manager / chief / errand`. Audit checkpoint, keeper restoration provenance and context checkpoint placement have their own kinds and data. | [RP workspace](../../../packages/protocol/src/rp1/workspace.ts), [Diff](../../../packages/protocol/src/workspace-diff.ts), [Compaction](../../../packages/protocol/src/compaction.ts), [Audit checkpoint](../../../packages/protocol/src/ssp/audit-checkpoint.ts), [Keeper checkpoint](../../../packages/protocol/src/keeper/checkpoint.ts), [`preReturnPin`](../../../packages/runner/src/prompt-pin.ts#L69) |

### Project, account and outbox

| Record or action | Exact states and relationships | Owner |
| --- | --- | --- |
| Project lifecycle and replicas | Stored row `project / account` with lifecycle `setting_up / active / paused / archived / deleted`. Deletion notice's previous lifecycle excludes `deleted`. Change `insert / update / delete / unknown` sits under event's positive `seq`, `at`, `op`, `actor{seat,deviceId?}`, and rows `{t,id,v,k,row?}`. Replica result `applied / repeat / snapshot_required`. Operation receipts `applied / refused / needs_owner / future`, with known bad branches kept distinct from unknown status. Unresolved owner limits `headcount / hiring / setupPlanReviewMinutes / projectCreation / owner_fact`. | [Project SQL](../../../packages/project/src/storage/project.sql), [Project operations](../../../packages/protocol/src/project/operations.ts), [Event fold](../../../packages/protocol/src/project/fold-event.ts) |
| Chief and manager | Chief directory parts `self / organisation / hosts / capabilities / owner_settings` plus `memory`. Other chief views `registry / settings / role_library / memory / proposals / activity`, or a named project's `projectViews`. Manager create effect pins role instance/revision/generation, inputs and access, task `setup_plan_post / resume_management`, with optional recovery text for previous thread/reason/charter/memory/record. Setup plan storage `applied / waiting / withdrawn`. Recommendation keys are globally unique in the plan, and work entries can reference only listed role/goal keys. | [`chiefSnapshotArgs`, `managerThreadEffect`](../../../packages/protocol/src/project/chief.ts), [Project SQL](../../../packages/project/src/storage/project.sql), [Manager startup](../../../packages/runner/src/manager-startup.ts) |
| Staff, area and role | Staff storage `proposed / onboarding / active / paused / replacing / retiring / retired / archived / rejected`. Pause mode `finish / interrupt`. Hire result `created / needs_owner / refused`, refusal `overlap / fails_hiring_test / invalid_role / check_failed / unknown`. Claim kind `repo_path / service / external_account / connector_scope / domain / artifact / outcome`. Mode `own / contribute / read`. Role `chief / manager / staff` with duty cadence/authority/tools/reporting/memory/access and segment `per_item / on_threshold`. Role change delivery `next_run / next_segment`. Staff creation and segment start bind the exact generation. | [Project SQL](../../../packages/project/src/storage/project.sql), [Staff args](../../../packages/protocol/src/project/staff.ts), [Staff records](../../../packages/protocol/src/project/records.ts), [`roleDefinitionV1`](../../../packages/protocol/src/project/roles.ts), [Segments](../../../packages/protocol/src/project/segment.ts) |
| Work, review and run observations | Stored kind `work / onboarding / duty / handover / suggestion`. Execution `queued / running / resting / stopped / unknown`. Delivery `draft / open / delivered / accepted / superseded / dropped`. Attention `none / decision / review / replan / error / budget`. Attempt end `reported / no_report / failed / interrupted / unknown`. Work overview precedence `needs_owner / error / ready_for_review / recently_done / paused / running / queued / waiting` uses first matching condition. Review record `pending / ready / accepted / superseded`. Evidence review `respond / dispute`. Event projection separately uses ordered `workOverviewGroups`. Run observations `started / ended` with exact bind/revision, final bit, timing, outcome and usage/refinement rules. | [Project SQL](../../../packages/project/src/storage/project.sql), [`workOverviewGroup`, `projectRunObservedArgs`](../../../packages/protocol/src/project/work.ts), [Evidence proofs](../../../packages/protocol/src/project/report-proof.ts) |
| Board, bus and commands | Board kinds `decision / change / finding / question / proposal / note / consultation / position`. Bus types `owner_message / hire / assignment / request / follow_up / steer / stop / question / answer / decision_answer / report / notice / handoff / unknown`. Authority `owner / chief / manager / peer / hudson / outside / unknown`, depth 0/1. SQL message state `accepted / held / routed / delivered / consumed / failed / unknown`. Wire receipt accepts `routed / delivered / consumed / failed / unknown` and/or terminal settlement `completed / aborted / failed / withdrawn` with acted bit. Command kind `assign / follow_up / steer / rebrief / stop / charter_notice / correction`, state `accepted / delivered / consumed / superseded / rejected`, optional context revision and target run. Preserve stale-target command/message/thread/run and acknowledgement command/context revision. | [`busMessage`](../../../packages/protocol/src/project/records.ts#L255), [Bus args](../../../packages/protocol/src/project/bus.ts), [Charter](../../../packages/protocol/src/project/charter.ts), [Project SQL](../../../packages/project/src/storage/project.sql) |
| Decisions, consultations and presentations | Request category `method / priority / preference / direction / owner_fact`. Stored category adds `owner_limit`. Authority `owner / manager`. Stored decision state `open / answered / defaulted / withdrawn`. Form resolution `answered / partial / answered_by_manager / defaulted / responded / declined / withdrawn / unanswered`. Consultation round 1/2, withdrawal by decision ID or original question request, holder-specific routing. Presentation detail `routing_receipt / staff_reference / work_item_reference / report / needs_you / memory_receipt / project_proposal / role_proposal / setup_plan / fyi`. Small envelope accepts future kind and fallback. Status report card `report / incident / fyi`, with `no_change` also in SQL. Proof badges `in_progress / verified / unverified`. | [Decision forms](../../../packages/protocol/src/project/decision-form.ts), [Consultation](../../../packages/protocol/src/project/consultation.ts), [Presentation](../../../packages/protocol/src/project/presentation.ts), [Reports](../../../packages/protocol/src/project/report.ts), [Project SQL](../../../packages/project/src/storage/project.sql) |
| Role grants and memory | Grant `iss` host, `proj` project or account, `sub` thread, `seat` manager/chief/staff, `gen`, `epoch`, `iat`, `exp`, with `staff.v1 / manager.v1 / chief.v1`. Memory scope/seat and version matter to preference, citation, apply, and hard-forget transfer. Canonical memory `profile / preference / decision / knowledge / lesson` is distinct from legacy categories, maintenance operations, and a private recall receipt. These exact vocabularies appear in section 4. | [`projectGrantClaims`](../../../packages/protocol/src/project/records.ts#L540), [Memory](../../../packages/protocol/src/project/memory.ts), [Memory transfer](../../../packages/protocol/src/project/memory-transfer.ts) |
| Project outbox | Effect kinds `thread_create / budget_edit / deliver / signal / wake_set / wake_clear / grant_issue / grant_revoke / subscription_set / notify_owner / registry_update`. Stored state `pending / dispatched / confirmed / unknown / failed`. Selection gates concurrent work by target plus earlier `(op_seq,rowid)` among pending/dispatched/unknown, with per-source hook setup and per-kind owner exceptions. The selection branches also scope staff lifecycle, subscriptions, control, signals, memory, reports and notices, event batches, lifecycle, vendor/MCP hook setup and channel delivery. Exact `ProjectEffectCall` is request ID, optional creation time, target and payload. `EffectFailure` adds effect, reason and unknown/failed outcome. Runner-side outbox uses its own task/document and ledger. | [`projectEffectKinds`, `ProjectEffectCall`, `projectEffectSelection`, `projectEffectStore`](../../../packages/project/src/outbox/store.ts), [Project SQL](../../../packages/project/src/storage/project.sql#L273), [Runner outbox](../../../packages/runner/src/thread-outbox.ts) |


### Hub transport, placement and ingress

The `kind` on a binary frame is a TypeScript projection of its byte discriminator. The `t` on a JSON control frame is on the wire. Keep the two catalogues independent. The binary decoder uses direction for the two overloaded codes.

| Byte | Binary frames and payload | Direction or framing |
| --- | --- | --- |
| `01` | `HELLO` header with v1, account, 43-character nonce, time, advertised limits, optional relay availability | Remaining bytes are header JSON. |
| `02` | `OPEN{rid,target}` or `OPEN_FOR_PEER{rid,principal,principalKind}` | To hub versus to peer. |
| `03 / 04 / 05 / 06` | `OPENED{rid}`, `REFUSED{rid,reason}`, `DATA{rid,record}`, `CLOSE{rid,reason}` | Refusal byte 1–5, DATA raw record, close reason byte. |
| `07 / 08` | `AUTH{signature}`, `READY{header}` | Raw 64-byte ES256 signature. READY JSON includes head, dirRev, attestations, optional watchers/live interval and pending mail/dependents. |
| `10 / 11` | `DIR_SUB{header}`, `DIR_SNAPSHOT{header,shells}` | Subscription can request a starting rev, watching and key epochs. Snapshot length-prefixes header before uncounted shells. Includes principals, counts, optional key epochs and sandbox losses. |
| `12 / 13 / 14 / 15` | `DIR_CHANGES{dirRev,shells}`, `DIR_PUT{put,shells}`, `DIR_LIVE{live}`, `WATCHERS{count,liveEvery}` | Uncounted shells. DIR_PUT has batch cap. Live body is raw. |
| `16 / 17 / 18` | `DIR_PAGE{host,before,thread,limit}` or `DIR_PAGE_REPLY{shells,remaining}`. `DIR_ACK{put}`. `DIR_CHANGES_WITH_EPOCHS{dirRev,keyEpochs,shells}` | Page request to hub versus reply to peer with counted shells. Epochs counted, positive and increasing. |
| `20 / 21 / 22` | `MAIL_PUT{host,requestId,thread,sealed}`, `MAIL_ITEM{seq,requestId,sealed}`, `MAIL_ACK{requestId,status}` | MAIL_PUT permits an empty thread. Oversized sealed payload returns a request-aware codec error. Status byte 0–5. |
| `30 / 40` | `PUSH{header,sealed}`, `EV_OFFER{seq,drafts}` | Sized JSON header with bounded raw sealed body. Event offer has counted, sized drafts and separate count, item and frame limits. |

Source for byte order, field types and exact bounds is [`layouts`, `hubKinds`, `decodeHubFrame`, `encodeHubFrame`](../../../packages/protocol/src/hub/binary.ts). A shell prefix carries thread/subject, host, rev, epoch, class, sort minute, key epoch, tkid, key wrap and sealed body. An empty sealed body is a tombstone with a required destination field, which may be empty. The class byte is 0–2 in the binary relay. The version-1 archive uses a separate class bound of 0–4. [Binary shell](../../../packages/protocol/src/hub/binary.ts#L117), [archive fields](../../../packages/protocol/src/hub/account-archive.ts#L19).

### Hub JSON controls

| Family | Complete discriminator set and payload relationships |
| --- | --- |
| Account and membership | `account.erase.log / account.erase / principal.retired / log.head`. Erase notice carries a signed intent and the log chunks carry its request ID, head and entries. `account.erase.receipt` is a separate schema. Log head carries bounded entries and attestation list. |
| Change watch and presence | `change.watch.nudge / presence / focus / presence.report`. Host presence reports online/time/last close. Focus uses nullable thread plus visibility. Presence report falls back to `locked` for future state. |
| Mail | `mail.result / mail.drop / mail.drop.result / mail.pending`. Mail staging result `stored / duplicate / full / too_large / delivered / expired / withdrawn` falls back to `full`. Drop result `withdrawn / in_flight / missing / forbidden / unavailable / unknown`. Mail.pending lists at most eight thread IDs. |
| Push | `push.subscribe / push.unsubscribe / prefs.set / notify.result / banner`. Subscription kinds `webpush / apns / fcm`. Each has its own endpoint and provider-specific fields. Result statuses `sent / suppressed / no_subscription / failed` fall back to `failed`. Banner may carry a bounded sealed body. |
| Moves | `migration.plan / migration.plan.result / migration.begin / migration.verified / migration.commit / migration.cancel / migration.activate / migration.activated / thread.placement / thread.moved / thread.reclaim / thread.adopt / sandbox.resume`. Plan returns blockers, warnings, byte and file counts, left-behind paths/reasons and optional destination report. Begin covers source, nullish target and deadline. Verified and commit bind the manifest digest. Commit may carry resealed mail, verifier or blob identity. Activation/activated carry new epoch and issued head. Reclaim carries confirmed loss, adopt distinguishes `verified_copy / stored`. Sandbox resume binds host and expected epoch with optional boot proof, restored snapshot, request ID and `applied / replayed / rejected` outcome. |
| Pair, callback and generic errors | `pair.commit / pair.nonce / pair.join / pair.welcome / pair.cancel / pair.expired / oauth.code / quota / error`. Preserve pairing nonce, MAC and public-only P-256 coordinates. Quota kind `daily_cap / frame_rate / storage` falls back to storage. Error code is open text, with an additional address/epoch/host requirement for `stale_owner`. |
| Forwarded commerce, events and hooks | `commerce.key.put / ev.ack / ev.groups / ev.groups.ack / hook.put / hook.rotate / hook.delete / hook.rules.put / hook.health.get / hook.health.result / ev.source.metrics`. |
| Forwarded listener and channel | `ch.listener.manager.lookup / ch.listener.manager.result / ch.listener.ready / ch.listener.status / ch.listener.event / ch.listener.parsed / ch.listener.invoke / ch.listener.result / ch.listener.raw / ch.listener.delivered / ch.listener.bind / ch.listener.unbind / ch.listener.ack / ch.listener.send / ch.listener.file.part / ch.listener.file.send / ch.listener.file.next / ch.in / ch.in.ack / ch.out / ch.out.ack / ch.ledger.metrics / ch.answer / ch.prefs`. |

See [`hubControlFrame`, `forwardedHubControlTypes`, `decodeHubControl`, `encodeHubControl`](../../../packages/protocol/src/hub/controls.ts). The owned and forwarded paths check public fields. Forwarded frames keep the original raw JSON text, including whitespace and unknown fields. Encode rechecks that text and the claimed tag. Channel `ch.out` can carry card/card.owner/card.resolve or mirror `stream.open / stream.delta / stream.close / post`. Card ack states are `queued / sent / unavailable`. Mirror state is open text. Ledger states are `queued / sending / sent / abandoned`, and source metrics are `duplicate / verification_failed`. Channel agent tool union is `read / status / contact / handoff`. [Card](../../../packages/protocol/src/hub/channel-card.ts), [Mirror](../../../packages/protocol/src/hub/channel-output.ts), [Channel tools](../../../packages/protocol/src/hub/channel-tools.ts).

The placement row is `settled / migrating / stored`. Migration phase `intent / verified` is independent, with optional second deadline/overdue at the wire edge. `placementFrame` adds activation only for settled project rows. For stored rows it emits null host plus optional custodian and blob key. For verified moves it forwards the manifest and overdue data. The arbiter also accepts internal `migration.deadline` (first/second), `migration.source-status`, `placement.register` and dependent `sandbox.lost`. Arbiter result `applied / replayed / rejected`. Rejection `invalid / wrong_state / not_authorised / stale_owner / fenced / conflict / missing_export / manifest_mismatch / early_deadline`. Arbiter effect kinds `schedule_deadline / clear_deadlines / ask_source / notify_owner / activate / moved / retarget / release_held / delete_export / sandbox_attention / dependent_epoch`. [Placement records](../../../packages/protocol/src/arbiter/records.ts), [`arbiterTransition`](../../../packages/protocol/src/arbiter/index.ts), [`placementFrame`](../../../packages/protocol/src/hub/placement-frame.ts).

SSP `move.prepare / move.verify / move.transfer / move.status` use address, signed manifest and separate destination checks. Forwardable delivery kinds are `input / message / answer / signal / batch / write / abort / command_exit / resume`. Preserve JSON payload, request ID, typed sender and channel platform, interactivity, tier `owner / work / duty / recovery`, schedule and optional settled receipt. Transfer attachments use `begin / part / end`. Status role `source / destination / unknown`. Project `project.move / project.move.stage / project.move.adopt` are a separate home epoch contract. [Thread move](../../../packages/protocol/src/ssp/methods/move.ts), [Project move](../../../packages/protocol/src/ssp/methods/project-move.ts).

Ingress is implemented in Hub and exported in adjacent SSP event contracts. The binary offer is opaque to the codec. Event ingress owns draft identity, payload and source verification, holding and grouping. Group states `open / snoozed / assigned / resolved / muted`, wake classes `immediate / routine`, severity 1–5. Enrolled hook operations `route / mint / shared / observe / apply` bind a target scope and epoch in `enrolledHookRequest`. [Hub ingress](../../../packages/hub/src/ingress/route.ts), [SSP events](../../../packages/protocol/src/ssp/events/index.ts), [Enrolled hook control](../../../packages/protocol/src/ssp/events/hook-request.ts).


## 4. Parity-critical inventory

### Shape, version and identity rules

- `stored(shape)` is a loose Zod object with unknown fields retained. `args(shape)` is strict and rejects unknown keys. Ordinary `z.object` strips unknown keys. An explicit `catchall(z.json())` keeps JSON extension fields and validates their values. Preserve nesting and constructor choice. A stored outer record can contain strict children or strip-mode children, and spreading `.shape` into a different constructor changes the policy at that level. `projectQuestionResolution` deliberately transforms per-field answers to keep only present normalized fields. The catalogue guard follows lazy schemas and schema definitions, rejects an unregistered object or closed Zod enum, and forbids `args()` in the record role. Zod is configured with `jitless: true`. [Shared schema constructors](../../../packages/protocol/src/schema.ts), [Project question resolution](../../../packages/protocol/src/project/decision-form.ts#L92).
- `openEnum` accepts any string. It decodes known strings to `{value: known, raw}` and unknown strings to `{value: fallback, raw}`. Encode uses `raw` and rejects a disagreement with the interpretation. Schema export exposes both the known list and fallback metadata. Some unions keep a closed set of literal branches and admit future strings through a refined, disjoint branch. Examples are `activitySchema`, task status, `operationReceipt`, and `interactionAnswerResult`. Preserve which future values retain extra fields, which fields are open strings, and which malformed known variants fail. [Schema](../../../packages/protocol/src/schema.ts#L19), [Receipt](../../../packages/protocol/src/project/operations.ts#L33), [Task states](../../../packages/protocol/src/ssp/channels/runner.ts#L97).
- `decodeHeader` defaults to forwarding. The forwarding path validates the original object and keeps unknown fields. The consuming path constructs known keys and filters `trace`, `freshFromHead`, and `accountHaltProof` by negotiated features. Unknown header tags return undefined. Missing `t` or a known `res` with an invalid `ok` discriminator throws. Preserve the `hello / sub / snap / upd` schemas from session, and `ack / unsub / end / call / res / cancel / part / pack / ping / pong / bye` from the header table. All `call` optional proofs and request identity remain separate. The `delegationTraceParent` schema requires nonzero trace and parent IDs. [Header](../../../packages/protocol/src/header.ts), [Session](../../../packages/protocol/src/ssp/session.ts).
- SSP is major 1, minor 2, minimum minor `max(0, 2 - 2)`. Negotiate the highest supported overlap with safe integer bounds and reject a different major. `rpVersion` is `1.0`, Hub WebSocket subprotocol is `hudson.hub.v1`, incompatible close code is 4426. `RecordVersion` orders epoch first, then revision. `nextRev` takes the greater of `rev + 1` and injected time and fails without a strictly advancing safe integer. SemVer comparison uses three bigint components, numeric prerelease identifiers before text, release after prerelease and no build metadata ordering. An identifier made of digits cannot have a leading zero. [Version rules](../../../packages/protocol/src/version.ts).
- ID validators retain case/alphabet and nominal brand. `requestId` is UUIDv7. `mig_` is a hyphenated v7 UUID pattern with mixed hex case allowed. `p_` is 20 lowercase base32 characters. `acct_`, `host_`, `eg_`, `eb_`, `prof_`, and `msg_` use 26-character lowercase base32. The remaining ID schemas use the uppercase Crockford ULID form with first character 0–7. Some wire routes accept an unbranded nonempty request ID, text action ID, zero cursor or empty mail thread where others use the branded validator. `derivedKeyDigest` writes a big-endian u32 length before each field, hashes the concatenation, and `derivedKey` truncates lowercase base32 to 26. [Identifier fields](../../../packages/protocol/src/ids.ts#L17), [Cause keys](../../../packages/protocol/src/web-crypto.ts#L67).
- Preserve request identity by declaration. `method` requires mutating typed params containing a branded request ID. `headerMutation` parses it from the header. `callRefMutation` uses thread/call identity for effects, while `apps.request` methods other than `tools/call` return only params. `registry` rejects duplicate names and declarations outside its constructors. `forwardingTransports` runs thread operations SSP→RP, commerce identity RP→SSP and app request SSP→BP. `sharedMethodRoutes.answeredByDaemon` pins SSP/RP/BP schema aliases for MCP, secrets, projects, export, diff, prepare, checkpoint and restore. The declared mutation flags can differ between transports, as for `thread.prepare`. [Registration](../../../packages/protocol/src/jsonrpc.ts), [Routes](../../../packages/protocol/src/forwarding.ts).
- `exportSchemas` walks object or Map entries, tracks active ancestry for cycles, caches conversions by Zod object identity, and clones reused JSON schemas for distinct output paths. It exports input schemas with draft 2020-12 and cycle references. `classifySchemas` ignores its named annotation fields, compares union branches by equality before matching optional-compatible changes and discriminators, and regards added optional fields, supported open-enum additions and added union branches as compatible. Removal, change in required membership and other validator constraints are breaking. This schema-diff convention is distinct from model parity. A changed `.describe()` can pass the classifier and still change agent behavior. [Schema export](../../../packages/protocol/src/export.ts), [Classifier](../../../packages/protocol/src/classifier.ts).

### Persistence, prompts and context

- Runner creation admits an ordinary-thread-only verified affiliation with digest and excludes concurrent reserved manager/staff/scheduled records. Manager creation must bind the reserved thread and inference pin. A scheduled/errand record requires matching thread ID/kind and inference and excludes manager/staff creation payloads. Scheduled role documents carry revision, optional instance ID, role digest and exact instructions. Preserve manager setup/recovery and staff role pin/task/document wiring. [`RunnerCreatePayload`](../../../packages/protocol/src/runner-spawn.ts#L43), [Manager setup](../../../packages/runner/src/manager-startup.ts), [Staff role document](../../../packages/runner/src/staff-role-document.ts).
- Keep model-facing tool schema text byte-for-byte, including `.describe()`, `.meta()`, key names, field order, examples, defaults, formatting, validators' visible errors and schema descriptions supplied by role definitions. Follow `projectToolRead` and `projectToolCall` into `readFields`, `operationFields` and role-bound runtime operations. Follow `errandBrief`, `reportFileArgs`, `workBrief`, `memoryApply`, `memoryReadArgs`, `memoryWriteArgs`, `memoryPageDraft`, consolidation, MCP prompt routes, personal mail, Apple, Spaces and website schemas for the tool text at each declaration. Some max lengths are JSON Schema metadata only, while others count JS units, Unicode code points or serialized JSON. Keep their current distinction. [Staff tools](../../../packages/protocol/src/project/staff-tools.ts), [Operations](../../../packages/protocol/src/project/operations.ts), [Records](../../../packages/protocol/src/project/records.ts), [Errand tool](../../../packages/protocol/src/project/errand.ts), [Memory tools](../../../packages/protocol/src/project/memory.ts), [Consolidation](../../../packages/protocol/src/project/consolidation.ts), [Spaces](../../../packages/protocol/src/spaces.ts), [Website](../../../packages/protocol/src/website.ts).
- Runtime prompt composition uses prompt pins, role text, injected memory and context, tool definitions and Pi's durable transcript. `ConversationTranscript` applies positional definitions and context edits. `GenerationTask` owns generation, prompt/steer and tool ordering. `preReturnPin` stages checkpoint placement and handles overflow, missing recovery and changed selection. Follow `observeCheckpointReceipts` for recovery after a placed checkpoint, and `compactionEntryData` for the persisted display/provenance shape. Compaction keeps `method`, both token counts, `compactionEntryId`, `trigger`, and `summaryTokens`, while `profile`, `reason`, and nullable credits may be absent in entry data. Preserve historical summary/head representation and placement relative to the retained tail. [Pi transcript](../../../.reference/pi/packages/durable/src/harness/transcript.ts#L51), [Pi generation](../../../.reference/pi/packages/durable/src/harness/generation.ts#L184), [Prompt pin](../../../packages/runner/src/prompt-pin.ts), [Checkpoint receipt recovery](../../../packages/runner/src/checkpoint-receipts.ts), [Compaction](../../../packages/protocol/src/compaction.ts).
- Preserve host-derived model availability and the resolver's exact precedence. Explicit unknown harness returns an unavailable passthrough and its current explanation. Explicit harness wins over inference. Otherwise OpenAI shorthand may use Codex when Pi is unavailable and Codex usable, and configured preferred order applies only absent implied/explicit harness. Host rows win by canonical slug before fallbacks. Match exact slug, trailing effort-stripped exact, family/version, family/latest, version across models, harness default alias, then raw passthrough. Explicit effort wins over shorthand. Version tie-break is tuple, specificity, suffix effort rank, then locale order. Synthesis can retain an explicit future version. Prompt summary preserves input host order, prints ready/unprobed with up to three highlighted models, and joins entries with a semicolon and space. Catalogues, model windows, efforts and ordering are the source constants `OPENAI_DEFAULT_MODELS`, `CLAUDE_DEFAULT_MODELS`, and `ANTIGRAVITY_DEFAULT_MODELS`. [Harness model resolver](../../../packages/protocol/src/harness-models.ts#L860), [Prompt summary](../../../packages/protocol/src/harness-models.ts#L1088).
- Keep account/project operations' request and version checks, inherited access revision and optional null controls. `foldProjectEvent` returns the exact existing snapshot for a repeat and demands a replacement on sequence gap, paged view, unknown change kind, changed project charter revision, truncated claims or unrecognized row/table. It version-guards row changes, strips the area-active marker from displayed claims, compares latest update by time/ID, and maintains open decisions, nonterminal work and attention counts. It treats goal, board post/channel/subscription, command, message log, report, staff event, op receipt, outbox and artifacts as unaffected by the base view. `projectReadPage` advances through incomplete fragments only. `projectReadRows` streams the complete continuation. Both require contiguous base64 offsets, positive bounded parts, fatal UTF-8, object JSON, a progressing cursor and rejection of an incomplete row. [Replica fold](../../../packages/protocol/src/project/fold-event.ts), [Paginated reads](../../../packages/protocol/src/project/read-rows.ts).
- Work defaults and refinements carry user-visible consequences. Keep acceptance's 30 items, unique IDs, and 32,000-code-point serialized JSON bound. Keep work brief's shared 32,000-code-point budget. Role mandates' list bounds. Duty rungs 1–5 and staff review ladder steps 1–7. A run observation requires unique trigger/model usage rows, cached input no greater than input and failed requests no greater than requests. A changed revision needs work item and exact head. End requires `final: true`, outcome and non-regressing end time. Evidence targets exactly one work item or duty. A role charter patches via JSON Pointer, allows exactly add/replace/test/remove/copy/move with their own value/from fields, and targets next run or segment. Model, wake and limits use prefaults, with standard class, empty subscriptions, 15-minute batch, and stop thresholds 3/5. [Work](../../../packages/protocol/src/project/work.ts), [Role definition](../../../packages/protocol/src/project/roles.ts), [Duties](../../../packages/protocol/src/project/duties.ts).
- Preserve authority and provenance for decision answers, default deadlines, per-field answer sources, actionable push buttons and resolved interaction receipts. Project forms allow 1–4 unique keys, with 2–4 unique choice values for choice fields, at most one recommendation, previews only for single-choice, defaults restricted to an offered value and placeholders only for text. Ordinary form answer validation enforces membership, multiplicity, distinctness, custom text and required answers. Skipped fields are partial and cannot contain text or selection. The validator's exact messages and assignment order matter when a field violates more than one rule. [Project form](../../../packages/protocol/src/project/decision-form.ts), [Answer validation](../../../packages/protocol/src/form-answer.ts).
- Preserve memory categories and display labels, alias normalization (trim/lowercase then known/category alias, else knowledge), account-only `profile`, privacy and revision/provenance per scope. The write tool requires IDs for cite, otherwise forbids IDs and requires a nonempty reason. Wiki pages require compiled text or a timeline line, with null distinct from omission for conflict note. Retrieval defaults to search/word, limit 20 and offset 0. Private recall requires a recognized tool (`memory_read / account_snapshot / project_snapshot`) and parsed receipt with `privateRead: true`. Retire and hard forget have different effects. Hard forget transfer registers or completes a job using scope plus hashed coordinates and a nonnegative event timestamp supplied by the caller. Consolidation uses separate proposal/verification contracts and currently retains a legacy-only category list for its nested change. [Memory](../../../packages/protocol/src/project/memory.ts), [Memory apply](../../../packages/protocol/src/project/records.ts#L367), [Transfer](../../../packages/protocol/src/project/memory-transfer.ts), [Consolidation](../../../packages/protocol/src/project/consolidation.ts).

### Byte compatibility, custody and recovery

- Envelope flags 0/1/2 map to none/deflate-raw/zstd. The canonical header length varint is bounded at five bytes. Reject oversized messages, malformed or non-object headers, unsupported flags, noncanonical or truncated length and oversized decoded bodies. Decode borrows the original body bytes and shares the empty buffer. The framed stream adds a four-byte big-endian length. `pushFirst` reports consumed bytes, `pushBorrowed` provides callback-lifetime bytes and explicit retained ownership, and `finish` rejects a partial frame. Preserve oversized-frame, closed-stream, CRLF and line limit behavior in `JsonLineDecoder`. [Envelope codec](../../../packages/protocol/src/codec.ts), [Stream frame codec](../../../packages/protocol/src/frame.ts).
- Hub unsigned varints accept safe integers, enforce canonical bytes and reject overflow. Strings reject unpaired surrogates at encode and invalid UTF-8 at decode. `HubReader.bytes` creates a view and `relayData` changes one route byte in place. Preserve paid/free keepalive 25,000/45,000 ms and relay floor 50/250 ms, directory polling 2,000/5,000 ms, route pool 64 and max route ID 127, record 65,535 bytes with 16-byte overhead, event draft 65,536, offer and mail item 262,144, event count 500, directory batch 50, epochs 4,096, push body 2,048, 8,192 notifications and 240 body code points. Close codes `protocol=4400, authentication=4401, revoked=4403, keepalive=4408, replaced=4409, version=4426, quota=4429`. Free allowance handles raw or decoded `daily_cap`, defaults to next UTC midnight only when until is missing/undefined, ignores invalid/past until, and retains the largest pause for each origin/account. [Hub fields](../../../packages/protocol/src/hub/fields.ts), [Limits](../../../packages/protocol/src/hub/limits.ts), [Free allowance](../../../packages/protocol/src/hub/free-allowance.ts).
- Canonical JSON validates the plain JSON data model, forbids cycles, accessors, array holes and custom serialization, and uses the vendored canonical serializer. Signature bytes use NUL between the domain and canonical JSON. ES256 uses raw 64-byte signatures on the wire, with strict DER conversion at the named boundaries. Domain, AAD composition, key coordinate format, base64url canonicalization, scope and associated identity are part of the contract. Public Hub and profile records inspect strings and object property names recursively for JWT-shaped content, including fields preserved by loose decoding. [Canonical bytes](../../../packages/protocol/src/canonical.ts), [Public-field guard](../../../packages/protocol/src/public-inference-fields.ts), [Inference records](../../../packages/protocol/src/inference-records.ts).
- Mail auth binds canonical unsigned fields to the signer and HPKE `hudson/mail/v1` AAD to account/host/request ID. It checks seal size, membership/revocation/expiry, exact signature and canonical fields, allowed device versus host method, request binding, issue time and max age, thread coordinates, optional halt proof through SSP and special signed profile tombstone verification. Device methods are `thread.submit / interaction.answer / thread.interrupt / thread.withdraw / thread.visit / thread.archive / inference.profile.tombstone / host.config.apply`. Host methods are `control.halt / message.deliver / host.config.apply / policy.settings.put`. For message delivery the address thread must equal target thread. Dispatch uses the same authorization path and an idempotent `dispatchOnce`. ACK `0` applied, `1` duplicate, `2` expired, `3` forbidden, `4` already resolved, `5` invalid. Seven-day age rejects strictly older commands. Reseal changes destination binding while preserving the signed plaintext and clears temporary plaintext. [Mail command](../../../packages/protocol/src/hub/documents.ts#L69), [Mailbox](../../../packages/protocol/src/hub/mailbox-envelope.ts), [Allowed methods](../../../packages/protocol/src/ssp/mail-methods.ts).
- Thread push uses the thread key with account/notification/thread AAD. The sealed ID and thread must match. The push wrapper checks kind/project, binds answer IDs in exactly header order, requires a branded interaction ID for actionable answers and checks uniqueness/choice alignment. Account push uses `hudson/account-notification/v1`, bound account/header, verifies a host or delegated signature, requires absent header thread, null plaintext thread and absent answers, matches expiry, and clears opened/signed temporary bytes. Delivered push accepts stringified or object header and empty/null legacy thread, checks identity and canonical base64url, maps high→urgent and low→normal, clamps expiry, preserves optional resolution and pairs actions by position. [Thread push](../../../packages/protocol/src/hub/notification-seal.ts), [Account push](../../../packages/protocol/src/hub/account-notification.ts), [Delivered push](../../../packages/protocol/src/hub/delivered-push.ts).
- Enrollment and erasure preserve signed placement, head and principal ownership. First attach verifies `hudson/first-attach-placement/v1`. A proof matches a verified row by resource/source/epoch/manifest, or a settled adopted row by predecessor epoch and blob key without previous host. Archive and locator optionally accept legacy missing owner and require owner/account equality when included. Locator supplies account owner for legacy input. Erasure uses `hudson/account-erasure/v1`, exact chain head, unrevoked unexpired admin device and request-bound signature, with 2,000 ms host and 60,000 ms sandbox grace. The native erasure log is v1. The enrolled host retirement client matches returned host/thread/epoch/request ID before accepting a thread receipt, and matches host before accepting list/departure results. [First attach proof](../../../packages/protocol/src/hub/first-attach.ts), [Archive](../../../packages/protocol/src/hub/account-archive.ts), [Locator](../../../packages/protocol/src/hub/documents.ts#L17), [Erasure](../../../packages/protocol/src/hub/account-erasure.ts), [Host departure](../../../packages/protocol/src/hub/host-departure.ts).
- Move/export retains proof, writer and placement epochs, versions, stable state files and checksums, live delivery coordinates, deadlines, requester idempotency and staged placement. `hudson.thread-export/1` uses `thread.sqlite`, source host/placement/writer epochs and compatibility pins, DB length/hash/schema/page/journal/head/sequence/counts, blobs, requirements and agent tools/extensions/model class. Quiesce modes `idle / parked / boundary / forced`. Carry parked and interrupted tasks, queued input, next wake, stopped commands and optional custody proof. Preserve the parked-task omission of an absent tool, the distinction between nullable and optional custody account/placement fields, and owner-direct-local paths and archive limits (8 MiB manifest, 100,000 parts, 1 TiB total). Destination negotiation and staging still use the SSP move and project-move methods. Persisted project handoff fences are in `releaseProjectMove` and its reservation/adoption tables. [Thread archive](../../../packages/protocol/src/thread-export.ts), [Move](../../../packages/protocol/src/ssp/methods/move.ts), [Project move persistence](../../../packages/project/src/move/storage.ts).
- Preserve inference record v1 and its public and private representations. `profilePublic` and `profileEntry` run the public-field codec. Local `sessionRecord` carries Bearer credential state, sorted unique scopes, positive generation, pending refresh and up to four refused refresh digests. First sign-in has no prior registration and every attempt expires exactly 600,000 ms after creation. Transfer admits generation 1 and matching profile, issuer, client and subject. Strict replay uses route replay, strict mode and `liveFallback: false`. Pins contain service tier standard, prefix epoch/cache key and optional pending selection. Signed profile tombstones bind account and tombstone. [Inference records](../../../packages/protocol/src/inference-records.ts).
- Release verification signs original validated release/feed records and therefore includes unknown stored fields. Manifest and feed use different signing domains. Public Ed25519 JWKs and raw 64-byte signatures are checked, and key rotation accepts any valid configured verification key. Rollout uses first four big-endian bytes of SHA-256(host) and switches after the start timestamp. It returns the previous release when the host falls outside the rollout. Keep catalogue discovery, immutable digest-pinned keeper versions and distinct installer exit causes. [Release](../../../packages/protocol/src/release.ts), [Discovery](../../../packages/protocol/src/discovery.ts), [Installer outcomes](../../../packages/protocol/src/process-exits.ts).


### Local, host and agent tool contracts

| Boundary | Preserve |
| --- | --- |
| Capabilities | `capabilityList` and `capabilityItem` resolve to SSP's `capability.list`. Kinds `skill / mcp_server / website_operation / oauth_grant_group`. Scope `bundled / owner / project / role / thread / workspace / mcp`. Auth mode `oauth / client_credentials / ema / bearer / none`. State `configured / probing / connecting / ready / degraded / auth_required / failed / idle_stopped / unknown`. The SSP declaration owns the remaining payload, secrets, payments and pairing methods. [Capabilities](../../../packages/protocol/src/capabilities.ts), [SSP capabilities](../../../packages/protocol/src/ssp/methods/capabilities.ts). |
| Speech | `speech.transcribe` is read-only. Keep the 12 MiB audio cap, optional language/MIME, the unavailable or text/language/segments union, and arbitrary future reason strings. Capability reasons `whisper_missing / model_missing / ffmpeg_missing / speech_model_unreadable`. Transient reasons `decode_failed / whisper_failed / empty_audio / busy / timeout / invalid_speech_result / speech_processing_failed`. [Speech](../../../packages/protocol/src/speech.ts). |
| MCP, channel files and mail | Preserve `mcp.prompts.list / mcp.prompts.get / mcp.complete`, the transport-specific removal of `viewId`, call-bound elicitation, the private-field decision and returned secret handles. Channel attachments `image / file / audio / voice / video` retain hashes and staged R2 keys. Personal mail supports Microsoft collection kinds mail, calendar and contacts, Gmail and IMAP reads, SMTP/Gmail/Microsoft sends and request-bound mutations. `personal.mail.call / personal.mail.cancel` yield result/failed frames. Connection state `needs_sign_in / connected / identity_mismatch`, send state `submitted / unknown`. Preserve CR/LF/NUL subject rejection and provider-specific pagination/identity. [MCP prompts](../../../packages/protocol/src/mcp-prompts.ts), [Elicitation](../../../packages/protocol/src/mcp-elicitation.ts), [Channel staging](../../../packages/protocol/src/channel-file.ts), [Personal mail](../../../packages/protocol/src/personal-mail.ts). |
| Apple personal | `apple.status / apple.calendar.list / apple.calendar.create / apple.reminders.list / apple.reminders.write / apple.contacts.search / apple.notes.search`. Write states `completed / unknown` and unavailable reasons/detail are independent. Reminders create requires title, complete needs ID or title. Preserve trimmed strings and timestamp offset requirements. [Apple method shapes](../../../packages/protocol/src/apple-personal.ts#L256). |
| Spaces | `spaces.list / spaces.get / spaces.create / spaces.update / spaces.query / spaces.mutate / spaces.delete`. Rendering `ui_spec / html`. Templates `tracker / comparison / itinerary / blank`. SQL bind values string, number or null. Keep mutation flags, query and mutation length/bind limits, query truncation and row count, initial schema/seed options and null clears of spec, HTML, refresh link and as-of. [Spaces method shapes](../../../packages/protocol/src/spaces.ts#L64). |
| Website and commerce | Demonstration `navigation / click / fill / check / select` is loose and may include redaction/sensitivity annotations. Program v1 steps `navigate / click / fill / check / select / login / code / card` are strict, with literal/slot/template value references. Jobs `accepted / queued / running / recovering / awaiting_input / needs_action / cancel_requested / canceled / failed / succeeded`. The program preserves origins, operation schema, exact submit/hold/confirm/reconcile coordinates, output selectors and effect/payment metadata. Commerce profile URLs and continuation are HTTPS. The latter rejects embedded credentials. Preserve signature/profile, handoff and conversation/run/entry-bound cart undo coordinates. [Website](../../../packages/protocol/src/website.ts), [Commerce](../../../packages/protocol/src/commerce.ts). |
| Connector relay and GitHub | Connector callback is original nonempty `?query` preserved as UTF-8 under `hudson/oauth/v1`, account/host/state AAD and canonical unpadded base64url. Lifetime constant 600 seconds. Dynamic relay uses the raw 43-character state. Fixed-state decoder returns the full `h1.<account>.<host>.<state>` as state. Preserve HTTPS-origin-only metadata and exact localhost redirect choices. Git app setup operation `status / register / install`, owner and repository pattern, permission shape, numeric ID conversion and token receipt have distinct validators. [Connector callback](../../../packages/protocol/src/hub/connector-callback.ts), [Connector metadata](../../../packages/protocol/src/hub/connector-client.ts), [Git installation](../../../packages/protocol/src/hub/git-installation.ts). |

### Wire and project error codes

| SSP `errorCode` | Exact client behavior |
| --- | --- |
| `unknown_thread` | `refresh-directory-and-route` |
| `unknown_entry` | `discard-cache-and-subscribe` |
| `unknown_blob` | `show-unavailable` |
| `not_authorised` | `show-without-retry` |
| `invalid` | `report-client-fault` |
| `too_large` | `show-limit` |
| `overloaded`, `busy` | `retry-after` |
| `unavailable` | `retry-keep-subscription` |
| `unsupported` | `offer-host-update` |
| `stale_owner`, `fenced`, `moved` | `follow-directory` |
| `shutting_down` | `reconnect-and-retry` |
| `aborted` | `none` |

`protocolCodes` supplies `protocol/errors#<code>` anchors. The SSP error response header and Hub's generic error frame still accept text code and have their own adjunct fields. `ProtocolError`, `OversizedMailPut`, and parser/refinement errors are separate from declared domain codes. [SSP codes](../../../packages/protocol/src/errors.ts), [Envelope error](../../../packages/protocol/src/codec.ts#L14), [Oversize mailbox input](../../../packages/protocol/src/hub/binary.ts#L324).

The 148 project refusal codes each map to `show-blocker-and-next-action` and `project/refusals#<code>`. The operation receipt also carries the concrete detail, next action and optional argument schema. Preserve that payload, including unrecognized refusal code strings accepted by the receipt schema. [Project refusal registry](../../../packages/protocol/src/project/refusals.ts), [Operation receipt](../../../packages/protocol/src/project/operations.ts#L33).

- `account_scope`, `ambiguous_project`, `area_conflict`, `area_unclaimed`, `cannot_wait`, `cascade_depth`, `channel_exists`, `channel_unavailable`, `closed_work_item`, `conflict`
- `consultation_closed`, `consultation_operation`, `consultation_pending`, `consultation_round`, `contribute_without_owner`, `decision_changed`, `decision_closed`, `duplicate_finding`, `duty_evidence_mismatch`, `fails_hiring_test`
- `forgotten_source`, `goal_required`, `handover_closed`, `host_unavailable`, `idempotency_conflict`, `imperative`, `inactive_area`, `inactive_assignee`, `inactive_command`, `inactive_staff`
- `incomplete_handover`, `invalid_area`, `invalid_area_lease`, `invalid_args`, `invalid_deadline`, `invalid_decision`, `invalid_domain`, `invalid_expected`, `invalid_goal`, `invalid_grant`
- `invalid_handover`, `invalid_handover_recipient`, `invalid_headline`, `invalid_incident_key`, `invalid_interaction`, `invalid_memory`, `invalid_option`, `invalid_origin`, `invalid_patch`, `invalid_replacement`
- `invalid_repo_path`, `invalid_review`, `invalid_role`, `invalid_scope`, `invalid_sequence`, `invalid_time`, `invalid_transition`, `maintenance_only`, `manager_recipient`, `message_too_long`
- `missing_charter`, `missing_decision`, `missing_evidence`, `missing_goal`, `missing_handover`, `missing_handover_artifact`, `missing_lineage`, `missing_repository`, `missing_thread`, `not_asker`
- `not_consulted`, `not_due`, `not_found`, `not_retired`, `not_reviewing`, `notes_too_long`, `one_recipient`, `out_of_scope`, `owner_constraint`, `owner_limit`
- `peer_request_only`, `position_already_posted`, `positions_pending`, `post_too_long`, `project_deleted`, `quote_mismatch`, `reinstate_expired`, `review_pending`, `role_never_store`, `role_path_taken`
- `run_identity_mismatch`, `run_required`, `scope_unavailable`, `seat_closed`, `secret_rejected`, `sensitive_preference`, `setup_applied`, `setup_closed`, `source_required`, `source_unavailable`
- `staff_thread_unavailable`, `stale_acceptance`, `stale_context`, `stale_duty_evidence`, `stale_evidence`, `stale_grant`, `stale_handover`, `stale_review`, `stale_revision`, `stale_source`
- `stale_state`, `stale_version`, `subject_exists`, `target_required`, `text_too_long`, `unassigned_work`, `unknown_acceptance`, `unknown_area_claim`, `unknown_board_thread`, `unknown_command`
- `unknown_decision`, `unknown_duty`, `unknown_evidence`, `unknown_finding`, `unknown_message`, `unknown_message_cause`, `unknown_operation`, `unknown_owner_decision`, `unknown_project`, `unknown_recommendation`
- `unknown_run_thread`, `unknown_seat`, `unknown_setup_plan`, `unknown_staff`, `unknown_template`, `unknown_work_item`, `unobserved_head`, `unresolved_caveat`, `update_too_detailed`, `update_too_long`
- `use_operation`, `work_not_delivered`, `working_state`, `wrong_assignee`, `wrong_command_target`, `wrong_home`, `wrong_message_type`, `wrong_seat`

Process exits are `clean=0, failed=1, usage=64, releaseInvalid=65, serviceUnavailable=69, storageFailure=70, threadLocked=73, cannotWrite=74, temporaryFailure=75, handshakeRefused=76, incompatible=78, executableUnusable=126`. POSIX signals 1–127 return `128 + signalNumber`. Installer aliases map `releaseInvalid=65, downloadUnavailable=69, cannotExtract=74, installLocked=75, executableUnusable=126`. Preserve the corresponding literal installer messages. [Process and installer exits](../../../packages/protocol/src/process-exits.ts).


### Schema literals, enum fallbacks and discriminators

The index includes literal and enum validators, boolean or numeric literal guards, and tags passed to `z.discriminatedUnion`. A spread or an imported constant points to the source symbol that supplies its values. An arrow identifies the decoded fallback of an open enum. Links marked L point to the individual declaration sites.

#### [`apple-personal.ts`](../../../packages/protocol/src/apple-personal.ts)

- `appleStatusResult.reason` literal. `"macos_only", "osascript_missing"` [L12](../../../packages/protocol/src/apple-personal.ts#L12).
- `appleCalendarCreateResult.state` literal. `"completed", "unknown"` [L92](../../../packages/protocol/src/apple-personal.ts#L92).
- `appleRemindersWriteParams.action` literal. `"create", "complete"` [L131](../../../packages/protocol/src/apple-personal.ts#L131).
- `appleRemindersWriteResult.state` literal. `"completed", "unknown"` [L186](../../../packages/protocol/src/apple-personal.ts#L186).
- `applePersonalMethodLiteral` literal. `"apple.status", "apple.calendar.list", "apple.calendar.create", "apple.reminders.list", "apple.reminders.write", "apple.contacts.search", "apple.notes.search"` [L302](../../../packages/protocol/src/apple-personal.ts#L302).

#### [`channel-file.ts`](../../../packages/protocol/src/channel-file.ts)

- `attachment.kind` literal. `"image", "file", "audio", "voice", "video"` [L8](../../../packages/protocol/src/channel-file.ts#L8).

#### [`commerce.ts`](../../../packages/protocol/src/commerce.ts)

- `commercePublicKey.kty` literal. `"EC"` [L7](../../../packages/protocol/src/commerce.ts#L7).
- `commercePublicKey.crv` literal. `"P-256"` [L8](../../../packages/protocol/src/commerce.ts#L8).
- `commercePublicKey.alg` literal. `"ES256"` [L9](../../../packages/protocol/src/commerce.ts#L9).
- `commercePublicKey.use` literal. `"sig"` [L10](../../../packages/protocol/src/commerce.ts#L10).
- `publishCommerceKey.t` literal. `"commerce.key.put"` [L17](../../../packages/protocol/src/commerce.ts#L17).
- `RpCartUndoReceipt.applied` literal. `true` [L58](../../../packages/protocol/src/commerce.ts#L58).

#### [`compaction.ts`](../../../packages/protocol/src/compaction.ts)

- `reason` literal. `"soft", "hard", "idle", "cold_wake", "manual", "overflow"` [L3](../../../packages/protocol/src/compaction.ts#L3).
- `compactionDetails.method` literal. `"ride", "utility", "builtin", "reset", "handoff"` [L7](../../../packages/protocol/src/compaction.ts#L7).
- `compactionDetails.profile` literal. `"staff", "reader", "manager", "chief", "errand"` [L8](../../../packages/protocol/src/compaction.ts#L8).

#### [`computer-setup.ts`](../../../packages/protocol/src/computer-setup.ts)

- `ComputerSetupLink.action` literal. `computerSetupGuide.action` [L11](../../../packages/protocol/src/computer-setup.ts#L11).

#### [`discovery.ts`](../../../packages/protocol/src/discovery.ts)

- `keeperRelease.images.arch` literal. `"amd64", "arm64"` [L15](../../../packages/protocol/src/discovery.ts#L15).
- `hostRecord.schemaVersion` literal. `1` [L46](../../../packages/protocol/src/discovery.ts#L46).
- `hostRecord.kind` open. `"durable", "sandbox", "container", "unknown" → "unknown"` [L49](../../../packages/protocol/src/discovery.ts#L49).
- `daemonRecord.schemaVersion` literal. `1` [L54](../../../packages/protocol/src/discovery.ts#L54).
- `serviceState.schemaVersion` literal. `1` [L65](../../../packages/protocol/src/discovery.ts#L65).
- `serviceState.serviceManager` open. `"systemd", "launchd", "detached", "foreground", "unknown" → "unknown"` [L70](../../../packages/protocol/src/discovery.ts#L70).
- `serviceState.macosMode` open. `"gui", "background", "system", "unknown" → "unknown"` [L71](../../../packages/protocol/src/discovery.ts#L71).
- `serviceState.pending.phase` open. `"staged", "stopping", "trial", "committed", "rolled_back", "unknown" → "unknown"` [L79](../../../packages/protocol/src/discovery.ts#L79).
- `serviceState.pending.requestedBy` open. `"client", "cli", "hub", "unknown" → "unknown"` [L83](../../../packages/protocol/src/discovery.ts#L83).

#### [`errors.ts`](../../../packages/protocol/src/errors.ts)

- `errorCode` enum. `"unknown_thread", "unknown_entry", "unknown_blob", "not_authorised", "invalid", "too_large", "overloaded", "busy", "unavailable", "unsupported", "stale_owner", "fenced", "moved", "shutting_down", "aborted"` [L5](../../../packages/protocol/src/errors.ts#L5).

#### [`harness.ts`](../../../packages/protocol/src/harness.ts)

- `harnessKindInput` literal. `harnessKinds` [L13](../../../packages/protocol/src/harness.ts#L13).
- `externalHarnessKindInput` literal. `externalHarnessKinds` [L14](../../../packages/protocol/src/harness.ts#L14).
- `codexAuthModeInput` literal. `codexAuthModes` [L15](../../../packages/protocol/src/harness.ts#L15).
- `harnessKindStored` open. `...harnessKinds, "unknown" → "unknown"` [L17](../../../packages/protocol/src/harness.ts#L17).
- `codexAuthModeStored` open. `...codexAuthModes, "unknown" → "unknown"` [L18](../../../packages/protocol/src/harness.ts#L18).
- `harnessAutonomyClass` open. `"full_autonomous", "interactive_only", "unknown" → "unknown"` [L19](../../../packages/protocol/src/harness.ts#L19).
- `harnessAuthStatus` open. `"authenticated", "unauthenticated", "expired", "overage_blocked", "unavailable", "unknown" → "unknown"` [L24](../../../packages/protocol/src/harness.ts#L24).
- `harnessProbeStatus` open. `"ready", "not_installed", "auth_required", "incompatible_version", "disabled", "probing", "unprobed", "unavailable", "error", "unknown" → "unknown"` [L29](../../../packages/protocol/src/harness.ts#L29).
- `harnessProfileDescriptor.authMode` open. `"native_siwc", "hudson_broker", "local_login", "oauth_personal", "local_cli", "unknown" → "unknown"` [L64](../../../packages/protocol/src/harness.ts#L64).
- `harnessErrorSummary.code` open. `"auth_expired", "overage_blocked", "quota_exhausted", "incompatible_version", "cli_crashed", "sandbox_denied", "unknown" → "unknown"` [L85](../../../packages/protocol/src/harness.ts#L85).
- `harnessErrorSummary.ctaKind` open. `"reauthenticate", "switch_to_pi", "resume", "terminal_login", "none", "unknown" → "unknown"` [L98](../../../packages/protocol/src/harness.ts#L98).
- `hostHarnessAvailability.binarySource` open. `"setting", "path", "toolenv", "builtin", "none", "unknown" → "unknown"` [L112](../../../packages/protocol/src/harness.ts#L112).
- `hostHarnessAvailability.authMode` open. `"native_siwc", "hudson_broker", "local_login", "oauth_personal", "local_cli", "unknown" → "unknown"` [L114](../../../packages/protocol/src/harness.ts#L114).
- `hostHarnessAvailability.auth.supportedMethods` open. `"stdin_code", "device_code", "loopback", "terminal_only", "unknown" → "unknown"` [L123](../../../packages/protocol/src/harness.ts#L123).
- `hostHarnessAvailability.sandboxSupport.workspace` open. `"native", "advisory_only", "external", "none", "unknown" → "unknown"` [L138](../../../packages/protocol/src/harness.ts#L138).
- `hostHarnessAvailability.sandboxSupport.sealed` open. `"proxy_enforced", "external", "container_only", "unknown" → "unknown"` [L139](../../../packages/protocol/src/harness.ts#L139).

#### [`header.ts`](../../../packages/protocol/src/header.ts)

- `headers.t` literal. `"ack"`, `"unsub"`, `"end"`, `"call"`, `"res"`, `"res"`, `"cancel"`, `"part"`, `"pack"`, `"ping"`, `"pong"`, `"bye"` [L58](../../../packages/protocol/src/header.ts#L58).
- `headers.ok` literal. `true` [L81](../../../packages/protocol/src/header.ts#L81), `false` [L88](../../../packages/protocol/src/header.ts#L88).

#### [`hub/account-archive.ts`](../../../packages/protocol/src/hub/account-archive.ts)

- `archiveFields.v` literal. `1` [L20](../../../packages/protocol/src/hub/account-archive.ts#L20).
- `archiveFields.keys.kind` literal. `"directory", "inbound", "host-account"` [L27](../../../packages/protocol/src/hub/account-archive.ts#L27).
- `archiveFields.shells.deleted` literal. `0, 1` [L45](../../../packages/protocol/src/hub/account-archive.ts#L45).

#### [`hub/account-erasure.ts`](../../../packages/protocol/src/hub/account-erasure.ts)

- `accountEraseNotice.t` literal. `"account.erase"` [L27](../../../packages/protocol/src/hub/account-erasure.ts#L27).
- `accountEraseReceipt.t` literal. `"account.erase.receipt"` [L31](../../../packages/protocol/src/hub/account-erasure.ts#L31).
- `accountEraseLogChunk.t` literal. `"account.erase.log"` [L35](../../../packages/protocol/src/hub/account-erasure.ts#L35).
- `nativeAccountErasureRecord.schemaVersion` literal. `1` [L41](../../../packages/protocol/src/hub/account-erasure.ts#L41).

#### [`hub/binary.ts`](../../../packages/protocol/src/hub/binary.ts)

- `optionalThread` literal. `""` [L79](../../../packages/protocol/src/hub/binary.ts#L79).
- `movedTo` literal. `""` [L131](../../../packages/protocol/src/hub/binary.ts#L131).
- `hello.v` literal. `1` [L168](../../../packages/protocol/src/hub/binary.ts#L168).
- `shortPoll` literal. `directoryLiveIntervalsMs` [L181](../../../packages/protocol/src/hub/binary.ts#L181).
- `layouts.DIR_SUB.header.keyEpochs` literal. `true` [L226](../../../packages/protocol/src/hub/binary.ts#L226).

#### [`hub/channel-card.ts`](../../../packages/protocol/src/hub/channel-card.ts)

- `channelCardEnvelope.t` literal. `"ch.out"` [L6](../../../packages/protocol/src/hub/channel-card.ts#L6).
- `channelCardEnvelope.frame.t` enum. `"card", "card.owner", "card.resolve"` [L9](../../../packages/protocol/src/hub/channel-card.ts#L9).
- `channelCardReceipt.t` literal. `"ch.out.ack"` [L13](../../../packages/protocol/src/hub/channel-card.ts#L13).
- `channelCardReceipt.state` enum. `"queued", "sent", "unavailable"` [L15](../../../packages/protocol/src/hub/channel-card.ts#L15).

#### [`hub/channel-output.ts`](../../../packages/protocol/src/hub/channel-output.ts)

- `channelFrameAttachment.kind` literal. `"image", "file", "audio", "voice", "video"` [L7](../../../packages/protocol/src/hub/channel-output.ts#L7).
- `stepSchema.status` literal. `"pending", "in_progress", "complete", "error"` [L17](../../../packages/protocol/src/hub/channel-output.ts#L17).
- `mirrorFrame` discriminator. `"t"` [L23](../../../packages/protocol/src/hub/channel-output.ts#L23).
- `mirrorFrame.t` literal. `"stream.open"` [L27](../../../packages/protocol/src/hub/channel-output.ts#L27), `"stream.delta"` [L33](../../../packages/protocol/src/hub/channel-output.ts#L33), `"stream.close"` [L41](../../../packages/protocol/src/hub/channel-output.ts#L41), `"post"` [L49](../../../packages/protocol/src/hub/channel-output.ts#L49).
- `RpChannelOutputParams.receipt` literal. `true` [L57](../../../packages/protocol/src/hub/channel-output.ts#L57).
- `mirrorEnvelope.t` literal. `"ch.out"` [L62](../../../packages/protocol/src/hub/channel-output.ts#L62).
- `mirrorReceipt.t` literal. `"ch.out.ack"` [L67](../../../packages/protocol/src/hub/channel-output.ts#L67).
- `channelLedgerMetric.state` enum. `"queued", "sending", "sent", "abandoned"` [L80](../../../packages/protocol/src/hub/channel-output.ts#L80).
- `channelLedgerMetrics.t` literal. `"ch.ledger.metrics"` [L84](../../../packages/protocol/src/hub/channel-output.ts#L84).
- `edgeSourceMetric.stage` enum. `"duplicate", "verification_failed"` [L92](../../../packages/protocol/src/hub/channel-output.ts#L92).
- `edgeSourceMetrics.t` literal. `"ev.source.metrics"` [L96](../../../packages/protocol/src/hub/channel-output.ts#L96).

#### [`hub/channel-tools.ts`](../../../packages/protocol/src/hub/channel-tools.ts)

- `channelContactResult.channelKind` literal. `"owner", "workplace", "messenger", "email", "public"` [L10](../../../packages/protocol/src/hub/channel-tools.ts#L10).
- `channelContactResult.status` literal. `"owner", "existing", "new"` [L11](../../../packages/protocol/src/hub/channel-tools.ts#L11).
- `channelContactResult.contact.evidence` literal. `"gateway_conversation", "platform_history", "none"` [L18](../../../packages/protocol/src/hub/channel-tools.ts#L18).
- `channelAgentTool` discriminator. `"tool"` [L27](../../../packages/protocol/src/hub/channel-tools.ts#L27).
- `channelAgentTool.tool` literal. `"read"` [L28](../../../packages/protocol/src/hub/channel-tools.ts#L28), `"status"` [L29](../../../packages/protocol/src/hub/channel-tools.ts#L29), `"contact"` [L30](../../../packages/protocol/src/hub/channel-tools.ts#L30), `"handoff"` [L31](../../../packages/protocol/src/hub/channel-tools.ts#L31).

#### [`hub/controls.ts`](../../../packages/protocol/src/hub/controls.ts)

- `publicP256.kty` literal. `"EC"` [L45](../../../packages/protocol/src/hub/controls.ts#L45).
- `publicP256.crv` literal. `"P-256"` [L46](../../../packages/protocol/src/hub/controls.ts#L46).
- `pushSubscription` discriminator. `"kind"` [L72](../../../packages/protocol/src/hub/controls.ts#L72).
- `pushSubscription.kind` literal. `"webpush"` [L75](../../../packages/protocol/src/hub/controls.ts#L75), `"apns"` [L82](../../../packages/protocol/src/hub/controls.ts#L82), `"fcm"` [L86](../../../packages/protocol/src/hub/controls.ts#L86).
- `notificationOutcome.status` open. `"sent", "suppressed", "no_subscription", "failed" → "failed"` [L96](../../../packages/protocol/src/hub/controls.ts#L96).
- `placementMigration.phase` open. `"intent", "verified" → "intent"` [L103](../../../packages/protocol/src/hub/controls.ts#L103).
- `errorFrame.t` literal. `"error"` [L123](../../../packages/protocol/src/hub/controls.ts#L123).
- `hubControlFrame` discriminator. `"t"` [L135](../../../packages/protocol/src/hub/controls.ts#L135).
- `hubControlFrame.t` literal. `"principal.retired"`, `"log.head"`, `"change.watch.nudge"`, `"presence"`, `"focus"`, `"presence.report"`, `"mail.result"`, `"mail.drop"`, `"mail.drop.result"`, `"mail.pending"`, `"push.subscribe"`, `"push.unsubscribe"`, `"prefs.set"`, `"notify.result"`, `"banner"`, `"migration.plan"`, `"migration.plan.result"`, `"migration.begin"`, `"migration.verified"`, `"migration.commit"`, `"migration.cancel"`, `"migration.activate"`, `"migration.activated"`, `"thread.placement"`, `"thread.moved"`, `"thread.reclaim"`, `"thread.adopt"`, `"sandbox.resume"`, `"pair.commit"`, `"pair.nonce"`, `"pair.join"`, `"pair.welcome"`, `"pair.cancel"`, `"pair.expired"`, `"oauth.code"`, `"quota"` [L139](../../../packages/protocol/src/hub/controls.ts#L139).
- `hubControlFrame.state` open. `"active", "idle", "locked" → "locked"` [L168](../../../packages/protocol/src/hub/controls.ts#L168).
- `hubControlFrame.status` open. `"stored", "duplicate", "full", "too_large", "delivered", "expired", "withdrawn" → "full"` [L174](../../../packages/protocol/src/hub/controls.ts#L174), `"withdrawn", "in_flight", "missing", "forbidden", "unavailable", "unknown" → "unknown"` [L185](../../../packages/protocol/src/hub/controls.ts#L185).
- `hubControlFrame.blockers.code` open. `"runner_too_old", "schema_too_new", "task_unresolved", "tool_unresolved", "extension_missing", "model_unresolved", "no_credential", "no_session_on_host", "disk", "case_collision", "host_offline", "pinned" → "host_offline"` [L227](../../../packages/protocol/src/hub/controls.ts#L227).
- `hubControlFrame.warnings.code` open. `"host_bound_tools", "left_behind", "processes_stopped", "unsafe_call_running", "rebuild" → "left_behind"` [L247](../../../packages/protocol/src/hub/controls.ts#L247).
- `hubControlFrame.leftBehind.reason` open. `"secret", "size", "ignored", "lfs" → "ignored"` [L266](../../../packages/protocol/src/hub/controls.ts#L266).
- `hubControlFrame.sourceStatusRequested` literal. `true` [L305](../../../packages/protocol/src/hub/controls.ts#L305).
- `hubControlFrame.placement` open. `"settled", "migrating", "stored" → "migrating"` [L311](../../../packages/protocol/src/hub/controls.ts#L311).
- `hubControlFrame.source` literal. `"verified_copy", "stored"` [L338](../../../packages/protocol/src/hub/controls.ts#L338).
- `hubControlFrame.outcome` literal. `"applied", "replayed", "rejected"` [L347](../../../packages/protocol/src/hub/controls.ts#L347).
- `hubControlFrame.kind` open. `"daily_cap", "frame_rate", "storage" → "storage"` [L373](../../../packages/protocol/src/hub/controls.ts#L373).
- `forwardedType` literal. `forwardedHubControlTypes` [L417](../../../packages/protocol/src/hub/controls.ts#L417).

#### [`hub/delivered-push.ts`](../../../packages/protocol/src/hub/delivered-push.ts)

- `delivery.th` literal. `""` [L11](../../../packages/protocol/src/hub/delivered-push.ts#L11).

#### [`hub/documents.ts`](../../../packages/protocol/src/hub/documents.ts)

- `locatorFields.jurisdiction` literal. `"eu"` [L23](../../../packages/protocol/src/hub/documents.ts#L23).
- `pushPlaintext.v` literal. `1` [L48](../../../packages/protocol/src/hub/documents.ts#L48).
- `mailCommand.v` literal. `1` [L70](../../../packages/protocol/src/hub/documents.ts#L70).
- `mailCommand.method` literal. `...deviceMailMethods, ...hostMailMethods` [L71](../../../packages/protocol/src/hub/documents.ts#L71).

#### [`hub/git-installation.ts`](../../../packages/protocol/src/hub/git-installation.ts)

- `level` enum. `"read", "write"` [L16](../../../packages/protocol/src/hub/git-installation.ts#L16).
- `permissions.checks` literal. `"read"` [L22](../../../packages/protocol/src/hub/git-installation.ts#L22).
- `permissions.statuses` literal. `"read"` [L23](../../../packages/protocol/src/hub/git-installation.ts#L23).
- `permissions.actions` literal. `"read"` [L24](../../../packages/protocol/src/hub/git-installation.ts#L24).
- `permissions.metadata` literal. `"read"` [L25](../../../packages/protocol/src/hub/git-installation.ts#L25).
- `permissions.workflows` literal. `"write"` [L26](../../../packages/protocol/src/hub/git-installation.ts#L26).
- `gitSetupCommand` discriminator. `"action"` [L54](../../../packages/protocol/src/hub/git-installation.ts#L54).
- `gitSetupCommand.action` literal. `"status"` [L55](../../../packages/protocol/src/hub/git-installation.ts#L55), `"register"` [L57](../../../packages/protocol/src/hub/git-installation.ts#L57), `"install"` [L60](../../../packages/protocol/src/hub/git-installation.ts#L60).
- `gitInstalledApp.permissions.contents` literal. `"write"` [L75](../../../packages/protocol/src/hub/git-installation.ts#L75).

#### [`hub/owner.ts`](../../../packages/protocol/src/hub/owner.ts)

- `accountOwner.kind` literal. `"account"` [L6](../../../packages/protocol/src/hub/owner.ts#L6).

#### [`hub/request-usage.ts`](../../../packages/protocol/src/hub/request-usage.ts)

- `hubRequestUsage.estimated` literal. `true` [L12](../../../packages/protocol/src/hub/request-usage.ts#L12).

#### [`inference-records.ts`](../../../packages/protocol/src/inference-records.ts)

- `issuer` literal. `siwcIssuer` [L25](../../../packages/protocol/src/inference-records.ts#L25).
- `suspensionDetail` open. `"sign_in_required", "plan_usage_disabled", "not_eligible", "app_not_enabled", "region_blocked", "unchecked", "no_session_on_host", "authority_unreachable", "token_rejected", "background_consent", "origin_unauthorized", "model_unavailable", "limit", "workspace_limit", "budget", "unknown" → "unknown"` [L26](../../../packages/protocol/src/inference-records.ts#L26).
- `planTier` literal. `inferencePlanTiers` [L56](../../../packages/protocol/src/inference-records.ts#L56).
- `revocation` literal. `"confirmed", "unconfirmed", "nothing_to_revoke"` [L57](../../../packages/protocol/src/inference-records.ts#L57).
- `inferenceLimitSnapshot.state` open. `"ok", "limited", "unavailable" → "unavailable"` [L64](../../../packages/protocol/src/inference-records.ts#L64).
- `profileFields.v` literal. `1` [L75](../../../packages/protocol/src/inference-records.ts#L75).
- `profileFields.kind` literal. `"siwc", "replay"` [L77](../../../packages/protocol/src/inference-records.ts#L77).
- `profileFields.replay.route` literal. `"replay"` [L80](../../../packages/protocol/src/inference-records.ts#L80).
- `profileFields.replay.mode` literal. `"strict"` [L81](../../../packages/protocol/src/inference-records.ts#L81).
- `profileFields.replay.liveFallback` literal. `false` [L82](../../../packages/protocol/src/inference-records.ts#L82).
- `profileFields.connection` open. `"disconnected", "connecting", "connected", "reauth_required" → "disconnected"` [L94](../../../packages/protocol/src/inference-records.ts#L94).
- `profileFields.planUsage` open. `"enabled", "disabled", "unknown" → "unknown"` [L98](../../../packages/protocol/src/inference-records.ts#L98).
- `profileFields.role` open. `"authority", "lessee", "none" → "none"` [L99](../../../packages/protocol/src/inference-records.ts#L99).
- `profileFields.planTier` open. `inferencePlanTiers → "unknown"` [L101](../../../packages/protocol/src/inference-records.ts#L101).
- `profileFields.staleWarning` literal. `true` [L106](../../../packages/protocol/src/inference-records.ts#L106).
- `profileFields.suspectedAppLimit` literal. `true` [L107](../../../packages/protocol/src/inference-records.ts#L107).
- `profileFields.sessionCopyWarning` literal. `true` [L108](../../../packages/protocol/src/inference-records.ts#L108).
- `profileFields.credentialState` literal. `"misconfigured"` [L109](../../../packages/protocol/src/inference-records.ts#L109).
- `profileFields.admission` open. `"ok", "unchecked", "region_blocked", "not_eligible", "app_not_enabled", "failed" → "unchecked"` [L110](../../../packages/protocol/src/inference-records.ts#L110).
- `profileFields.presentation.planNotice` literal. `"pending", "acknowledged", "not_applicable"` [L121](../../../packages/protocol/src/inference-records.ts#L121).
- `profileFields.presentation.reconnect` literal. `"available", "desktop_or_phone"` [L123](../../../packages/protocol/src/inference-records.ts#L123).
- `pinOptions.modelClass` open. `"deep", "standard", "utility", "unknown" → "unknown"` [L182](../../../packages/protocol/src/inference-records.ts#L182).
- `pinOptions.verbosity` open. `"low", "medium", "high", "unknown" → "unknown"` [L185](../../../packages/protocol/src/inference-records.ts#L185).
- `pinOptions.reasoningSummary` open. `"off", "auto" → "off"` [L186](../../../packages/protocol/src/inference-records.ts#L186).
- `inferencePin.v` literal. `1` [L190](../../../packages/protocol/src/inference-records.ts#L190).
- `inferencePin.route` open. `"siwc", "replay", "unknown" → "unknown"` [L191](../../../packages/protocol/src/inference-records.ts#L191).
- `inferencePin.serviceTier` literal. `"standard"` [L192](../../../packages/protocol/src/inference-records.ts#L192).
- `inferencePin.pinnedBy` open. `"create", "compaction", "owner", "rebind", "profile_change", "unknown" → "unknown"` [L196](../../../packages/protocol/src/inference-records.ts#L196).
- `sessionRecord.v` literal. `1` [L211](../../../packages/protocol/src/inference-records.ts#L211).
- `sessionRecord.tokenType` literal. `"Bearer"` [L223](../../../packages/protocol/src/inference-records.ts#L223).
- `sessionRecord.state` literal. `"ok", "reauth_required", "plan_disabled", "misconfigured", "transferred_out"` [L240](../../../packages/protocol/src/inference-records.ts#L240).
- `signInAttempt.mode` literal. `"first", "returning", "reconsent"` [L247](../../../packages/protocol/src/inference-records.ts#L247).
- `signInAttempt.listen` literal. `"host", "client"` [L249](../../../packages/protocol/src/inference-records.ts#L249).
- `signInAttempt.status` literal. `"pending", "exchanging", "completed", "failed", "cancelled", "expired"` [L254](../../../packages/protocol/src/inference-records.ts#L254).
- `inferenceProfileUpdated.type` literal. `"inference.profile.updated"` [L283](../../../packages/protocol/src/inference-records.ts#L283).
- `inferenceChanged.type` literal. `"inference.changed"` [L288](../../../packages/protocol/src/inference-records.ts#L288).

#### [`mcp-prompts.ts`](../../../packages/protocol/src/mcp-prompts.ts)

- `RpMcpPromptParams` discriminator. `"method"` [L30](../../../packages/protocol/src/mcp-prompts.ts#L30).
- `RpMcpPromptParams.method` literal. `"mcp.prompts.list"` [L32](../../../packages/protocol/src/mcp-prompts.ts#L32), `"mcp.prompts.get"` [L36](../../../packages/protocol/src/mcp-prompts.ts#L36), `"mcp.complete"` [L40](../../../packages/protocol/src/mcp-prompts.ts#L40).

#### [`personal-mail.ts`](../../../packages/protocol/src/personal-mail.ts)

- `microsoftCollection` discriminator. `"kind"` [L13](../../../packages/protocol/src/personal-mail.ts#L13).
- `microsoftCollection.kind` literal. `"mail"` [L16](../../../packages/protocol/src/personal-mail.ts#L16), `"calendar"` [L20](../../../packages/protocol/src/personal-mail.ts#L20), `"contacts"` [L25](../../../packages/protocol/src/personal-mail.ts#L25).
- `personalMailConnect.provider` literal. `"microsoft"` [L32](../../../packages/protocol/src/personal-mail.ts#L32).
- `mailServerEndpoint.security` literal. `"tls", "starttls"` [L43](../../../packages/protocol/src/personal-mail.ts#L43).
- `googlePersonalRead.collection` literal. `"mail", "calendar", "contacts"` [L65](../../../packages/protocol/src/personal-mail.ts#L65).
- `connection.provider` literal. `"microsoft", "imap", "google"` [L122](../../../packages/protocol/src/personal-mail.ts#L122).
- `connection.state` literal. `"needs_sign_in", "connected", "identity_mismatch"` [L124](../../../packages/protocol/src/personal-mail.ts#L124).
- `personalMailMethodShapes.personal.mail.google.send.result.state` literal. `"submitted", "unknown"` [L148](../../../packages/protocol/src/personal-mail.ts#L148).
- `personalMailMethodShapes.personal.mail.smtp.send.result.state` literal. `"submitted", "unknown"` [L165](../../../packages/protocol/src/personal-mail.ts#L165).
- `personalMailMethodShapes.personal.mail.microsoft.send.result.state` literal. `"submitted", "unknown"` [L198](../../../packages/protocol/src/personal-mail.ts#L198).
- `personalMailCommand` discriminator. `"method"` [L201](../../../packages/protocol/src/personal-mail.ts#L201).
- `personalMailCommand.method` literal. `"personal.mail.google.setup"`, `"personal.mail.google.connect"`, `"personal.mail.google.read"`, `"personal.mail.google.send"`, `"personal.mail.imap.register"`, `"personal.mail.imap.read"`, `"personal.mail.smtp.send"`, `"personal.mail.connect"`, `"personal.mail.list"`, `"personal.mail.sync"`, `"personal.mail.read"`, `"personal.mail.microsoft.send"` [L202](../../../packages/protocol/src/personal-mail.ts#L202).
- `personalMailRequest` discriminator. `"type"` [L257](../../../packages/protocol/src/personal-mail.ts#L257).
- `personalMailRequest.type` literal. `"personal.mail.call"` [L258](../../../packages/protocol/src/personal-mail.ts#L258), `"personal.mail.cancel"` [L259](../../../packages/protocol/src/personal-mail.ts#L259).
- `personalMailReply` discriminator. `"type"` [L261](../../../packages/protocol/src/personal-mail.ts#L261).
- `personalMailReply.type` literal. `"personal.mail.result"` [L263](../../../packages/protocol/src/personal-mail.ts#L263), `"personal.mail.failed"` [L267](../../../packages/protocol/src/personal-mail.ts#L267).

#### [`project/areas.ts`](../../../packages/protocol/src/project/areas.ts)

- `staffAreaChangeArgs.moveTo` literal. `"manager"` [L10](../../../packages/protocol/src/project/areas.ts#L10).

#### [`project/bus.ts`](../../../packages/protocol/src/project/bus.ts)

- `boardQuote.kind` literal. `"event", "web"` [L10](../../../packages/protocol/src/project/bus.ts#L10).
- `boardFields.kind` literal. `"decision", "change", "finding", "question", "proposal", "note", "consultation", "position"` [L19](../../../packages/protocol/src/project/bus.ts#L19).
- `messageReceiptArgs.state` literal. `"routed", "delivered", "consumed", "failed", "unknown"` [L63](../../../packages/protocol/src/project/bus.ts#L63).
- `messageReceiptArgs.settlement.outcome` literal. `"completed", "aborted", "failed", "withdrawn"` [L65](../../../packages/protocol/src/project/bus.ts#L65).

#### [`project/chief.ts`](../../../packages/protocol/src/project/chief.ts)

- `chiefSnapshotArgs.part` literal. `...chiefDirectoryParts, "memory"` [L51](../../../packages/protocol/src/project/chief.ts#L51).
- `chiefSnapshotArgs.view` literal. `projectViews` [L52](../../../packages/protocol/src/project/chief.ts#L52), `"registry", "settings", "role_library", "memory", "proposals", "activity"` [L54](../../../packages/protocol/src/project/chief.ts#L54).
- `managerThreadEffect.kind` literal. `"manager"` [L61](../../../packages/protocol/src/project/chief.ts#L61).
- `managerThreadEffect.task` literal. `"setup_plan_post", "resume_management"` [L69](../../../packages/protocol/src/project/chief.ts#L69).

#### [`project/consolidation.ts`](../../../packages/protocol/src/project/consolidation.ts)

- `change.op` literal. `"add", "edit", "retire", "expire", "pin", "unpin", "forget", "promote", "restore"` [L6](../../../packages/protocol/src/project/consolidation.ts#L6).
- `change.category` literal. `"owner", "informing", "personal", "direction", "decisions", "operations", "lessons", "references", "people", "recent"` [L10](../../../packages/protocol/src/project/consolidation.ts#L10).
- `change.privacy` literal. `"normal", "owner_private"` [L38](../../../packages/protocol/src/project/consolidation.ts#L38).
- `consolidationProposal.operations.action` literal. `"keep", "edit", "add", "merge", "retire"` [L61](../../../packages/protocol/src/project/consolidation.ts#L61).
- `consolidationVerification.retirements.relation` literal. `"duplicate", "contradicted"` [L74](../../../packages/protocol/src/project/consolidation.ts#L74).

#### [`project/consultation.ts`](../../../packages/protocol/src/project/consultation.ts)

- `consultPositionArgs.round` literal. `1, 2` [L25](../../../packages/protocol/src/project/consultation.ts#L25).
- `consultDecideArgs.round` literal. `1, 2` [L28](../../../packages/protocol/src/project/consultation.ts#L28).
- `consultReleaseArgs.round` literal. `1, 2` [L32](../../../packages/protocol/src/project/consultation.ts#L32).

#### [`project/decision-form.ts`](../../../packages/protocol/src/project/decision-form.ts)

- `projectQuestionField.type` literal. `"single", "multi", "text"` [L13](../../../packages/protocol/src/project/decision-form.ts#L13).
- `projectQuestionField.options.preview.type` literal. `"markdown", "code", "diff", "image"` [L23](../../../packages/protocol/src/project/decision-form.ts#L23).
- `projectQuestionField.custom` literal. `true` [L31](../../../packages/protocol/src/project/decision-form.ts#L31).
- `projectQuestionField.required` literal. `true` [L32](../../../packages/protocol/src/project/decision-form.ts#L32).
- `projectQuestionForm.urgency` literal. `"blocking", "soon", "whenever"` [L62](../../../packages/protocol/src/project/decision-form.ts#L62).
- `projectQuestionAnswer.kind` literal. `"decision"` [L74](../../../packages/protocol/src/project/decision-form.ts#L74), `"decision"` [L75](../../../packages/protocol/src/project/decision-form.ts#L75), `"decision"` [L76](../../../packages/protocol/src/project/decision-form.ts#L76).
- `projectQuestionDecisions.decisions` discriminator. `"authority"` [L82](../../../packages/protocol/src/project/decision-form.ts#L82).
- `projectQuestionDecisions.decisions.authority` literal. `"owner"` [L84](../../../packages/protocol/src/project/decision-form.ts#L84), `"manager"` [L85](../../../packages/protocol/src/project/decision-form.ts#L85).
- `projectQuestionResolution` discriminator. `"status"` [L106](../../../packages/protocol/src/project/decision-form.ts#L106).
- `projectQuestionResolution.status` literal. `"answered", "partial"`, `"answered_by_manager"`, `"defaulted"`, `"responded"`, `"declined"`, `"withdrawn"`, `"unanswered"` [L108](../../../packages/protocol/src/project/decision-form.ts#L108).

#### [`project/duties.ts`](../../../packages/protocol/src/project/duties.ts)

- `dutyPrecheckEffect.op` literal. `"precheck.run"` [L15](../../../packages/protocol/src/project/duties.ts#L15).
- `staffReviewFactArgs.fact` discriminator. `"kind"` [L34](../../../packages/protocol/src/project/duties.ts#L34).
- `staffReviewFactArgs.fact.kind` literal. `"measure"` [L35](../../../packages/protocol/src/project/duties.ts#L35), `"spend"` [L37](../../../packages/protocol/src/project/duties.ts#L37), `"silence"` [L41](../../../packages/protocol/src/project/duties.ts#L41).

#### [`project/errand.ts`](../../../packages/protocol/src/project/errand.ts)

- `errandBrief.kind` literal. `"research", "triage", "transaction"` [L11](../../../packages/protocol/src/project/errand.ts#L11).
- `errandBrief.model_class` literal. `"deep", "standard", "utility"` [L37](../../../packages/protocol/src/project/errand.ts#L37).

#### [`project/inherited-settings.ts`](../../../packages/protocol/src/project/inherited-settings.ts)

- `projectSettingsDelivery.type` literal. `"account_project_settings"` [L22](../../../packages/protocol/src/project/inherited-settings.ts#L22).

#### [`project/memory-transfer.ts`](../../../packages/protocol/src/project/memory-transfer.ts)

- `memoryMarkdownCursor.phase` literal. `"next_page", "compiled", "lines"` [L32](../../../packages/protocol/src/project/memory-transfer.ts#L32).
- `memoryForgetTransfer` discriminator. `"op"` [L48](../../../packages/protocol/src/project/memory-transfer.ts#L48).
- `memoryForgetTransfer.op` literal. `"memory.forget.register"` [L50](../../../packages/protocol/src/project/memory-transfer.ts#L50), `"memory.forget.complete"` [L61](../../../packages/protocol/src/project/memory-transfer.ts#L61).

#### [`project/memory.ts`](../../../packages/protocol/src/project/memory.ts)

- `memoryPageDraft.kind` enum. `"person", "vendor", "product", "topic", "verbatim"` [L71](../../../packages/protocol/src/project/memory.ts#L71).
- `memoryPageDraft.privacy` enum. `"normal", "owner_private"` [L88](../../../packages/protocol/src/project/memory.ts#L88).
- `memoryPageWriteArgs.index.op` enum. `"add", "edit"` [L105](../../../packages/protocol/src/project/memory.ts#L105).
- `memoryReadArgs.mode` literal. `"search", "get", "list", "explain"` [L110](../../../packages/protocol/src/project/memory.ts#L110).
- `memoryReadArgs.type` literal. `canonicalMemoryTypes` [L125](../../../packages/protocol/src/project/memory.ts#L125).
- `memoryReadArgs.filter` literal. `"index", "recent_changes", "conflicts", "stale", "pages", "retired"` [L130](../../../packages/protocol/src/project/memory.ts#L130).
- `memoryReadArgs.searchMode` literal. `"word", "substring"` [L134](../../../packages/protocol/src/project/memory.ts#L134).
- `memoryWriteArgs.action` literal. `"save", "edit", "delete", "pin", "unpin", "restore", "promote", "cite"` [L150](../../../packages/protocol/src/project/memory.ts#L150).
- `memoryWriteArgs.type` literal. `canonicalMemoryTypes` [L166](../../../packages/protocol/src/project/memory.ts#L166).
- `memoryWriteArgs.privacy` enum. `"normal", "owner_private"` [L196](../../../packages/protocol/src/project/memory.ts#L196).
- `memoryWriteArgs.mode` literal. `"retire", "forget"` [L206](../../../packages/protocol/src/project/memory.ts#L206).
- `memorySalienceRecord.intent` enum. `"none", "remember", "forget", "correct"` [L248](../../../packages/protocol/src/project/memory.ts#L248).
- `memorySalienceRecord.targetScope` enum. `"account", "project", "both"` [L249](../../../packages/protocol/src/project/memory.ts#L249).
- `memorySalienceRecord.privacy` enum. `"normal", "owner_private"` [L250](../../../packages/protocol/src/project/memory.ts#L250).
- `memorySalienceRecord.memoryType` literal. `canonicalMemoryTypes` [L251](../../../packages/protocol/src/project/memory.ts#L251).
- `memorySalienceRecord.state` enum. `"pending", "processed", "skipped"` [L253](../../../packages/protocol/src/project/memory.ts#L253).
- `memoryRecallReceipt.kind` literal. `"memory_recall"` [L268](../../../packages/protocol/src/project/memory.ts#L268).
- `memoryRecallReceipt.privateRead` literal. `true` [L269](../../../packages/protocol/src/project/memory.ts#L269).
- `memoryTranscriptEvidence.classification` literal. `"status", "plan", "repository_fact", "raw_payload", "procedure", "owner_rule", "setting", "character_inference", "generalised_one_off"` [L293](../../../packages/protocol/src/project/memory.ts#L293).

#### [`project/operations.ts`](../../../packages/protocol/src/project/operations.ts)

- `appliedReceipt.status` literal. `"applied"` [L17](../../../packages/protocol/src/project/operations.ts#L17).
- `ownerDecisionReceipt.status` literal. `"needs_owner"` [L22](../../../packages/protocol/src/project/operations.ts#L22).
- `ownerDecisionReceipt.limit` literal. `"headcount", "hiring", "setupPlanReviewMinutes", "projectCreation", "owner_fact"` [L24](../../../packages/protocol/src/project/operations.ts#L24).
- `knownReceipt` discriminator. `"status"` [L33](../../../packages/protocol/src/project/operations.ts#L33).
- `knownReceipt.status` literal. `"refused"` [L36](../../../packages/protocol/src/project/operations.ts#L36), `"needs_owner"` [L43](../../../packages/protocol/src/project/operations.ts#L43).
- `knownReceipt.limit` open. `"headcount", "hiring", "setupPlanReviewMinutes", "projectCreation", "owner_fact", "unknown" → "unknown"` [L45](../../../packages/protocol/src/project/operations.ts#L45).
- `unknownReceipt.status` open. `"unknown" → "unknown"` [L58](../../../packages/protocol/src/project/operations.ts#L58).
- `projectEvent.changes.k` open. `"insert", "update", "delete", "unknown" → "unknown"` [L128](../../../packages/protocol/src/project/operations.ts#L128).
- `goalSetArgs.owner` literal. `"manager"` [L143](../../../packages/protocol/src/project/operations.ts#L143).
- `goalCloseArgs.state` literal. `"met", "missed", "dropped"` [L154](../../../packages/protocol/src/project/operations.ts#L154).
- `automationMode` literal. `"observe", "act"` [L159](../../../packages/protocol/src/project/operations.ts#L159).
- `projectSettingsPatch.staffDefaults.modelClass` literal. `"deep", "standard", "utility"` [L177](../../../packages/protocol/src/project/operations.ts#L177).
- `projectSettingsPatch.staffDefaults.effort` literal. `"low", "medium", "high"` [L178](../../../packages/protocol/src/project/operations.ts#L178).
- `projectSettingsPatch.hosts.whenOffline` literal. `"wait", "replace"` [L184](../../../packages/protocol/src/project/operations.ts#L184).
- `projectSettingsPatch.review.policy` literal. `"off", "require", "advise"` [L189](../../../packages/protocol/src/project/operations.ts#L189).
- `projectSettingsPatch.access.default` literal. `"sealed", "workspace", "desktop", "full"` [L202](../../../packages/protocol/src/project/operations.ts#L202).
- `projectSettingsPatch.access.selfChange` literal. `"allow", "fixed"` [L203](../../../packages/protocol/src/project/operations.ts#L203).
- `projectSettingsPatch.limits.hiring` literal. `"ask"` [L207](../../../packages/protocol/src/project/operations.ts#L207).
- `projectCreateArgs.manager.modelClass` literal. `"deep", "standard", "utility"` [L258](../../../packages/protocol/src/project/operations.ts#L258).
- `projectCreateArgs.manager.effort` literal. `"low", "medium", "high"` [L259](../../../packages/protocol/src/project/operations.ts#L259).
- `projectCreateArgs.stopBudget.window` literal. `"total", "hour", "day", "month"` [L268](../../../packages/protocol/src/project/operations.ts#L268).
- `projectCreateArgs.access.default` literal. `"sealed", "workspace", "desktop", "full"` [L272](../../../packages/protocol/src/project/operations.ts#L272).
- `projectProvision.actor` literal. `"owner", "chief"` [L287](../../../packages/protocol/src/project/operations.ts#L287).
- `patchAccess` literal. `"sealed", "workspace", "desktop", "full"` [L297](../../../packages/protocol/src/project/operations.ts#L297).
- `ownerSettingsPatch.modelClassPreferences` enum. `"standard", "deep", "utility"` [L300](../../../packages/protocol/src/project/operations.ts#L300).
- `ownerSettingsPatch.sensitiveFacts` literal. `"keep", "on_request", "never"` [L314](../../../packages/protocol/src/project/operations.ts#L314).
- `ownerSettingsPatch.limits.hiring` literal. `"ask"` [L317](../../../packages/protocol/src/project/operations.ts#L317).
- `ownerSettingsPatch.limits.projectCreation` literal. `"ask"` [L319](../../../packages/protocol/src/project/operations.ts#L319).
- `ownerSettingsPatch.access.selfChangeByWorkKind` enum. `"coding", "research", "communications", "finance", "personal", "general"` [L327](../../../packages/protocol/src/project/operations.ts#L327).
- `ownerSettingsPatch.access.selfChangeByWorkKind` literal. `"allow", "fixed"` [L328](../../../packages/protocol/src/project/operations.ts#L328).
- `ownerSettingsPatch.access.selfChange` literal. `"allow", "fixed"` [L331](../../../packages/protocol/src/project/operations.ts#L331).
- `projectDeletionNotice.op` literal. `"project_delete"` [L359](../../../packages/protocol/src/project/operations.ts#L359).
- `projectDeletionNotice.previous` literal. `"setting_up", "active", "paused", "archived"` [L365](../../../packages/protocol/src/project/operations.ts#L365).
- `projectDeletionNotice.actor.seat` literal. `"owner", "chief"` [L367](../../../packages/protocol/src/project/operations.ts#L367).

#### [`project/preferences.ts`](../../../packages/protocol/src/project/preferences.ts)

- `preferenceClaim.category` literal. `"owner", "informing"` [L8](../../../packages/protocol/src/project/preferences.ts#L8).
- `projectAccountMemoryRead.seat` literal. `"manager", "chief"` [L27](../../../packages/protocol/src/project/preferences.ts#L27).
- `projectAccountMemoryApply.seat` literal. `"manager", "chief"` [L41](../../../packages/protocol/src/project/preferences.ts#L41).

#### [`project/presentation.ts`](../../../packages/protocol/src/project/presentation.ts)

- `presentationCardEffect.op` literal. `"presentation.card"` [L11](../../../packages/protocol/src/project/presentation.ts#L11).
- `projectPresentationDetail` discriminator. `"kind"` [L29](../../../packages/protocol/src/project/presentation.ts#L29).
- `projectPresentationDetail.kind` literal. `"routing_receipt"`, `"staff_reference"`, `"work_item_reference"`, `"report"`, `"needs_you"`, `"memory_receipt"`, `"project_proposal"`, `"role_proposal"`, `"setup_plan"`, `"fyi"` [L32](../../../packages/protocol/src/project/presentation.ts#L32).

#### [`project/records.ts`](../../../packages/protocol/src/project/records.ts)

- `orgLimits.hiring` literal. `"ask"` [L24](../../../packages/protocol/src/project/records.ts#L24).
- `orgLimits.projectCreation` literal. `"ask"` [L26](../../../packages/protocol/src/project/records.ts#L26).
- `automationMode` open. `"observe", "act", "unknown" → "unknown"` [L30](../../../packages/protocol/src/project/records.ts#L30).
- `projectSettings.staffDefaults.modelClass` open. `"deep", "standard", "utility", "unknown" → "unknown"` [L46](../../../packages/protocol/src/project/records.ts#L46).
- `projectSettings.staffDefaults.effort` open. `"low", "medium", "high", "unknown" → "unknown"` [L47](../../../packages/protocol/src/project/records.ts#L47).
- `projectSettings.hosts.whenOffline` open. `"wait", "replace", "unknown" → "unknown"` [L53](../../../packages/protocol/src/project/records.ts#L53).
- `projectSettings.review.policy` open. `"off", "advise", "require", "unknown" → "unknown"` [L58](../../../packages/protocol/src/project/records.ts#L58).
- `projectSettings.access.roles.default` open. `"sealed", "workspace", "desktop", "full", "unknown" → "unknown"` [L69](../../../packages/protocol/src/project/records.ts#L69).
- `projectSettings.access.roles.selfChange` open. `"allow", "fixed", "unknown" → "unknown"` [L73](../../../packages/protocol/src/project/records.ts#L73).
- `projectSettings.access.workKind` open. `"personal", "coding", "research", "communications", "finance", "general", "unknown" → "unknown"` [L77](../../../packages/protocol/src/project/records.ts#L77).
- `projectSettings.access.default` open. `"sealed", "workspace", "desktop", "full", "unknown" → "unknown"` [L81](../../../packages/protocol/src/project/records.ts#L81).
- `projectSettings.access.selfChange` open. `"allow", "fixed", "unknown" → "unknown"` [L82](../../../packages/protocol/src/project/records.ts#L82).
- `ownerSettings.sensitiveFacts` open. `"keep", "on_request", "never", "unknown" → "unknown"` [L107](../../../packages/protocol/src/project/records.ts#L107).
- `ownerSettings.access.selfChangeByWorkKind` open. `"allow", "fixed", "unknown" → "unknown"` [L110](../../../packages/protocol/src/project/records.ts#L110).
- `ownerSettings.access.defaults` open. `"sealed", "workspace", "desktop", "full", "unknown" → "unknown"` [L114](../../../packages/protocol/src/project/records.ts#L114).
- `ownerSettings.access.selfChange` open. `"allow", "fixed", "unknown" → "unknown"` [L116](../../../packages/protocol/src/project/records.ts#L116).
- `areaClaimInput.kind` literal. `"repo_path", "service", "external_account", "connector_scope", "domain", "artifact", "outcome"` [L144](../../../packages/protocol/src/project/records.ts#L144).
- `areaClaimInput.mode` literal. `"own", "contribute", "read"` [L155](../../../packages/protocol/src/project/records.ts#L155).
- `staffHireResult.status` literal. `"created"` [L175](../../../packages/protocol/src/project/records.ts#L175), `"needs_owner"` [L182](../../../packages/protocol/src/project/records.ts#L182), `"refused"` [L188](../../../packages/protocol/src/project/records.ts#L188).
- `staffHireResult.limit` open. `"headcount", "hiring", "unknown" → "unknown"` [L185](../../../packages/protocol/src/project/records.ts#L185).
- `staffHireResult.reason` open. `"overlap", "fails_hiring_test", "invalid_role", "check_failed", "unknown" → "unknown"` [L189](../../../packages/protocol/src/project/records.ts#L189).
- `decisionAsk.category` literal. `"method", "priority", "preference", "direction", "owner_fact"` [L201](../../../packages/protocol/src/project/records.ts#L201).
- `decisionInteraction.category` open. `"method", "priority", "preference", "direction", "owner_fact", "owner_limit", "unknown" → "unknown"` [L219](../../../packages/protocol/src/project/records.ts#L219).
- `statusUpdateArgs.kind` literal. `"report", "incident", "fyi"` [L240](../../../packages/protocol/src/project/records.ts#L240).
- `statusUpdateArgs.chip` literal. `"on_track", "at_risk", "blocked", "paused", "idle", "setting_up"` [L241](../../../packages/protocol/src/project/records.ts#L241).
- `busMessage.type` open. `"owner_message", "hire", "assignment", "request", "follow_up", "steer", "stop", "question", "answer", "decision_answer", "report", "notice", "handoff", "unknown" → "unknown"` [L259](../../../packages/protocol/src/project/records.ts#L259).
- `busMessage.authority` open. `"owner", "chief", "manager", "peer", "hudson", "outside", "unknown" → "unknown"` [L280](../../../packages/protocol/src/project/records.ts#L280).
- `busMessage.cascadeDepth` literal. `0` [L292](../../../packages/protocol/src/project/records.ts#L292), `1` [L292](../../../packages/protocol/src/project/records.ts#L292).
- `staffSelfView.budget.unit` open. `"credits", "tokens", "money", "unknown" → "unknown"` [L337](../../../packages/protocol/src/project/records.ts#L337).
- `staffSelfView.budget.action` open. `"notify", "pause", "unknown" → "unknown"` [L339](../../../packages/protocol/src/project/records.ts#L339).
- `staffSelfView.stale` literal. `true` [L344](../../../packages/protocol/src/project/records.ts#L344).
- `threadMemorySearch.mode` literal. `"word", "substring"` [L350](../../../packages/protocol/src/project/records.ts#L350).
- `memoryApply.mode` literal. `"apply", "journal"` [L369](../../../packages/protocol/src/project/records.ts#L369).
- `memoryApply.operations.op` literal. `"add", "edit", "retire", "expire", "pin", "unpin", "forget", "promote", "restore"` [L374](../../../packages/protocol/src/project/records.ts#L374).
- `memoryApply.operations.category` literal. `"profile", "preference", "decision", "knowledge", "lesson", "owner", "informing", "personal", "direction", "decisions", "operations", "lessons", "references", "people", "recent"` [L378](../../../packages/protocol/src/project/records.ts#L378).
- `memoryApply.operations.privacy` literal. `"normal", "owner_private"` [L435](../../../packages/protocol/src/project/records.ts#L435).
- `projectDirectoryOnline.usage.unit` literal. `"est_credits"` [L480](../../../packages/protocol/src/project/records.ts#L480).
- `projectGrantClaims.seat` literal. `"chief", "manager"` [L544](../../../packages/protocol/src/project/records.ts#L544).
- `projectGrantClaims.ops` literal. `"staff.v1", "manager.v1", "chief.v1"` [L546](../../../packages/protocol/src/project/records.ts#L546).

#### [`project/report-proof.ts`](../../../packages/protocol/src/project/report-proof.ts)

- `capture.kind` literal. `"artifact"` [L6](../../../packages/protocol/src/project/report-proof.ts#L6).
- `capture.presentation` literal. `"screenshot", "recording", "html", "ui"` [L7](../../../packages/protocol/src/project/report-proof.ts#L7).
- `preview.kind` literal. `"preview"` [L12](../../../packages/protocol/src/project/report-proof.ts#L12).
- `proofLocator` discriminator. `"kind"` [L15](../../../packages/protocol/src/project/report-proof.ts#L15).
- `reportProof.locator` discriminator. `"kind"` [L23](../../../packages/protocol/src/project/report-proof.ts#L23).
- `reportReview.state` literal. `"pending", "ready", "accepted", "superseded"` [L38](../../../packages/protocol/src/project/report-proof.ts#L38).
- `artifactWriteArgs.mediaType` literal. `"text/plain", "text/markdown", "text/html", "application/json"` [L45](../../../packages/protocol/src/project/report-proof.ts#L45).

#### [`project/report.ts`](../../../packages/protocol/src/project/report.ts)

- `reportFileArgs.status` literal. `"done", "progress", "blocked"` [L8](../../../packages/protocol/src/project/report.ts#L8).
- `statusCardBody.kind` literal. `"report", "incident", "fyi"` [L31](../../../packages/protocol/src/project/report.ts#L31).
- `statusCardBody.progress.badge` literal. `"in_progress", "verified", "unverified"` [L37](../../../packages/protocol/src/project/report.ts#L37).
- `statusCardBody.activeMutes.undo.method` literal. `"events.rule.remove"` [L52](../../../packages/protocol/src/project/report.ts#L52).
- `statusCardEffect.op` literal. `"status.card"` [L61](../../../packages/protocol/src/project/report.ts#L61).
- `statusNotificationEffect.kind` literal. `"status_update"` [L69](../../../packages/protocol/src/project/report.ts#L69).
- `statusNotificationEffect.channelPreference` literal. `"reportChannel"` [L74](../../../packages/protocol/src/project/report.ts#L74).

#### [`project/repository-policy.ts`](../../../packages/protocol/src/project/repository-policy.ts)

- `values.isolation` literal. `"shared", "worktree", "clone", "sandbox"` [L6](../../../packages/protocol/src/project/repository-policy.ts#L6).
- `values.branchPolicy` literal. `"detached", "thread-branch", "named"` [L7](../../../packages/protocol/src/project/repository-policy.ts#L7).
- `values.baseRef` literal. `"fresh-default", "local-head"` [L9](../../../packages/protocol/src/project/repository-policy.ts#L9).
- `values.publish` literal. `"direct", "branch", "pull_request"` [L10](../../../packages/protocol/src/project/repository-policy.ts#L10).
- `values.mergeMethod` literal. `"squash", "merge", "rebase"` [L12](../../../packages/protocol/src/project/repository-policy.ts#L12).
- `values.allowForcePush` literal. `"never", "own-branch"` [L13](../../../packages/protocol/src/project/repository-policy.ts#L13).
- `values.pushToDefaultBranch` literal. `"never", "ask", "allow"` [L14](../../../packages/protocol/src/project/repository-policy.ts#L14).
- `values.submodules` literal. `"recursive", "top-level", "none"` [L15](../../../packages/protocol/src/project/repository-policy.ts#L15).
- `values.autoMerge` literal. `"off", "when-ready"` [L18](../../../packages/protocol/src/project/repository-policy.ts#L18).
- `projectRepositoryPolicyPatch.baseRef` literal. `"fresh-default", "local-head"` [L23](../../../packages/protocol/src/project/repository-policy.ts#L23).

#### [`project/roles.ts`](../../../packages/protocol/src/project/roles.ts)

- `projectWorkKind` literal. `"personal", "coding", "research", "communications", "finance", "general"` [L7](../../../packages/protocol/src/project/roles.ts#L7).
- `spendRequest.kind` literal. `"spend"` [L19](../../../packages/protocol/src/project/roles.ts#L19).
- `spendRequest.total.per` literal. `"day", "week", "month", "ever"` [L23](../../../packages/protocol/src/project/roles.ts#L23).
- `sendRequest.kind` literal. `"send"` [L26](../../../packages/protocol/src/project/roles.ts#L26).
- `roleDefinitionV1.schema` literal. `"hudson.role.v1"` [L39](../../../packages/protocol/src/project/roles.ts#L39).
- `roleDefinitionV1.kind` literal. `"chief", "manager", "staff"` [L41](../../../packages/protocol/src/project/roles.ts#L41).
- `roleDefinitionV1.mandate.duties.evidence.kind` literal. `"record", "artifact", "post"` [L60](../../../packages/protocol/src/project/roles.ts#L60).
- `roleDefinitionV1.preauthRequests` discriminator. `"kind"` [L71](../../../packages/protocol/src/project/roles.ts#L71).
- `roleDefinitionV1.access.level` literal. `"sealed", "workspace", "desktop", "full"` [L74](../../../packages/protocol/src/project/roles.ts#L74).
- `roleDefinitionV1.model.class` literal. `"deep", "standard", "utility"` [L85](../../../packages/protocol/src/project/roles.ts#L85).
- `roleDefinitionV1.model.effort` literal. `"low", "medium", "high", "xhigh", "max"` [L86](../../../packages/protocol/src/project/roles.ts#L86).
- `roleDefinitionV1.model.byDuty.class` literal. `"deep", "standard", "utility"` [L90](../../../packages/protocol/src/project/roles.ts#L90).
- `roleDefinitionV1.model.reviewer.class` literal. `"deep", "standard", "utility"` [L93](../../../packages/protocol/src/project/roles.ts#L93).
- `roleDefinitionV1.model.reviewer.independent` literal. `"preferred", "required"` [L94](../../../packages/protocol/src/project/roles.ts#L94).
- `roleDefinitionV1.reporting.to` literal. `"manager", "chief", "owner"` [L107](../../../packages/protocol/src/project/roles.ts#L107).
- `roleDefinitionV1.reporting.ownerDigest.cadence` literal. `"weekly", "monthly"` [L112](../../../packages/protocol/src/project/roles.ts#L112).
- `roleDefinitionV1.segmentPolicy` literal. `"per_item", "on_threshold"` [L121](../../../packages/protocol/src/project/roles.ts#L121).
- `rolePatchStep.op` literal. `"add", "replace", "test"` [L142](../../../packages/protocol/src/project/roles.ts#L142), `"remove"` [L143](../../../packages/protocol/src/project/roles.ts#L143), `"copy", "move"` [L144](../../../packages/protocol/src/project/roles.ts#L144).
- `staffCharterReviseArgs.deliver` literal. `"next_run", "next_segment"` [L151](../../../packages/protocol/src/project/roles.ts#L151).
- `staffRoleSubscriptions.op` literal. `"staff.role.subscriptions"` [L156](../../../packages/protocol/src/project/roles.ts#L156).
- `staffThreadEffect.kind` literal. `"staff"` [L166](../../../packages/protocol/src/project/roles.ts#L166).
- `staffThreadEffect.selfChange` literal. `"allow", "fixed"` [L175](../../../packages/protocol/src/project/roles.ts#L175).

#### [`project/segment.ts`](../../../packages/protocol/src/project/segment.ts)

- `staffSegmentSignal.op` literal. `"segment_start"` [L7](../../../packages/protocol/src/project/segment.ts#L7).

#### [`project/staff-tools.ts`](../../../packages/protocol/src/project/staff-tools.ts)

- `projectToolRead.view` literal. `projectViews` [L7](../../../packages/protocol/src/project/staff-tools.ts#L7).

#### [`project/staff.ts`](../../../packages/protocol/src/project/staff.ts)

- `destination` literal. `"manager"` [L7](../../../packages/protocol/src/project/staff.ts#L7).
- `staffPauseArgs.mode` literal. `"finish", "interrupt"` [L10](../../../packages/protocol/src/project/staff.ts#L10).

#### [`project/views.ts`](../../../packages/protocol/src/project/views.ts)

- `projectPresentation.kind` open. `...presentationKinds, "unknown" → "unknown"` [L46](../../../packages/protocol/src/project/views.ts#L46).
- `decisionCard.kind` literal. `"needs_you"` [L77](../../../packages/protocol/src/project/views.ts#L77).

#### [`project/work.ts`](../../../packages/protocol/src/project/work.ts)

- `workEvidenceKind` literal. `"check", "review", "artifact", "record", "post", "link", "empty_pass"` [L10](../../../packages/protocol/src/project/work.ts#L10).
- `assignee` literal. `"manager"` [L37](../../../packages/protocol/src/project/work.ts#L37).
- `workFields.requestedBy` literal. `"owner", "chief", "manager"` [L54](../../../packages/protocol/src/project/work.ts#L54).
- `workFields.admissionTier` literal. `"owner", "work", "duty", "recovery"` [L59](../../../packages/protocol/src/project/work.ts#L59).
- `observedWorkChange.kind` literal. `"code", "published"` [L119](../../../packages/protocol/src/project/work.ts#L119).
- `reviewEvidence` discriminator. `"action"` [L123](../../../packages/protocol/src/project/work.ts#L123).
- `reviewEvidence.action` literal. `"respond"` [L124](../../../packages/protocol/src/project/work.ts#L124), `"dispute"` [L125](../../../packages/protocol/src/project/work.ts#L125).
- `budgetScope` literal. `"thread", "staff", "project", "chief", "account"` [L127](../../../packages/protocol/src/project/work.ts#L127).
- `projectBudgetObservation.seat` literal. `"manager", "chief"` [L130](../../../packages/protocol/src/project/work.ts#L130).
- `projectBudgetObservation.state` literal. `"pause", "notify", "cleared"` [L134](../../../packages/protocol/src/project/work.ts#L134).
- `workRunFacts.approachFailure` literal. `"failed_check", "open_findings", "refused_landing"` [L152](../../../packages/protocol/src/project/work.ts#L152).
- `workRunFacts.restReason` literal. `"reported", "waiting_decision", "waiting_dependency", "waiting_external", "waiting_budget"` [L153](../../../packages/protocol/src/project/work.ts#L153).
- `workRunFacts.suspension.reason` literal. `"budget"` [L163](../../../packages/protocol/src/project/work.ts#L163).
- `projectSpendWindow.window` literal. `"hour", "day", "month", "run", "total"` [L173](../../../packages/protocol/src/project/work.ts#L173).
- `reportedProjectPayment.seat` literal. `"manager", "chief"` [L198](../../../packages/protocol/src/project/work.ts#L198).
- `reportedProjectPayment.state` literal. `"settled", "unknown"` [L205](../../../packages/protocol/src/project/work.ts#L205).
- `projectRunObservedArgs.phase` literal. `"started", "ended"` [L215](../../../packages/protocol/src/project/work.ts#L215).

#### [`release-symbols.ts`](../../../packages/protocol/src/release-symbols.ts)

- `releaseSymbolIndex.schemaVersion` literal. `1` [L6](../../../packages/protocol/src/release-symbols.ts#L6).
- `releaseSourceMap.version` literal. `3` [L16](../../../packages/protocol/src/release-symbols.ts#L16).

#### [`release.ts`](../../../packages/protocol/src/release.ts)

- `updateOutcome` open. `"applied", "rolled_back", "verify_failed", "download_failed", "unknown" → "unknown"` [L23](../../../packages/protocol/src/release.ts#L23).
- `gateRecord.result` open. `"pass", "fail", "unknown" → "unknown"` [L56](../../../packages/protocol/src/release.ts#L56).
- `gateRecord.evidence.kind` open. `evidenceKinds → "unknown"` [L59](../../../packages/protocol/src/release.ts#L59).
- `advisoryKinds` literal. `"package", "skill", "mcp"` [L77](../../../packages/protocol/src/release.ts#L77).

#### [`runner-spawn.ts`](../../../packages/protocol/src/runner-spawn.ts)

- `scheduledThreadRecord.kind` literal. `"scheduled_thread"` [L17](../../../packages/protocol/src/runner-spawn.ts#L17).
- `recordCreation` discriminator. `"kind"` [L29](../../../packages/protocol/src/runner-spawn.ts#L29).
- `recordCreation.kind` literal. `"errand"` [L32](../../../packages/protocol/src/runner-spawn.ts#L32).
- `RunnerCreatePayload.kind` enum. `"thread", "staff", "manager", "chief", "errand"` [L52](../../../packages/protocol/src/runner-spawn.ts#L52).
- `RunnerCreatePayload.workKind` enum. `"personal", "coding", "research", "communications", "finance", "general"` [L55](../../../packages/protocol/src/runner-spawn.ts#L55).

#### [`schema.ts`](../../../packages/protocol/src/schema.ts)

- `openEnum.known` enum. `values` [L24](../../../packages/protocol/src/schema.ts#L24).

#### [`spaces.ts`](../../../packages/protocol/src/spaces.ts)

- `spaceKind` literal. `"ui_spec", "html"` [L11](../../../packages/protocol/src/spaces.ts#L11).
- `spaceTemplate` literal. `"tracker", "comparison", "itinerary", "blank"` [L16](../../../packages/protocol/src/spaces.ts#L16).
- `spaceMethodName` literal. `"spaces.list", "spaces.get", "spaces.create", "spaces.update", "spaces.query", "spaces.mutate", "spaces.delete"` [L251](../../../packages/protocol/src/spaces.ts#L251).

#### [`speech.ts`](../../../packages/protocol/src/speech.ts)

- `speechTranscribeResult.unavailable` literal. `true` [L62](../../../packages/protocol/src/speech.ts#L62).

#### [`thread-export.ts`](../../../packages/protocol/src/thread-export.ts)

- `modelClasses` enum. `"deep", "standard", "utility"` [L10](../../../packages/protocol/src/thread-export.ts#L10).
- `threadExportManifest.format` literal. `"hudson.thread-export/1"` [L29](../../../packages/protocol/src/thread-export.ts#L29).
- `threadExportManifest.state.file` literal. `threadExportDatabaseFile` [L45](../../../packages/protocol/src/thread-export.ts#L45).
- `threadExportManifest.state.journalMode` enum. `"wal", "delete"` [L49](../../../packages/protocol/src/thread-export.ts#L49).
- `threadExportManifest.quiesce.mode` enum. `"idle", "parked", "boundary", "forced"` [L72](../../../packages/protocol/src/thread-export.ts#L72).
- `threadExportManifest.live.stoppedCommands.state` literal. `"killed"` [L82](../../../packages/protocol/src/thread-export.ts#L82).
- `ownerThreadExportMethods.thread.export.params.format` literal. `"archive", "jsonl"` [L100](../../../packages/protocol/src/thread-export.ts#L100).

#### [`website.ts`](../../../packages/protocol/src/website.ts)

- `demonstrationStep` discriminator. `"kind"` [L26](../../../packages/protocol/src/website.ts#L26).
- `demonstrationStep.kind` literal. `"navigation"` [L27](../../../packages/protocol/src/website.ts#L27), `"click"` [L29](../../../packages/protocol/src/website.ts#L29), `"fill"` [L35](../../../packages/protocol/src/website.ts#L35), `"check"` [L41](../../../packages/protocol/src/website.ts#L41), `"select"` [L42](../../../packages/protocol/src/website.ts#L42).
- `websiteSlotDesignation.type` enum. `"string", "date", "time", "number", "integer"` [L59](../../../packages/protocol/src/website.ts#L59).
- `websiteSlotDesignation.from` enum. `"value", "name", "url"` [L60](../../../packages/protocol/src/website.ts#L60).
- `websiteBuildParameters.effect.audience` enum. `"self", "project", "named", "public"` [L134](../../../packages/protocol/src/website.ts#L134).
- `websiteBuildParameters.effect.reversible` enum. `"yes", "with_effort", "no"` [L135](../../../packages/protocol/src/website.ts#L135).
- `websitePublishParameters.scope` enum. `"owner", "project", "role"` [L147](../../../packages/protocol/src/website.ts#L147).
- `websiteJobsParameters.state` enum. `"accepted", "queued", "running", "recovering", "awaiting_input", "needs_action", "cancel_requested", "canceled", "failed", "succeeded"` [L177](../../../packages/protocol/src/website.ts#L177).
- `websiteProgramStep` discriminator. `"op"` [L201](../../../packages/protocol/src/website.ts#L201).
- `websiteProgramStep.op` literal. `"navigate"`, `"click"`, `"fill"`, `"check"`, `"select"`, `"login"`, `"code"`, `"card"` [L202](../../../packages/protocol/src/website.ts#L202).
- `websiteProgramStep.submit` literal. `true` [L203](../../../packages/protocol/src/website.ts#L203).
- `websiteProgram.format` literal. `"hudson.website-operation/1"` [L214](../../../packages/protocol/src/website.ts#L214).
- `websiteProgram.effect.class` enum. `"A2", "C1", "D"` [L223](../../../packages/protocol/src/website.ts#L223).
- `websiteProgram.effect.audience` enum. `"self", "project", "named", "public"` [L224](../../../packages/protocol/src/website.ts#L224).
- `websiteProgram.effect.reversible` enum. `"yes", "with_effort", "no"` [L225](../../../packages/protocol/src/website.ts#L225).
- `websiteProgram.effect.principal` literal. `"owner"` [L226](../../../packages/protocol/src/website.ts#L226).
- `websiteProgram.effect.route` literal. `"browser"` [L227](../../../packages/protocol/src/website.ts#L227).

#### [`workspace-diff.ts`](../../../packages/protocol/src/workspace-diff.ts)

- `nameStatus.status` open. `"added", "copied", "deleted", "modified", "renamed", "type_changed", "unmerged", "unknown" → "unknown"` [L13](../../../packages/protocol/src/workspace-diff.ts#L13).
- `bindingWorkspaceDiff.params.to` literal. `"worktree"` [L23](../../../packages/protocol/src/workspace-diff.ts#L23).
- `workspaceDiff.scope` literal. `"call"` [L37](../../../packages/protocol/src/workspace-diff.ts#L37), `"turn"` [L43](../../../packages/protocol/src/workspace-diff.ts#L43), `"thread", "uncommitted"` [L49](../../../packages/protocol/src/workspace-diff.ts#L49).

### Direct object-policy sites

These use a direct Zod constructor or call a catchall. All other `stored` and `args` call sites use the policies above, including their nested shapes. Preserve refinements attached to child schemas and each spread into a new object constructor.

| Source | Constructor sites |
| --- | --- |
| [`compaction.ts`](../../../packages/protocol/src/compaction.ts) | `compactionDetails` `object` [L6](../../../packages/protocol/src/compaction.ts#L6), `compactionEntryData` `catchall(z.json())` [L16](../../../packages/protocol/src/compaction.ts#L16) |
| [`hub/documents.ts`](../../../packages/protocol/src/hub/documents.ts) | `pushPlaintext.answers` `strictObject` [L62](../../../packages/protocol/src/hub/documents.ts#L62) |
| [`hub/git-installation.ts`](../../../packages/protocol/src/hub/git-installation.ts) | `installation` `strictObject` [L11](../../../packages/protocol/src/hub/git-installation.ts#L11), `permissions` `strictObject` [L17](../../../packages/protocol/src/hub/git-installation.ts#L17), `gitInstallationRequest` `strictObject` [L29](../../../packages/protocol/src/hub/git-installation.ts#L29), `gitInstallationReceipt` `object` [L33](../../../packages/protocol/src/hub/git-installation.ts#L33), `gitSetupSession` `strictObject` [L46](../../../packages/protocol/src/hub/git-installation.ts#L46), `gitSetupCommand` `strictObject` [L55](../../../packages/protocol/src/hub/git-installation.ts#L55), `gitSetupCommand` `strictObject` [L56](../../../packages/protocol/src/hub/git-installation.ts#L56), `gitSetupCommand` `strictObject` [L60](../../../packages/protocol/src/hub/git-installation.ts#L60), `gitManifestApp` `object` [L63](../../../packages/protocol/src/hub/git-installation.ts#L63), `gitManifestApp.owner` `object` [L67](../../../packages/protocol/src/hub/git-installation.ts#L67), `gitInstalledApp` `object` [L70](../../../packages/protocol/src/hub/git-installation.ts#L70), `gitInstalledApp.account` `object` [L73](../../../packages/protocol/src/hub/git-installation.ts#L73), `gitInstalledApp.permissions` `object` [L75](../../../packages/protocol/src/hub/git-installation.ts#L75) |
| [`personal-mail.ts`](../../../packages/protocol/src/personal-mail.ts) | `personalMailCall` `object` [L249](../../../packages/protocol/src/personal-mail.ts#L249), `personalMailRequest` `object` [L258](../../../packages/protocol/src/personal-mail.ts#L258), `personalMailRequest` `object` [L259](../../../packages/protocol/src/personal-mail.ts#L259), `personalMailReply` `object` [L262](../../../packages/protocol/src/personal-mail.ts#L262), `personalMailReply` `object` [L267](../../../packages/protocol/src/personal-mail.ts#L267) |
| [`project/memory-transfer.ts`](../../../packages/protocol/src/project/memory-transfer.ts) | `memoryMarkdownChunk` `object` [L19](../../../packages/protocol/src/project/memory-transfer.ts#L19), `memoryMarkdownDetails` `object` [L37](../../../packages/protocol/src/project/memory-transfer.ts#L37), `memoryForgetTransfer` `object` [L49](../../../packages/protocol/src/project/memory-transfer.ts#L49), `memoryForgetTransfer.job` `object` [L51](../../../packages/protocol/src/project/memory-transfer.ts#L51), `memoryForgetTransfer` `object` [L60](../../../packages/protocol/src/project/memory-transfer.ts#L60) |
| [`project/views.ts`](../../../packages/protocol/src/project/views.ts) | `historicalStatusEntry` `object` [L52](../../../packages/protocol/src/project/views.ts#L52), `historicalStatusEntry.card` `object` [L55](../../../packages/protocol/src/project/views.ts#L55) |
| [`schema.ts`](../../../packages/protocol/src/schema.ts) | `stored.schema` `looseObject` [L9](../../../packages/protocol/src/schema.ts#L9), `args.schema` `strictObject` [L15](../../../packages/protocol/src/schema.ts#L15), `openEnum.codec` `object` [L32](../../../packages/protocol/src/schema.ts#L32) |
| [`website.ts`](../../../packages/protocol/src/website.ts) | `websiteSearchParameters` `strictObject` [L3](../../../packages/protocol/src/website.ts#L3), `demonstrationStep` `looseObject` [L27](../../../packages/protocol/src/website.ts#L27), `demonstrationStep` `looseObject` [L28](../../../packages/protocol/src/website.ts#L28), `demonstrationStep` `looseObject` [L34](../../../packages/protocol/src/website.ts#L34), `demonstrationStep` `looseObject` [L41](../../../packages/protocol/src/website.ts#L41), `demonstrationStep` `looseObject` [L42](../../../packages/protocol/src/website.ts#L42), `demonstrationRecording` `looseObject` [L46](../../../packages/protocol/src/website.ts#L46), `websiteSlotDesignation` `strictObject` [L55](../../../packages/protocol/src/website.ts#L55), `websiteBuildParameters` `strictObject` [L74](../../../packages/protocol/src/website.ts#L74), `websiteBuildParameters.demonstration` `strictObject` [L86](../../../packages/protocol/src/website.ts#L86), `websiteBuildParameters.confirmation` `strictObject` [L103](../../../packages/protocol/src/website.ts#L103), `websiteBuildParameters.payment` `strictObject` [L116](../../../packages/protocol/src/website.ts#L116), `websiteBuildParameters.outputs` `strictObject` [L125](../../../packages/protocol/src/website.ts#L125), `websiteBuildParameters.effect` `strictObject` [L131](../../../packages/protocol/src/website.ts#L131), `websitePublishParameters` `strictObject` [L144](../../../packages/protocol/src/website.ts#L144), `websitePaymentCeiling` `strictObject` [L150](../../../packages/protocol/src/website.ts#L150), `websiteRunParameters` `strictObject` [L157](../../../packages/protocol/src/website.ts#L157), `websiteJobsParameters` `strictObject` [L175](../../../packages/protocol/src/website.ts#L175), `websiteJobParameters` `strictObject` [L192](../../../packages/protocol/src/website.ts#L192), `valueRef` `strictObject` [L195](../../../packages/protocol/src/website.ts#L195), `valueRef` `strictObject` [L196](../../../packages/protocol/src/website.ts#L196), `valueRef` `strictObject` [L197](../../../packages/protocol/src/website.ts#L197), `target` `strictObject` [L200](../../../packages/protocol/src/website.ts#L200), `websiteProgramStep` `strictObject` [L202](../../../packages/protocol/src/website.ts#L202), `websiteProgramStep` `strictObject` [L203](../../../packages/protocol/src/website.ts#L203), `websiteProgramStep` `strictObject` [L204](../../../packages/protocol/src/website.ts#L204), `websiteProgramStep` `strictObject` [L205](../../../packages/protocol/src/website.ts#L205), `websiteProgramStep` `strictObject` [L206](../../../packages/protocol/src/website.ts#L206), `websiteProgramStep` `strictObject` [L207](../../../packages/protocol/src/website.ts#L207), `websiteProgramStep` `strictObject` [L208](../../../packages/protocol/src/website.ts#L208), `websiteProgramStep` `strictObject` [L209](../../../packages/protocol/src/website.ts#L209), `websiteProgram` `strictObject` [L213](../../../packages/protocol/src/website.ts#L213), `websiteProgram.effect` `strictObject` [L221](../../../packages/protocol/src/website.ts#L221), `websiteProgram.effect.amount` `strictObject` [L229](../../../packages/protocol/src/website.ts#L229), `websiteProgram.payment` `strictObject` [L231](../../../packages/protocol/src/website.ts#L231), `websiteProgram.confirm` `strictObject` [L235](../../../packages/protocol/src/website.ts#L235), `websiteProgram.reconcile` `strictObject` [L238](../../../packages/protocol/src/website.ts#L238), `websiteProgram.outputs` `strictObject` [L239](../../../packages/protocol/src/website.ts#L239), `websiteProgram.recording` `strictObject` [L241](../../../packages/protocol/src/website.ts#L241) |


## 5. Architectural smells, schema duplication and optimization findings

The target for Phase 4 is 50% lower memory and twice the speed. The observations below come from source inspection. The existing note at `web-crypto.ts:24` cites a measured group-commit issue. This atlas contains no fresh measurements. Preserve wire and persisted semantics first. Use corpus replay, strict model cassette comparison, and crash/recovery scenarios to validate any performance substitution.

| Candidate | Evidence in the current code | Likely cost or drift | Check before changing it |
| --- | --- | --- | --- |
| Hub control and binary layout ownership | `controls.ts` combines 456 lines of pairing, account, mail, placement, quotas and forwarding. `binary.ts` has 383 lines for layout, validation, direction, directory shells and relay. The binary path mixes manual fixed-field checks, Zod ID checks, public inference field checks and JSON. [JSON](../../../packages/protocol/src/hub/controls.ts), [Binary](../../../packages/protocol/src/hub/binary.ts). | Changes to a shared wire family are spread across layout, tag, alias and consumer. `fields.read` builds an object, then `decodeHubFrame` spreads it into a second object. Binary encode builds a parts array, small varint/string buffers and a final frame. JSON nested in binary incurs validation and encoding. | Drive replay of representative DATA, directory snapshots and offers through both directions, measuring allocations/frame and throughput. Keep DATA relay's in-place mutation. Compare exact boundary errors, oversized MAIL_PUT request extraction and the overloaded route/page direction cases. |
| Header forwarding copies fields it does not use | `decodeHeader` visits each known shape key to construct `known` before choosing to parse the original `raw` for forwarding. It locates each shape with a linear search. [Header decode](../../../packages/protocol/src/header.ts#L106). | The default forward mode performs an avoidable object allocation and feature scan. A lookup keyed by tag plus result discriminator is a separate candidate. | Measure normal encrypted session traffic and trace/event bursts. Preserve unknown forward fields, malformed known result errors and feature-gated consume behavior. |
| Repeated JSON traversal and copies | Owned Hub control validates the decoded record and scans public strings/keys. Forwarded control parses and scans in decode, then calls decode again when encoding. Binary JSON uses another public scan. Mail validates signed/raw/parsed canonical data and rebuilds signature input, and push uses canonicalization around sealing/opening. [Controls](../../../packages/protocol/src/hub/controls.ts#L425), [Binary JSON fields](../../../packages/protocol/src/hub/binary.ts#L82), [Public field scanning](../../../packages/protocol/src/public-inference-fields.ts), [Mailbox intake](../../../packages/protocol/src/hub/mailbox-envelope.ts#L225). | Parsed objects, recursive walking, text encode, byte copies and canonicalization stack across layers. Raw forwarding provides an existing path for keeping bytes. | Profile parsed header size and call frequency before optimizing. Reuse verified bytes only where lifetime and trust are explicit. Keep signature input exact, token handling over both keys and values, distinct ACK reasons, raw forwarded JSON and temporary plaintext clearing. |
| Replica fold copies on every accepted event | `foldProjectEvent` spreads project, staff, work, decisions and attention before several snapshot fallback checks. It scans member claims, splices lists, sorts newly added staff and parses the whole next snapshot. [Fold](../../../packages/protocol/src/project/fold-event.ts#L27). | Allocation and repeated scans scale with retained project rows. Rejected folds can allocate before returning fallback. | Verify reference identity for repeats, fallback order, claim pagination and version/tie-break behavior. Measure active replicas with sizes and event shapes from real snapshots. |
| Read-page reassembly is duplicated | `projectReadPage` and `projectReadRows` both parse fragment headers, allocate decoded parts, concatenate, decode UTF-8, parse JSON and reconstruct a record. Page mode stops at a complete row boundary even if there is a continuation. Stream mode continues. [Read rows](../../../packages/protocol/src/project/read-rows.ts). | The state and failure checks can drift between the two loops. Intermediate part buffers and `Object.entries` plus `Object.fromEntries` allocate per completed fragmented row. Each fragment's supplied total is checked locally, and there is no separately pinned initial total in either parser. | Use a shared assembler only after proving exact acceptance, error order, cursor and abort boundaries. Treat tighter total validation as a behavior change. Record common-case sizes and adversarial fragmentation from a bounded corpus. |
| Model resolution mixes data, matching and prompt rendering | `harness-models.ts` is 1,105 lines. Catalogue constants, aliases, availability explanations, version resolution and prompt formatting share the file. Resolution builds maps and merged arrays, sorts candidate lists and repeatedly parses versions and families. Prompt highlights filter and sort separately per family. [Harness catalogues and resolver](../../../packages/protocol/src/harness-models.ts). | Repeated regex parsing, candidate sorting and copied model/effort rows can cost time or allocations in repeated selections. The top-level catalogue also loads with the resolver. | Measure resolver calls and downstream model-prefix serialization. A precomputed immutable catalogue or one decoration pass must preserve host override order, match class, unavailable reasons, locale tie-break and exact prompt summary. |
| Project tool and persisted schemas drift independently | `project/records.ts` has 551 lines spanning settings, roles, decisions, memory, bus and registry. `project/operations.ts` has 369 lines for args, receipt decoding, settings and view contracts. `project/work.ts` has 283 lines for several work and finance paths. `memoryApply` and consolidation's nested `change` share many fields and descriptions but differ in categories, tags, slug and conflict note. Public setting patches, persisted records and inherited changes have deliberate closed/open/nullable differences. [Records](../../../packages/protocol/src/project/records.ts), [Operations](../../../packages/protocol/src/project/operations.ts), [Work](../../../packages/protocol/src/project/work.ts), [Consolidation](../../../packages/protocol/src/project/consolidation.ts). | Cross-file shape spread and refinement duplication can hide semantic drift. A shared field definition can reduce duplication while changing model-visible schema output if it also unifies descriptions, defaults, field order or input policies. | Compare exported input schemas, exact tool schemas as sent to the model, and acceptance/encode matrices. Keep current open-versus-closed, parsed-versus-wire, and optional-versus-null distinctions. |
| Some method registries repeat their discriminators | `personalMailMethodShapes` and `personalMailCommand` repeat the provider call catalogue. `applePersonalMethodShapes` and `applePersonalMethodLiteral` repeat Apple method choices. `spacesMethodShapes` and `spaceMethodName` repeat Spaces operations. MCP prompt routes adapt related BP input shapes and repeat method names in RP discrimination. [Personal Mail](../../../packages/protocol/src/personal-mail.ts), [Apple](../../../packages/protocol/src/apple-personal.ts), [Spaces](../../../packages/protocol/src/spaces.ts), [MCP prompts](../../../packages/protocol/src/mcp-prompts.ts), [Forwarding](../../../packages/protocol/src/forwarding.ts). | Adding a method requires multiple catalogue edits. Personal mail's three send arg shapes also repeat email/subject validation. The wire wrapper adds request IDs only for mutating variants. | Compare call unions, mutation flags, wrapper placement, strictness, transport-specific dropped keys and same-input method decoding. Derive both tables only if that evidence stays equal. |
| Binary staging and browser decompression have separate allocation profiles | `encodeEnvelopeWithPrefix` uses a single final buffer and ASCII fast path. `FrameDecoder` borrows input and reuses owned storage. `decodedBody` constructs Blob and decompression streams, collects chunks, then joins them. `HubReader` returns subarrays while its writer stages separate pieces. `connector-callback.ts` and signature helpers allocate working typed arrays where ownership permits clearing. [Envelope](../../../packages/protocol/src/codec.ts), [Frame borrowing](../../../packages/protocol/src/frame.ts), [Hub fields](../../../packages/protocol/src/hub/fields.ts), [Callback sealing](../../../packages/protocol/src/hub/connector-callback.ts). | Dropping borrow semantics or converting between Buffer and Uint8Array can undo existing savings. Compressed payloads have peak memory from chunks plus the final body. | Measure split and unsplit streams, retained lifetimes, compressed-body limits and cancellation using actual transport sizes. Preserve copy-versus-borrow lifetime and error behavior. |
| Canonical JSON and schema classification repeat serialization | `canonicalJson` validates the full object tree before calling the canonical serializer. `equalCanonicalJson` validates both trees and attempts direct JSON equality before canonical equality. `classifySchemas` repeatedly uses it in its recursive and union matching loops. `exportSchemas` clones the same converted schema for each alias. [Canonical](../../../packages/protocol/src/canonical.ts), [Classifier](../../../packages/protocol/src/classifier.ts), [Schema export](../../../packages/protocol/src/export.ts). | CPU and allocations on large catalogues or signed records. Registry tooling runs less often than relay framing and project folds. | Profile catalogue builds and signing separately. Preserve canonical signed bytes and clean input rejection. Preserve independent output shapes when export paths share a converted schema. |
| Cryptographic helper overlap already includes a durable lock optimization | `crypto.ts` provides incremental/one-shot Nobel SHA-256 and `web-crypto.ts` adapts Bun's inline digest or Web Crypto. The invariant at `sha256` ties the Bun inline path to project SQLite write-lock duration. P-256 JWK import and canonical base64url checks recur across mailbox, attach, erasure and push. [Hash adapter](../../../packages/protocol/src/crypto.ts), [Inline digest invariant](../../../packages/protocol/src/web-crypto.ts#L24), [First attach](../../../packages/protocol/src/hub/first-attach.ts), [Erasure](../../../packages/protocol/src/hub/account-erasure.ts). | Unified async abstractions can add a lasting lock penalty. Repeated key import is a possible cost, and caching can risk stale membership semantics and unbounded retention. | Measure group commit with real write-lock timing and bound any cache to the exact key identity and valid lifetime. Preserve raw/DER boundaries and ordering, revocation/expiry and trust checks. |

## Coverage record

The file set was enumerated with `rg --files packages/protocol/src` and checked against direct TypeScript directory enumeration. The index covers 807 direct exports, 218 named or star re-export entries, 529 literal/enum/discriminator sites, 70 direct object-policy sites and 63 package subpaths. The source-link check resolved each linked file and line number. A runtime spot check compared the map with the 24 binary tags, 39 owned Hub controls, 35 forwarded Hub controls and 15 SSP errors. It also checked unknown-field retention and rejection, open-enum round trips, malformed known operation receipts, and byte-exact forwarded JSON. The 148 project refusal spellings were compared in source order. Runtime references point to the source that owns behavior outside this slice. A parity proof for the eventual rewrite requires comparisons against those runtime owners and their persisted fixtures.
