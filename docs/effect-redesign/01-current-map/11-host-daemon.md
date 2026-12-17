# Hudson host daemon

This shard maps the current implementation under `packages/host/src/daemon/`. The file index uses public symbol names and source links. The flows point to the private functions and adjacent implementation owners that define the corresponding behavior. Use these links to recover exact wire schemas, prompt text, persisted values, and error details during the Effect v4 and Effect UI rewrite.

The parity target is identical agent behavior. Preserve the order of durable writes and observable sends, caller identity, request and delivery identity, payload bytes, path and model resolution, steering and follow-up semantics, compacted context, and the results clients see at each failure and reconnect boundary. The daemon delegates prompt assembly, Pi/vendor context, actual compaction, and tool execution to the runner and broker. Daemon request routing and runner wake/grant order are part of those behaviors.

## 1. Host daemon architecture overview

| Component | Runtime responsibility |
| --- | --- |
| Entry and modes | [`daemonCommand`](../../../packages/host/src/daemon/index.ts#L34) calls `daemonModeCommand` with fatal log flushing and live discovery checks. [`modes.ts`](../../../packages/host/src/daemon/modes.ts) owns service, foreground, detached, ephemeral enrollment, and saved self-kept modes, including detach readiness and cron policy. |
| Process and launcher | [`runHostDaemon`](../../../packages/host/src/daemon/bootstrap.ts#L183) owns the top-level lifetimes, lock, heartbeat, store worker, process identity, discovery token and epoch, listeners, scheduler, and admission. [`DaemonControl`](../../../packages/host/src/daemon/control.ts#L8) owns launcher messages and the trial commit barrier. |
| Runtime graph | [`daemonRuntime`](../../../packages/host/src/daemon/runtime.ts#L137) selects native and injected dependencies. [`openHostServices`](../../../packages/host/src/daemon/services.ts#L188) constructs `Deliveries`, `ServiceWakes`, runner registry/listener/runtime, command reconciliation, heartbeat, admission, summary projection, suspension and deletion services, metadata, owner access, controls, forks, and the local session handler. |
| Feature installation | [`DaemonMounts.open`](../../../packages/host/src/daemon/mount.ts#L120) attaches installed mounts and injected mounts before settings load. Each mount can register SSP, RP, hub controls, uplinks, scheduler jobs and timers, activity/start/sleep/reconnect observers, outbox targets, config and blob handlers, and channel sources. Duplicate keys fail. Deadline entries are single-use, identity-checked, and canceled on disposal. |
| Call and streaming ingress | The private Unix daemon and owner listeners use [`serveLocalSession`](../../../packages/host/src/local/ssp.ts#L96). The private runner listener uses [`RunnerListener`](../../../packages/host/src/runners/listener.ts#L280). [`hostMailbox`](../../../packages/host/src/daemon/mailbox.ts) adapts hub and custody traffic into Noise sessions, authenticated peer calls, subscriptions, blob range reads, and host controls. |
| Durable ownership | `daemon.lock` serializes a daemon per home. Per-thread writers are independently guarded by the placement epoch, runner registry and native lock. `RunnerReconciliation` reconciles registered processes with OS identity and returns handed deliveries when necessary. Runner registration and promotion live in [`runners/registry.ts`](../../../packages/host/src/runners/registry.ts); launch and custody are in [`runners/runtime.ts`](../../../packages/host/src/runners/runtime.ts) and [`runners/spawn.ts`](../../../packages/host/src/runners/spawn.ts). [`HostBroker`](../../../packages/host/src/runners/broker.ts#L231) supervises the broker independently of individual runners. |
| Durable records and publication | Policy and project records, the host store, and runner thread files have separate writers. Host, thread, conversation, project, diagnostics, and feature channels project those records. Signed directory publication, account/placement mail, and owner notices reconcile from durable state across an uplink reconnect. |

## 2. Complete file-by-file index

Paths below are relative to `packages/host/src/daemon/`. Symbol links land on declarations or re-exports. Class member names refer to the linked class. Each entry also anchors named implementation helpers, mount callbacks, literal protocol outcomes, and inline SQL predicates where present. Settings and host job arguments link to their call site, including identifiers resolved by the surrounding code.

### Daemon core

#### Process and composition

- [`bootstrap.ts`](../../../packages/host/src/daemon/bootstrap.ts) (597 lines). Owns preflight, discovery, daemon epoch, store worker, mode-specific enrollment, admission, sockets, readiness, scheduler startup, and ordered stop or swap.
  Interfaces [`DaemonContext`](../../../packages/host/src/daemon/bootstrap.ts#L76), [`DaemonServices`](../../../packages/host/src/daemon/bootstrap.ts#L132), [`DaemonBootstrapOptions`](../../../packages/host/src/daemon/bootstrap.ts#L156).
  Functions [`runHostDaemon`](../../../packages/host/src/daemon/bootstrap.ts#L183).
  Internal [`daemonMessages`](../../../packages/host/src/daemon/bootstrap.ts#L39), [`DaemonLog`](../../../packages/host/src/daemon/bootstrap.ts#L62),
  [`InitialEnrollment`](../../../packages/host/src/daemon/bootstrap.ts#L63), [`ResumedEnrollment`](../../../packages/host/src/daemon/bootstrap.ts#L64).

- [`calls.ts`](../../../packages/host/src/daemon/calls.ts) (63 lines). Defines typed call errors and the startup, active, and shutdown admission lifecycle with bounded drain.
  Classes [`HostCallError`](../../../packages/host/src/daemon/calls.ts#L4), [`DaemonAdmissionError`](../../../packages/host/src/daemon/calls.ts#L13), [`DaemonCalls`](../../../packages/host/src/daemon/calls.ts#L19).
  Class members [`code`](../../../packages/host/src/daemon/calls.ts#L5), [`details`](../../../packages/host/src/daemon/calls.ts#L6), [`constructor`](../../../packages/host/src/daemon/calls.ts#L7),
  [`constructor`](../../../packages/host/src/daemon/calls.ts#L14), [`active`](../../../packages/host/src/daemon/calls.ts#L23), [`start`](../../../packages/host/src/daemon/calls.ts#L26),
  [`stop`](../../../packages/host/src/daemon/calls.ts#L30), [`run`](../../../packages/host/src/daemon/calls.ts#L33), [`drain`](../../../packages/host/src/daemon/calls.ts#L55).
  Literal outcomes [`shutting_down`](../../../packages/host/src/daemon/calls.ts#L41), [`busy`](../../../packages/host/src/daemon/calls.ts#L42).

- [`control.ts`](../../../packages/host/src/daemon/control.ts) (165 lines). Owns the launcher pipe, update trial barrier, stage acknowledgements, shutdown reason, and pending-stop reporting.
  Types [`ShutdownReason`](../../../packages/host/src/daemon/control.ts#L7).
  Classes [`DaemonControl`](../../../packages/host/src/daemon/control.ts#L8).
  Class members [`trialPending`](../../../packages/host/src/daemon/control.ts#L19), [`signal`](../../../packages/host/src/daemon/control.ts#L23), [`reason`](../../../packages/host/src/daemon/control.ts#L26),
  [`failure`](../../../packages/host/src/daemon/control.ts#L29), [`constructor`](../../../packages/host/src/daemon/control.ts#L33), [`awaitCommit`](../../../packages/host/src/daemon/control.ts#L114),
  [`ready`](../../../packages/host/src/daemon/control.ts#L125), [`requestUpdate`](../../../packages/host/src/daemon/control.ts#L128), [`acknowledgedUpdate`](../../../packages/host/src/daemon/control.ts#L132),
  [`shutdown`](../../../packages/host/src/daemon/control.ts#L148), [`stopping`](../../../packages/host/src/daemon/control.ts#L153), [`Symbol.dispose`](../../../packages/host/src/daemon/control.ts#L157).
  Internal methods and functions [`#send`](../../../packages/host/src/daemon/control.ts#L110).
  Writes [`update trial`](../../../packages/host/src/daemon/control.ts#L41).

- [`enrollment.ts`](../../../packages/host/src/daemon/enrollment.ts) (220 lines). Decodes sandbox enrollment and binds its custodian, identity, provider session, and epoch before serving.
  Values [`sandboxEnrollmentSchema`](../../../packages/host/src/daemon/enrollment.ts#L42).
  Types [`SandboxEnrollment`](../../../packages/host/src/daemon/enrollment.ts#L50).
  Interfaces [`SandboxEnrollmentPorts`](../../../packages/host/src/daemon/enrollment.ts#L53).
  Functions [`enrollSandbox`](../../../packages/host/src/daemon/enrollment.ts#L126).
  Internal [`noiseKey`](../../../packages/host/src/daemon/enrollment.ts#L26), [`peer`](../../../packages/host/src/daemon/enrollment.ts#L27), [`common`](../../../packages/host/src/daemon/enrollment.ts#L28),
  [`Peer`](../../../packages/host/src/daemon/enrollment.ts#L51), [`CustodyLink`](../../../packages/host/src/daemon/enrollment.ts#L52), [`readFd`](../../../packages/host/src/daemon/enrollment.ts#L70),
  [`statFd`](../../../packages/host/src/daemon/enrollment.ts#L71), [`priorEpoch`](../../../packages/host/src/daemon/enrollment.ts#L73), [`flushDirectory`](../../../packages/host/src/daemon/enrollment.ts#L87),
  [`consume`](../../../packages/host/src/daemon/enrollment.ts#L95).

- [`index.ts`](../../../packages/host/src/daemon/index.ts) (119 lines). Exposes the host daemon package facade and invokes mode dispatch with fatal log flushing, signal-triggered shutdown, and discovery-based status.
  Type re-exports [`SandboxRouteFrame`](../../../packages/host/src/daemon/index.ts#L3), [`UplinkSandboxRoutes`](../../../packages/host/src/daemon/index.ts#L4),
  [`UplinkSession`](../../../packages/host/src/daemon/index.ts#L5), [`EnrolledMoveLink`](../../../packages/host/src/daemon/index.ts#L7), [`OpenMovePeer`](../../../packages/host/src/daemon/index.ts#L7),
  [`DaemonBootstrapOptions`](../../../packages/host/src/daemon/index.ts#L18), [`DaemonContext`](../../../packages/host/src/daemon/index.ts#L19), [`DaemonServices`](../../../packages/host/src/daemon/index.ts#L20),
  [`CreatePin`](../../../packages/host/src/daemon/index.ts#L24), [`CompileThreadProfile`](../../../packages/host/src/daemon/index.ts#L26), [`DeviceCallCarrier`](../../../packages/host/src/daemon/index.ts#L29),
  [`DeviceCallOutcome`](../../../packages/host/src/daemon/index.ts#L29), [`DaemonMode`](../../../packages/host/src/daemon/index.ts#L30), [`HostRuntimeAdapters`](../../../packages/host/src/daemon/index.ts#L31),
  [`HostComponents`](../../../packages/host/src/daemon/index.ts#L32), [`HostServicePorts`](../../../packages/host/src/daemon/index.ts#L32), [`QueuedRunnerSummary`](../../../packages/host/src/daemon/index.ts#L92),
  [`LocalSessionOptions`](../../../packages/host/src/daemon/index.ts#L94), [`HostMailbox`](../../../packages/host/src/daemon/index.ts#L96), [`DaemonMount`](../../../packages/host/src/daemon/index.ts#L98),
  [`DaemonMountServices`](../../../packages/host/src/daemon/index.ts#L98).
  Re-exports [`liveDiscovery`](../../../packages/host/src/daemon/index.ts#L15), [`localPlacementCutover`](../../../packages/host/src/daemon/index.ts#L16), [`runHostDaemon`](../../../packages/host/src/daemon/index.ts#L21),
  [`captureToolEnvironment`](../../../packages/host/src/daemon/index.ts#L23), [`createLocalThread`](../../../packages/host/src/daemon/index.ts#L24),
  [`compileHostThreadProfile`](../../../packages/host/src/daemon/index.ts#L25), [`stockPolicySnapshot`](../../../packages/host/src/daemon/index.ts#L26),
  [`probeHostSandbox`](../../../packages/host/src/daemon/index.ts#L27), [`HostCallError`](../../../packages/host/src/daemon/index.ts#L28), [`sendDeviceCall`](../../../packages/host/src/daemon/index.ts#L29),
  [`detachedCronLine`](../../../packages/host/src/daemon/index.ts#L30), [`daemonRuntime`](../../../packages/host/src/daemon/index.ts#L31), [`openHostServices`](../../../packages/host/src/daemon/index.ts#L32),
  [`observeQueuedRunnerSummaries`](../../../packages/host/src/daemon/index.ts#L92), [`publishDiscovery`](../../../packages/host/src/daemon/index.ts#L93),
  [`serveLocalSession`](../../../packages/host/src/daemon/index.ts#L94), [`readHostMembership`](../../../packages/host/src/daemon/index.ts#L100), [`acceptedLocalDelivery`](../../../packages/host/src/daemon/index.ts#L101),
  [`acceptLocalChannelEvent`](../../../packages/host/src/daemon/index.ts#L102), [`forwardBrokerCoverage`](../../../packages/host/src/daemon/index.ts#L103),
  [`brokerTranscription`](../../../packages/host/src/daemon/index.ts#L105), [`brokerWatch`](../../../packages/host/src/daemon/index.ts#L106), [`observeBrokerEffects`](../../../packages/host/src/daemon/index.ts#L107),
  [`observeSkillRevisionFetch`](../../../packages/host/src/daemon/index.ts#L108), [`observeChannelSettlements`](../../../packages/host/src/daemon/index.ts#L110),
  [`observeChannelAcknowledgements`](../../../packages/host/src/daemon/index.ts#L111), [`scopedHome`](../../../packages/host/src/daemon/index.ts#L112),
  [`answerPairedChannel`](../../../packages/host/src/daemon/index.ts#L114), [`registerAdvisoryInventory`](../../../packages/host/src/daemon/index.ts#L115),
  [`pairedChannelAccountHalt`](../../../packages/host/src/daemon/index.ts#L116), [`readInteractionClosure`](../../../packages/host/src/daemon/index.ts#L117),
  [`readOpenInteractionCards`](../../../packages/host/src/daemon/index.ts#L117), [`bindChiefDirectoryChannels`](../../../packages/host/src/daemon/index.ts#L119).
  Functions [`daemonCommand`](../../../packages/host/src/daemon/index.ts#L34).
  Literal outcomes [`status=running`](../../../packages/host/src/daemon/index.ts#L44), [`status=stopped`](../../../packages/host/src/daemon/index.ts#L50).

- [`listeners.ts`](../../../packages/host/src/daemon/listeners.ts) (135 lines). Binds runner, standard daemon, and private owner sockets. Tracks inodes, repairs missing sockets, and drains retired listeners on disposal.
  Classes [`DaemonListeners`](../../../packages/host/src/daemon/listeners.ts#L15).
  Class members [`constructor`](../../../packages/host/src/daemon/listeners.ts#L26), [`ownedSockets`](../../../packages/host/src/daemon/listeners.ts#L40),
  [`bindRunner`](../../../packages/host/src/daemon/listeners.ts#L63), [`bindDaemon`](../../../packages/host/src/daemon/listeners.ts#L67), [`tick`](../../../packages/host/src/daemon/listeners.ts#L72),
  [`Symbol.asyncDispose`](../../../packages/host/src/daemon/listeners.ts#L116).
  Internal [`Endpoint`](../../../packages/host/src/daemon/listeners.ts#L8), [`Listener`](../../../packages/host/src/daemon/listeners.ts#L9), [`Binding`](../../../packages/host/src/daemon/listeners.ts#L10),
  [`ListenerPaths`](../../../packages/host/src/daemon/listeners.ts#L12), [`Acceptors`](../../../packages/host/src/daemon/listeners.ts#L13).
  Internal methods and functions [`#path`](../../../packages/host/src/daemon/listeners.ts#L36), [`#bind`](../../../packages/host/src/daemon/listeners.ts#L47),
  [`#repair`](../../../packages/host/src/daemon/listeners.ts#L81), [`#close`](../../../packages/host/src/daemon/listeners.ts#L121).

- [`modes.ts`](../../../packages/host/src/daemon/modes.ts) (344 lines). Parses foreground, service, detached, enrolled, and saved-self startup options. Handles detached launch and cron supervision.
  Types [`DaemonMode`](../../../packages/host/src/daemon/modes.ts#L17).
  Interfaces [`DaemonModeOptions`](../../../packages/host/src/daemon/modes.ts#L23).
  Functions [`detachedCronLine`](../../../packages/host/src/daemon/modes.ts#L67), [`daemonModeCommand`](../../../packages/host/src/daemon/modes.ts#L265).
  Internal [`errorCode`](../../../packages/host/src/daemon/modes.ts#L36), [`statFd`](../../../packages/host/src/daemon/modes.ts#L40), [`writeFd`](../../../packages/host/src/daemon/modes.ts#L41),
  [`closeFd`](../../../packages/host/src/daemon/modes.ts#L42), [`truncateFd`](../../../packages/host/src/daemon/modes.ts#L43), [`syncFd`](../../../packages/host/src/daemon/modes.ts#L44),
  [`descriptor`](../../../packages/host/src/daemon/modes.ts#L46), [`cronWord`](../../../packages/host/src/daemon/modes.ts#L59), [`socketRunning`](../../../packages/host/src/daemon/modes.ts#L76),
  [`detached`](../../../packages/host/src/daemon/modes.ts#L87), [`enrollment`](../../../packages/host/src/daemon/modes.ts#L144), [`waitForEnrollment`](../../../packages/host/src/daemon/modes.ts#L165),
  [`ownIdentity`](../../../packages/host/src/daemon/modes.ts#L193), [`foreground`](../../../packages/host/src/daemon/modes.ts#L199).
  Literal outcomes [`status=already-running`](../../../packages/host/src/daemon/modes.ts#L91), [`status=starting`](../../../packages/host/src/daemon/modes.ts#L103),
  [`status=started`](../../../packages/host/src/daemon/modes.ts#L141), [`status=error`](../../../packages/host/src/daemon/modes.ts#L338).

- [`mount.ts`](../../../packages/host/src/daemon/mount.ts) (205 lines). Composes feature mounts and registers SSP, RP, hub, scheduler, settings, outbox, and publisher callbacks with scoped disposal.
  Interfaces [`DaemonMountServices`](../../../packages/host/src/daemon/mount.ts#L30).
  Types [`DaemonMount`](../../../packages/host/src/daemon/mount.ts#L65).
  Classes [`DaemonMounts`](../../../packages/host/src/daemon/mount.ts#L98).
  Class members [`notificationSources`](../../../packages/host/src/daemon/mount.ts#L99), [`blobSources`](../../../packages/host/src/daemon/mount.ts#L100),
  [`serviceTimers`](../../../packages/host/src/daemon/mount.ts#L101), [`jobs`](../../../packages/host/src/daemon/mount.ts#L102), [`sleep`](../../../packages/host/src/daemon/mount.ts#L103),
  [`starts`](../../../packages/host/src/daemon/mount.ts#L104), [`activity`](../../../packages/host/src/daemon/mount.ts#L105), [`reconnect`](../../../packages/host/src/daemon/mount.ts#L106),
  [`uplinks`](../../../packages/host/src/daemon/mount.ts#L107), [`hub`](../../../packages/host/src/daemon/mount.ts#L108), [`calls`](../../../packages/host/src/daemon/mount.ts#L109),
  [`runners`](../../../packages/host/src/daemon/mount.ts#L110), [`outboxes`](../../../packages/host/src/daemon/mount.ts#L111), [`start`](../../../packages/host/src/daemon/mount.ts#L115),
  [`open`](../../../packages/host/src/daemon/mount.ts#L120).
  Internal [`NotificationSource`](../../../packages/host/src/daemon/mount.ts#L16), [`Scope`](../../../packages/host/src/daemon/mount.ts#L18), [`Outbox`](../../../packages/host/src/daemon/mount.ts#L19),
  [`Deadline`](../../../packages/host/src/daemon/mount.ts#L25), [`Timer`](../../../packages/host/src/daemon/mount.ts#L26), [`Call`](../../../packages/host/src/daemon/mount.ts#L27),
  [`Runner`](../../../packages/host/src/daemon/mount.ts#L28), [`once`](../../../packages/host/src/daemon/mount.ts#L71), [`register`](../../../packages/host/src/daemon/mount.ts#L83),
  [`observe`](../../../packages/host/src/daemon/mount.ts#L91).

- [`preflight.ts`](../../../packages/host/src/daemon/preflight.ts) (131 lines). Checks user, private paths, filesystem, descriptor limit, and locale. Holds daemon.lock through outstanding borrowers.
  Classes [`DaemonPreflightError`](../../../packages/host/src/daemon/preflight.ts#L13).
  Functions [`fileDescriptorLimit`](../../../packages/host/src/daemon/preflight.ts#L22), [`acquireDaemonPreflight`](../../../packages/host/src/daemon/preflight.ts#L47).
  Class members [`exitCode`](../../../packages/host/src/daemon/preflight.ts#L14), [`constructor`](../../../packages/host/src/daemon/preflight.ts#L15).
  Internal [`PreflightExitCode`](../../../packages/host/src/daemon/preflight.ts#L9), [`execute`](../../../packages/host/src/daemon/preflight.ts#L21), [`characterSet`](../../../packages/host/src/daemon/preflight.ts#L33).

- [`removal.ts`](../../../packages/host/src/daemon/removal.ts) (169 lines). Prepares and finalizes authenticated owner removal, including host/thread checks, revocation receipt, private socket identity, and scheduling shutdown.
  Types [`RemovalReceipt`](../../../packages/host/src/daemon/removal.ts#L16).
  Functions [`localRemoval`](../../../packages/host/src/daemon/removal.ts#L24).
  Internal [`Target`](../../../packages/host/src/daemon/removal.ts#L15), [`Ports`](../../../packages/host/src/daemon/removal.ts#L17).
  Internal methods and functions [`remoteArbiter`](../../../packages/host/src/daemon/removal.ts#L35), [`prepare`](../../../packages/host/src/daemon/removal.ts#L44).
  Literal outcomes [`idempotency_conflict`](../../../packages/host/src/daemon/removal.ts#L57), [`busy`](../../../packages/host/src/daemon/removal.ts#L62),
  [`unavailable`](../../../packages/host/src/daemon/removal.ts#L100), [`reason=host.remove`](../../../packages/host/src/daemon/removal.ts#L110), [`outcome=done`](../../../packages/host/src/daemon/removal.ts#L112),
  [`forbidden`](../../../packages/host/src/daemon/removal.ts#L135), [`invalid`](../../../packages/host/src/daemon/removal.ts#L158).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/removal.ts#L92),
  [`DELETE kv`](../../../packages/host/src/daemon/removal.ts#L121). SQL predicates containing identity, placement, or request fields [`L147`](../../../packages/host/src/daemon/removal.ts#L147).

- [`runtime-calls.ts`](../../../packages/host/src/daemon/runtime-calls.ts) (205 lines). Routes local SSP calls that remain after the host services switch. Composes policy, records, inference, built-ins, and registered mounts.
  Interfaces [`RuntimeCallContext`](../../../packages/host/src/daemon/runtime-calls.ts#L24).
  Functions [`dispatchRuntimeCall`](../../../packages/host/src/daemon/runtime-calls.ts#L42).

- [`runtime.ts`](../../../packages/host/src/daemon/runtime.ts) (910 lines). Composes production ports, supervised runner and broker paths, inference, policy, host facts, channel sources, mounts, and relay attachment.
  Types [`HostRuntimeAdapters`](../../../packages/host/src/daemon/runtime.ts#L88).
  Functions [`daemonRuntime`](../../../packages/host/src/daemon/runtime.ts#L137).
  Internal [`run`](../../../packages/host/src/daemon/runtime.ts#L68), [`publicSigningKey`](../../../packages/host/src/daemon/runtime.ts#L69), [`identityResult`](../../../packages/host/src/daemon/runtime.ts#L76),
  [`localPrincipal`](../../../packages/host/src/daemon/runtime.ts#L80), [`connected`](../../../packages/host/src/daemon/runtime.ts#L132), [`readRangeHeader`](../../../packages/host/src/daemon/runtime.ts#L902).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/runtime.ts#L243), [`superseded`](../../../packages/host/src/daemon/runtime.ts#L405), [`invalid`](../../../packages/host/src/daemon/runtime.ts#L438),
  [`stale_owner`](../../../packages/host/src/daemon/runtime.ts#L443), [`closed`](../../../packages/host/src/daemon/runtime.ts#L458), [`not_found`](../../../packages/host/src/daemon/runtime.ts#L531),
  [`unsupported`](../../../packages/host/src/daemon/runtime.ts#L544).
  SQL predicates containing identity, placement, or request fields [`L527`](../../../packages/host/src/daemon/runtime.ts#L527).

- [`services.ts`](../../../packages/host/src/daemon/services.ts) (1454 lines). Constructs the host components, wires runner launch, admission, and publication, and implements the first-level host SSP switch.
  Types [`HostClass`](../../../packages/host/src/daemon/services.ts#L73).
  Interfaces [`HostServicePorts`](../../../packages/host/src/daemon/services.ts#L74), [`HostComponents`](../../../packages/host/src/daemon/services.ts#L144).
  Functions [`openHostServices`](../../../packages/host/src/daemon/services.ts#L188).
  Internal methods and functions [`armContention`](../../../packages/host/src/daemon/services.ts#L292), [`prepareLaunch`](../../../packages/host/src/daemon/services.ts#L328),
  [`finishExit`](../../../packages/host/src/daemon/services.ts#L418).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/services.ts#L344), [`unsupported`](../../../packages/host/src/daemon/services.ts#L711), [`busy`](../../../packages/host/src/daemon/services.ts#L714),
  [`invalid`](../../../packages/host/src/daemon/services.ts#L722), [`unavailable`](../../../packages/host/src/daemon/services.ts#L834), [`not_found`](../../../packages/host/src/daemon/services.ts#L1020),
  [`not_authorised`](../../../packages/host/src/daemon/services.ts#L1073).
  Writes [`UPDATE threads`](../../../packages/host/src/daemon/services.ts#L205), [`update failed`](../../../packages/host/src/daemon/services.ts#L514).

- [`update.ts`](../../../packages/host/src/daemon/update.ts) (108 lines). Validates update admission, staged receipts, signed URL support, launcher acknowledgements, and audit on refusal.
  Functions [`requestHostUpdate`](../../../packages/host/src/daemon/update.ts#L24).
  Internal [`updateInput`](../../../packages/host/src/daemon/update.ts#L17).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/update.ts#L36), [`incompatible`](../../../packages/host/src/daemon/update.ts#L103).
  Writes [`update checksum`](../../../packages/host/src/daemon/update.ts#L55).

- [`watchdog.ts`](../../../packages/host/src/daemon/watchdog.ts) (74 lines). Emits atomic process heartbeats, samples event-loop delay, and expires a nonresponsive worker relationship.
  Classes [`DaemonHeartbeat`](../../../packages/host/src/daemon/watchdog.ts#L3).
  Functions [`observeHeartbeat`](../../../packages/host/src/daemon/watchdog.ts#L46).
  Class members [`shared`](../../../packages/host/src/daemon/watchdog.ts#L4), [`loopDelayP99`](../../../packages/host/src/daemon/watchdog.ts#L12), [`constructor`](../../../packages/host/src/daemon/watchdog.ts#L21),
  [`Symbol.dispose`](../../../packages/host/src/daemon/watchdog.ts#L40).


#### Transport and views

- [`blobs.ts`](../../../packages/host/src/daemon/blobs.ts) (86 lines). Composes the daemon blob store with attached runner lookup and project blob readers. Inspect blob authorization and range reads.
  Functions [`localBlobs`](../../../packages/host/src/daemon/blobs.ts#L12).
  Internal methods and functions [`placement`](../../../packages/host/src/daemon/blobs.ts#L20).
  Literal outcomes [`unknown_thread`](../../../packages/host/src/daemon/blobs.ts#L75), [`invalid`](../../../packages/host/src/daemon/blobs.ts#L77),
  [`reason=threadArchived`](../../../packages/host/src/daemon/blobs.ts#L77), [`stale_owner`](../../../packages/host/src/daemon/blobs.ts#L79).
  SQL predicates containing identity, placement, or request fields [`L23`](../../../packages/host/src/daemon/blobs.ts#L23).

- [`channel-settlements.ts`](../../../packages/host/src/daemon/channel-settlements.ts) (28 lines). Registers and reports paired channel settlement observers by host store.
  Functions [`observeChannelSettlements`](../../../packages/host/src/daemon/channel-settlements.ts#L10), [`reportChannelSettlement`](../../../packages/host/src/daemon/channel-settlements.ts#L21).
  Internal [`Settlement`](../../../packages/host/src/daemon/channel-settlements.ts#L6), [`Observer`](../../../packages/host/src/daemon/channel-settlements.ts#L7), [`observers`](../../../packages/host/src/daemon/channel-settlements.ts#L8).

- [`conversation-channels.ts`](../../../packages/host/src/daemon/conversation-channels.ts) (330 lines). Maps SSP conversation names to runner windows, prepared reader handles, and RP conversation subscriptions. Owns the relay-tier and reconnect behavior at the runner boundary.
  Classes [`ConversationChannels`](../../../packages/host/src/daemon/conversation-channels.ts#L45).
  Class members [`constructor`](../../../packages/host/src/daemon/conversation-channels.ts#L52), [`subscribed`](../../../packages/host/src/daemon/conversation-channels.ts#L61),
  [`update`](../../../packages/host/src/daemon/conversation-channels.ts#L64), [`source`](../../../packages/host/src/daemon/conversation-channels.ts#L159).
  Internal [`View`](../../../packages/host/src/daemon/conversation-channels.ts#L26), [`address`](../../../packages/host/src/daemon/conversation-channels.ts#L41),
  [`route`](../../../packages/host/src/daemon/conversation-channels.ts#L42), [`entry`](../../../packages/host/src/daemon/conversation-channels.ts#L44).
  Internal methods and functions [`#attach`](../../../packages/host/src/daemon/conversation-channels.ts#L82), [`#detach`](../../../packages/host/src/daemon/conversation-channels.ts#L128).
  Literal outcomes [`reason=runner_disconnected`](../../../packages/host/src/daemon/conversation-channels.ts#L214), [`reason=head_not_in_history`](../../../packages/host/src/daemon/conversation-channels.ts#L278).

- [`custody-call.ts`](../../../packages/host/src/daemon/custody-call.ts) (38 lines). Builds an SSP invocation from a custody frame and authenticated sandbox principal.
  Functions [`custodyInvocation`](../../../packages/host/src/daemon/custody-call.ts#L12).
  Internal [`guestOperations`](../../../packages/host/src/daemon/custody-call.ts#L5).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/custody-call.ts#L24), [`invalid`](../../../packages/host/src/daemon/custody-call.ts#L30).

- [`darwin-membership.ts`](../../../packages/host/src/daemon/darwin-membership.ts) (51 lines). Adapts Darwin membership and directory change notifications for daemon watchers.
  Functions [`darwinMembershipChanges`](../../../packages/host/src/daemon/darwin-membership.ts#L7), [`darwinDirectoryChanges`](../../../packages/host/src/daemon/darwin-membership.ts#L11).
  Types [`DirectoryEvents`](../../../packages/host/src/daemon/darwin-membership.ts#L10).

- [`dependent-directory.ts`](../../../packages/host/src/daemon/dependent-directory.ts) (47 lines). Resolves the home for dependent local methods from the current account and thread placement.
  Values [`localDependentMethods`](../../../packages/host/src/daemon/dependent-directory.ts#L6).
  Functions [`resolveDependent`](../../../packages/host/src/daemon/dependent-directory.ts#L8).
  SQL predicates containing identity, placement, or request fields [`L18`](../../../packages/host/src/daemon/dependent-directory.ts#L18).

- [`dependent-pairing.ts`](../../../packages/host/src/daemon/dependent-pairing.ts) (78 lines). Persists dependent pairing material and waits for the paired certificate using the defined retry schedule.
  Values [`dependentPairingSeed`](../../../packages/host/src/daemon/dependent-pairing.ts#L14), [`pairingResultSchedule`](../../../packages/host/src/daemon/dependent-pairing.ts#L27).
  Functions [`receivePairedCertificate`](../../../packages/host/src/daemon/dependent-pairing.ts#L36).
  Internal [`Identity`](../../../packages/host/src/daemon/dependent-pairing.ts#L26), [`resultWindowMs`](../../../packages/host/src/daemon/dependent-pairing.ts#L34).

- [`device-call.ts`](../../../packages/host/src/daemon/device-call.ts) (65 lines). Defines typed device-call carrier, request, and outcome contracts with request id propagation.
  Types [`DeviceCallParams`](../../../packages/host/src/daemon/device-call.ts#L22), [`DeviceCallOutcome`](../../../packages/host/src/daemon/device-call.ts#L29), [`DeviceCallCarrier`](../../../packages/host/src/daemon/device-call.ts#L30).
  Functions [`sendDeviceCall`](../../../packages/host/src/daemon/device-call.ts#L32).
  Internal [`definition`](../../../packages/host/src/daemon/device-call.ts#L6), [`method`](../../../packages/host/src/daemon/device-call.ts#L8), [`explicitSspCodes`](../../../packages/host/src/daemon/device-call.ts#L10),
  [`transportDropMessage`](../../../packages/host/src/daemon/device-call.ts#L20).
  Literal outcomes [`state=unknown`](../../../packages/host/src/daemon/device-call.ts#L60).

- [`device-watch.ts`](../../../packages/host/src/daemon/device-watch.ts) (68 lines). Shares membership change observation across device sessions and releases the source with its listeners.
  Classes [`DeviceMembershipChanges`](../../../packages/host/src/daemon/device-watch.ts#L5).
  Class members [`constructor`](../../../packages/host/src/daemon/device-watch.ts#L10), [`listen`](../../../packages/host/src/daemon/device-watch.ts#L58), [`Symbol.dispose`](../../../packages/host/src/daemon/device-watch.ts#L63).
  Internal methods and functions [`#open`](../../../packages/host/src/daemon/device-watch.ts#L27), [`#changed`](../../../packages/host/src/daemon/device-watch.ts#L55).

- [`directory-retirements.ts`](../../../packages/host/src/daemon/directory-retirements.ts) (53 lines). Tracks and reports directory retirement work for publisher reconciliation.
  Functions [`observeDirectoryRetirement`](../../../packages/host/src/daemon/directory-retirements.ts#L6), [`directoryRetired`](../../../packages/host/src/daemon/directory-retirements.ts#L17),
  [`pendingDirectoryRetirements`](../../../packages/host/src/daemon/directory-retirements.ts#L21).
  Internal [`observers`](../../../packages/host/src/daemon/directory-retirements.ts#L5).
  SQL predicates containing identity, placement, or request fields [`L30`](../../../packages/host/src/daemon/directory-retirements.ts#L30).

- [`enrollment-link.ts`](../../../packages/host/src/daemon/enrollment-link.ts) (109 lines). Authenticates and attaches an enrollment custody carrier, then binds its lifetime and mailbox exchange.
  Interfaces [`EnrollmentCarrier`](../../../packages/host/src/daemon/enrollment-link.ts#L15).
  Functions [`acceptEnrollmentLink`](../../../packages/host/src/daemon/enrollment-link.ts#L29).
  Internal [`CustodyEndpoint`](../../../packages/host/src/daemon/enrollment-link.ts#L21).
  Internal methods and functions [`receive`](../../../packages/host/src/daemon/enrollment-link.ts#L82).

- [`facts.ts`](../../../packages/host/src/daemon/facts.ts) (850 lines). Builds and refreshes host facts, workspace listings, notifications, summary sources, sandbox availability, and directory change watchers.
  Interfaces [`HostFactSources`](../../../packages/host/src/daemon/facts.ts#L59), [`SandboxProbeSystem`](../../../packages/host/src/daemon/facts.ts#L89).
  Functions [`hostClassFor`](../../../packages/host/src/daemon/facts.ts#L67), [`createSandboxProbe`](../../../packages/host/src/daemon/facts.ts#L99),
  [`createCachedSandboxProbe`](../../../packages/host/src/daemon/facts.ts#L133), [`openHostFacts`](../../../packages/host/src/daemon/facts.ts#L316).
  Values [`probeHostSandbox`](../../../packages/host/src/daemon/facts.ts#L131).
  Internal [`Facts`](../../../packages/host/src/daemon/facts.ts#L39), [`Context`](../../../packages/host/src/daemon/facts.ts#L40), [`inheritedAccessWindowMs`](../../../packages/host/src/daemon/facts.ts#L43),
  [`SourceFacts`](../../../packages/host/src/daemon/facts.ts#L44), [`absent`](../../../packages/host/src/daemon/facts.ts#L73), [`configRevision`](../../../packages/host/src/daemon/facts.ts#L77),
  [`nativeSandboxProbe`](../../../packages/host/src/daemon/facts.ts#L94), [`WORKSPACE_SIZE_TTL_MS`](../../../packages/host/src/daemon/facts.ts#L156),
  [`WORKSPACE_DU_CONCURRENCY`](../../../packages/host/src/daemon/facts.ts#L157), [`workspaceRow`](../../../packages/host/src/daemon/facts.ts#L159), [`WorkspaceSize`](../../../packages/host/src/daemon/facts.ts#L176),
  [`workspaceList`](../../../packages/host/src/daemon/facts.ts#L177).
  Internal methods and functions [`listWorkspaces`](../../../packages/host/src/daemon/facts.ts#L343), [`resolveInherited`](../../../packages/host/src/daemon/facts.ts#L363),
  [`projectRows`](../../../packages/host/src/daemon/facts.ts#L382), [`counters`](../../../packages/host/src/daemon/facts.ts#L413), [`drainProgress`](../../../packages/host/src/daemon/facts.ts#L422),
  [`project`](../../../packages/host/src/daemon/facts.ts#L432), [`publishWhileOpen`](../../../packages/host/src/daemon/facts.ts#L680), [`refresh`](../../../packages/host/src/daemon/facts.ts#L693),
  [`countersChanged`](../../../packages/host/src/daemon/facts.ts#L709), [`publishSummaryRows`](../../../packages/host/src/daemon/facts.ts#L743), [`threadsChanged`](../../../packages/host/src/daemon/facts.ts#L749).
  Literal outcomes [`status=warn`](../../../packages/host/src/daemon/facts.ts#L483), [`status=unknown`](../../../packages/host/src/daemon/facts.ts#L489).
  Writes [`update history`](../../../packages/host/src/daemon/facts.ts#L836). SQL predicates containing identity, placement, or request fields [`L454`](../../../packages/host/src/daemon/facts.ts#L454),
  [`L460`](../../../packages/host/src/daemon/facts.ts#L460).

- [`host-membership.ts`](../../../packages/host/src/daemon/host-membership.ts) (67 lines). Reads validated membership and resolves the applicable account for an enrolled thread.
  Functions [`readHostMembership`](../../../packages/host/src/daemon/host-membership.ts#L16), [`enrolledThreadAccount`](../../../packages/host/src/daemon/host-membership.ts#L52).
  Internal [`enrolment`](../../../packages/host/src/daemon/host-membership.ts#L9).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/host-membership.ts#L45), [`not_authorised`](../../../packages/host/src/daemon/host-membership.ts#L65).

- [`local-device.ts`](../../../packages/host/src/daemon/local-device.ts) (94 lines). Resolves local device auth and verifies SSH device proof against stored membership and the session challenge.
  Functions [`localDevice`](../../../packages/host/src/daemon/local-device.ts#L10), [`sshDevice`](../../../packages/host/src/daemon/local-device.ts#L55).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/local-device.ts#L19), [`unavailable`](../../../packages/host/src/daemon/local-device.ts#L26).

- [`mailbox.ts`](../../../packages/host/src/daemon/mailbox.ts) (250 lines). Adapts authenticated hub/custody subscriptions, SSP requests, blob reads, device changes, and uplink controls into the host services.
  Interfaces [`RemoteSessionTrust`](../../../packages/host/src/daemon/mailbox.ts#L38), [`HostMailbox`](../../../packages/host/src/daemon/mailbox.ts#L44).
  Types [`StartHostUplink`](../../../packages/host/src/daemon/mailbox.ts#L62).
  Functions [`hostMailbox`](../../../packages/host/src/daemon/mailbox.ts#L135).
  Internal [`disposition`](../../../packages/host/src/daemon/mailbox.ts#L28), [`Disposition`](../../../packages/host/src/daemon/mailbox.ts#L29), [`Call`](../../../packages/host/src/daemon/mailbox.ts#L30),
  [`VerifiedMail`](../../../packages/host/src/daemon/mailbox.ts#L31), [`SessionOptions`](../../../packages/host/src/daemon/mailbox.ts#L37), [`callOutcome`](../../../packages/host/src/daemon/mailbox.ts#L67),
  [`applyMail`](../../../packages/host/src/daemon/mailbox.ts#L77).

- [`membership-kqueue.ts`](../../../packages/host/src/daemon/membership-kqueue.ts) (59 lines). Implements Darwin kqueue event definitions and watching for membership changes.
  Values [`kernelEventSize`](../../../packages/host/src/daemon/membership-kqueue.ts#L4), [`userFilter`](../../../packages/host/src/daemon/membership-kqueue.ts#L5).
  Functions [`darwinEvents`](../../../packages/host/src/daemon/membership-kqueue.ts#L11).
  Internal [`vnodeFilter`](../../../packages/host/src/daemon/membership-kqueue.ts#L6), [`addClear`](../../../packages/host/src/daemon/membership-kqueue.ts#L7),
  [`trigger`](../../../packages/host/src/daemon/membership-kqueue.ts#L8), [`vnodeChanges`](../../../packages/host/src/daemon/membership-kqueue.ts#L9).
  Internal methods and functions [`change`](../../../packages/host/src/daemon/membership-kqueue.ts#L19).

- [`membership-worker.ts`](../../../packages/host/src/daemon/membership-worker.ts) (106 lines). Runs the Darwin membership watcher worker, including watch updates and resource cleanup. Worker entry point with module-local bindings.
  Internal [`{ queue, directory, kind }`](../../../packages/host/src/daemon/membership-worker.ts#L8), [`port`](../../../packages/host/src/daemon/membership-worker.ts#L9),
  [`events`](../../../packages/host/src/daemon/membership-worker.ts#L11), [`eventsOnly`](../../../packages/host/src/daemon/membership-worker.ts#L12),
  [`handles`](../../../packages/host/src/daemon/membership-worker.ts#L13), [`missing`](../../../packages/host/src/daemon/membership-worker.ts#L14), [`inspect`](../../../packages/host/src/daemon/membership-worker.ts#L21),
  [`scan`](../../../packages/host/src/daemon/membership-worker.ts#L48).
  Internal methods and functions [`record`](../../../packages/host/src/daemon/membership-worker.ts#L51).

- [`owner-notice-queue.ts`](../../../packages/host/src/daemon/owner-notice-queue.ts) (180 lines). Queues and retries host notices in a durable outbox. Wakes the host when queued work becomes due.
  Values [`ownerNoticeOutboxSchedule`](../../../packages/host/src/daemon/owner-notice-queue.ts#L23).
  Functions [`queueHostNotice`](../../../packages/host/src/daemon/owner-notice-queue.ts#L73), [`openHostNoticeQueue`](../../../packages/host/src/daemon/owner-notice-queue.ts#L120).
  Internal [`target`](../../../packages/host/src/daemon/owner-notice-queue.ts#L31), [`payload`](../../../packages/host/src/daemon/owner-notice-queue.ts#L32),
  [`Payload`](../../../packages/host/src/daemon/owner-notice-queue.ts#L37), [`Input`](../../../packages/host/src/daemon/owner-notice-queue.ts#L38), [`Sender`](../../../packages/host/src/daemon/owner-notice-queue.ts#L39),
  [`queues`](../../../packages/host/src/daemon/owner-notice-queue.ts#L44), [`priorNotice`](../../../packages/host/src/daemon/owner-notice-queue.ts#L46).
  Internal methods and functions [`flush`](../../../packages/host/src/daemon/owner-notice-queue.ts#L137), [`run`](../../../packages/host/src/daemon/owner-notice-queue.ts#L165).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/owner-notice-queue.ts#L163).
  Literal outcomes [`status=applied`](../../../packages/host/src/daemon/owner-notice-queue.ts#L67).

- [`peer-call.ts`](../../../packages/host/src/daemon/peer-call.ts) (288 lines). Authenticates host and sandbox peers, tries applicable carriers, and scopes lease and move authority to the session.
  Types [`InvokePeer`](../../../packages/host/src/daemon/peer-call.ts#L31).
  Functions [`certifiedBorrower`](../../../packages/host/src/daemon/peer-call.ts#L177), [`authenticatedPeerCalls`](../../../packages/host/src/daemon/peer-call.ts#L209).
  Internal [`CustodyPrincipal`](../../../packages/host/src/daemon/peer-call.ts#L27), [`denied`](../../../packages/host/src/daemon/peer-call.ts#L42), [`hostActor`](../../../packages/host/src/daemon/peer-call.ts#L46),
  [`delegation`](../../../packages/host/src/daemon/peer-call.ts#L64), [`custodyIdentity`](../../../packages/host/src/daemon/peer-call.ts#L71).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/peer-call.ts#L43).
  SQL predicates containing identity, placement, or request fields [`L137`](../../../packages/host/src/daemon/peer-call.ts#L137), [`L138`](../../../packages/host/src/daemon/peer-call.ts#L138).

- [`published-notifications.ts`](../../../packages/host/src/daemon/published-notifications.ts) (87 lines). Retains and releases directory notification publications across refreshes.
  Functions [`openPublishedNotifications`](../../../packages/host/src/daemon/published-notifications.ts#L22).
  Internal [`Push`](../../../packages/host/src/daemon/published-notifications.ts#L9), [`migrations`](../../../packages/host/src/daemon/published-notifications.ts#L10).
  Writes [`DELETE host_published_notices`](../../../packages/host/src/daemon/published-notifications.ts#L55), [`INSERT host_published_notices`](../../../packages/host/src/daemon/published-notifications.ts#L74).

- [`standing-certificate.ts`](../../../packages/host/src/daemon/standing-certificate.ts) (44 lines). Reads and remembers standing host certificates used by authenticated peers.
  Functions [`readStandingCertificate`](../../../packages/host/src/daemon/standing-certificate.ts#L15), [`rememberStandingCertificate`](../../../packages/host/src/daemon/standing-certificate.ts#L25).
  Internal [`standing`](../../../packages/host/src/daemon/standing-certificate.ts#L7), [`Standing`](../../../packages/host/src/daemon/standing-certificate.ts#L8),
  [`Home`](../../../packages/host/src/daemon/standing-certificate.ts#L9), [`receiptFile`](../../../packages/host/src/daemon/standing-certificate.ts#L11).

- [`thread-channels.ts`](../../../packages/host/src/daemon/thread-channels.ts) (127 lines). Exposes per-thread detail and interaction-card channels and invalidates subscribed views on change.
  Classes [`ThreadChannels`](../../../packages/host/src/daemon/thread-channels.ts#L12).
  Class members [`constructor`](../../../packages/host/src/daemon/thread-channels.ts#L17), [`subscribed`](../../../packages/host/src/daemon/thread-channels.ts#L26),
  [`changed`](../../../packages/host/src/daemon/thread-channels.ts#L29), [`source`](../../../packages/host/src/daemon/thread-channels.ts#L32).
  Internal [`encoder`](../../../packages/host/src/daemon/thread-channels.ts#L10), [`Watch`](../../../packages/host/src/daemon/thread-channels.ts#L11).
  Literal outcomes [`reason=failed`](../../../packages/host/src/daemon/thread-channels.ts#L89), [`reason=snapshot_refreshed`](../../../packages/host/src/daemon/thread-channels.ts#L116).

- [`thread-reads.ts`](../../../packages/host/src/daemon/thread-reads.ts) (130 lines). Reads thread entries from a current runner or a prepared read peer while preserving range/cursor semantics.
  Functions [`readPeer`](../../../packages/host/src/daemon/thread-reads.ts#L11), [`readThreadEntries`](../../../packages/host/src/daemon/thread-reads.ts#L84).
  Internal [`page`](../../../packages/host/src/daemon/thread-reads.ts#L33), [`Query`](../../../packages/host/src/daemon/thread-reads.ts#L46), [`readBatch`](../../../packages/host/src/daemon/thread-reads.ts#L48),
  [`custodyPage`](../../../packages/host/src/daemon/thread-reads.ts#L104), [`pageFromRunner`](../../../packages/host/src/daemon/thread-reads.ts#L110).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/thread-reads.ts#L29), [`too_large`](../../../packages/host/src/daemon/thread-reads.ts#L80),
  [`invalid`](../../../packages/host/src/daemon/thread-reads.ts#L86), [`stale_owner`](../../../packages/host/src/daemon/thread-reads.ts#L99).

- [`thread-search.ts`](../../../packages/host/src/daemon/thread-search.ts) (121 lines). Searches thread entries through running or prepared read peers and formats unavailable/partial results.
  Functions [`searchThreads`](../../../packages/host/src/daemon/thread-search.ts#L67).
  Internal [`params`](../../../packages/host/src/daemon/thread-search.ts#L10), [`reply`](../../../packages/host/src/daemon/thread-search.ts#L20), [`Hit`](../../../packages/host/src/daemon/thread-search.ts#L31),
  [`Host`](../../../packages/host/src/daemon/thread-search.ts#L32), [`parallelThreads`](../../../packages/host/src/daemon/thread-search.ts#L34), [`searchThread`](../../../packages/host/src/daemon/thread-search.ts#L36).

- [`thread-summary.ts`](../../../packages/host/src/daemon/thread-summary.ts) (300 lines). Projects durable thread rows into host directory/project summaries and public access chips.
  Functions [`readSummaryRows`](../../../packages/host/src/daemon/thread-summary.ts#L17), [`accessChip`](../../../packages/host/src/daemon/thread-summary.ts#L43),
  [`projectThreadSummary`](../../../packages/host/src/daemon/thread-summary.ts#L123).
  Interfaces [`ThreadDirectorySources`](../../../packages/host/src/daemon/thread-summary.ts#L66).
  Internal [`object`](../../../packages/host/src/daemon/thread-summary.ts#L27), [`fields`](../../../packages/host/src/daemon/thread-summary.ts#L28),
  [`accessSetting`](../../../packages/host/src/daemon/thread-summary.ts#L32), [`runnerFields`](../../../packages/host/src/daemon/thread-summary.ts#L71),
  [`emptyAttention`](../../../packages/host/src/daemon/thread-summary.ts#L92), [`counter`](../../../packages/host/src/daemon/thread-summary.ts#L102),
  [`inferenceWaitSchema`](../../../packages/host/src/daemon/thread-summary.ts#L103), [`RunnerSummaryFields`](../../../packages/host/src/daemon/thread-summary.ts#L104),
  [`runnerSummaries`](../../../packages/host/src/daemon/thread-summary.ts#L106), [`parseRunnerSummary`](../../../packages/host/src/daemon/thread-summary.ts#L107),
  [`runnerSummaryFields`](../../../packages/host/src/daemon/thread-summary.ts#L114).

- [`uplink-control.ts`](../../../packages/host/src/daemon/uplink-control.ts) (151 lines). Defines authenticated hub uplink, owned frame, peer project call, sandbox route, and control contracts.
  Types [`UplinkFrame`](../../../packages/host/src/daemon/uplink-control.ts#L5), [`UplinkPeer`](../../../packages/host/src/daemon/uplink-control.ts#L6),
  [`PeerProjectCall`](../../../packages/host/src/daemon/uplink-control.ts#L7), [`SandboxRouteFrame`](../../../packages/host/src/daemon/uplink-control.ts#L75),
  [`OpenUplink`](../../../packages/host/src/daemon/uplink-control.ts#L143), [`HostUplinkControl`](../../../packages/host/src/daemon/uplink-control.ts#L144),
  [`UplinkControlName`](../../../packages/host/src/daemon/uplink-control.ts#L149).
  Interfaces [`UplinkSandboxRoutes`](../../../packages/host/src/daemon/uplink-control.ts#L79), [`UplinkSession`](../../../packages/host/src/daemon/uplink-control.ts#L83).


#### Threads and delivery

- [`failed-creation.ts`](../../../packages/host/src/daemon/failed-creation.ts) (37 lines). Records an interrupted creation and classifies the thread directory for recovery or cleanup.
  Values [`interruptedCreation`](../../../packages/host/src/daemon/failed-creation.ts#L6).
  Functions [`emptyCreationDirectory`](../../../packages/host/src/daemon/failed-creation.ts#L14).
  SQL predicates containing identity, placement, or request fields [`L6`](../../../packages/host/src/daemon/failed-creation.ts#L6).

- [`fork-files.ts`](../../../packages/host/src/daemon/fork-files.ts) (149 lines). Stages, installs, and cleans up the spool and copied thread/workspace files for a fork.
  Functions [`forkSpool`](../../../packages/host/src/daemon/fork-files.ts#L26), [`stageForkFiles`](../../../packages/host/src/daemon/fork-files.ts#L35),
  [`installForkFiles`](../../../packages/host/src/daemon/fork-files.ts#L99), [`finishForkFiles`](../../../packages/host/src/daemon/fork-files.ts#L140).
  Internal [`missing`](../../../packages/host/src/daemon/fork-files.ts#L16), [`syncDirectory`](../../../packages/host/src/daemon/fork-files.ts#L19).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/fork-files.ts#L121).

- [`fork-ledger.ts`](../../../packages/host/src/daemon/fork-ledger.ts) (291 lines). Persists immutable fork intent, snapshot, workspace, and readiness. Recovers fork work under its request id.
  Types [`ForkIntent`](../../../packages/host/src/daemon/fork-ledger.ts#L36), [`ForkAddress`](../../../packages/host/src/daemon/fork-ledger.ts#L37), [`ForkWorkspace`](../../../packages/host/src/daemon/fork-ledger.ts#L43),
  [`ForkReady`](../../../packages/host/src/daemon/fork-ledger.ts#L64).
  Values [`forkSnapshot`](../../../packages/host/src/daemon/fork-ledger.ts#L44).
  Classes [`ForkLedger`](../../../packages/host/src/daemon/fork-ledger.ts#L88).
  Class members [`constructor`](../../../packages/host/src/daemon/fork-ledger.ts#L89), [`store`](../../../packages/host/src/daemon/fork-ledger.ts#L100), [`clock`](../../../packages/host/src/daemon/fork-ledger.ts#L101),
  [`host`](../../../packages/host/src/daemon/fork-ledger.ts#L102), [`reserve`](../../../packages/host/src/daemon/fork-ledger.ts#L104), [`state`](../../../packages/host/src/daemon/fork-ledger.ts#L185),
  [`capture`](../../../packages/host/src/daemon/fork-ledger.ts#L194), [`stage`](../../../packages/host/src/daemon/fork-ledger.ts#L212), [`publish`](../../../packages/host/src/daemon/fork-ledger.ts#L225).
  Internal [`bound`](../../../packages/host/src/daemon/fork-ledger.ts#L13), [`requested`](../../../packages/host/src/daemon/fork-ledger.ts#L24),
  [`destinationWorkspace`](../../../packages/host/src/daemon/fork-ledger.ts#L38), [`ready`](../../../packages/host/src/daemon/fork-ledger.ts#L54), [`phase`](../../../packages/host/src/daemon/fork-ledger.ts#L59),
  [`checkForkOwner`](../../../packages/host/src/daemon/fork-ledger.ts#L65).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/fork-ledger.ts#L77), [`stale_owner`](../../../packages/host/src/daemon/fork-ledger.ts#L83),
  [`busy`](../../../packages/host/src/daemon/fork-ledger.ts#L85), [`unsupported`](../../../packages/host/src/daemon/fork-ledger.ts#L111), [`invalid`](../../../packages/host/src/daemon/fork-ledger.ts#L135),
  [`idempotency_conflict`](../../../packages/host/src/daemon/fork-ledger.ts#L177), [`unavailable`](../../../packages/host/src/daemon/fork-ledger.ts#L182).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/fork-ledger.ts#L148), [`INSERT threads`](../../../packages/host/src/daemon/fork-ledger.ts#L154),
  [`UPDATE kv`](../../../packages/host/src/daemon/fork-ledger.ts#L204), [`UPDATE threads`](../../../packages/host/src/daemon/fork-ledger.ts#L249),
  [`INSERT bindings`](../../../packages/host/src/daemon/fork-ledger.ts#L267), [`INSERT arbiter`](../../../packages/host/src/daemon/fork-ledger.ts#L283),
  [`DELETE kv`](../../../packages/host/src/daemon/fork-ledger.ts#L288). SQL predicates containing identity, placement, or request fields [`L72`](../../../packages/host/src/daemon/fork-ledger.ts#L72),
  [`L163`](../../../packages/host/src/daemon/fork-ledger.ts#L163), [`L249`](../../../packages/host/src/daemon/fork-ledger.ts#L249).

- [`fork-snapshot.ts`](../../../packages/host/src/daemon/fork-snapshot.ts) (89 lines). Reads exact branch/entry and thread snapshot through runner RPC for fork creation.
  Functions [`captureForkSnapshot`](../../../packages/host/src/daemon/fork-snapshot.ts#L20).
  Internal [`selectedEntry`](../../../packages/host/src/daemon/fork-snapshot.ts#L18), [`checkpointEntry`](../../../packages/host/src/daemon/fork-snapshot.ts#L19).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/fork-snapshot.ts#L32), [`not_found`](../../../packages/host/src/daemon/fork-snapshot.ts#L43), [`unavailable`](../../../packages/host/src/daemon/fork-snapshot.ts#L72).

- [`interaction-answer.ts`](../../../packages/host/src/daemon/interaction-answer.ts) (237 lines). Validates and records interactive answers, paired-channel replies, and submitted text tied to cards.
  Functions [`answerInteraction`](../../../packages/host/src/daemon/interaction-answer.ts#L28), [`answerPairedChannel`](../../../packages/host/src/daemon/interaction-answer.ts#L130),
  [`answerSubmittedText`](../../../packages/host/src/daemon/interaction-answer.ts#L197).
  Internal [`input`](../../../packages/host/src/daemon/interaction-answer.ts#L17), [`AnswerHost`](../../../packages/host/src/daemon/interaction-answer.ts#L21),
  [`requireOwner`](../../../packages/host/src/daemon/interaction-answer.ts#L23), [`deliverOwnerAnswer`](../../../packages/host/src/daemon/interaction-answer.ts#L58),
  [`addressedText`](../../../packages/host/src/daemon/interaction-answer.ts#L169), [`ownerQuestion`](../../../packages/host/src/daemon/interaction-answer.ts#L178).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/interaction-answer.ts#L25), [`idempotency_conflict`](../../../packages/host/src/daemon/interaction-answer.ts#L87),
  [`reason=forbidden`](../../../packages/host/src/daemon/interaction-answer.ts#L103), [`reason=invalid`](../../../packages/host/src/daemon/interaction-answer.ts#L109),
  [`reason=not_found`](../../../packages/host/src/daemon/interaction-answer.ts#L112), [`invalid`](../../../packages/host/src/daemon/interaction-answer.ts#L206),
  [`inactive_branch`](../../../packages/host/src/daemon/interaction-answer.ts#L217), [`outcome=responded`](../../../packages/host/src/daemon/interaction-answer.ts#L223),
  [`status=admitted`](../../../packages/host/src/daemon/interaction-answer.ts#L236).

- [`interaction-cards.ts`](../../../packages/host/src/daemon/interaction-cards.ts) (185 lines). Reads open/closed card state and projects it into thread views with invalidation.
  Types [`Card`](../../../packages/host/src/daemon/interaction-cards.ts#L29).
  Functions [`readOpenInteractionCards`](../../../packages/host/src/daemon/interaction-cards.ts#L31), [`readInteractionClosure`](../../../packages/host/src/daemon/interaction-cards.ts#L66).
  Classes [`HostInteractionCards`](../../../packages/host/src/daemon/interaction-cards.ts#L102).
  Class members [`constructor`](../../../packages/host/src/daemon/interaction-cards.ts#L105), [`refresh`](../../../packages/host/src/daemon/interaction-cards.ts#L132), [`read`](../../../packages/host/src/daemon/interaction-cards.ts#L148).
  Internal [`payload`](../../../packages/host/src/daemon/interaction-cards.ts#L17), [`cards`](../../../packages/host/src/daemon/interaction-cards.ts#L30).
  Internal methods and functions [`#storeCards`](../../../packages/host/src/daemon/interaction-cards.ts#L108).
  Literal outcomes [`status=open`](../../../packages/host/src/daemon/interaction-cards.ts#L36), [`stale_owner`](../../../packages/host/src/daemon/interaction-cards.ts#L127).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/interaction-cards.ts#L116). SQL predicates containing identity, placement, or request fields [`L116`](../../../packages/host/src/daemon/interaction-cards.ts#L116),
  [`L156`](../../../packages/host/src/daemon/interaction-cards.ts#L156).

- [`owner-trigger.ts`](../../../packages/host/src/daemon/owner-trigger.ts) (232 lines). Reads the triggering owner input from durable thread context and corroborates owner-attributed memory writes.
  Interfaces [`OwnerTriggerContext`](../../../packages/host/src/daemon/owner-trigger.ts#L4).
  Functions [`readOwnerTriggerContext`](../../../packages/host/src/daemon/owner-trigger.ts#L77), [`corroboratesOwnerMemoryWrite`](../../../packages/host/src/daemon/owner-trigger.ts#L177).
  Internal [`parseJsonObject`](../../../packages/host/src/daemon/owner-trigger.ts#L9), [`extractPayloadText`](../../../packages/host/src/daemon/owner-trigger.ts#L34),
  [`isVerifiedOwnerSender`](../../../packages/host/src/daemon/owner-trigger.ts#L54), [`normalizeForMatch`](../../../packages/host/src/daemon/owner-trigger.ts#L120),
  [`STOPWORDS`](../../../packages/host/src/daemon/owner-trigger.ts#L127), [`significantTokens`](../../../packages/host/src/daemon/owner-trigger.ts#L161),
  [`MEMORY_COMMAND_RE`](../../../packages/host/src/daemon/owner-trigger.ts#L171), [`FORGET_COMMAND_RE`](../../../packages/host/src/daemon/owner-trigger.ts#L174).

- [`pasted-secrets.ts`](../../../packages/host/src/daemon/pasted-secrets.ts) (55 lines). Transforms owner-pasted secret text to secret handles and preserves stable identity across repeated requests.
  Functions [`protectPastedSecrets`](../../../packages/host/src/daemon/pasted-secrets.ts#L9).
  Internal [`Input`](../../../packages/host/src/daemon/pasted-secrets.ts#L8).
  Literal outcomes [`secret_unavailable`](../../../packages/host/src/daemon/pasted-secrets.ts#L40).

- [`requester-attribution.ts`](../../../packages/host/src/daemon/requester-attribution.ts) (2 lines). Exports the canonical chief attribution seed used by daemon-originated work.
  Functions [`chiefAttribution`](../../../packages/host/src/daemon/requester-attribution.ts#L1).

- [`submission.ts`](../../../packages/host/src/daemon/submission.ts) (225 lines). Resolves author, origin, uploads, special submission branches, and placement before recording work. Returns the durable submission outcome.
  Values [`pastedSecretHandles`](../../../packages/host/src/daemon/submission.ts#L16).
  Functions [`submitLocal`](../../../packages/host/src/daemon/submission.ts#L147).
  Internal [`Submit`](../../../packages/host/src/daemon/submission.ts#L18), [`imageBytes`](../../../packages/host/src/daemon/submission.ts#L33), [`payload`](../../../packages/host/src/daemon/submission.ts#L59).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/submission.ts#L50), [`too_large`](../../../packages/host/src/daemon/submission.ts#L54),
  [`inactive_branch`](../../../packages/host/src/daemon/submission.ts#L165), [`status=queued`](../../../packages/host/src/daemon/submission.ts#L221).

- [`thread-create.ts`](../../../packages/host/src/daemon/thread-create.ts) (668 lines). Reserves local or host-selected threads, private workspace, inference pins, creation witness, initial delivery, and placement under one idempotent request.
  Types [`ThreadCreate`](../../../packages/host/src/daemon/thread-create.ts#L48), [`CreatePin`](../../../packages/host/src/daemon/thread-create.ts#L49), [`RemoteStaffCheckout`](../../../packages/host/src/daemon/thread-create.ts#L55).
  Functions [`priorHarnessReservation`](../../../packages/host/src/daemon/thread-create.ts#L111), [`createLocalThread`](../../../packages/host/src/daemon/thread-create.ts#L123),
  [`reserveLocalThread`](../../../packages/host/src/daemon/thread-create.ts#L145).
  Internal [`ExternalLaunch`](../../../packages/host/src/daemon/thread-create.ts#L56), [`ProjectCreate`](../../../packages/host/src/daemon/thread-create.ts#L68),
  [`previousReservation`](../../../packages/host/src/daemon/thread-create.ts#L75), [`committedReservation`](../../../packages/host/src/daemon/thread-create.ts#L97).
  Literal outcomes [`idempotency_conflict`](../../../packages/host/src/daemon/thread-create.ts#L102), [`unavailable`](../../../packages/host/src/daemon/thread-create.ts#L107),
  [`unsupported`](../../../packages/host/src/daemon/thread-create.ts#L232), [`stale_owner`](../../../packages/host/src/daemon/thread-create.ts#L290), [`invalid`](../../../packages/host/src/daemon/thread-create.ts#L352),
  [`busy`](../../../packages/host/src/daemon/thread-create.ts#L640), [`stale_epoch`](../../../packages/host/src/daemon/thread-create.ts#L643).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/thread-create.ts#L380), [`INSERT workspaces`](../../../packages/host/src/daemon/thread-create.ts#L399),
  [`INSERT bindings`](../../../packages/host/src/daemon/thread-create.ts#L413), [`INSERT threads`](../../../packages/host/src/daemon/thread-create.ts#L557),
  [`INSERT arbiter`](../../../packages/host/src/daemon/thread-create.ts#L589),
  [`INSERT host_schedules`](../../../packages/host/src/daemon/thread-create.ts#L606). SQL predicates containing identity, placement, or request fields [`L240`](../../../packages/host/src/daemon/thread-create.ts#L240).

- [`thread-delete.ts`](../../../packages/host/src/daemon/thread-delete.ts) (767 lines). Runs epoch-bound thread retirement and deletion with recovery, trash retention, and eventual purge.
  Values [`threadDeleteRetrySchedule`](../../../packages/host/src/daemon/thread-delete.ts#L36), [`trashRetentionMs`](../../../packages/host/src/daemon/thread-delete.ts#L77).
  Types [`RetirePlacement`](../../../packages/host/src/daemon/thread-delete.ts#L67).
  Classes [`ThreadDeletion`](../../../packages/host/src/daemon/thread-delete.ts#L98).
  Functions [`purgeDeletedThread`](../../../packages/host/src/daemon/thread-delete.ts#L728).
  Class members [`constructor`](../../../packages/host/src/daemon/thread-delete.ts#L109), [`placement`](../../../packages/host/src/daemon/thread-delete.ts#L129),
  [`remove`](../../../packages/host/src/daemon/thread-delete.ts#L262), [`purge`](../../../packages/host/src/daemon/thread-delete.ts#L449), [`retryPending`](../../../packages/host/src/daemon/thread-delete.ts#L455),
  [`recover`](../../../packages/host/src/daemon/thread-delete.ts#L489), [`purgeTrash`](../../../packages/host/src/daemon/thread-delete.ts#L629).
  Internal [`witness`](../../../packages/host/src/daemon/thread-delete.ts#L45), [`intent`](../../../packages/host/src/daemon/thread-delete.ts#L49),
  [`deletePlacement`](../../../packages/host/src/daemon/thread-delete.ts#L57), [`pendingIntent`](../../../packages/host/src/daemon/thread-delete.ts#L61),
  [`deletionIntent`](../../../packages/host/src/daemon/thread-delete.ts#L62), [`pendingPrefix`](../../../packages/host/src/daemon/thread-delete.ts#L66), [`Intent`](../../../packages/host/src/daemon/thread-delete.ts#L74),
  [`prefix`](../../../packages/host/src/daemon/thread-delete.ts#L75), [`trashPrefix`](../../../packages/host/src/daemon/thread-delete.ts#L76), [`trashRecord`](../../../packages/host/src/daemon/thread-delete.ts#L78),
  [`receipt`](../../../packages/host/src/daemon/thread-delete.ts#L84), [`identity`](../../../packages/host/src/daemon/thread-delete.ts#L86).
  Internal methods and functions [`#validate`](../../../packages/host/src/daemon/thread-delete.ts#L165), [`#lock`](../../../packages/host/src/daemon/thread-delete.ts#L218),
  [`#pristine`](../../../packages/host/src/daemon/thread-delete.ts#L240), [`#retryLater`](../../../packages/host/src/daemon/thread-delete.ts#L257), [`#remove`](../../../packages/host/src/daemon/thread-delete.ts#L271),
  [`#tombstone`](../../../packages/host/src/daemon/thread-delete.ts#L296), [`#cleanup`](../../../packages/host/src/daemon/thread-delete.ts#L537), [`#finish`](../../../packages/host/src/daemon/thread-delete.ts#L556),
  [`#armTrash`](../../../packages/host/src/daemon/thread-delete.ts#L617), [`#trashPath`](../../../packages/host/src/daemon/thread-delete.ts#L626), [`#discard`](../../../packages/host/src/daemon/thread-delete.ts#L665).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/thread-delete.ts#L90), [`unknown_thread`](../../../packages/host/src/daemon/thread-delete.ts#L147),
  [`busy`](../../../packages/host/src/daemon/thread-delete.ts#L150), [`idempotency_conflict`](../../../packages/host/src/daemon/thread-delete.ts#L159), [`invalid`](../../../packages/host/src/daemon/thread-delete.ts#L216),
  [`outcome=done`](../../../packages/host/src/daemon/thread-delete.ts#L592).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/thread-delete.ts#L347), [`DELETE kv`](../../../packages/host/src/daemon/thread-delete.ts#L375),
  [`UPDATE threads`](../../../packages/host/src/daemon/thread-delete.ts#L396), [`DELETE wakes`](../../../packages/host/src/daemon/thread-delete.ts#L401),
  [`DELETE commands`](../../../packages/host/src/daemon/thread-delete.ts#L402), [`DELETE deliveries`](../../../packages/host/src/daemon/thread-delete.ts#L403),
  [`UPDATE host_schedules`](../../../packages/host/src/daemon/thread-delete.ts#L404), [`UPDATE host_schedule_runs`](../../../packages/host/src/daemon/thread-delete.ts#L406),
  [`DELETE suspensions`](../../../packages/host/src/daemon/thread-delete.ts#L409), [`DELETE arbiter`](../../../packages/host/src/daemon/thread-delete.ts#L411),
  [`DELETE directory_publications`](../../../packages/host/src/daemon/thread-delete.ts#L758), [`DELETE directory_thread_keys`](../../../packages/host/src/daemon/thread-delete.ts#L759),
  [`DELETE bindings`](../../../packages/host/src/daemon/thread-delete.ts#L762),
  [`DELETE threads`](../../../packages/host/src/daemon/thread-delete.ts#L765). SQL predicates containing identity, placement, or request fields [`L143`](../../../packages/host/src/daemon/thread-delete.ts#L143),
  [`L173`](../../../packages/host/src/daemon/thread-delete.ts#L173), [`L202`](../../../packages/host/src/daemon/thread-delete.ts#L202), [`L411`](../../../packages/host/src/daemon/thread-delete.ts#L411),
  [`L559`](../../../packages/host/src/daemon/thread-delete.ts#L559).

- [`thread-fork.ts`](../../../packages/host/src/daemon/thread-fork.ts) (168 lines). Coordinates repeatable fork intent, snapshot, file install, registration, workspace, and fork receipt.
  Classes [`ThreadForks`](../../../packages/host/src/daemon/thread-fork.ts#L42).
  Class members [`constructor`](../../../packages/host/src/daemon/thread-fork.ts#L45), [`fork`](../../../packages/host/src/daemon/thread-fork.ts#L48), [`complete`](../../../packages/host/src/daemon/thread-fork.ts#L51).
  Internal [`VerifiedArchive`](../../../packages/host/src/daemon/thread-fork.ts#L20), [`ForkOptions`](../../../packages/host/src/daemon/thread-fork.ts#L29).
  Internal methods and functions [`#complete`](../../../packages/host/src/daemon/thread-fork.ts#L74).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/thread-fork.ts#L85), [`unavailable`](../../../packages/host/src/daemon/thread-fork.ts#L150).

- [`thread-metadata.ts`](../../../packages/host/src/daemon/thread-metadata.ts) (249 lines). Parses and commits thread visit, rename, pin, archive, and unarchive mutations and reconciles runner/record state.
  Types [`MetadataPatch`](../../../packages/host/src/daemon/thread-metadata.ts#L14), [`MetadataMutation`](../../../packages/host/src/daemon/thread-metadata.ts#L15).
  Functions [`matchesPatch`](../../../packages/host/src/daemon/thread-metadata.ts#L21), [`metadataThread`](../../../packages/host/src/daemon/thread-metadata.ts#L77).
  Classes [`ThreadMetadata`](../../../packages/host/src/daemon/thread-metadata.ts#L82).
  Class members [`constructor`](../../../packages/host/src/daemon/thread-metadata.ts#L87), [`apply`](../../../packages/host/src/daemon/thread-metadata.ts#L92).
  Internal [`Writer`](../../../packages/host/src/daemon/thread-metadata.ts#L40), [`target`](../../../packages/host/src/daemon/thread-metadata.ts#L41), [`at`](../../../packages/host/src/daemon/thread-metadata.ts#L42),
  [`visit`](../../../packages/host/src/daemon/thread-metadata.ts#L43), [`title`](../../../packages/host/src/daemon/thread-metadata.ts#L50), [`pin`](../../../packages/host/src/daemon/thread-metadata.ts#L51),
  [`fields`](../../../packages/host/src/daemon/thread-metadata.ts#L52), [`task`](../../../packages/host/src/daemon/thread-metadata.ts#L75), [`ledger`](../../../packages/host/src/daemon/thread-metadata.ts#L76).
  Internal methods and functions [`#apply`](../../../packages/host/src/daemon/thread-metadata.ts#L116).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/thread-metadata.ts#L72), [`idempotency_conflict`](../../../packages/host/src/daemon/thread-metadata.ts#L136),
  [`unknown_thread`](../../../packages/host/src/daemon/thread-metadata.ts#L173), [`stale_owner`](../../../packages/host/src/daemon/thread-metadata.ts#L175),
  [`busy`](../../../packages/host/src/daemon/thread-metadata.ts#L177), [`unavailable`](../../../packages/host/src/daemon/thread-metadata.ts#L206).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/thread-metadata.ts#L212), [`UPDATE threads`](../../../packages/host/src/daemon/thread-metadata.ts#L222),
  [`UPDATE wakes`](../../../packages/host/src/daemon/thread-metadata.ts#L235), [`UPDATE host_schedules`](../../../packages/host/src/daemon/thread-metadata.ts#L236),
  [`UPDATE host_schedule_runs`](../../../packages/host/src/daemon/thread-metadata.ts#L238). SQL predicates containing identity, placement, or request fields [`L169`](../../../packages/host/src/daemon/thread-metadata.ts#L169),
  [`L199`](../../../packages/host/src/daemon/thread-metadata.ts#L199).

- [`thread-runner.ts`](../../../packages/host/src/daemon/thread-runner.ts) (112 lines). Resolves the current verified work runner and prepares a local runner using the correct read/work path.
  Functions [`activeWorkRunner`](../../../packages/host/src/daemon/thread-runner.ts#L14), [`prepareLocalRunner`](../../../packages/host/src/daemon/thread-runner.ts#L51).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/thread-runner.ts#L23), [`unavailable`](../../../packages/host/src/daemon/thread-runner.ts#L29).

- [`withdraw.ts`](../../../packages/host/src/daemon/withdraw.ts) (77 lines). Withdraws pending submissions or asks the correct active runner to resolve handed/accepted submissions.
  Functions [`withdrawSubmission`](../../../packages/host/src/daemon/withdraw.ts#L27).
  Internal [`terminal`](../../../packages/host/src/daemon/withdraw.ts#L10).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/withdraw.ts#L19), [`unavailable`](../../../packages/host/src/daemon/withdraw.ts#L45).


#### Placement and recovery

- [`adoption-evidence.ts`](../../../packages/host/src/daemon/adoption-evidence.ts) (57 lines). Checks whether a stored transfer has local adoption evidence before serving it as local.
  Functions [`checkLocalStoredTransfer`](../../../packages/host/src/daemon/adoption-evidence.ts#L8).
  SQL predicates containing identity, placement, or request fields [`L48`](../../../packages/host/src/daemon/adoption-evidence.ts#L48).

- [`config-evidence.ts`](../../../packages/host/src/daemon/config-evidence.ts) (88 lines). Resolves and accepts config bundle evidence for a host operation.
  Functions [`resolveConfigBundle`](../../../packages/host/src/daemon/config-evidence.ts#L12), [`acceptConfigBundle`](../../../packages/host/src/daemon/config-evidence.ts#L37).
  Internal [`admitted`](../../../packages/host/src/daemon/config-evidence.ts#L10).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/config-evidence.ts#L23), [`too_large`](../../../packages/host/src/daemon/config-evidence.ts#L28).

- [`creation-epoch.ts`](../../../packages/host/src/daemon/creation-epoch.ts) (20 lines). Chooses a new thread placement epoch from enrollment, container generation, or the durable host default.
  Functions [`newThreadPlacementEpoch`](../../../packages/host/src/daemon/creation-epoch.ts#L7).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/creation-epoch.ts#L18).

- [`forward-thread.ts`](../../../packages/host/src/daemon/forward-thread.ts) (52 lines). Determines when a thread call can forward and opens the selected peer route with the original invocation.
  Functions [`canForwardThread`](../../../packages/host/src/daemon/forward-thread.ts#L12), [`forwardThreadCall`](../../../packages/host/src/daemon/forward-thread.ts#L16).
  Literal outcomes [`unsupported`](../../../packages/host/src/daemon/forward-thread.ts#L29), [`invalid`](../../../packages/host/src/daemon/forward-thread.ts#L31).

- [`peer-evidence.ts`](../../../packages/host/src/daemon/peer-evidence.ts) (516 lines). Verifies signed peer move/adoption evidence, placement epochs, and upload session authority.
  Types [`PeerUploadSession`](../../../packages/host/src/daemon/peer-evidence.ts#L163).
  Functions [`admittedMoveSigningKey`](../../../packages/host/src/daemon/peer-evidence.ts#L168), [`hostPeerEvidence`](../../../packages/host/src/daemon/peer-evidence.ts#L294).
  Internal [`migration`](../../../packages/host/src/daemon/peer-evidence.ts#L24), [`MoveAddress`](../../../packages/host/src/daemon/peer-evidence.ts#L29),
  [`adoption`](../../../packages/host/src/daemon/peer-evidence.ts#L30), [`preflight`](../../../packages/host/src/daemon/peer-evidence.ts#L34), [`checkMove`](../../../packages/host/src/daemon/peer-evidence.ts#L37),
  [`checkMigrationPeer`](../../../packages/host/src/daemon/peer-evidence.ts#L104), [`UploadAdmission`](../../../packages/host/src/daemon/peer-evidence.ts#L162),
  [`admittedMoveKeys`](../../../packages/host/src/daemon/peer-evidence.ts#L167), [`signingKey`](../../../packages/host/src/daemon/peer-evidence.ts#L171),
  [`migrationUpload`](../../../packages/host/src/daemon/peer-evidence.ts#L195).
  Internal methods and functions [`migrationPeer`](../../../packages/host/src/daemon/peer-evidence.ts#L302).
  SQL predicates containing identity, placement, or request fields [`L98`](../../../packages/host/src/daemon/peer-evidence.ts#L98), [`L358`](../../../packages/host/src/daemon/peer-evidence.ts#L358),
  [`L375`](../../../packages/host/src/daemon/peer-evidence.ts#L375), [`L430`](../../../packages/host/src/daemon/peer-evidence.ts#L430).

- [`reconciliation.ts`](../../../packages/host/src/daemon/reconciliation.ts) (390 lines). Classifies persisted runners as recovered, lost, or lock-contended. Checks process identity and writer ownership before changing durable state.
  Interfaces [`RecoveringRunner`](../../../packages/host/src/daemon/reconciliation.ts#L8), [`ContendedRunner`](../../../packages/host/src/daemon/reconciliation.ts#L14),
  [`RunnerLoss`](../../../packages/host/src/daemon/reconciliation.ts#L21).
  Classes [`RunnerReconciliation`](../../../packages/host/src/daemon/reconciliation.ts#L74).
  Class members [`constructor`](../../../packages/host/src/daemon/reconciliation.ts#L89), [`start`](../../../packages/host/src/daemon/reconciliation.ts#L101),
  [`awaitingReconnect`](../../../packages/host/src/daemon/reconciliation.ts#L106), [`pendingReconnect`](../../../packages/host/src/daemon/reconciliation.ts#L126),
  [`detachedThreads`](../../../packages/host/src/daemon/reconciliation.ts#L137), [`permitsReconnect`](../../../packages/host/src/daemon/reconciliation.ts#L141),
  [`nextContentionDeadline`](../../../packages/host/src/daemon/reconciliation.ts#L149), [`contended`](../../../packages/host/src/daemon/reconciliation.ts#L158),
  [`disconnected`](../../../packages/host/src/daemon/reconciliation.ts#L171), [`reconnected`](../../../packages/host/src/daemon/reconciliation.ts#L181), [`tick`](../../../packages/host/src/daemon/reconciliation.ts#L234),
  [`confirmedExit`](../../../packages/host/src/daemon/reconciliation.ts#L341).
  Internal [`runnerFrom`](../../../packages/host/src/daemon/reconciliation.ts#L29), [`matches`](../../../packages/host/src/daemon/reconciliation.ts#L50),
  [`bindings`](../../../packages/host/src/daemon/reconciliation.ts#L51), [`returnHanded`](../../../packages/host/src/daemon/reconciliation.ts#L55),
  [`DetachedRunner`](../../../packages/host/src/daemon/reconciliation.ts#L64), [`IdentityReader`](../../../packages/host/src/daemon/reconciliation.ts#L70),
  [`ReconciliationClock`](../../../packages/host/src/daemon/reconciliation.ts#L71), [`ReportLoss`](../../../packages/host/src/daemon/reconciliation.ts#L72).
  Internal methods and functions [`#awaitReconnect`](../../../packages/host/src/daemon/reconciliation.ts#L129), [`#settleReconnect`](../../../packages/host/src/daemon/reconciliation.ts#L132),
  [`#scan`](../../../packages/host/src/daemon/reconciliation.ts#L191), [`#stopRegistered`](../../../packages/host/src/daemon/reconciliation.ts#L241), [`#expire`](../../../packages/host/src/daemon/reconciliation.ts#L272),
  [`#lose`](../../../packages/host/src/daemon/reconciliation.ts#L344).
  Writes [`UPDATE deliveries`](../../../packages/host/src/daemon/reconciliation.ts#L57), [`UPDATE threads`](../../../packages/host/src/daemon/reconciliation.ts#L355),
  [`DELETE runners`](../../../packages/host/src/daemon/reconciliation.ts#L359). SQL predicates containing identity, placement, or request fields [`L198`](../../../packages/host/src/daemon/reconciliation.ts#L198),
  [`L303`](../../../packages/host/src/daemon/reconciliation.ts#L303).

- [`stale-owner.ts`](../../../packages/host/src/daemon/stale-owner.ts) (353 lines). Fences a stale local thread, drains the old writer, and retains verifiable recovery/fork evidence for the old epoch.
  Functions [`fenceStaleThread`](../../../packages/host/src/daemon/stale-owner.ts#L49), [`staleThreadNotices`](../../../packages/host/src/daemon/stale-owner.ts#L111),
  [`verifiedStaleThread`](../../../packages/host/src/daemon/stale-owner.ts#L148), [`pendingConflictForks`](../../../packages/host/src/daemon/stale-owner.ts#L290),
  [`forkStaleCopy`](../../../packages/host/src/daemon/stale-owner.ts#L300).
  Internal [`recoveryPrefix`](../../../packages/host/src/daemon/stale-owner.ts#L29), [`recoveryRecord`](../../../packages/host/src/daemon/stale-owner.ts#L30), [`staleThread`](../../../packages/host/src/daemon/stale-owner.ts#L42).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/stale-owner.ts#L186), [`unavailable`](../../../packages/host/src/daemon/stale-owner.ts#L215),
  [`too_large`](../../../packages/host/src/daemon/stale-owner.ts#L229), [`not_found`](../../../packages/host/src/daemon/stale-owner.ts#L255).
  Writes [`UPDATE threads`](../../../packages/host/src/daemon/stale-owner.ts#L66), [`INSERT kv`](../../../packages/host/src/daemon/stale-owner.ts#L75),
  [`UPDATE kv`](../../../packages/host/src/daemon/stale-owner.ts#L262). SQL predicates containing identity, placement, or request fields [`L66`](../../../packages/host/src/daemon/stale-owner.ts#L66),
  [`L88`](../../../packages/host/src/daemon/stale-owner.ts#L88), [`L118`](../../../packages/host/src/daemon/stale-owner.ts#L118), [`L159`](../../../packages/host/src/daemon/stale-owner.ts#L159),
  [`L180`](../../../packages/host/src/daemon/stale-owner.ts#L180), [`L262`](../../../packages/host/src/daemon/stale-owner.ts#L262), [`L293`](../../../packages/host/src/daemon/stale-owner.ts#L293),
  [`L312`](../../../packages/host/src/daemon/stale-owner.ts#L312).

- [`thread-departure.ts`](../../../packages/host/src/daemon/thread-departure.ts) (78 lines). Persists and migrates thread departure evidence that survives movement and feeds remote retirement.
  Functions [`saveThreadDeparture`](../../../packages/host/src/daemon/thread-departure.ts#L18), [`migrateThreadDepartures`](../../../packages/host/src/daemon/thread-departure.ts#L45).
  Internal [`legacyPrefix`](../../../packages/host/src/daemon/thread-departure.ts#L6), [`opaqueKey`](../../../packages/host/src/daemon/thread-departure.ts#L7), [`reference`](../../../packages/host/src/daemon/thread-departure.ts#L10).
  Writes [`UPDATE threads`](../../../packages/host/src/daemon/thread-departure.ts#L12), [`DELETE kv`](../../../packages/host/src/daemon/thread-departure.ts#L28), [`INSERT kv`](../../../packages/host/src/daemon/thread-departure.ts#L38).


#### Inference and policy

- [`account-halt-leases.ts`](../../../packages/host/src/daemon/account-halt-leases.ts) (126 lines). Reconciles credential leases against account halt state across local and reachable host custody. Inspect cancellation, borrowed lease release, and halt proof before reporting completion.
  Functions [`reconcileCustodyLeases`](../../../packages/host/src/daemon/account-halt-leases.ts#L27).
  Internal [`Revoke`](../../../packages/host/src/daemon/account-halt-leases.ts#L15), [`sandbox`](../../../packages/host/src/daemon/account-halt-leases.ts#L21).
  Internal methods and functions [`keep`](../../../packages/host/src/daemon/account-halt-leases.ts#L77).
  SQL predicates containing identity, placement, or request fields [`L62`](../../../packages/host/src/daemon/account-halt-leases.ts#L62).

- [`agent-access.ts`](../../../packages/host/src/daemon/agent-access.ts) (301 lines). Applies agent-originated access changes through runner authority and durable owner access records. Inspect self-change, acting scope, and audit/error mapping.
  Classes [`AgentAccess`](../../../packages/host/src/daemon/agent-access.ts#L56).
  Class members [`constructor`](../../../packages/host/src/daemon/agent-access.ts#L63), [`observe`](../../../packages/host/src/daemon/agent-access.ts#L80), [`prune`](../../../packages/host/src/daemon/agent-access.ts#L96),
  [`scoped`](../../../packages/host/src/daemon/agent-access.ts#L120), [`recover`](../../../packages/host/src/daemon/agent-access.ts#L140), [`set`](../../../packages/host/src/daemon/agent-access.ts#L150).
  Internal [`Runs`](../../../packages/host/src/daemon/agent-access.ts#L19), [`Setting`](../../../packages/host/src/daemon/agent-access.ts#L23), [`Mutation`](../../../packages/host/src/daemon/agent-access.ts#L24),
  [`receipt`](../../../packages/host/src/daemon/agent-access.ts#L25), [`runPrefix`](../../../packages/host/src/daemon/agent-access.ts#L26), [`runKey`](../../../packages/host/src/daemon/agent-access.ts#L27),
  [`applyProposal`](../../../packages/host/src/daemon/agent-access.ts#L30).
  Internal methods and functions [`#fence`](../../../packages/host/src/daemon/agent-access.ts#L75), [`#run`](../../../packages/host/src/daemon/agent-access.ts#L109), [`#audit`](../../../packages/host/src/daemon/agent-access.ts#L133).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/agent-access.ts#L78), [`invalid`](../../../packages/host/src/daemon/agent-access.ts#L164),
  [`idempotency_conflict`](../../../packages/host/src/daemon/agent-access.ts#L263), [`busy`](../../../packages/host/src/daemon/agent-access.ts#L264),
  [`unavailable`](../../../packages/host/src/daemon/agent-access.ts#L278).
  Writes [`DELETE kv`](../../../packages/host/src/daemon/agent-access.ts#L103), [`INSERT kv`](../../../packages/host/src/daemon/agent-access.ts#L241),
  [`UPDATE threads`](../../../packages/host/src/daemon/agent-access.ts#L247). SQL predicates containing identity, placement, or request fields [`L208`](../../../packages/host/src/daemon/agent-access.ts#L208).

- [`budget-holds.ts`](../../../packages/host/src/daemon/budget-holds.ts) (217 lines). Binds budget holds to durable pause and resume records. Recovers holds and publishes record outcomes.
  Functions [`hostBudgetHolds`](../../../packages/host/src/daemon/budget-holds.ts#L103), [`recoverBudgetHolds`](../../../packages/host/src/daemon/budget-holds.ts#L197).
  Internal [`participants`](../../../packages/host/src/daemon/budget-holds.ts#L12), [`instances`](../../../packages/host/src/daemon/budget-holds.ts#L21),
  [`projectThread`](../../../packages/host/src/daemon/budget-holds.ts#L22), [`recordBudgetSuspension`](../../../packages/host/src/daemon/budget-holds.ts#L28).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/budget-holds.ts#L161). SQL predicates containing identity, placement, or request fields [`L48`](../../../packages/host/src/daemon/budget-holds.ts#L48),
  [`L55`](../../../packages/host/src/daemon/budget-holds.ts#L55).

- [`host-access.ts`](../../../packages/host/src/daemon/host-access.ts) (186 lines). Persists and recovers host access changes and sends the committed policy revision to listeners.
  Values [`hostAccessKey`](../../../packages/host/src/daemon/host-access.ts#L16).
  Functions [`recoverHostAccess`](../../../packages/host/src/daemon/host-access.ts#L60), [`storedHostAccess`](../../../packages/host/src/daemon/host-access.ts#L79), [`ownerHostAccess`](../../../packages/host/src/daemon/host-access.ts#L91).
  Internal [`selection`](../../../packages/host/src/daemon/host-access.ts#L13), [`result`](../../../packages/host/src/daemon/host-access.ts#L17), [`edit`](../../../packages/host/src/daemon/host-access.ts#L23),
  [`auditRecord`](../../../packages/host/src/daemon/host-access.ts#L32), [`auditPrefix`](../../../packages/host/src/daemon/host-access.ts#L41), [`publishHostAccess`](../../../packages/host/src/daemon/host-access.ts#L42),
  [`hostAccessDefault`](../../../packages/host/src/daemon/host-access.ts#L82).
  Internal methods and functions [`view`](../../../packages/host/src/daemon/host-access.ts#L121), [`audit`](../../../packages/host/src/daemon/host-access.ts#L142).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/host-access.ts#L104), [`invalid`](../../../packages/host/src/daemon/host-access.ts#L133).
  Writes [`DELETE kv`](../../../packages/host/src/daemon/host-access.ts#L54), [`INSERT kv`](../../../packages/host/src/daemon/host-access.ts#L164).

- [`inference-governor.ts`](../../../packages/host/src/daemon/inference-governor.ts) (314 lines). Binds account/project/thread inference limits, budget crossing observations, and resulting notices.
  Functions [`hostThreadUsageBudget`](../../../packages/host/src/daemon/inference-governor.ts#L24), [`inferenceNotices`](../../../packages/host/src/daemon/inference-governor.ts#L53),
  [`hostGovernor`](../../../packages/host/src/daemon/inference-governor.ts#L68).
  Internal [`Governor`](../../../packages/host/src/daemon/inference-governor.ts#L21), [`Notice`](../../../packages/host/src/daemon/inference-governor.ts#L22),
  [`sourceEntry`](../../../packages/host/src/daemon/inference-governor.ts#L32), [`projectAuthorities`](../../../packages/host/src/daemon/inference-governor.ts#L51).
  Internal methods and functions [`notice`](../../../packages/host/src/daemon/inference-governor.ts#L77).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/inference-governor.ts#L82), [`DELETE kv`](../../../packages/host/src/daemon/inference-governor.ts#L235),
  [`UPDATE threads`](../../../packages/host/src/daemon/inference-governor.ts#L243).

- [`inference-preferences.ts`](../../../packages/host/src/daemon/inference-preferences.ts) (128 lines). Resolves profile and model preferences at thread and project scope.
  Functions [`projectInferencePreferences`](../../../packages/host/src/daemon/inference-preferences.ts#L38), [`inferencePreferences`](../../../packages/host/src/daemon/inference-preferences.ts#L95).
  Internal [`PreferenceContext`](../../../packages/host/src/daemon/inference-preferences.ts#L13), [`accountPreferenceRow`](../../../packages/host/src/daemon/inference-preferences.ts#L17).

- [`inference-transfer.ts`](../../../packages/host/src/daemon/inference-transfer.ts) (87 lines). Coordinates inference session transfer and profile publication around custody or placement.
  Functions [`hostSessionTransfer`](../../../packages/host/src/daemon/inference-transfer.ts#L12).
  Internal [`PublicPoint`](../../../packages/host/src/daemon/inference-transfer.ts#L9), [`point`](../../../packages/host/src/daemon/inference-transfer.ts#L10).

- [`inference.ts`](../../../packages/host/src/daemon/inference.ts) (701 lines). Owns host inference service binding, runner profile leases and pins, usage, Doctor and power dispatch, guest modes, profile retirement, and generation checks.
  Functions [`hostInference`](../../../packages/host/src/daemon/inference.ts#L70).
  Internal [`Inference`](../../../packages/host/src/daemon/inference.ts#L66), [`Bindings`](../../../packages/host/src/daemon/inference.ts#L67), [`preferences`](../../../packages/host/src/daemon/inference.ts#L68).
  Internal methods and functions [`localService`](../../../packages/host/src/daemon/inference.ts#L375), [`abortStream`](../../../packages/host/src/daemon/inference.ts#L424).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/inference.ts#L211), [`reason=stop`](../../../packages/host/src/daemon/inference.ts#L433), [`unavailable`](../../../packages/host/src/daemon/inference.ts#L533).

- [`lease-caller.ts`](../../../packages/host/src/daemon/lease-caller.ts) (18 lines). Associates the authenticated lease caller with an invocation lifetime.
  Functions [`bindLeaseCaller`](../../../packages/host/src/daemon/lease-caller.ts#L6), [`leaseCaller`](../../../packages/host/src/daemon/lease-caller.ts#L16).
  Internal [`Session`](../../../packages/host/src/daemon/lease-caller.ts#L3), [`callers`](../../../packages/host/src/daemon/lease-caller.ts#L4).

- [`managed-profile.ts`](../../../packages/host/src/daemon/managed-profile.ts) (79 lines). Compiles the policy profile for a managed thread from host state and channel paths.
  Functions [`compileHostThreadProfile`](../../../packages/host/src/daemon/managed-profile.ts#L18).
  Internal [`selectedProfiles`](../../../packages/host/src/daemon/managed-profile.ts#L9).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/managed-profile.ts#L26).

- [`owner-controls.ts`](../../../packages/host/src/daemon/owner-controls.ts) (317 lines). Runs owner stop, undo, pause, resume, and halt, including scope resolution, runner boundary stop, durable audit, and startup recovery.
  Functions [`ownerControls`](../../../packages/host/src/daemon/owner-controls.ts#L38).
  Internal [`member`](../../../packages/host/src/daemon/owner-controls.ts#L22), [`stopSummary`](../../../packages/host/src/daemon/owner-controls.ts#L29).
  Internal methods and functions [`drainRunners`](../../../packages/host/src/daemon/owner-controls.ts#L52), [`reconcileAccountHalt`](../../../packages/host/src/daemon/owner-controls.ts#L61),
  [`currentTargets`](../../../packages/host/src/daemon/owner-controls.ts#L87), [`plan`](../../../packages/host/src/daemon/owner-controls.ts#L128).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/owner-controls.ts#L146), [`unavailable`](../../../packages/host/src/daemon/owner-controls.ts#L232),
  [`host_paused`](../../../packages/host/src/daemon/owner-controls.ts#L249), [`not_authorised`](../../../packages/host/src/daemon/owner-controls.ts#L293),
  [`invalid`](../../../packages/host/src/daemon/owner-controls.ts#L295), [`idempotency_conflict`](../../../packages/host/src/daemon/owner-controls.ts#L309).

- [`owner-profile-usage.ts`](../../../packages/host/src/daemon/owner-profile-usage.ts) (119 lines). Reads local or peer profile usage windows for the owner.
  Functions [`ownerProfileWindows`](../../../packages/host/src/daemon/owner-profile-usage.ts#L19).
  Internal [`ProfileRead`](../../../packages/host/src/daemon/owner-profile-usage.ts#L15), [`HostReader`](../../../packages/host/src/daemon/owner-profile-usage.ts#L16),
  [`ProfileHostOffline`](../../../packages/host/src/daemon/owner-profile-usage.ts#L17).

- [`owner-settings.ts`](../../../packages/host/src/daemon/owner-settings.ts) (359 lines). Handles local/paired owner policy writes and settings replication. Includes preauthorisation/rule/cap edits and account halt reconciliation.
  Functions [`pairedChannelAccountHalt`](../../../packages/host/src/daemon/owner-settings.ts#L208), [`localOwnerSettings`](../../../packages/host/src/daemon/owner-settings.ts#L266),
  [`applyLocalPolicySettings`](../../../packages/host/src/daemon/owner-settings.ts#L276).
  Internal [`AdmittedChannelCard`](../../../packages/host/src/daemon/owner-settings.ts#L21), [`policyAccount`](../../../packages/host/src/daemon/owner-settings.ts#L26).
  Internal methods and functions [`accountMembership`](../../../packages/host/src/daemon/owner-settings.ts#L81).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/owner-settings.ts#L49), [`unavailable`](../../../packages/host/src/daemon/owner-settings.ts#L56),
  [`stale_owner`](../../../packages/host/src/daemon/owner-settings.ts#L229).

- [`policy-guest-mail.ts`](../../../packages/host/src/daemon/policy-guest-mail.ts) (70 lines). Queues durable account halt policy mail for known guest custodians.
  Functions [`queueKnownGuestHalts`](../../../packages/host/src/daemon/policy-guest-mail.ts#L8), [`guestPolicyKey`](../../../packages/host/src/daemon/policy-guest-mail.ts#L50).
  SQL predicates containing identity, placement, or request fields [`L17`](../../../packages/host/src/daemon/policy-guest-mail.ts#L17).

- [`policy-mail.ts`](../../../packages/host/src/daemon/policy-mail.ts) (387 lines). Dispatches and recovers signed account policy mail across home/peer scope. Observes evidence and record writes.
  Values [`policyMailDeliverySchedule`](../../../packages/host/src/daemon/policy-mail.ts#L22).
  Functions [`dispatchAccountSettings`](../../../packages/host/src/daemon/policy-mail.ts#L30).
  Internal methods and functions [`recoverHome`](../../../packages/host/src/daemon/policy-mail.ts#L119), [`forwardHalts`](../../../packages/host/src/daemon/policy-mail.ts#L196),
  [`pump`](../../../packages/host/src/daemon/policy-mail.ts#L243), [`schedule`](../../../packages/host/src/daemon/policy-mail.ts#L333), [`refreshPreferences`](../../../packages/host/src/daemon/policy-mail.ts#L361).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/policy-mail.ts#L37).

- [`policy-records.ts`](../../../packages/host/src/daemon/policy-records.ts) (102 lines). Opens stock policy record reads, explains audit entries, and exposes derived notices and terminal version changes.
  Functions [`openStockPolicyRecords`](../../../packages/host/src/daemon/policy-records.ts#L18).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/policy-records.ts#L49), [`not_found`](../../../packages/host/src/daemon/policy-records.ts#L71).

- [`policy.ts`](../../../packages/host/src/daemon/policy.ts) (488 lines). Binds runner policy ports and manages stock policy snapshot compilation, revision cache, owner preauthorisations, and access.
  Interfaces [`HostPolicyPorts`](../../../packages/host/src/daemon/policy.ts#L34).
  Functions [`ownerPreauthorisations`](../../../packages/host/src/daemon/policy.ts#L51), [`openHostPolicy`](../../../packages/host/src/daemon/policy.ts#L65),
  [`threadPolicyInputs`](../../../packages/host/src/daemon/policy.ts#L178), [`policySetting`](../../../packages/host/src/daemon/policy.ts#L354), [`stockPolicySnapshot`](../../../packages/host/src/daemon/policy.ts#L380),
  [`validateNamedThreadProfile`](../../../packages/host/src/daemon/policy.ts#L463).
  Types [`CompileThreadProfile`](../../../packages/host/src/daemon/policy.ts#L370).
  Internal [`accessRead`](../../../packages/host/src/daemon/policy.ts#L46), [`accessWrite`](../../../packages/host/src/daemon/policy.ts#L47), [`listScope`](../../../packages/host/src/daemon/policy.ts#L49),
  [`workKind`](../../../packages/host/src/daemon/policy.ts#L150), [`storedThread`](../../../packages/host/src/daemon/policy.ts#L151), [`bindingIdentity`](../../../packages/host/src/daemon/policy.ts#L162),
  [`desktopParts`](../../../packages/host/src/daemon/policy.ts#L165), [`DesktopPart`](../../../packages/host/src/daemon/policy.ts#L166), [`exists`](../../../packages/host/src/daemon/policy.ts#L167),
  [`ForkPolicyLease`](../../../packages/host/src/daemon/policy.ts#L175), [`ThreadPolicyInput`](../../../packages/host/src/daemon/policy.ts#L369), [`compiledByRunner`](../../../packages/host/src/daemon/policy.ts#L376).
  Internal methods and functions [`runnerBinding`](../../../packages/host/src/daemon/policy.ts#L67).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/policy.ts#L57), [`not_found`](../../../packages/host/src/daemon/policy.ts#L209), [`stale_owner`](../../../packages/host/src/daemon/policy.ts#L212),
  [`unavailable`](../../../packages/host/src/daemon/policy.ts#L244).
  SQL predicates containing identity, placement, or request fields [`L189`](../../../packages/host/src/daemon/policy.ts#L189).

- [`profile-paths.ts`](../../../packages/host/src/daemon/profile-paths.ts) (48 lines). Derives managed channel paths for thread profiles and policy compilation.
  Functions [`managedChannelPaths`](../../../packages/host/src/daemon/profile-paths.ts#L7).

- [`profile-tombstones.ts`](../../../packages/host/src/daemon/profile-tombstones.ts) (42 lines). Reads inference profile retirement records for directory publication.
  Functions [`hostProfileTombstones`](../../../packages/host/src/daemon/profile-tombstones.ts#L7).

- [`sandbox-requirement.ts`](../../../packages/host/src/daemon/sandbox-requirement.ts) (117 lines). Rechecks configured sandbox requirements before work and sets/lifts the relevant suspension with startup reconciliation.
  Classes [`SandboxRequirement`](../../../packages/host/src/daemon/sandbox-requirement.ts#L16).
  Class members [`constructor`](../../../packages/host/src/daemon/sandbox-requirement.ts#L25), [`mechanism`](../../../packages/host/src/daemon/sandbox-requirement.ts#L38),
  [`beforeWork`](../../../packages/host/src/daemon/sandbox-requirement.ts#L48), [`reconcile`](../../../packages/host/src/daemon/sandbox-requirement.ts#L52).
  Internal [`reason`](../../../packages/host/src/daemon/sandbox-requirement.ts#L11), [`selection`](../../../packages/host/src/daemon/sandbox-requirement.ts#L12).
  Internal methods and functions [`#required`](../../../packages/host/src/daemon/sandbox-requirement.ts#L45).
  SQL predicates containing identity, placement, or request fields [`L12`](../../../packages/host/src/daemon/sandbox-requirement.ts#L12).

- [`stopped-cart.ts`](../../../packages/host/src/daemon/stopped-cart.ts) (111 lines). Uses runner cart inspection/application RPCs to implement the durable undo path for stopped commerce work.
  Functions [`stoppedCart`](../../../packages/host/src/daemon/stopped-cart.ts#L22).
  Internal [`coordinates`](../../../packages/host/src/daemon/stopped-cart.ts#L13).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/stopped-cart.ts#L75), [`conflict`](../../../packages/host/src/daemon/stopped-cart.ts#L94).

- [`thread-access-controls.ts`](../../../packages/host/src/daemon/thread-access-controls.ts) (12 lines). Exports the stored and public access conversions and owner self-change predicate used across policy paths.
  Values [`ownerSelfChange`](../../../packages/host/src/daemon/thread-access-controls.ts#L4), [`storedThreadAccess`](../../../packages/host/src/daemon/thread-access-controls.ts#L5).
  Functions [`publicThreadAccess`](../../../packages/host/src/daemon/thread-access-controls.ts#L9).

- [`thread-access.ts`](../../../packages/host/src/daemon/thread-access.ts) (267 lines). Applies and recovers owner per-thread access mutations, including runtime acknowledgement and policy revision broadcast.
  Functions [`threadAccessTarget`](../../../packages/host/src/daemon/thread-access.ts#L49).
  Classes [`OwnerThreadAccess`](../../../packages/host/src/daemon/thread-access.ts#L57).
  Class members [`constructor`](../../../packages/host/src/daemon/thread-access.ts#L64), [`set`](../../../packages/host/src/daemon/thread-access.ts#L119),
  [`apply`](../../../packages/host/src/daemon/thread-access.ts#L149), [`recover`](../../../packages/host/src/daemon/thread-access.ts#L250).
  Internal [`scope`](../../../packages/host/src/daemon/thread-access.ts#L19), [`edit`](../../../packages/host/src/daemon/thread-access.ts#L25), [`intent`](../../../packages/host/src/daemon/thread-access.ts#L29),
  [`Intent`](../../../packages/host/src/daemon/thread-access.ts#L39), [`response`](../../../packages/host/src/daemon/thread-access.ts#L40), [`ledger`](../../../packages/host/src/daemon/thread-access.ts#L46),
  [`pending`](../../../packages/host/src/daemon/thread-access.ts#L47), [`receipt`](../../../packages/host/src/daemon/thread-access.ts#L48), [`ValidateProfile`](../../../packages/host/src/daemon/thread-access.ts#L52).
  Internal methods and functions [`#serial`](../../../packages/host/src/daemon/thread-access.ts#L77), [`#finish`](../../../packages/host/src/daemon/thread-access.ts#L87), [`#apply`](../../../packages/host/src/daemon/thread-access.ts#L158).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/thread-access.ts#L109), [`not_authorised`](../../../packages/host/src/daemon/thread-access.ts#L133),
  [`invalid`](../../../packages/host/src/daemon/thread-access.ts#L139), [`not_found`](../../../packages/host/src/daemon/thread-access.ts#L199), [`busy`](../../../packages/host/src/daemon/thread-access.ts#L205),
  [`idempotency_conflict`](../../../packages/host/src/daemon/thread-access.ts#L240), [`unavailable`](../../../packages/host/src/daemon/thread-access.ts#L246).
  Writes [`UPDATE threads`](../../../packages/host/src/daemon/thread-access.ts#L103), [`DELETE kv`](../../../packages/host/src/daemon/thread-access.ts#L114),
  [`INSERT kv`](../../../packages/host/src/daemon/thread-access.ts#L231). SQL predicates containing identity, placement, or request fields [`L103`](../../../packages/host/src/daemon/thread-access.ts#L103),
  [`L195`](../../../packages/host/src/daemon/thread-access.ts#L195).

- [`thread-pins.ts`](../../../packages/host/src/daemon/thread-pins.ts) (90 lines). Reads and commits profile pins against the runner and notifies inference bindings of changes.
  Functions [`observeThreadProfileBinding`](../../../packages/host/src/daemon/thread-pins.ts#L16), [`hostThreadPins`](../../../packages/host/src/daemon/thread-pins.ts#L47).
  Internal [`Binding`](../../../packages/host/src/daemon/thread-pins.ts#L14), [`projections`](../../../packages/host/src/daemon/thread-pins.ts#L15), [`waitForBinding`](../../../packages/host/src/daemon/thread-pins.ts#L32).


#### Workspace and tools

- [`folder-list.ts`](../../../packages/host/src/daemon/folder-list.ts) (40 lines). Lists host folders under the user-home contract for workspace selection.
  Functions [`listHostFolder`](../../../packages/host/src/daemon/folder-list.ts#L6).
  Literal outcomes [`forbidden`](../../../packages/host/src/daemon/folder-list.ts#L32), [`not_found`](../../../packages/host/src/daemon/folder-list.ts#L35).

- [`rewind-audit.ts`](../../../packages/host/src/daemon/rewind-audit.ts) (46 lines). Writes owner rewind audit evidence with the thread and affected workspace context.
  Functions [`rewindAudit`](../../../packages/host/src/daemon/rewind-audit.ts#L16).
  Internal [`windows`](../../../packages/host/src/daemon/rewind-audit.ts#L6).

- [`runner-workspace.ts`](../../../packages/host/src/daemon/runner-workspace.ts) (100 lines). Resolves the runner workspace binding and records the placement-specific tools boundary.
  Functions [`workspaceBinding`](../../../packages/host/src/daemon/runner-workspace.ts#L23).
  Internal [`source`](../../../packages/host/src/daemon/runner-workspace.ts#L8), [`select`](../../../packages/host/src/daemon/runner-workspace.ts#L16), [`runnerFence`](../../../packages/host/src/daemon/runner-workspace.ts#L20).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/runner-workspace.ts#L31), [`not_found`](../../../packages/host/src/daemon/runner-workspace.ts#L48).
  Writes [`UPDATE bindings`](../../../packages/host/src/daemon/runner-workspace.ts#L74),
  [`UPDATE workspaces`](../../../packages/host/src/daemon/runner-workspace.ts#L79). SQL predicates containing identity, placement, or request fields [`L16`](../../../packages/host/src/daemon/runner-workspace.ts#L16),
  [`L20`](../../../packages/host/src/daemon/runner-workspace.ts#L20).

- [`workspace-checkpoint.ts`](../../../packages/host/src/daemon/workspace-checkpoint.ts) (83 lines). Captures a bounded checkpoint under the owner workspace fence and writes its durable result.
  Functions [`workspaceCheckpoint`](../../../packages/host/src/daemon/workspace-checkpoint.ts#L15).
  Internal [`ownerCheckpoint`](../../../packages/host/src/daemon/workspace-checkpoint.ts#L13), [`timedCapture`](../../../packages/host/src/daemon/workspace-checkpoint.ts#L14).

- [`workspace-diff.ts`](../../../packages/host/src/daemon/workspace-diff.ts) (94 lines). Reads a Git diff with workspace path, output, and process constraints.
  Functions [`gitWorkspaceDiff`](../../../packages/host/src/daemon/workspace-diff.ts#L16).
  Internal [`statuses`](../../../packages/host/src/daemon/workspace-diff.ts#L3), [`Change`](../../../packages/host/src/daemon/workspace-diff.ts#L14).
  Internal methods and functions [`patch`](../../../packages/host/src/daemon/workspace-diff.ts#L88).
  Literal outcomes [`status=added`](../../../packages/host/src/daemon/workspace-diff.ts#L87).

- [`workspace-file.ts`](../../../packages/host/src/daemon/workspace-file.ts) (73 lines). Reads a file through the workspace path and content bounds.
  Functions [`readWorkspaceFile`](../../../packages/host/src/daemon/workspace-file.ts#L24).
  Internal [`inside`](../../../packages/host/src/daemon/workspace-file.ts#L8), [`mimeFor`](../../../packages/host/src/daemon/workspace-file.ts#L13).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/workspace-file.ts#L31), [`forbidden`](../../../packages/host/src/daemon/workspace-file.ts#L36),
  [`conflict`](../../../packages/host/src/daemon/workspace-file.ts#L55), [`too_large`](../../../packages/host/src/daemon/workspace-file.ts#L57), [`not_found`](../../../packages/host/src/daemon/workspace-file.ts#L67).

- [`workspace-history.ts`](../../../packages/host/src/daemon/workspace-history.ts) (237 lines). Resolves branch, entry, historical image, and location queries through thread history RPCs.
  Types [`WorkspaceHistoryQuery`](../../../packages/host/src/daemon/workspace-history.ts#L18).
  Functions [`historyEntries`](../../../packages/host/src/daemon/workspace-history.ts#L57), [`readWorkspaceHistory`](../../../packages/host/src/daemon/workspace-history.ts#L131).
  Internal [`FileStatus`](../../../packages/host/src/daemon/workspace-history.ts#L25), [`entry`](../../../packages/host/src/daemon/workspace-history.ts#L26),
  [`turnData`](../../../packages/host/src/daemon/workspace-history.ts#L33), [`tool`](../../../packages/host/src/daemon/workspace-history.ts#L38), [`revision`](../../../packages/host/src/daemon/workspace-history.ts#L45),
  [`runEnd`](../../../packages/host/src/daemon/workspace-history.ts#L46), [`postRun`](../../../packages/host/src/daemon/workspace-history.ts#L47), [`turnStart`](../../../packages/host/src/daemon/workspace-history.ts#L53),
  [`patchFiles`](../../../packages/host/src/daemon/workspace-history.ts#L54), [`File`](../../../packages/host/src/daemon/workspace-history.ts#L55),
  [`opensTurn`](../../../packages/host/src/daemon/workspace-history.ts#L103), [`selectPaths`](../../../packages/host/src/daemon/workspace-history.ts#L115),
  [`fileStatus`](../../../packages/host/src/daemon/workspace-history.ts#L123).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/workspace-history.ts#L95), [`busy`](../../../packages/host/src/daemon/workspace-history.ts#L139),
  [`too_large`](../../../packages/host/src/daemon/workspace-history.ts#L186), [`not_found`](../../../packages/host/src/daemon/workspace-history.ts#L214),
  [`stale_owner`](../../../packages/host/src/daemon/workspace-history.ts#L216).

- [`workspace-restore-ledger.ts`](../../../packages/host/src/daemon/workspace-restore-ledger.ts) (251 lines). Qualifies checkpoint images and target paths and records durable image restoration steps.
  Types [`RestoreWrites`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L12), [`RestoreImage`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L35),
  [`QualifiedLocation`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L40).
  Values [`restoreImage`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L26), [`qualifiedLocation`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L36).
  Functions [`workspaceRestoreLedger`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L107).
  Internal [`objectId`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L17), [`saved`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L18),
  [`digest`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L25), [`QualifiedWrite`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L41),
  [`sameImage`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L47), [`appendEarlier`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L52),
  [`write`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L69), [`run`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L84),
  [`hasFileWriteProof`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L85).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L99), [`invalid`](../../../packages/host/src/daemon/workspace-restore-ledger.ts#L194).

- [`workspace-restore.ts`](../../../packages/host/src/daemon/workspace-restore.ts) (231 lines). Coordinates owner and runner restore/rewind, quiescence, branch selection, file restore, and runner notification.
  Functions [`runnerRestore`](../../../packages/host/src/daemon/workspace-restore.ts#L35), [`ownerWorkspaceRestore`](../../../packages/host/src/daemon/workspace-restore.ts#L136),
  [`forwardRewind`](../../../packages/host/src/daemon/workspace-restore.ts#L200).
  Literal outcomes [`conflict`](../../../packages/host/src/daemon/workspace-restore.ts#L190), [`invalid`](../../../packages/host/src/daemon/workspace-restore.ts#L208),
  [`unsupported`](../../../packages/host/src/daemon/workspace-restore.ts#L215).

- [`workspace-view.ts`](../../../packages/host/src/daemon/workspace-view.ts) (140 lines). Serves live or historical workspace file and diff views, including binary/blob responses.
  Functions [`workspaceView`](../../../packages/host/src/daemon/workspace-view.ts#L19).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/workspace-view.ts#L64), [`conflict`](../../../packages/host/src/daemon/workspace-view.ts#L135).

- [`worktree-retention.ts`](../../../packages/host/src/daemon/worktree-retention.ts) (44 lines). Resolves recent-open retention and reactivation for mounted worktree maintenance.
  Values [`recentlyOpenedInterval`](../../../packages/host/src/daemon/worktree-retention.ts#L4).
  Functions [`retainWorktrees`](../../../packages/host/src/daemon/worktree-retention.ts#L8), [`reactivateWorktrees`](../../../packages/host/src/daemon/worktree-retention.ts#L29).
  Internal [`week`](../../../packages/host/src/daemon/worktree-retention.ts#L5), [`marker`](../../../packages/host/src/daemon/worktree-retention.ts#L6).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/worktree-retention.ts#L16), [`UPDATE bindings`](../../../packages/host/src/daemon/worktree-retention.ts#L23),
  [`DELETE kv`](../../../packages/host/src/daemon/worktree-retention.ts#L41).


#### Operations and evidence

- [`advisory-inventory.ts`](../../../packages/host/src/daemon/advisory-inventory.ts) (21 lines). Registers and reads the per-host release advisory inventory through a disposable binding.
  Functions [`registerAdvisoryInventory`](../../../packages/host/src/daemon/advisory-inventory.ts#L7), [`readAdvisoryInventory`](../../../packages/host/src/daemon/advisory-inventory.ts#L18).
  Internal [`ReadInstalled`](../../../packages/host/src/daemon/advisory-inventory.ts#L4), [`installed`](../../../packages/host/src/daemon/advisory-inventory.ts#L5).

- [`audit-notices.ts`](../../../packages/host/src/daemon/audit-notices.ts) (62 lines). Maps owner-visible audit records to directory notices.
  Functions [`auditNotices`](../../../packages/host/src/daemon/audit-notices.ts#L8).
  Internal [`Notice`](../../../packages/host/src/daemon/audit-notices.ts#L7).

- [`doctor-findings.ts`](../../../packages/host/src/daemon/doctor-findings.ts) (133 lines). Assembles daemon-facing Doctor findings from host runtime and configured services.
  Functions [`hostDoctorFindings`](../../../packages/host/src/daemon/doctor-findings.ts#L11).
  Literal outcomes [`status=unknown`](../../../packages/host/src/daemon/doctor-findings.ts#L77), [`status=ok`](../../../packages/host/src/daemon/doctor-findings.ts#L84).

- [`lifecycle-audit.ts`](../../../packages/host/src/daemon/lifecycle-audit.ts) (85 lines). Writes host enrollment and lifecycle events to audit using the host identity and current durable state.
  Functions [`flushLifecycleAudit`](../../../packages/host/src/daemon/lifecycle-audit.ts#L18), [`auditHostEnrolment`](../../../packages/host/src/daemon/lifecycle-audit.ts#L53).
  Internal [`queued`](../../../packages/host/src/daemon/lifecycle-audit.ts#L9).
  Literal outcomes [`reason=host.enrol`](../../../packages/host/src/daemon/lifecycle-audit.ts#L73), [`outcome=done`](../../../packages/host/src/daemon/lifecycle-audit.ts#L75).
  Writes [`DELETE host_lifecycle_audit`](../../../packages/host/src/daemon/lifecycle-audit.ts#L49).

- [`log-source.ts`](../../../packages/host/src/daemon/log-source.ts) (210 lines). Exposes cursor-based log snapshots/changes and observes log files through the daemon source interface.
  Functions [`logSource`](../../../packages/host/src/daemon/log-source.ts#L44).
  Internal [`capacity`](../../../packages/host/src/daemon/log-source.ts#L15), [`row`](../../../packages/host/src/daemon/log-source.ts#L16), [`FileCursor`](../../../packages/host/src/daemon/log-source.ts#L35),
  [`Options`](../../../packages/host/src/daemon/log-source.ts#L36).
  Internal methods and functions [`arm`](../../../packages/host/src/daemon/log-source.ts#L63), [`changed`](../../../packages/host/src/daemon/log-source.ts#L72),
  [`observeFile`](../../../packages/host/src/daemon/log-source.ts#L77), [`accept`](../../../packages/host/src/daemon/log-source.ts#L94), [`read`](../../../packages/host/src/daemon/log-source.ts#L116),
  [`refresh`](../../../packages/host/src/daemon/log-source.ts#L155), [`initialise`](../../../packages/host/src/daemon/log-source.ts#L167).
  Literal outcomes [`reason=failed`](../../../packages/host/src/daemon/log-source.ts#L74), [`reason=snapshot_refreshed`](../../../packages/host/src/daemon/log-source.ts#L197).

- [`staged-bundle-erasure.ts`](../../../packages/host/src/daemon/staged-bundle-erasure.ts) (93 lines). Locks staged diagnostics bundles with shared/exclusive ownership and erases bundles containing a deleted thread.
  Functions [`lockDiagnosticBundles`](../../../packages/host/src/daemon/staged-bundle-erasure.ts#L9), [`eraseStagedThreadBundles`](../../../packages/host/src/daemon/staged-bundle-erasure.ts#L56).
  Internal [`containsThread`](../../../packages/host/src/daemon/staged-bundle-erasure.ts#L24).
  Literal outcomes [`busy`](../../../packages/host/src/daemon/staged-bundle-erasure.ts#L17).

- [`terminal-version.ts`](../../../packages/host/src/daemon/terminal-version.ts) (22 lines). Publishes the new terminal version after its audit state changes.
  Functions [`publishTerminalVersion`](../../../packages/host/src/daemon/terminal-version.ts#L5).

- [`thread-diagnostics-erasure.ts`](../../../packages/host/src/daemon/thread-diagnostics-erasure.ts) (36 lines). Erases thread-scoped trace/log evidence and associated staged bundles during deletion.
  Functions [`eraseThreadDiagnostics`](../../../packages/host/src/daemon/thread-diagnostics-erasure.ts#L7).
  Writes [`DELETE telemetry_spans`](../../../packages/host/src/daemon/thread-diagnostics-erasure.ts#L21), [`DELETE telemetry_metrics`](../../../packages/host/src/daemon/thread-diagnostics-erasure.ts#L26).

- [`trace-calls.ts`](../../../packages/host/src/daemon/trace-calls.ts) (88 lines). Ingests runner trace batches and dispatches scoped owner trace reads.
  Functions [`ingestRunnerTrace`](../../../packages/host/src/daemon/trace-calls.ts#L10), [`traceMethod`](../../../packages/host/src/daemon/trace-calls.ts#L62), [`readOwnerTrace`](../../../packages/host/src/daemon/trace-calls.ts#L71).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/trace-calls.ts#L30), [`unavailable`](../../../packages/host/src/daemon/trace-calls.ts#L32), [`not_authorised`](../../../packages/host/src/daemon/trace-calls.ts#L78).

- [`trace-channel.ts`](../../../packages/host/src/daemon/trace-channel.ts) (92 lines). Keeps trace channel state and maps invalidations or batch updates to a thread source.
  Classes [`TraceChannels`](../../../packages/host/src/daemon/trace-channel.ts#L18).
  Class members [`constructor`](../../../packages/host/src/daemon/trace-channel.ts#L24), [`replace`](../../../packages/host/src/daemon/trace-channel.ts#L34), [`source`](../../../packages/host/src/daemon/trace-channel.ts#L62).
  Internal [`encoder`](../../../packages/host/src/daemon/trace-channel.ts#L8), [`Frame`](../../../packages/host/src/daemon/trace-channel.ts#L9), [`SourceFrame`](../../../packages/host/src/daemon/trace-channel.ts#L10),
  [`frame`](../../../packages/host/src/daemon/trace-channel.ts#L11).
  Internal methods and functions [`#empty`](../../../packages/host/src/daemon/trace-channel.ts#L31).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/trace-channel.ts#L37), [`reason=snapshot_refreshed`](../../../packages/host/src/daemon/trace-channel.ts#L82).

- [`update-outcomes.ts`](../../../packages/host/src/daemon/update-outcomes.ts) (48 lines). Pages lifecycle audit rows and returns the most recent distinct update attempts.
  Functions [`recentUpdateOutcomes`](../../../packages/host/src/daemon/update-outcomes.ts#L12).
  Internal [`page`](../../../packages/host/src/daemon/update-outcomes.ts#L5).

- [`usage-digest.ts`](../../../packages/host/src/daemon/usage-digest.ts) (181 lines). Schedules the owner daily usage digest with date, usage query, and durable notification identity.
  Functions [`mountDailyUsageDigest`](../../../packages/host/src/daemon/usage-digest.ts#L79).
  Internal [`Ledger`](../../../packages/host/src/daemon/usage-digest.ts#L9), [`dayMs`](../../../packages/host/src/daemon/usage-digest.ts#L10), [`job`](../../../packages/host/src/daemon/usage-digest.ts#L11),
  [`projectRow`](../../../packages/host/src/daemon/usage-digest.ts#L12), [`auditPage`](../../../packages/host/src/daemon/usage-digest.ts#L13), [`money`](../../../packages/host/src/daemon/usage-digest.ts#L30),
  [`digestAudit`](../../../packages/host/src/daemon/usage-digest.ts#L37).
  Mount callbacks [`onStart`](../../../packages/host/src/daemon/usage-digest.ts#L174).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/usage-digest.ts#L141).


### Feature mounts

#### Process and lifecycle

- [`mounts/host-drain.ts`](../../../packages/host/src/daemon/mounts/host-drain.ts) (182 lines). Persists host drain state and coordinates admission, runner and project drain, and progress/status replies.
  Functions [`hostDrain`](../../../packages/host/src/daemon/mounts/host-drain.ts#L26).
  Internal [`params`](../../../packages/host/src/daemon/mounts/host-drain.ts#L12), [`plan`](../../../packages/host/src/daemon/mounts/host-drain.ts#L13),
  [`completed`](../../../packages/host/src/daemon/mounts/host-drain.ts#L18), [`progressKey`](../../../packages/host/src/daemon/mounts/host-drain.ts#L23),
  [`receipt`](../../../packages/host/src/daemon/mounts/host-drain.ts#L24), [`activeKey`](../../../packages/host/src/daemon/mounts/host-drain.ts#L25).
  Internal methods and functions [`finish`](../../../packages/host/src/daemon/mounts/host-drain.ts#L29), [`progress`](../../../packages/host/src/daemon/mounts/host-drain.ts#L42),
  [`drive`](../../../packages/host/src/daemon/mounts/host-drain.ts#L113).
  Host jobs [`drain`](../../../packages/host/src/daemon/mounts/host-drain.ts#L126).
  Literal outcomes [`state=suspended`](../../../packages/host/src/daemon/mounts/host-drain.ts#L67), [`state=moved`](../../../packages/host/src/daemon/mounts/host-drain.ts#L79),
  [`unavailable`](../../../packages/host/src/daemon/mounts/host-drain.ts#L91), [`busy`](../../../packages/host/src/daemon/mounts/host-drain.ts#L116),
  [`invalid`](../../../packages/host/src/daemon/mounts/host-drain.ts#L136), [`idempotency_conflict`](../../../packages/host/src/daemon/mounts/host-drain.ts#L173).
  Writes [`UPDATE kv`](../../../packages/host/src/daemon/mounts/host-drain.ts#L45), [`INSERT kv`](../../../packages/host/src/daemon/mounts/host-drain.ts#L98),
  [`DELETE kv`](../../../packages/host/src/daemon/mounts/host-drain.ts#L108), [`INSERT host_schedules`](../../../packages/host/src/daemon/mounts/host-drain.ts#L163).

- [`mounts/index.ts`](../../../packages/host/src/daemon/mounts/index.ts) (107 lines). Defines installed mount membership and re-exports mounts from daemon and adjacent host packages. DaemonMounts.open enumerates this namespace before injected mounts.
  Re-exports [`deviceCall`](../../../packages/host/src/daemon/mounts/index.ts#L2), [`browserStream`](../../../packages/host/src/daemon/mounts/index.ts#L3),
  [`policyReplica`](../../../packages/host/src/daemon/mounts/index.ts#L4), [`projectRegistry`](../../../packages/host/src/daemon/mounts/index.ts#L5),
  [`projectArtifacts`](../../../packages/host/src/daemon/mounts/index.ts#L6), [`diagnosticBundles`](../../../packages/host/src/daemon/mounts/index.ts#L7),
  [`eventDeliveries`](../../../packages/host/src/daemon/mounts/index.ts#L8), [`ownerLedger`](../../../packages/host/src/daemon/mounts/index.ts#L9), [`guardHistory`](../../../packages/host/src/daemon/mounts/index.ts#L10),
  [`projectLifecycle`](../../../packages/host/src/daemon/mounts/index.ts#L11), [`projectAudit`](../../../packages/host/src/daemon/mounts/index.ts#L12),
  [`staffLifecycle`](../../../packages/host/src/daemon/mounts/index.ts#L13), [`projectSteering`](../../../packages/host/src/daemon/mounts/index.ts#L14),
  [`migrationActivation`](../../../packages/host/src/daemon/mounts/index.ts#L15), [`workspaceSearch`](../../../packages/host/src/daemon/mounts/index.ts#L16),
  [`workspacePortList`](../../../packages/host/src/daemon/mounts/index.ts#L17), [`eventHistory`](../../../packages/host/src/daemon/mounts/index.ts#L18),
  [`recordWakes`](../../../packages/host/src/daemon/mounts/index.ts#L19), [`hostedSearchAudit`](../../../packages/host/src/daemon/mounts/index.ts#L20),
  [`inferenceAudit`](../../../packages/host/src/daemon/mounts/index.ts#L21), [`effectSettlements`](../../../packages/host/src/daemon/mounts/index.ts#L22),
  [`auditPurge`](../../../packages/host/src/daemon/mounts/index.ts#L23), [`auditCheckpoints`](../../../packages/host/src/daemon/mounts/index.ts#L24),
  [`workspaceComparison`](../../../packages/host/src/daemon/mounts/index.ts#L25), [`eventSources`](../../../packages/host/src/daemon/mounts/index.ts#L26),
  [`checkpointRetention`](../../../packages/host/src/daemon/mounts/index.ts#L27), [`workspaceRewind`](../../../packages/host/src/daemon/mounts/index.ts#L28),
  [`threadSettings`](../../../packages/host/src/daemon/mounts/index.ts#L29), [`versionAudit`](../../../packages/host/src/daemon/mounts/index.ts#L30),
  [`localMembership`](../../../packages/host/src/daemon/mounts/index.ts#L31), [`sandboxPreflight`](../../../packages/host/src/daemon/mounts/index.ts#L32),
  [`stopBudgets`](../../../packages/host/src/daemon/mounts/index.ts#L33), [`sandboxLifecycle`](../../../packages/host/src/daemon/mounts/index.ts#L34),
  [`containerHosts`](../../../packages/host/src/daemon/mounts/index.ts#L35), [`projectExternalActs`](../../../packages/host/src/daemon/mounts/index.ts#L36),
  [`progressObservations`](../../../packages/host/src/daemon/mounts/index.ts#L37), [`recordExport`](../../../packages/host/src/daemon/mounts/index.ts#L38),
  [`agentRules`](../../../packages/host/src/daemon/mounts/index.ts#L39), [`sandboxBringup`](../../../packages/host/src/daemon/mounts/index.ts#L40),
  [`worktreeRetention`](../../../packages/host/src/daemon/mounts/index.ts#L41), [`dockerSandbox`](../../../packages/host/src/daemon/mounts/index.ts#L42),
  [`projectRuns`](../../../packages/host/src/daemon/mounts/index.ts#L43), [`moves`](../../../packages/host/src/daemon/mounts/index.ts#L44), [`hostConfigBundles`](../../../packages/host/src/daemon/mounts/index.ts#L45),
  [`selfKeeper`](../../../packages/host/src/daemon/mounts/index.ts#L46), [`toolEnvironment`](../../../packages/host/src/daemon/mounts/index.ts#L47), [`otlpExport`](../../../packages/host/src/daemon/mounts/index.ts#L48),
  [`sandboxCredentials`](../../../packages/host/src/daemon/mounts/index.ts#L49), [`diagnosticsRetention`](../../../packages/host/src/daemon/mounts/index.ts#L50),
  [`errandFinish`](../../../packages/host/src/daemon/mounts/index.ts#L51), [`errandActivity`](../../../packages/host/src/daemon/mounts/index.ts#L52),
  [`commerceSigning`](../../../packages/host/src/daemon/mounts/index.ts#L53), [`commerceHandoffs`](../../../packages/host/src/daemon/mounts/index.ts#L54),
  [`checkpointOverflow`](../../../packages/host/src/daemon/mounts/index.ts#L55), [`mcpElicitation`](../../../packages/host/src/daemon/mounts/index.ts#L56),
  [`mcpPrompts`](../../../packages/host/src/daemon/mounts/index.ts#L57), [`mcpApps`](../../../packages/host/src/daemon/mounts/index.ts#L58), [`publishHostDirectory`](../../../packages/host/src/daemon/mounts/index.ts#L59),
  [`sandboxTools`](../../../packages/host/src/daemon/mounts/index.ts#L60), [`outboundChannelFiles`](../../../packages/host/src/daemon/mounts/index.ts#L61),
  [`agentNotice`](../../../packages/host/src/daemon/mounts/index.ts#L62), [`hostLogs`](../../../packages/host/src/daemon/mounts/index.ts#L63),
  [`channelAcknowledgements`](../../../packages/host/src/daemon/mounts/index.ts#L64), [`flySandbox`](../../../packages/host/src/daemon/mounts/index.ts#L65),
  [`ownerNoticeOutput`](../../../packages/host/src/daemon/mounts/index.ts#L66), [`ownerNoticePush`](../../../packages/host/src/daemon/mounts/index.ts#L67),
  [`recordHookControls`](../../../packages/host/src/daemon/mounts/index.ts#L68), [`projectPeer`](../../../packages/host/src/daemon/mounts/index.ts#L69),
  [`changeWatch`](../../../packages/host/src/daemon/mounts/index.ts#L70), [`paymentAuthorisation`](../../../packages/host/src/daemon/mounts/index.ts#L71),
  [`computerDiscovery`](../../../packages/host/src/daemon/mounts/index.ts#L72), [`hostDrain`](../../../packages/host/src/daemon/mounts/index.ts#L73),
  [`releaseAdvisories`](../../../packages/host/src/daemon/mounts/index.ts#L74), [`projectHireCatalogue`](../../../packages/host/src/daemon/mounts/index.ts#L75),
  [`cardGrants`](../../../packages/host/src/daemon/mounts/index.ts#L76), [`workspaceHandoff`](../../../packages/host/src/daemon/mounts/index.ts#L77),
  [`workspaceStatus`](../../../packages/host/src/daemon/mounts/index.ts#L78), [`projectStaffPlacement`](../../../packages/host/src/daemon/mounts/index.ts#L79),
  [`lifecycleAudit`](../../../packages/host/src/daemon/mounts/index.ts#L80), [`agentPreauth`](../../../packages/host/src/daemon/mounts/index.ts#L81),
  [`creationPlacement`](../../../packages/host/src/daemon/mounts/index.ts#L82), [`projectStaffActivity`](../../../packages/host/src/daemon/mounts/index.ts#L83),
  [`placedTimers`](../../../packages/host/src/daemon/mounts/index.ts#L84), [`ownerThreadArchives`](../../../packages/host/src/daemon/mounts/index.ts#L85),
  [`projectMoves`](../../../packages/host/src/daemon/mounts/index.ts#L86), [`mcpRemoteCallback`](../../../packages/host/src/daemon/mounts/index.ts#L87),
  [`mcpNamedSecrets`](../../../packages/host/src/daemon/mounts/index.ts#L88), [`mcpOwnerServers`](../../../packages/host/src/daemon/mounts/index.ts#L89),
  [`secretsMount`](../../../packages/host/src/daemon/mounts/index.ts#L90), [`browserPairing`](../../../packages/host/src/daemon/mounts/index.ts#L91),
  [`paymentSettings`](../../../packages/host/src/daemon/mounts/index.ts#L92), [`personalMail`](../../../packages/host/src/daemon/mounts/index.ts#L93),
  [`applePersonal`](../../../packages/host/src/daemon/mounts/index.ts#L94), [`localSpeech`](../../../packages/host/src/daemon/mounts/index.ts#L95), [`spacesMount`](../../../packages/host/src/daemon/mounts/index.ts#L96),
  [`localPlacements`](../../../packages/host/src/daemon/mounts/index.ts#L97), [`accountQuestions`](../../../packages/host/src/daemon/mounts/index.ts#L98),
  [`sandboxInferenceProbePause`](../../../packages/host/src/daemon/mounts/index.ts#L99), [`damagedThreadRecovery`](../../../packages/host/src/daemon/mounts/index.ts#L100),
  [`inferenceRevocations`](../../../packages/host/src/daemon/mounts/index.ts#L101), [`hostStorage`](../../../packages/host/src/daemon/mounts/index.ts#L102),
  [`confirmationNotices`](../../../packages/host/src/daemon/mounts/index.ts#L103), [`harnesses`](../../../packages/host/src/daemon/mounts/index.ts#L104),
  [`projectMemory`](../../../packages/host/src/daemon/mounts/index.ts#L105), [`harnessOrchestration`](../../../packages/host/src/daemon/mounts/index.ts#L106),
  [`interactiveTerminal`](../../../packages/host/src/daemon/mounts/index.ts#L107).


#### Projects, events, and notices

- [`mounts/account-questions.ts`](../../../packages/host/src/daemon/mounts/account-questions.ts) (143 lines). Bridges runner account questions into audited record mutations and runner interaction lookups. Validates the attached work peer and record fence.
  Functions [`accountQuestions`](../../../packages/host/src/daemon/mounts/account-questions.ts#L18).
  Internal methods and functions [`homeFor`](../../../packages/host/src/daemon/mounts/account-questions.ts#L22).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/account-questions.ts#L24), [`not_authorised`](../../../packages/host/src/daemon/mounts/account-questions.ts#L32),
  [`not_found`](../../../packages/host/src/daemon/mounts/account-questions.ts#L49), [`invalid`](../../../packages/host/src/daemon/mounts/account-questions.ts#L100).

- [`mounts/agent-notice.ts`](../../../packages/host/src/daemon/mounts/agent-notice.ts) (134 lines). Persists runner-originated notifications to the applicable record and wakes the owner notice route.
  Functions [`agentNotice`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L45).
  Internal [`noticeActor`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L17).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L42), [`superseded`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L48),
  [`invalid`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L51).
  SQL predicates containing identity, placement, or request fields [`L21`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L21), [`L28`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L28).

- [`mounts/change-watch.ts`](../../../packages/host/src/daemon/mounts/change-watch.ts) (216 lines). Coordinates durable watch registration, external nudge delivery, input handling, scheduling, and broker wake.
  Functions [`changeWatch`](../../../packages/host/src/daemon/mounts/change-watch.ts#L35).
  Internal [`prefix`](../../../packages/host/src/daemon/mounts/change-watch.ts#L17), [`job`](../../../packages/host/src/daemon/mounts/change-watch.ts#L18),
  [`registration`](../../../packages/host/src/daemon/mounts/change-watch.ts#L19), [`tracked`](../../../packages/host/src/daemon/mounts/change-watch.ts#L23),
  [`key`](../../../packages/host/src/daemon/mounts/change-watch.ts#L31).
  Internal methods and functions [`poll`](../../../packages/host/src/daemon/mounts/change-watch.ts#L41), [`arm`](../../../packages/host/src/daemon/mounts/change-watch.ts#L106),
  [`requireWork`](../../../packages/host/src/daemon/mounts/change-watch.ts#L126).
  Mount callbacks [`deadline(job)`](../../../packages/host/src/daemon/mounts/change-watch.ts#L110), [`onStart(arm)`](../../../packages/host/src/daemon/mounts/change-watch.ts#L131).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/mounts/change-watch.ts#L128).
  Writes [`DELETE kv`](../../../packages/host/src/daemon/mounts/change-watch.ts#L89),
  [`INSERT kv`](../../../packages/host/src/daemon/mounts/change-watch.ts#L157). SQL predicates containing identity, placement, or request fields [`L23`](../../../packages/host/src/daemon/mounts/change-watch.ts#L23),
  [`L157`](../../../packages/host/src/daemon/mounts/change-watch.ts#L157).

- [`mounts/channel-acknowledgements.ts`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts) (80 lines). Processes hub channel acknowledgements and records channel/source metrics. Emits acknowledgements to dependent observers.
  Functions [`observeChannelAcknowledgements`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L10), [`channelAcknowledgements`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L21).
  Internal [`Observer`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L7), [`observers`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L8).

- [`mounts/channel-file-stage.ts`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts) (42 lines). Stages outbound channel files and issues channel mirror origin information to a current runner.
  Functions [`outboundChannelFiles`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L7).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L13), [`invalid`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L15),
  [`unavailable`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L17).

- [`mounts/confirmation-notices.ts`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts) (322 lines). Projects and routes owner confirmation notices, their acknowledgement and settlement state, and removal as source state changes.
  Functions [`confirmationNotices`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L149).
  Internal [`Notice`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L13), [`prefix`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L14),
  [`retainedMs`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L15), [`entry`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L16),
  [`Entry`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L25), [`confirmation`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L26),
  [`decisions`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L36), [`describe`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L41),
  [`rows`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L52), [`threadKey`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L65),
  [`push`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L91).
  Internal methods and functions [`write`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L155), [`deliver`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L166),
  [`observe`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L186).
  Mount callbacks [`notifications`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L293), [`committedActivity`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L300),
  [`uplink`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L309).
  Literal outcomes [`status=open`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L218).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L160),
  [`DELETE kv`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L203). SQL predicates containing identity, placement, or request fields [`L75`](../../../packages/host/src/daemon/mounts/confirmation-notices.ts#L75).

- [`mounts/errand-activity.ts`](../../../packages/host/src/daemon/mounts/errand-activity.ts) (91 lines). Derives and records errand activity for the associated record and wakes dependent publication.
  Functions [`errandActivityOf`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L9), [`errandActivity`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L38).
  Mount callbacks [`committedActivity`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L40).
  Literal outcomes [`state=running`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L20), [`state=failed`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L23),
  [`state=waiting_owner`](../../../packages/host/src/daemon/mounts/errand-activity.ts#L26).

- [`mounts/errand-finish.ts`](../../../packages/host/src/daemon/mounts/errand-finish.ts) (105 lines). Validates and records errand completion and associated observations against the active runner.
  Functions [`errandFinish`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L13).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L16), [`invalid`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L19),
  [`not_authorised`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L39).
  SQL predicates containing identity, placement, or request fields [`L35`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L35).

- [`mounts/event-deliveries.ts`](../../../packages/host/src/daemon/mounts/event-deliveries.ts) (84 lines). Wires event delivery dispatch to record outboxes and returns outcomes to event ingestion.
  Functions [`eventDeliveries`](../../../packages/host/src/daemon/mounts/event-deliveries.ts#L9).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/event-deliveries.ts#L81).
  SQL predicates containing identity, placement, or request fields [`L61`](../../../packages/host/src/daemon/mounts/event-deliveries.ts#L61).

- [`mounts/event-history.ts`](../../../packages/host/src/daemon/mounts/event-history.ts) (68 lines). Resolves owner event scope and a record fence, then serves history queries and mutations against it.
  Functions [`ownerEventRecord`](../../../packages/host/src/daemon/mounts/event-history.ts#L10), [`eventHistory`](../../../packages/host/src/daemon/mounts/event-history.ts#L39).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/event-history.ts#L18), [`not_authorised`](../../../packages/host/src/daemon/mounts/event-history.ts#L22).

- [`mounts/event-sources.ts`](../../../packages/host/src/daemon/mounts/event-sources.ts) (66 lines). Lists event sources and handles hub hook health feedback with record updates and uplink control.
  Functions [`eventSources`](../../../packages/host/src/daemon/mounts/event-sources.ts#L8).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/event-sources.ts#L12).

- [`mounts/harness-orchestration-remote.ts`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts) (444 lines). Persists remote delegation records and maps host, harness, thread, entry, and completion results between orchestration and peer SSP.
  Values [`remoteDelegationSchema`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L30).
  Types [`RemoteDelegationRecord`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L48).
  Functions [`saveRemoteDelegation`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L50), [`loadRemoteDelegation`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L76),
  [`listRemoteDelegations`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L95), [`fetchRemoteHostHarnesses`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L116),
  [`fetchRemoteHostInventory`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L137), [`listPeerHostSummaries`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L189),
  [`remoteDelegationToThreadView`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L227), [`fetchRemoteThreadsMap`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L271),
  [`directoryThreadToView`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L294), [`matchesThreadFilters`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L344),
  [`fetchRemoteEntries`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L367),
  [`forwardRemoteCompletionNotification`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L413).
  Internal [`REMOTE_DELEGATION_PREFIX`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L28).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L130).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/harness-orchestration-remote.ts#L63).

- [`mounts/harness-orchestration.ts`](../../../packages/host/src/daemon/mounts/harness-orchestration.ts) (24 lines). Composes the orchestration inventory, spawn, inspection, peer messaging, thread control, notification, and info mounts.
  Functions [`harnessOrchestration`](../../../packages/host/src/daemon/mounts/harness-orchestration.ts#L13).

- [`mounts/owner-notice-output.ts`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts) (210 lines). Projects recorded notices onto channel output with acknowledgement and outbox reconciliation.
  Functions [`readGatewayBriefingNotices`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L37), [`ownerNoticeOutput`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L48).
  Internal [`ProjectOutboxScopes`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L21), [`receipt`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L22),
  [`Reader`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L30), [`readers`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L36).
  Internal methods and functions [`send`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L71).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L54), [`outbox`](../../../packages/host/src/daemon/mounts/owner-notice-output.ts#L145).

- [`mounts/owner-notice-push.ts`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts) (102 lines). Receives owner notice push frames and forwards typed frames to active output.
  Functions [`ownerNoticePush`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts#L8).
  Mount callbacks [`notifications`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts#L13), [`uplink`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts#L20).

- [`mounts/placed-timers.ts`](../../../packages/host/src/daemon/mounts/placed-timers.ts) (67 lines). Reads and mutates placed timers at the correct home and applies their scheduling state.
  Functions [`placedTimers`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L13).
  Internal [`requirePlacedTimers`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L8).
  Literal outcomes [`unsupported`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L10), [`not_authorised`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L20),
  [`invalid`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L26).

- [`mounts/project-artifacts.ts`](../../../packages/host/src/daemon/mounts/project-artifacts.ts) (7 lines). Installs the project artifact blob source.
  Functions [`projectArtifacts`](../../../packages/host/src/daemon/mounts/project-artifacts.ts#L3).
  Mount callbacks [`blobSource`](../../../packages/host/src/daemon/mounts/project-artifacts.ts#L4).

- [`mounts/project-external-acts.ts`](../../../packages/host/src/daemon/mounts/project-external-acts.ts) (33 lines). Observes durable policy evidence and wakes the applicable project external-act path.
  Functions [`projectExternalActs`](../../../packages/host/src/daemon/mounts/project-external-acts.ts#L4).
  Internal methods and functions [`schedule`](../../../packages/host/src/daemon/mounts/project-external-acts.ts#L11).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/project-external-acts.ts#L14), [`onStart`](../../../packages/host/src/daemon/mounts/project-external-acts.ts#L27).

- [`mounts/project-hire-catalogue.ts`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts) (42 lines). Serves project hiring catalogue data and binds local and remote chief inventory.
  Functions [`projectHireCatalogue`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts#L12).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts#L16), [`not_authorised`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts#L36).

- [`mounts/project-lifecycle.ts`](../../../packages/host/src/daemon/mounts/project-lifecycle.ts) (18 lines). Attaches project lifecycle delivery and recovery to daemon callbacks.
  Functions [`projectLifecycle`](../../../packages/host/src/daemon/mounts/project-lifecycle.ts#L4).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/project-lifecycle.ts#L5).

- [`mounts/project-peer.ts`](../../../packages/host/src/daemon/mounts/project-peer.ts) (11 lines). Binds hosted project readers and routing to authenticated project peers.
  Functions [`projectPeer`](../../../packages/host/src/daemon/mounts/project-peer.ts#L5).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/project-peer.ts#L9).

- [`mounts/project-registry.ts`](../../../packages/host/src/daemon/mounts/project-registry.ts) (85 lines). Mounts project registry persistence and record-scope lookup.
  Functions [`projectRegistry`](../../../packages/host/src/daemon/mounts/project-registry.ts#L9).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/project-registry.ts#L14).

- [`mounts/project-runs.ts`](../../../packages/host/src/daemon/mounts/project-runs.ts) (453 lines). Reconciles project record runs and their deferred resume schedule. Binds run target, delivery, evidence, and retry.
  Values [`projectRunResumeSchedule`](../../../packages/host/src/daemon/mounts/project-runs.ts#L19).
  Functions [`projectRuns`](../../../packages/host/src/daemon/mounts/project-runs.ts#L49).
  Internal [`end`](../../../packages/host/src/daemon/mounts/project-runs.ts#L27), [`renderedMemory`](../../../packages/host/src/daemon/mounts/project-runs.ts#L40),
  [`needsWorkerInspection`](../../../packages/host/src/daemon/mounts/project-runs.ts#L46).
  Internal methods and functions [`schedule`](../../../packages/host/src/daemon/mounts/project-runs.ts#L59), [`flush`](../../../packages/host/src/daemon/mounts/project-runs.ts#L64),
  [`workItemOf`](../../../packages/host/src/daemon/mounts/project-runs.ts#L122), [`collect`](../../../packages/host/src/daemon/mounts/project-runs.ts#L134),
  [`scan`](../../../packages/host/src/daemon/mounts/project-runs.ts#L283).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/project-runs.ts#L62), [`uplink`](../../../packages/host/src/daemon/mounts/project-runs.ts#L406),
  [`onStart`](../../../packages/host/src/daemon/mounts/project-runs.ts#L416), [`committedActivity`](../../../packages/host/src/daemon/mounts/project-runs.ts#L428).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/project-runs.ts#L187). SQL predicates containing identity, placement, or request fields [`L46`](../../../packages/host/src/daemon/mounts/project-runs.ts#L46),
  [`L149`](../../../packages/host/src/daemon/mounts/project-runs.ts#L149), [`L419`](../../../packages/host/src/daemon/mounts/project-runs.ts#L419).

- [`mounts/project-staff-activity.ts`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts) (133 lines). Reads scoped staff activity and binds staff probe publication.
  Functions [`projectStaffActivity`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L19).
  Internal [`staff`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L11).
  Internal methods and functions [`run`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L75).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L50), [`deadline`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L69).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L33).
  SQL predicates containing identity, placement, or request fields [`L57`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L57).

- [`mounts/project-staff-placement.ts`](../../../packages/host/src/daemon/mounts/project-staff-placement.ts) (11 lines). Binds project staff placement to the daemon's placement routes.
  Functions [`projectStaffPlacement`](../../../packages/host/src/daemon/mounts/project-staff-placement.ts#L5).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/project-staff-placement.ts#L6).

- [`mounts/project-steering.ts`](../../../packages/host/src/daemon/mounts/project-steering.ts) (7 lines). Installs the native project steering target used by durable record delivery.
  Functions [`projectSteering`](../../../packages/host/src/daemon/mounts/project-steering.ts#L4).
  Host jobs [`project.staleSteer`](../../../packages/host/src/daemon/mounts/project-steering.ts#L5).

- [`mounts/record-hook-controls.ts`](../../../packages/host/src/daemon/mounts/record-hook-controls.ts) (1 lines).
  Re-exports the record hook control mount from the host project implementation.
  Re-exports [`recordHookControls`](../../../packages/host/src/daemon/mounts/record-hook-controls.ts#L1).

- [`mounts/record-wakes.ts`](../../../packages/host/src/daemon/mounts/record-wakes.ts) (310 lines). Mounts record sources, outbox wakes, memory children, webhook keys, channels and chief coverage; recovers deadlines and runner receipts.
  Functions [`recordWakes`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L34).
  Internal [`gmailReply`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L32).
  Host jobs [`job`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L275).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L103), [`outbox`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L106),
  [`outbox`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L130), [`outbox`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L156),
  [`onStart`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L257), [`onSleep`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L258),
  [`serviceTimer`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L260), [`reconnected`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L298).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L226), [`invalid`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L228),
  [`unsupported`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L284), [`superseded`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L286).

- [`mounts/staff-lifecycle.ts`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts) (58 lines). Routes message delivery and remote seat lifecycle mutations and mounts their record effects.
  Functions [`staffLifecycle`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L8).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L12), [`outbox`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L32).


#### Placement, moves, and sandboxes

- [`mounts/container-hosts.ts`](../../../packages/host/src/daemon/mounts/container-hosts.ts) (263 lines). Lists available engines and handles provider-backed create, start, stop, remove, input, and session route attachment.
  Functions [`containerHosts`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L28).
  Internal methods and functions [`openPeer`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L120), [`mountRoutes`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L141).
  Settings [`container.apple.path`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L32).
  Host jobs [`containerJob`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L229), [`container.reconcile`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L243).
  Mount callbacks [`onStart`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L47), [`notifications`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L54),
  [`onStart`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L249).
  Literal outcomes [`unsupported`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L101).
  Writes [`UPDATE container_hosts`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L68), [`INSERT kv`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L86),
  [`INSERT host_schedules`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L254). SQL predicates containing identity, placement, or request fields [`L68`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L68),
  [`L92`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L92), [`L208`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L208).

- [`mounts/creation-placement.ts`](../../../packages/host/src/daemon/mounts/creation-placement.ts) (131 lines). Replays placement publication for locally created threads and tracks placement subscription and receipt status.
  Functions [`flushLocalCreationPlacements`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L21), [`creationPlacement`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L42).
  Internal [`prefix`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L10), [`pendingPlacements`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L11).
  Internal methods and functions [`send`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L46), [`arm`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L73).
  Host jobs [`creation.placement`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L101).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L75), [`uplink`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L86).
  Literal outcomes [`conflict`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L36).
  Writes [`DELETE kv`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L39). SQL predicates containing identity, placement, or request fields [`L14`](../../../packages/host/src/daemon/mounts/creation-placement.ts#L14).

- [`mounts/directory-publisher.ts`](../../../packages/host/src/daemon/mounts/directory-publisher.ts) (699 lines). Manages signed directory publication, host and thread records and keys, project readership, presence, retirement, leases, replies, and reconnect.
  Interfaces [`DirectoryPublicationSource`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L37).
  Functions [`localDirectoryHostFacts`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L55), [`bindDirectoryPublicationSource`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L58),
  [`publishHostDirectory`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L239).
  Internal [`HostStore`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L35), [`Observation`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L36),
  [`runningLine`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L43), [`sources`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L53),
  [`migrations`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L71), [`Bytes`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L96),
  [`StoredKey`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L97), [`LoadedKey`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L104),
  [`Hosted`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L105), [`LastPublication`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L106),
  [`setting`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L108), [`aes`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L109),
  [`ecdh`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L110), [`onHost`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L111),
  [`version`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L117), [`latestEpoch`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L121),
  [`directoryPublic`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L125), [`loadKey`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L136).
  Internal methods and functions [`publishOwnRecord`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L347), [`failed`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L357),
  [`prepare`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L448), [`prepareProject`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L503),
  [`updateProjects`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L540), [`enqueue`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L547).
  Settings [`setting`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L241).
  Mount callbacks [`notifications`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L243), [`onStart`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L274),
  [`uplink`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L326).
  Writes [`INSERT directory_project_versions`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L152), [`UPDATE threads`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L215),
  [`INSERT directory_thread_keys`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L218),
  [`INSERT directory_publications`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L380). SQL predicates containing identity, placement, or request fields [`L152`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L152),
  [`L171`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L171), [`L207`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L207),
  [`L380`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L380), [`L638`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L638).

- [`mounts/directory-thread-keys.ts`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts) (85 lines). Builds the thread key snapshot used in directory publication and synchronization.
  Functions [`directoryThreadKeys`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L17).
  Internal [`StoredThreadKey`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L8), [`contract`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L14).
  Internal methods and functions [`authorize`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L25).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L43).
  SQL predicates containing identity, placement, or request fields [`L53`](../../../packages/host/src/daemon/mounts/directory-thread-keys.ts#L53).

- [`mounts/docker-sandbox.ts`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts) (50 lines). Registers the Docker provider and retries staged Docker snapshot recovery.
  Values [`dockerSnapshotRecoverySchedule`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L7).
  Functions [`dockerSandbox`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L15).
  Internal methods and functions [`engine`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L17), [`recover`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L37).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L44), [`onStart(recover)`](../../../packages/host/src/daemon/mounts/docker-sandbox.ts#L48).

- [`mounts/fly-sandbox.ts`](../../../packages/host/src/daemon/mounts/fly-sandbox.ts) (21 lines). Registers the Fly sandbox provider with daemon runtime.
  Functions [`flySandbox`](../../../packages/host/src/daemon/mounts/fly-sandbox.ts#L9).

- [`mounts/host-directory-record.ts`](../../../packages/host/src/daemon/mounts/host-directory-record.ts) (129 lines). Builds the host directory record from local identity, membership, facts, and publication context.
  Functions [`hostDirectoryRecord`](../../../packages/host/src/daemon/mounts/host-directory-record.ts#L12).
  Internal [`projection`](../../../packages/host/src/daemon/mounts/host-directory-record.ts#L7), [`wrongKey`](../../../packages/host/src/daemon/mounts/host-directory-record.ts#L8).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/host-directory-record.ts#L95).

- [`mounts/local-membership.ts`](../../../packages/host/src/daemon/mounts/local-membership.ts) (110 lines). Initializes local membership from the authenticated owner context and checks account identity consistency.
  Functions [`localMembership`](../../../packages/host/src/daemon/mounts/local-membership.ts#L16).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/local-membership.ts#L19), [`not_authorised`](../../../packages/host/src/daemon/mounts/local-membership.ts#L43),
  [`busy`](../../../packages/host/src/daemon/mounts/local-membership.ts#L47), [`idempotency_conflict`](../../../packages/host/src/daemon/mounts/local-membership.ts#L59).

- [`mounts/local-placement.ts`](../../../packages/host/src/daemon/mounts/local-placement.ts) (204 lines). Handles host placement freeze/commit and manages prepared local owner publication.
  Functions [`localPlacements`](../../../packages/host/src/daemon/mounts/local-placement.ts#L28).
  Internal [`History`](../../../packages/host/src/daemon/mounts/local-placement.ts#L18), [`Commit`](../../../packages/host/src/daemon/mounts/local-placement.ts#L19),
  [`pendingPublication`](../../../packages/host/src/daemon/mounts/local-placement.ts#L20), [`compatibleHistory`](../../../packages/host/src/daemon/mounts/local-placement.ts#L22).
  Internal methods and functions [`checkCaller`](../../../packages/host/src/daemon/mounts/local-placement.ts#L31), [`lockEnrollment`](../../../packages/host/src/daemon/mounts/local-placement.ts#L45),
  [`checkHistory`](../../../packages/host/src/daemon/mounts/local-placement.ts#L50), [`preparePublication`](../../../packages/host/src/daemon/mounts/local-placement.ts#L100),
  [`clearPublication`](../../../packages/host/src/daemon/mounts/local-placement.ts#L149), [`finishPublication`](../../../packages/host/src/daemon/mounts/local-placement.ts#L161).
  Mount callbacks [`onStart(finishPublication)`](../../../packages/host/src/daemon/mounts/local-placement.ts#L175).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/local-placement.ts#L40), [`busy`](../../../packages/host/src/daemon/mounts/local-placement.ts#L47),
  [`conflict`](../../../packages/host/src/daemon/mounts/local-placement.ts#L58), [`invalid`](../../../packages/host/src/daemon/mounts/local-placement.ts#L63).
  Writes [`DELETE kv`](../../../packages/host/src/daemon/mounts/local-placement.ts#L154).

- [`mounts/migration-activation.ts`](../../../packages/host/src/daemon/mounts/migration-activation.ts) (62 lines). Validates hub activation and promotes a verified move under the selected destination epoch.
  Functions [`migrationActivation`](../../../packages/host/src/daemon/mounts/migration-activation.ts#L6).
  Literal outcomes [`state=settled`](../../../packages/host/src/daemon/mounts/migration-activation.ts#L30).

- [`mounts/moves.ts`](../../../packages/host/src/daemon/mounts/moves.ts) (84 lines). Plans thread movement and mounts late-delivery handling across the transfer boundary.
  Functions [`moves`](../../../packages/host/src/daemon/mounts/moves.ts#L15).
  Internal [`target`](../../../packages/host/src/daemon/mounts/moves.ts#L10).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/moves.ts#L25).
  SQL predicates containing identity, placement, or request fields [`L28`](../../../packages/host/src/daemon/mounts/moves.ts#L28).

- [`mounts/project-moves.ts`](../../../packages/host/src/daemon/mounts/project-moves.ts) (196 lines). Handles project move preparation, staging, transfer, and adoption under placement control.
  Functions [`projectMoves`](../../../packages/host/src/daemon/mounts/project-moves.ts#L22).
  Internal methods and functions [`accountUplink`](../../../packages/host/src/daemon/mounts/project-moves.ts#L35), [`verifySource`](../../../packages/host/src/daemon/mounts/project-moves.ts#L38).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/project-moves.ts#L26).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/project-moves.ts#L50), [`not_found`](../../../packages/host/src/daemon/mounts/project-moves.ts#L66),
  [`unavailable`](../../../packages/host/src/daemon/mounts/project-moves.ts#L91), [`stale_owner`](../../../packages/host/src/daemon/mounts/project-moves.ts#L143),
  [`invalid`](../../../packages/host/src/daemon/mounts/project-moves.ts#L169).

- [`mounts/provider-credentials.ts`](../../../packages/host/src/daemon/mounts/provider-credentials.ts) (91 lines). Manages owner sandbox provider credentials and binds them to registered providers.
  Functions [`sandboxCredentials`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L12).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L42), [`not_authorised`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L48),
  [`unavailable`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L54).

- [`mounts/sandbox-bringup.ts`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts) (755 lines). Routes sandbox thread create/resize, guest enrollment/grants, bring-up retries, same-account reports, custody, budgets, and move initiation.
  Values [`sandboxBringupConnectSchedule`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L72).
  Functions [`sandboxBringup`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L108).
  Internal [`activity`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L80), [`pause`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L90),
  [`guestReports`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L94), [`guestControls`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L100).
  Internal methods and functions [`receiveReport`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L278).
  Settings [`sandbox.budgets`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L154).
  Host jobs [`sandbox.independence`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L473), [`sandboxBudgetJob`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L483),
  [`sandbox.tools-meter`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L488), [`reconcile`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L498),
  [`sandbox.certificate`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L506).
  Mount callbacks [`onStart`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L521).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L117), [`not_authorised`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L141),
  [`stale_epoch`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L265), [`invalid`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L620).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L356),
  [`INSERT host_schedules`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L528). SQL predicates containing identity, placement, or request fields [`L260`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L260),
  [`L291`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L291), [`L356`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L356),
  [`L392`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L392), [`L512`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L512),
  [`L650`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L650).

- [`mounts/sandbox-lifecycle.ts`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts) (284 lines). Binds sandbox lifecycle and custody inspection, handles pending mail, and reconciles release and restore transitions.
  Functions [`sandboxLifecycle`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L40).
  Internal methods and functions [`queueNotice`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L216).
  Settings [`sandbox.idlePauseMin`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L42).
  Host jobs [`jobName`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L205), [`pendingJob`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L234).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L258), [`onStart`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L282).
  Writes [`INSERT host_schedules`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L224).

- [`mounts/sandbox-preflight.ts`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts) (132 lines). Validates sandbox capability, provider, and placement selection before provisioning.
  Functions [`readSandboxPreflight`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts#L26), [`sandboxPreflight`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts#L127).
  Internal [`shape`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts#L24).
  Internal methods and functions [`priced`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts#L61).

- [`mounts/sandbox-tools.ts`](../../../packages/host/src/daemon/mounts/sandbox-tools.ts) (54 lines). Registers tools-sandbox bindings and their runner/host runtime context.
  Functions [`sandboxTools`](../../../packages/host/src/daemon/mounts/sandbox-tools.ts#L7).
  Internal methods and functions [`listen`](../../../packages/host/src/daemon/mounts/sandbox-tools.ts#L10).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/sandbox-tools.ts#L34).

- [`mounts/self-keeper.ts`](../../../packages/host/src/daemon/mounts/self-keeper.ts) (125 lines). Recovers the self-kept sandbox keeper, binds guest wake/refresh behavior, and retries generation-scoped work.
  Values [`selfKeeperRetrySchedule`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L19).
  Functions [`selfKeeper`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L26).
  Internal methods and functions [`schedule`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L59), [`pulse`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L64).
  Host jobs [`rearmJob`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L37).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L62), [`onStart(pulse)`](../../../packages/host/src/daemon/mounts/self-keeper.ts#L85).


#### Inference, policy, and commerce

- [`mounts/agent-preauth.ts`](../../../packages/host/src/daemon/mounts/agent-preauth.ts) (77 lines). Applies agent-originated preauthorisation edits under the current runner and owner scope.
  Functions [`agentPreauth`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L12).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L27), [`stale_owner`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L59),
  [`unsupported`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L61), [`unavailable`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L75).
  SQL predicates containing identity, placement, or request fields [`L54`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L54).

- [`mounts/agent-rules.ts`](../../../packages/host/src/daemon/mounts/agent-rules.ts) (141 lines). Applies agent-originated policy rule mutations through owner policy records and runs the applicable guards.
  Functions [`agentRules`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L20).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L33), [`superseded`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L41),
  [`stale_owner`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L68), [`unsupported`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L107),
  [`unavailable`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L129).
  SQL predicates containing identity, placement, or request fields [`L62`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L62).

- [`mounts/card-grants.ts`](../../../packages/host/src/daemon/mounts/card-grants.ts) (158 lines). Applies policy preauthorisation grants arising from cards with attached peer, card, and owner checks.
  Functions [`cardGrants`](../../../packages/host/src/daemon/mounts/card-grants.ts#L15).
  Internal methods and functions [`fence`](../../../packages/host/src/daemon/mounts/card-grants.ts#L22).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/card-grants.ts#L20), [`superseded`](../../../packages/host/src/daemon/mounts/card-grants.ts#L25),
  [`unsupported`](../../../packages/host/src/daemon/mounts/card-grants.ts#L134), [`unavailable`](../../../packages/host/src/daemon/mounts/card-grants.ts#L156).
  SQL predicates containing identity, placement, or request fields [`L39`](../../../packages/host/src/daemon/mounts/card-grants.ts#L39).

- [`mounts/commerce-handoffs.ts`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts) (84 lines). Stores runner-produced handoff material and serves a checked owner read of the staged handoff.
  Functions [`commerceHandoffs`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L16).
  Internal [`utf8`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L14).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L28), [`invalid`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L31),
  [`not_authorised`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L62), [`unknown_entry`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L78),
  [`unavailable`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L79).

- [`mounts/commerce.ts`](../../../packages/host/src/daemon/mounts/commerce.ts) (270 lines). Binds the account chief's signing identity to local and remote callers. Resolves chief home and routes signing calls with payload validation.
  Values [`commerceProfileSchedule`](../../../packages/host/src/daemon/mounts/commerce.ts#L17).
  Functions [`commerceSigning`](../../../packages/host/src/daemon/mounts/commerce.ts#L71).
  Internal [`publicProfile`](../../../packages/host/src/daemon/mounts/commerce.ts#L25), [`utf8`](../../../packages/host/src/daemon/mounts/commerce.ts#L26),
  [`b64url`](../../../packages/host/src/daemon/mounts/commerce.ts#L27), [`messageBase`](../../../packages/host/src/daemon/mounts/commerce.ts#L29).
  Internal methods and functions [`signer`](../../../packages/host/src/daemon/mounts/commerce.ts#L88), [`publish`](../../../packages/host/src/daemon/mounts/commerce.ts#L131),
  [`validate`](../../../packages/host/src/daemon/mounts/commerce.ts#L184), [`perform`](../../../packages/host/src/daemon/mounts/commerce.ts#L197).
  Settings [`commerce.signatureTags`](../../../packages/host/src/daemon/mounts/commerce.ts#L73).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/commerce.ts#L79).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/commerce.ts#L91), [`invalid`](../../../packages/host/src/daemon/mounts/commerce.ts#L195),
  [`not_authorised`](../../../packages/host/src/daemon/mounts/commerce.ts#L220), [`superseded`](../../../packages/host/src/daemon/mounts/commerce.ts#L242).

- [`mounts/effect-settlements.ts`](../../../packages/host/src/daemon/mounts/effect-settlements.ts) (56 lines). Records fenced runner policy settlements and forwards their budget observations.
  Functions [`effectSettlements`](../../../packages/host/src/daemon/mounts/effect-settlements.ts#L9).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/effect-settlements.ts#L18), [`superseded`](../../../packages/host/src/daemon/mounts/effect-settlements.ts#L20),
  [`outcome=done`](../../../packages/host/src/daemon/mounts/effect-settlements.ts#L37).

- [`mounts/generation-authority.ts`](../../../packages/host/src/daemon/mounts/generation-authority.ts) (132 lines). Binds generation authority and fenced inference turnover for native sandboxes.
  Functions [`sandboxInferenceTurnover`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L22), [`nativeGenerationAuthority`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L28).
  Internal [`Authority`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L7), [`Transition`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L8),
  [`CredentialService`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L12), [`transitions`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L13).
  Internal methods and functions [`query`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L39), [`turnoverId`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L54),
  [`requireTurnover`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L64).
  SQL predicates containing identity, placement, or request fields [`L58`](../../../packages/host/src/daemon/mounts/generation-authority.ts#L58).

- [`mounts/hosted-search.ts`](../../../packages/host/src/daemon/mounts/hosted-search.ts) (69 lines). Serves runner hosted-search policy settings and records audited requests and outcomes.
  Functions [`hostedSearchAudit`](../../../packages/host/src/daemon/mounts/hosted-search.ts#L9).
  Literal outcomes [`stale_owner`](../../../packages/host/src/daemon/mounts/hosted-search.ts#L17), [`invalid`](../../../packages/host/src/daemon/mounts/hosted-search.ts#L19).

- [`mounts/inference-audit.ts`](../../../packages/host/src/daemon/mounts/inference-audit.ts) (98 lines). Queues and replays inference audit writes with a retry schedule.
  Values [`inferenceAuditOutboxSchedule`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L8).
  Functions [`flushInferenceAudit`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L18), [`inferenceAudit`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L23).
  Internal [`pumps`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L16).
  Internal methods and functions [`drain`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L59), [`flush`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L82).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L80), [`onStart(flush)`](../../../packages/host/src/daemon/mounts/inference-audit.ts#L88).

- [`mounts/inference-directory-sandbox.ts`](../../../packages/host/src/daemon/mounts/inference-directory-sandbox.ts) (77 lines). Verifies sandbox profile directory writer identity and chooses signing keys.
  Functions [`verifySandboxProfileWriter`](../../../packages/host/src/daemon/mounts/inference-directory-sandbox.ts#L7), [`sandboxProfileDirectoryKey`](../../../packages/host/src/daemon/mounts/inference-directory-sandbox.ts#L67).
  SQL predicates containing identity, placement, or request fields [`L30`](../../../packages/host/src/daemon/mounts/inference-directory-sandbox.ts#L30).

- [`mounts/inference-directory.ts`](../../../packages/host/src/daemon/mounts/inference-directory.ts) (313 lines). Binds inference directory presence, profiles, peer ordering, and enrolled-host lookup to the active uplink.
  Functions [`bindInferenceDirectory`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L279), [`connectInferenceDirectory`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L294),
  [`inferenceDirectoryPresence`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L302), [`enrolledDirectoryHosts`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L311).
  Internal [`Store`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L17), [`Socket`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L18),
  [`presence`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L24), [`bindings`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L25),
  [`createDirectory`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L27).
  Internal methods and functions [`socket`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L37), [`readKey`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L135),
  [`revokeRemovedRecipients`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L150), [`members`](../../../packages/host/src/daemon/mounts/inference-directory.ts#L159).

- [`mounts/inference-generation.ts`](../../../packages/host/src/daemon/mounts/inference-generation.ts) (83 lines). Selects the native inference generation fence from host or sandbox enrollment.
  Functions [`nativeInferenceGeneration`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L32).
  Internal [`Generation`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L13), [`Fence`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L14),
  [`GenerationAuthority`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L16), [`storedGeneration`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L25).
  SQL predicates containing identity, placement, or request fields [`L49`](../../../packages/host/src/daemon/mounts/inference-generation.ts#L49).

- [`mounts/inference-guest-lease.ts`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts) (260 lines). Registers lending profiles, accepts authenticated guest registrations, and installs native guest credential acquisition and revocation.
  Functions [`lendingProfileRegistration`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L38), [`acceptLendingProfile`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L47),
  [`nativeGuestCredentialLeases`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L58).
  Internal [`Inference`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L20), [`Bindings`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L21),
  [`Options`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L22), [`Installed`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L23),
  [`Source`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L24), [`lenders`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L30),
  [`Provision`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L31), [`guests`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L36).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/inference-guest-lease.ts#L143).

- [`mounts/inference-job-attention.ts`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts) (104 lines). Maintains sandbox sign-in attention and pauses work when required inference probes fail.
  Functions [`reconcileSandboxSignInNotice`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L15), [`sandboxInferenceProbePause`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L89).
  Values [`pauseJobForProbe`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L83).
  Internal [`probeAppointment`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L84).
  Host jobs [`pauseJobForProbe`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L90).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L76). SQL predicates containing identity, placement, or request fields [`L31`](../../../packages/host/src/daemon/mounts/inference-job-attention.ts#L31).

- [`mounts/inference-job-governor.ts`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts) (181 lines). Binds the native or enrolled sandbox job governor and links self-kept job profile state.
  Functions [`nativeInferenceJobGovernor`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L24), [`bindSelfKeptJobProfile`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L83),
  [`enrolledSandboxJobGovernor`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L107).
  Internal [`Jobs`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L11), [`EnrolledHost`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L12),
  [`SelectedJob`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L19).
  Internal methods and functions [`readJob`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L41).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L103). SQL predicates containing identity, placement, or request fields [`L47`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L47),
  [`L94`](../../../packages/host/src/daemon/mounts/inference-job-governor.ts#L94).

- [`mounts/inference-job-release.ts`](../../../packages/host/src/daemon/mounts/inference-job-release.ts) (100 lines). Installs job release handling, clears generation-scoped credentials, and publishes the resulting guest directory state.
  Functions [`installJobRelease`](../../../packages/host/src/daemon/mounts/inference-job-release.ts#L16).
  Internal methods and functions [`verify`](../../../packages/host/src/daemon/mounts/inference-job-release.ts#L26).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/inference-job-release.ts#L89). SQL predicates containing identity, placement, or request fields [`L28`](../../../packages/host/src/daemon/mounts/inference-job-release.ts#L28).

- [`mounts/inference-job-usage.ts`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts) (354 lines). Qualifies local, mirrored, and authenticated job usage. Sends, archives, imports, and reconciles scoped usage across custody.
  Functions [`jobProfileKey`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L29), [`localJobUsageScope`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L32),
  [`mirroredJobUsageScope`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L61), [`authenticatedUsageScope`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L91),
  [`receiveAuthenticatedUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L173), [`nativeSelfKeptUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L199),
  [`nativeLesseeUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L236), [`archiveJobUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L282),
  [`importArchivedJobUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L322).
  Values [`archivedJobUsage`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L277).
  Internal [`batchShape`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L28), [`closed`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L30).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L182).
  SQL predicates containing identity, placement, or request fields [`L46`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L46),
  [`L130`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L130), [`L296`](../../../packages/host/src/daemon/mounts/inference-job-usage.ts#L296).

- [`mounts/inference-lease-membership.ts`](../../../packages/host/src/daemon/mounts/inference-lease-membership.ts) (42 lines). Reconciles membership removals with active lease revocation.
  Functions [`revokeRemovedLeasePrincipals`](../../../packages/host/src/daemon/mounts/inference-lease-membership.ts#L7), [`reconcileLeaseMembership`](../../../packages/host/src/daemon/mounts/inference-lease-membership.ts#L34).

- [`mounts/inference-lease-placement.ts`](../../../packages/host/src/daemon/mounts/inference-lease-placement.ts) (64 lines). Locates active lease scope from native placement and sandbox generation.
  Functions [`nativeLeasePlacement`](../../../packages/host/src/daemon/mounts/inference-lease-placement.ts#L8).
  SQL predicates containing identity, placement, or request fields [`L28`](../../../packages/host/src/daemon/mounts/inference-lease-placement.ts#L28), [`L36`](../../../packages/host/src/daemon/mounts/inference-lease-placement.ts#L36).

- [`mounts/inference-leases.ts`](../../../packages/host/src/daemon/mounts/inference-leases.ts) (80 lines). Connects native credential lease issuer, membership and directory scope, and placement constraints.
  Functions [`inferenceLeases`](../../../packages/host/src/daemon/mounts/inference-leases.ts#L11).
  Internal [`MembershipPublicKey`](../../../packages/host/src/daemon/mounts/inference-leases.ts#L9).

- [`mounts/inference-lessee.ts`](../../../packages/host/src/daemon/mounts/inference-lessee.ts) (109 lines). Installs lessee credential state and records admissions for a borrowing sandbox.
  Functions [`mountInferenceLessee`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L25).
  Internal [`Connection`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L6), [`Enrollment`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L7),
  [`AdmissionHold`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L13), [`LeaseAvailabilityChange`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L20).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L49), [`reason=auth_required`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L53),
  [`reason=usage_limit`](../../../packages/host/src/daemon/mounts/inference-lessee.ts#L63).

- [`mounts/inference-revocations.ts`](../../../packages/host/src/daemon/mounts/inference-revocations.ts) (164 lines). Publishes durable custody revocations, retries outbox work, and reconciles revocations when transport comes back.
  Values [`inferenceRevocationSchedule`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L12).
  Functions [`custodyRevocationsConnected`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L22), [`refreshCustodyRevocations`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L30),
  [`inferenceRevocations`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L34).
  Internal [`Publisher`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L19), [`publishers`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L20).
  Internal methods and functions [`arm`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L44), [`wake`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L48),
  [`deliver`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L53), [`run`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L98),
  [`drain`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L121).
  Mount callbacks [`deadline(leaseRevocationEffect)`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L46).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/inference-revocations.ts#L79).

- [`mounts/inference-sandbox-preflight.ts`](../../../packages/host/src/daemon/mounts/inference-sandbox-preflight.ts) (47 lines). Checks sandbox inference support and session custody before bringing up a job.
  Functions [`inferenceSandboxPreflight`](../../../packages/host/src/daemon/mounts/inference-sandbox-preflight.ts#L8).
  Internal [`Preflight`](../../../packages/host/src/daemon/mounts/inference-sandbox-preflight.ts#L6).

- [`mounts/payment-authorisation.ts`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts) (169 lines). Runs fenced runner spend authorization against policy and budgets and recovers pending holds.
  Functions [`paymentAuthorisation`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L19).
  Internal methods and functions [`fence`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L31).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L29), [`superseded`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L34),
  [`stale_owner`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L50).

- [`mounts/payment-settings.ts`](../../../packages/host/src/daemon/mounts/payment-settings.ts) (105 lines). Stores owner payment preferences and binds the broker's effective rail order.
  Functions [`paymentSettings`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L36).
  Internal [`railOrderKey`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L12), [`unavailable`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L13),
  [`Shapes`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L15), [`Method`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L16),
  [`ownerDevice`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L18), [`preferences`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L32).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L25), [`unavailable`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L49),
  [`invalid`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L69).

- [`mounts/policy-replica.ts`](../../../packages/host/src/daemon/mounts/policy-replica.ts) (29 lines). Starts durable policy settings mail and registers settings get/put through the owner policy handler.
  Functions [`policyReplica`](../../../packages/host/src/daemon/mounts/policy-replica.ts#L7).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/policy-replica.ts#L20).

- [`mounts/progress-observations.ts`](../../../packages/host/src/daemon/mounts/progress-observations.ts) (83 lines). Resolves a fenced project progress scope for runner observations and records related budgets.
  Functions [`fencedProgressScope`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L10), [`progressObservations`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L37).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L28), [`invalid`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L52),
  [`status=recorded`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L81).
  SQL predicates containing identity, placement, or request fields [`L23`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L23).

- [`mounts/project-budget-edits.ts`](../../../packages/host/src/daemon/mounts/project-budget-edits.ts) (112 lines). Applies project budget edits through record targets and recovers holds affected by changed limits.
  Functions [`projectBudgetTarget`](../../../packages/host/src/daemon/mounts/project-budget-edits.ts#L29).
  Internal [`edit`](../../../packages/host/src/daemon/mounts/project-budget-edits.ts#L14), [`scope`](../../../packages/host/src/daemon/mounts/project-budget-edits.ts#L22).

- [`mounts/sandbox-inference.ts`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts) (136 lines). Binds sandbox inference routing, grant usage forwarding, and authenticated usage import.
  Functions [`sandboxInferenceBindings`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L33), [`receiveSandboxUsage`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L109).
  Internal [`Bindings`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L8), [`AccountingPort`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L9),
  [`BorrowEnrollment`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L10), [`ResolveSource`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L11),
  [`UsageIngress`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L12), [`VerifiedEnrollment`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L15),
  [`CustodyEnrollment`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L16), [`UsageBatch`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L22),
  [`AuthenticatedCustodian`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L23).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L54), [`unavailable`](../../../packages/host/src/daemon/mounts/sandbox-inference.ts#L88).

- [`mounts/stop-budgets.ts`](../../../packages/host/src/daemon/mounts/stop-budgets.ts) (38 lines). Registers cap get/set operations and binds budget edits and durable hold recovery.
  Functions [`stopBudgets`](../../../packages/host/src/daemon/mounts/stop-budgets.ts#L7).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/stop-budgets.ts#L10).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/stop-budgets.ts#L28).


#### Devices, capabilities, and tools

- [`mounts/apple-personal.ts`](../../../packages/host/src/daemon/mounts/apple-personal.ts) (230 lines). Exposes owner settings and paired Apple personal data calls. Routes fenced runner operations to the appropriate authorized personal device.
  Functions [`createApplePersonalMount`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L61).
  Values [`applePersonal`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L230).
  Internal [`applePersonalMethods`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L18), [`HOST_LEDGER`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L28),
  [`PENDING_WRITE_GUIDANCE`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L29), [`DEFINITE_UNAVAILABLE_REASONS`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L31),
  [`AppleCommandRunner`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L37), [`AppleMutationMethod`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L43),
  [`isAppleMutationMethod`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L45), [`unknownWriteResult`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L49).
  Internal methods and functions [`runMutation`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L65), [`clearPending`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L94).
  Literal outcomes [`state=unknown`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L55), [`reason=timeout`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L56),
  [`state=completed`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L131), [`not_authorised`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L143),
  [`invalid`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L156), [`idempotency_conflict`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L166),
  [`superseded`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L182).

- [`mounts/browser-pairing.ts`](../../../packages/host/src/daemon/mounts/browser-pairing.ts) (232 lines). Registers owner browser helper pairing, status, and lifecycle operations with device authorization and typed handler results.
  Functions [`browserPairing`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L62).
  Internal [`preferredKey`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L13), [`unavailable`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L14),
  [`Shapes`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L16), [`ownerDevice`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L18),
  [`brokerFailure`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L33), [`preferredOwnerHost`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L45),
  [`openInChrome`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L50).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L25), [`unavailable`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L42),
  [`invalid`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L102).

- [`mounts/browser-stream.ts`](../../../packages/host/src/daemon/mounts/browser-stream.ts) (806 lines). Owns browser frame sources, input and control-session ownership, delivery tiers, and delta publication. Inspect stream disposal and input/control handoff.
  Types [`BrowserControlState`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L10), [`BrowserInputEvent`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L20).
  Interfaces [`BrowserInputModifiers`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L12), [`BrowserInputParams`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L57),
  [`BrowserInputResult`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L63), [`BrowseEndpoint`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L68),
  [`BrowserStreamDeliveryTier`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L74), [`BrowserStreamMountOptions`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L80).
  Functions [`browserStreamDeliveryTier`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L133), [`createBrowserStreamMount`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L238).
  Values [`browserStream`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L806).
  Internal [`DEFAULT_CONTROL_GRACE_MS`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L90), [`CONTROL_STATE_TIMEOUT_MS`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L91),
  [`VALID_TAB_ID`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L92), [`encoder`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L93),
  [`decoder`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L94), [`BrowserFrameState`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L96),
  [`DecodedBinaryFrame`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L106), [`PendingControlAck`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L118),
  [`ActiveStreamSession`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L124), [`isValidTabSegment`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L140),
  [`parseControlState`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L150), [`parseBinaryFrame`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L155),
  [`waitWithAbort`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L203), [`serializeInputEvent`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L223),
  [`buildWsUrl`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L227).
  Internal methods and functions [`resolveEndpointAndToken`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L253), [`openTabWebSocket`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L287),
  [`rejectPendingAcks`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L317), [`closeSocket`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L324),
  [`releaseControlSession`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L519), [`scheduleControlGrace`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L527),
  [`createLocalBrowserSource`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L554), [`buildSnapshotRecord`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L570),
  [`publishDelta`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L585), [`drainPendingFrames`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L597).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L265), [`unavailable`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L273),
  [`not_authorised`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L737), [`invalid`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L744).

- [`mounts/computer-discovery.ts`](../../../packages/host/src/daemon/mounts/computer-discovery.ts) (39 lines). Attaches computer capability discovery to daemon lifecycle and publication.
  Functions [`computerDiscovery`](../../../packages/host/src/daemon/mounts/computer-discovery.ts#L5).
  Settings [`key`](../../../packages/host/src/daemon/mounts/computer-discovery.ts#L14).

- [`mounts/device-call.ts`](../../../packages/host/src/daemon/mounts/device-call.ts) (502 lines). Orchestrates device-routed calls and remote browser discovery/forwarding across local helper and relay. Binds broker remote-browser hooks and invalidates routes.
  Functions [`listRemoteBrowserHosts`](../../../packages/host/src/daemon/mounts/device-call.ts#L78), [`forwardRemoteBrowserCall`](../../../packages/host/src/daemon/mounts/device-call.ts#L142),
  [`deviceCall`](../../../packages/host/src/daemon/mounts/device-call.ts#L306).
  Internal [`RouteState`](../../../packages/host/src/daemon/mounts/device-call.ts#L24), [`routeStates`](../../../packages/host/src/daemon/mounts/device-call.ts#L30),
  [`deviceCallDefinition`](../../../packages/host/src/daemon/mounts/device-call.ts#L31), [`deviceCallArgs`](../../../packages/host/src/daemon/mounts/device-call.ts#L32),
  [`parsePreferredOwnerHost`](../../../packages/host/src/daemon/mounts/device-call.ts#L40), [`offlineOutcome`](../../../packages/host/src/daemon/mounts/device-call.ts#L45),
  [`peerFacts`](../../../packages/host/src/daemon/mounts/device-call.ts#L53), [`resolveThreadAccessPolicy`](../../../packages/host/src/daemon/mounts/device-call.ts#L219).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/device-call.ts#L324).
  Literal outcomes [`state=unknown`](../../../packages/host/src/daemon/mounts/device-call.ts#L208), [`not_authorised`](../../../packages/host/src/daemon/mounts/device-call.ts#L237),
  [`unavailable`](../../../packages/host/src/daemon/mounts/device-call.ts#L342), [`invalid`](../../../packages/host/src/daemon/mounts/device-call.ts#L347).

- [`mounts/local-speech.ts`](../../../packages/host/src/daemon/mounts/local-speech.ts) (143 lines). Routes local speech transcription to a broker/device with session, payload, and result checks.
  Functions [`localSpeech`](../../../packages/host/src/daemon/mounts/local-speech.ts#L36).
  Internal [`MAX_CONCURRENT_TRANSCRIPTIONS`](../../../packages/host/src/daemon/mounts/local-speech.ts#L15), [`speechFailureMessage`](../../../packages/host/src/daemon/mounts/local-speech.ts#L17).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/local-speech.ts#L42), [`invalid`](../../../packages/host/src/daemon/mounts/local-speech.ts#L51),
  [`reason=empty_audio`](../../../packages/host/src/daemon/mounts/local-speech.ts#L54), [`too_large`](../../../packages/host/src/daemon/mounts/local-speech.ts#L57),
  [`reason=too_large`](../../../packages/host/src/daemon/mounts/local-speech.ts#L60), [`reason=busy`](../../../packages/host/src/daemon/mounts/local-speech.ts#L69),
  [`unavailable`](../../../packages/host/src/daemon/mounts/local-speech.ts#L130), [`reason=timeout`](../../../packages/host/src/daemon/mounts/local-speech.ts#L133).

- [`mounts/mcp-apps.ts`](../../../packages/host/src/daemon/mounts/mcp-apps.ts) (38 lines). Passes owner app requests to the current eligible runner and returns its reply.
  Functions [`mcpApps`](../../../packages/host/src/daemon/mounts/mcp-apps.ts#L6).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/mcp-apps.ts#L9), [`invalid`](../../../packages/host/src/daemon/mounts/mcp-apps.ts#L14), [`too_large`](../../../packages/host/src/daemon/mounts/mcp-apps.ts#L17).

- [`mounts/mcp-elicitation.ts`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts) (34 lines). Routes MCP elicitation secret envelopes to the appropriate live runner.
  Functions [`mcpElicitation`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts#L9).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts#L12), [`invalid`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts#L14).

- [`mounts/mcp-named-secrets.ts`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts) (45 lines). Routes owner credential list/set/delete to the broker with device-account and request checks.
  Functions [`mcpNamedSecrets`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L8).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L15), [`unavailable`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L38).

- [`mounts/mcp-owner-servers.ts`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts) (108 lines). Lists capability tools and routes owner server probe/restart, OAuth group controls, and auth lifecycle to the broker.
  Functions [`mcpOwnerServers`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L49).
  Internal [`brokered`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L11), [`ownerDevice`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L22),
  [`brokerFailure`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L37).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L29), [`unavailable`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L46),
  [`invalid`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L68).

- [`mounts/mcp-prompts.ts`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts) (39 lines). Forwards MCP prompt reads using the owner thread context and RP schemas.
  Functions [`mcpPrompts`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts#L9).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts#L15), [`invalid`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts#L19).

- [`mounts/mcp-remote-callback.ts`](../../../packages/host/src/daemon/mounts/mcp-remote-callback.ts) (22 lines). Routes hub OAuth callback codes to the broker.
  Functions [`mcpRemoteCallback`](../../../packages/host/src/daemon/mounts/mcp-remote-callback.ts#L4).

- [`mounts/personal-mail.ts`](../../../packages/host/src/daemon/mounts/personal-mail.ts) (108 lines). Routes owner and fenced runner personal mail through the broker with authenticated scope.
  Functions [`personalMail`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L15).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L40), [`superseded`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L78),
  [`invalid`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L81), [`unavailable`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L99).

- [`mounts/secrets.ts`](../../../packages/host/src/daemon/mounts/secrets.ts) (71 lines). Exposes owner secret controls and dispatches through the broker with typed parameters and account membership.
  Functions [`secretsMount`](../../../packages/host/src/daemon/mounts/secrets.ts#L45).
  Internal [`methods`](../../../packages/host/src/daemon/mounts/secrets.ts#L11), [`ownerDevice`](../../../packages/host/src/daemon/mounts/secrets.ts#L18), [`brokerFailure`](../../../packages/host/src/daemon/mounts/secrets.ts#L33).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/secrets.ts#L25), [`unavailable`](../../../packages/host/src/daemon/mounts/secrets.ts#L42).

- [`mounts/spaces.ts`](../../../packages/host/src/daemon/mounts/spaces.ts) (747 lines). Implements owner, peer, and runner Spaces operations, including validated UI specs, scoped DB access, request replay, and durable audit.
  Functions [`spacesMount`](../../../packages/host/src/daemon/mounts/spaces.ts#L88).
  Internal [`spaceMethods`](../../../packages/host/src/daemon/mounts/spaces.ts#L40), [`SpaceMutationMethod`](../../../packages/host/src/daemon/mounts/spaces.ts#L50),
  [`MutationLedgerHandle`](../../../packages/host/src/daemon/mounts/spaces.ts#L52), [`toCanonicalJsonValue`](../../../packages/host/src/daemon/mounts/spaces.ts#L60),
  [`validateSpecOrThrow`](../../../packages/host/src/daemon/mounts/spaces.ts#L64), [`toHostSpaceError`](../../../packages/host/src/daemon/mounts/spaces.ts#L75).
  Internal methods and functions [`runRead`](../../../packages/host/src/daemon/mounts/spaces.ts#L111), [`runIdempotentMutation`](../../../packages/host/src/daemon/mounts/spaces.ts#L119),
  [`dispatch`](../../../packages/host/src/daemon/mounts/spaces.ts#L237).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/spaces.ts#L101).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/spaces.ts#L67), [`not_found`](../../../packages/host/src/daemon/mounts/spaces.ts#L78),
  [`idempotency_conflict`](../../../packages/host/src/daemon/mounts/spaces.ts#L80), [`conflict`](../../../packages/host/src/daemon/mounts/spaces.ts#L82),
  [`unavailable`](../../../packages/host/src/daemon/mounts/spaces.ts#L83), [`not_authorised`](../../../packages/host/src/daemon/mounts/spaces.ts#L648),
  [`superseded`](../../../packages/host/src/daemon/mounts/spaces.ts#L673).
  Writes [`DELETE host_request_ledger`](../../../packages/host/src/daemon/mounts/spaces.ts#L222), [`UPDATE host_request_ledger`](../../../packages/host/src/daemon/mounts/spaces.ts#L620).

- [`mounts/terminal.ts`](../../../packages/host/src/daemon/mounts/terminal.ts) (272 lines). Owns authorized terminal open/write/resize/close, PTY/session resources, and stream publication.
  Functions [`interactiveTerminal`](../../../packages/host/src/daemon/mounts/terminal.ts#L109).
  Internal [`REPLAY_RING_MAX_BYTES`](../../../packages/host/src/daemon/mounts/terminal.ts#L10), [`MAX_TERMINALS_PER_HOST`](../../../packages/host/src/daemon/mounts/terminal.ts#L11),
  [`encoder`](../../../packages/host/src/daemon/mounts/terminal.ts#L12), [`openShape`](../../../packages/host/src/daemon/mounts/terminal.ts#L14), [`writeShape`](../../../packages/host/src/daemon/mounts/terminal.ts#L15),
  [`resizeShape`](../../../packages/host/src/daemon/mounts/terminal.ts#L16), [`closeShape`](../../../packages/host/src/daemon/mounts/terminal.ts#L17),
  [`ManagedTerminal`](../../../packages/host/src/daemon/mounts/terminal.ts#L19), [`createTerminalChannel`](../../../packages/host/src/daemon/mounts/terminal.ts#L28).
  Internal methods and functions [`snapshotBytes`](../../../packages/host/src/daemon/mounts/terminal.ts#L42), [`destroyTerminal`](../../../packages/host/src/daemon/mounts/terminal.ts#L114),
  [`requireOwnerTerminalAccess`](../../../packages/host/src/daemon/mounts/terminal.ts#L128).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/terminal.ts#L133), [`busy`](../../../packages/host/src/daemon/mounts/terminal.ts#L142),
  [`not_found`](../../../packages/host/src/daemon/mounts/terminal.ts#L245).


#### Workspace and storage

- [`mounts/checkpoint-overflow.ts`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts) (81 lines). Records checkpoint overflow notices and their durable location.
  Functions [`checkpointOverflow`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L9).
  Internal [`overflow`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L6), [`failed`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L7).
  Internal methods and functions [`persist`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L14), [`schedule`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L36).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L38), [`onStart`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L51),
  [`committedActivity`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L67).
  SQL predicates containing identity, placement, or request fields [`L23`](../../../packages/host/src/daemon/mounts/checkpoint-overflow.ts#L23).

- [`mounts/checkpoint-retention.ts`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts) (116 lines). Retains or prunes captured checkpoints and reacts to checkpoint creation.
  Functions [`checkpointRetention`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L13).
  Internal methods and functions [`collect`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L20), [`schedule`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L68).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L69), [`deadline`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L82),
  [`deadline`](../../../packages/host/src/daemon/mounts/checkpoint-retention.ts#L95).

- [`mounts/host-storage.ts`](../../../packages/host/src/daemon/mounts/host-storage.ts) (202 lines). Reports host storage and stages owner thread archive files with scoped ownership and receipts.
  Functions [`hostStorage`](../../../packages/host/src/daemon/mounts/host-storage.ts#L79).
  Internal [`storage`](../../../packages/host/src/daemon/mounts/host-storage.ts#L23), [`exportFile`](../../../packages/host/src/daemon/mounts/host-storage.ts#L24),
  [`Area`](../../../packages/host/src/daemon/mounts/host-storage.ts#L25), [`reuseMs`](../../../packages/host/src/daemon/mounts/host-storage.ts#L35),
  [`exportLifetimeMs`](../../../packages/host/src/daemon/mounts/host-storage.ts#L36), [`mediaTypes`](../../../packages/host/src/daemon/mounts/host-storage.ts#L37),
  [`bytesUnder`](../../../packages/host/src/daemon/mounts/host-storage.ts#L42), [`exportsDirectory`](../../../packages/host/src/daemon/mounts/host-storage.ts#L60),
  [`sha256File`](../../../packages/host/src/daemon/mounts/host-storage.ts#L64).
  Internal methods and functions [`measure`](../../../packages/host/src/daemon/mounts/host-storage.ts#L84), [`sweep`](../../../packages/host/src/daemon/mounts/host-storage.ts#L140).
  Mount callbacks [`blobSource`](../../../packages/host/src/daemon/mounts/host-storage.ts#L187).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/host-storage.ts#L151).

- [`mounts/thread-archives.ts`](../../../packages/host/src/daemon/mounts/thread-archives.ts) (162 lines). Stages owner thread exports and validates/replays archive imports. Registers archive reads and writes.
  Functions [`stageOwnerExport`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L18), [`ownerThreadArchives`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L82).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L32), [`unavailable`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L69),
  [`not_authorised`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L87), [`too_large`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L112).
  SQL predicates containing identity, placement, or request fields [`L28`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L28).

- [`mounts/thread-recovery.ts`](../../../packages/host/src/daemon/mounts/thread-recovery.ts) (54 lines). Offers owner recovery for damaged threads and exposes snapshots with scoped authorization.
  Functions [`damagedThreadRecovery`](../../../packages/host/src/daemon/mounts/thread-recovery.ts#L8).
  Mount callbacks [`onStart`](../../../packages/host/src/daemon/mounts/thread-recovery.ts#L10).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/thread-recovery.ts#L19).

- [`mounts/thread-settings.ts`](../../../packages/host/src/daemon/mounts/thread-settings.ts) (296 lines). Routes configure, continue, skill undo, compact, tool stop, and title generation. Resolves harness/model/options and prepares or forwards on the correct placement.
  Functions [`threadSettings`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L15).
  Internal [`continuation`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L13), [`target`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L14).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L33), [`invalid`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L35),
  [`unsupported`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L137), [`unavailable`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L203).
  Writes [`UPDATE threads`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L258).

- [`mounts/tool-environment.ts`](../../../packages/host/src/daemon/mounts/tool-environment.ts) (13 lines). Refreshes the daemon-owned tool environment explicitly.
  Functions [`toolEnvironment`](../../../packages/host/src/daemon/mounts/tool-environment.ts#L4).

- [`mounts/workspace-comparison.ts`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts) (61 lines). Runs fenced runner workspace diff through the shared workspace comparison path.
  Functions [`workspaceComparison`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts#L15).
  Internal [`maxInlinePatchBytes`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts#L10).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts#L20), [`stale_owner`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts#L22).

- [`mounts/workspace-handoff.ts`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts) (233 lines). Applies fenced runner workspace handoff and publishes handoff receipts and state.
  Functions [`workspaceHandoff`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L27).
  Internal [`intent`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L13), [`current`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L22).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L31), [`stale_owner`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L33),
  [`reason=binding_changed`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L52), [`reason=not_shared`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L63),
  [`reason=unborn`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L87), [`reason=unmerged_index`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L89),
  [`reason=dirty_submodules`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L101), [`reason=incomplete_snapshot`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L129).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L151),
  [`UPDATE bindings`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L208). SQL predicates containing identity, placement, or request fields [`L208`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L208).

- [`mounts/workspace-rewind.ts`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts) (56 lines). Routes owner rewind and preview requests to the correct thread and checkpoint implementation.
  Functions [`workspaceRewind`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts#L11).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts#L21).

- [`mounts/workspace-search.ts`](../../../packages/host/src/daemon/mounts/workspace-search.ts) (27 lines). Serves workspace search and port listings.
  Functions [`workspaceSearch`](../../../packages/host/src/daemon/mounts/workspace-search.ts#L7), [`workspacePortList`](../../../packages/host/src/daemon/mounts/workspace-search.ts#L23).

- [`mounts/workspace-status.ts`](../../../packages/host/src/daemon/mounts/workspace-status.ts) (217 lines). Reports workspace status for the attached work runner within its scope.
  Functions [`workspaceStatus`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L25).
  Internal [`persisted`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L16).
  Literal outcomes [`invalid`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L30), [`stale_owner`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L32),
  [`not_found`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L36), [`unavailable`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L49).

- [`mounts/worktree-retention.ts`](../../../packages/host/src/daemon/mounts/worktree-retention.ts) (381 lines). Schedules host worktree retention, retirement, and repair. Observes reservations and staff retirement and refreshes placement-dependent state.
  Values [`worktreeRetirementSchedule`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L24).
  Functions [`worktreeRetention`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L58).
  Internal [`hour`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L23), [`candidate`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L31),
  [`Candidate`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L46), [`seatClosed`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L47),
  [`select`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L51).
  Internal methods and functions [`mergeHead`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L66), [`record`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L96),
  [`collect`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L119), [`run`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L285),
  [`schedule`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L319), [`scheduleRetirement`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L342).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L320), [`deadline`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L331),
  [`deadline`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L343), [`committedActivity`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L357).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L100),
  [`DELETE kv`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L111). SQL predicates containing identity, placement, or request fields [`L47`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L47),
  [`L51`](../../../packages/host/src/daemon/mounts/worktree-retention.ts#L51).


#### Operations and evidence

- [`mounts/audit-checkpoints.ts`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts) (109 lines). Issues and publishes signed audit checkpoints over the enrolled uplink and exposes owner checkpoint reads.
  Functions [`auditCheckpoints`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L14).
  Internal [`checkpointPage`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L13).
  Internal methods and functions [`destination`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L23), [`trigger`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L55).
  Mount callbacks [`uplink`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L47), [`deadline`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L73).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L38), [`not_authorised`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L101),
  [`unsupported`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L103).

- [`mounts/audit-purge.ts`](../../../packages/host/src/daemon/mounts/audit-purge.ts) (22 lines). Registers owner audit purge and passes request identity through to retention handling.
  Functions [`auditPurge`](../../../packages/host/src/daemon/mounts/audit-purge.ts#L5).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/audit-purge.ts#L13).

- [`mounts/diagnostics-bundle.ts`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts) (165 lines). Assembles redacted support bundles, including Doctor, logs/traces, and crash evidence. Manages shared staging locks and owner read/create authorization.
  Functions [`diagnosticBundles`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L41).
  Internal [`available`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L22).
  Internal methods and functions [`readThread`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L62).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L137), [`unknown_thread`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L156),
  [`unavailable`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L159).

- [`mounts/diagnostics-retention.ts`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts) (65 lines). Applies scheduled retention for diagnostic files and bundles.
  Functions [`diagnosticsRetention`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L7).
  Internal [`day`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L5).
  Internal methods and functions [`sweep`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L10), [`arm`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L43).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L44).
  Writes [`DELETE telemetry_spans`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L23), [`DELETE telemetry_metrics`](../../../packages/host/src/daemon/mounts/diagnostics-retention.ts#L28).

- [`mounts/export-receipt.ts`](../../../packages/host/src/daemon/mounts/export-receipt.ts) (37 lines). Appends the audit receipt for an owner export request.
  Functions [`recordExport`](../../../packages/host/src/daemon/mounts/export-receipt.ts#L5).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/export-receipt.ts#L13), [`outcome=done`](../../../packages/host/src/daemon/mounts/export-receipt.ts#L24),
  [`unavailable`](../../../packages/host/src/daemon/mounts/export-receipt.ts#L35).

- [`mounts/guard-history.ts`](../../../packages/host/src/daemon/mounts/guard-history.ts) (68 lines). Builds owner guard statistics from recorded guard history.
  Functions [`guardHistory`](../../../packages/host/src/daemon/mounts/guard-history.ts#L13).
  Literal outcomes [`unavailable`](../../../packages/host/src/daemon/mounts/guard-history.ts#L56), [`not_authorised`](../../../packages/host/src/daemon/mounts/guard-history.ts#L63).

- [`mounts/host-config.ts`](../../../packages/host/src/daemon/mounts/host-config.ts) (54 lines). Applies config bundles, restores pending config evidence, and refreshes affected runtime configuration.
  Functions [`hostConfigBundles`](../../../packages/host/src/daemon/mounts/host-config.ts#L11).
  Mount callbacks [`onStart`](../../../packages/host/src/daemon/mounts/host-config.ts#L13), [`blobSource`](../../../packages/host/src/daemon/mounts/host-config.ts#L15).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/host-config.ts#L22).

- [`mounts/host-logs.ts`](../../../packages/host/src/daemon/mounts/host-logs.ts) (61 lines). Registers live host log channel sources and owner log access.
  Functions [`hostLogs`](../../../packages/host/src/daemon/mounts/host-logs.ts#L12).
  Internal [`encoder`](../../../packages/host/src/daemon/mounts/host-logs.ts#L9), [`params`](../../../packages/host/src/daemon/mounts/host-logs.ts#L10), [`prefix`](../../../packages/host/src/daemon/mounts/host-logs.ts#L11).
  Literal outcomes [`not_found`](../../../packages/host/src/daemon/mounts/host-logs.ts#L27).

- [`mounts/lifecycle-audit.ts`](../../../packages/host/src/daemon/mounts/lifecycle-audit.ts) (7 lines). Binds lifecycle-audit flushing to daemon startup.
  Functions [`lifecycleAudit`](../../../packages/host/src/daemon/mounts/lifecycle-audit.ts#L4).
  Host jobs [`audit.lifecycle`](../../../packages/host/src/daemon/mounts/lifecycle-audit.ts#L5).

- [`mounts/otlp-export.ts`](../../../packages/host/src/daemon/mounts/otlp-export.ts) (82 lines). Wires sanitized traces and measurements to the OTLP export pipeline and serves runner export settings/content.
  Functions [`otlpExport`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L10).
  Internal [`decoder`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L8).
  Internal methods and functions [`exporter`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L16).
  Settings [`key`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L12).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L44), [`invalid`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L46).

- [`mounts/owner-ledger.ts`](../../../packages/host/src/daemon/mounts/owner-ledger.ts) (108 lines). Serves scoped ledger usage and mounts the scheduled owner usage digest.
  Functions [`scopedUsageReader`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L30), [`ownerLedger`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L76).
  Internal [`UsageRead`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L9), [`ScopedRead`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L10),
  [`hourMs`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L11), [`RequestRow`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L12),
  [`hourColumns`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L23).
  Literal outcomes [`not_authorised`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L93), [`unavailable`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L99).

- [`mounts/project-audit.ts`](../../../packages/host/src/daemon/mounts/project-audit.ts) (30 lines). Installs project audit delivery to reachable and locally owned records.
  Functions [`projectAudit`](../../../packages/host/src/daemon/mounts/project-audit.ts#L5).
  Mount callbacks [`outbox`](../../../packages/host/src/daemon/mounts/project-audit.ts#L6).

- [`mounts/release-advisories.ts`](../../../packages/host/src/daemon/mounts/release-advisories.ts) (181 lines). Evaluates the installed release advisory inventory, records warnings, and exposes the fenced runner match operation.
  Functions [`releaseAdvisories`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L30).
  Internal [`noticesKey`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L12), [`checkInterval`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L13),
  [`matching`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L15), [`readReleaseAdvisoryNotices`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L170).
  Internal methods and functions [`recordWarnings`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L48), [`refresh`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L85),
  [`schedule`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L111).
  Settings [`release.advisoryOrigin`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L32).
  Mount callbacks [`notifications`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L33), [`deadline`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L114),
  [`onStart`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L125).
  Literal outcomes [`superseded`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L147), [`invalid`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L149).
  Writes [`INSERT kv`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L77).

- [`mounts/version-audit.ts`](../../../packages/host/src/daemon/mounts/version-audit.ts) (63 lines). Records terminal/installation versions and publishes version audit changes.
  Functions [`versionAudit`](../../../packages/host/src/daemon/mounts/version-audit.ts#L8).
  Internal methods and functions [`publish`](../../../packages/host/src/daemon/mounts/version-audit.ts#L11).
  Mount callbacks [`deadline`](../../../packages/host/src/daemon/mounts/version-audit.ts#L23), [`deadline`](../../../packages/host/src/daemon/mounts/version-audit.ts#L32),
  [`deadline`](../../../packages/host/src/daemon/mounts/version-audit.ts#L51), [`onStart(publish)`](../../../packages/host/src/daemon/mounts/version-audit.ts#L55).


## 3. Flows, RPC handlers, and state machines

### Boot, lock, listeners, and admission

1. `daemonCommand` enters `daemonModeCommand`, then `runHostDaemon`. `DaemonControl.signal` is the daemon lifetime. Admission starts closed. [`acquireDaemonPreflight`](../../../packages/host/src/daemon/preflight.ts#L47) rejects root, checks private home and socket directories, warns for remote volumes and descriptor limits below 4096, and requires UTF-8. Lock acquisition failure and contention have distinct exits from incompatibility. Preflight releases a lease on later failure. A borrower keeps the lease alive even after disposal starts, and disposal bars new borrowers.
2. Open discovery ownership, the atomic watchdog, and the host store worker. Load host identity, then handle ephemeral enrollment or saved-self generation reattachment. A saved-self sandbox requires an authenticated generation connection and aborts if that connection ends. Open policy storage, redacted telemetry and logging, and recovery notices. Establish the daemon PID, boot id, and process start before publishing discovery. Instance id, daemon SSP epoch and token, placement generation, sandbox custody generation, and runner instance id are separate values.
3. Open services while admission is closed. For saved-self/container startup, scan for runners before applying the new generation. Reject saved-self startup if an old generation writer still owns a thread. Bind runner socket first, verify native runner peer PID support, apply guest or container generation, then bind owner and daemon sockets. `DaemonListeners` records device and inode. Its repair tick serializes with disposal, retires and rebinds missing sockets, rejects a replacement inode, and republishes discovery after repairs. `owner.sock` is the sole listener that supplies removal authority. The SSH proxy reaches `daemon.sock`. [Bootstrap listener setup](../../../packages/host/src/daemon/bootstrap.ts#L471) · [Listener repair](../../../packages/host/src/daemon/listeners.ts#L76)
4. Create the scheduler and wait for trial commit if present. Recover update refusal audit, owner controls, detached-runner revisions, pending deletion, thread and host access, suspensions, and interrupted commands before readiness. Attach a resumed sandbox mailbox before opening admission. Then start admission, publish discovery, send launcher `ready`, run the readiness callback and service starts, start scheduling, and attach the regular host uplink where applicable. Preserve publication order and the request refusal paths during preparation (`busy`) and shutdown (`shutting_down`). [`recoverBeforeReady`](../../../packages/host/src/daemon/services.ts#L1410) · [Admission and drain](../../../packages/host/src/daemon/calls.ts#L19)
5. On shutdown, close admission before draining. Stop drains runners to the configured deadline, reports pending runner and call items to the launcher, and stops the Linux thread slice. Swap skips the runner drain and slice stop. Both wait up to five seconds for admitted calls, then release owned resources in reverse order. Lock release waits for borrowed work such as the deferred removal path. Pipe error or unexpected EOF records a launcher failure and selects swap. Abort with a normal stop can exit successfully. [Bootstrap teardown](../../../packages/host/src/daemon/bootstrap.ts#L555) · [Control protocol](../../../packages/host/src/daemon/control.ts#L47) · [Owner removal](../../../packages/host/src/daemon/removal.ts)

### Update and runner continuity (UJ-21)

- `host.update` takes a request id, version, SHA-256, optional URL, staging flag and major-version permission. [`requestHostUpdate`](../../../packages/host/src/daemon/update.ts#L24) enforces owner scope. The staged and container paths check version policy, executable availability and the exact `.install-complete` receipt. The signed URL path requires launcher support and acknowledges staging separately from activation. The compatibility path preflights locally and sends a launcher request. Refusals write durable evidence and lifecycle audit before error translation. [Recent outcomes](../../../packages/host/src/daemon/update-outcomes.ts)
- The launcher owns installed releases, signed feed and revert checks, `host.sqlite` snapshot/restore, and the `staged → stopping → trial → committed/rolled_back` service state. The old daemon receives `shutdown: swap`. In the candidate, `DaemonControl.awaitCommit` emits `prepared` for the trial id. Only a matching commit after preparation admits service work. During the barrier, runner notifications needed for continuity still have special handling. Keep the candidate pending response, acknowledgements, rollback, and lost/unloaded runner classification distinct. [Launcher](../../../packages/host/src/service/launcher.ts#L55) · [Service state](../../../packages/host/src/service/state.ts#L24)
- `RunnerReconciliation.start` pages runner rows in batches of 64. It distinguishes a machine restart from exit/PID reuse. It returns handed deliveries belonging to verified live processes and opens a 60-second reconnect window after the scan. Attach uses the existing registry identity and thread epoch, so surviving runners retain their thread state. Reconnect settles waiters and resumes residency publication. Active process identity includes PID, boot id and process start. Timeout escalation has a 10-second TERM-to-KILL grace and live ownership rechecks. `#lose` repairs durable delivery/runner rows before the callback. [Reconciliation](../../../packages/host/src/daemon/reconciliation.ts#L191) · [Runner listener](../../../packages/host/src/runners/listener.ts#L280)
- UJ-21 covers active and parked threads, desktop update, signed revert and tampered updates. The journey specification marks the broken thread-file proof pending on the trial research item. That outcome needs its own evidence in the rewrite. [UJ-21](../../../design/11-user-journeys-and-verification.md#L730) · [Journey driver](../../../e2e/journeys/UJ-21.drive.ts)

### Client, peer, and hub session routing

- Unix SSP proves peer UID before negotiating the hello and its discovery token. The SSH proxy additionally binds the device challenge to a member. The local identity bootstrap and `isUnixOwnerSubmission` marker preserve the difference between a verified local human submission and a device/host invocation. Trial behavior is wired into `serveLocalSession`. The stream owns call slots, cancellation, frame negotiation, packed frames, ping/pong, and disconnection cleanup. [`serveLocalSession` and `serveSession`](../../../packages/host/src/local/ssp.ts#L96) · [`localDevice` and `sshDevice`](../../../packages/host/src/daemon/local-device.ts)
- The hub/custody route binds a trusted authenticated principal to a Noise record stream and an abortable session. `hostMailbox` passes caller scope and the same request id/body into the SSP dispatcher. Enrolled peer calls validate current membership, account, host/custody epoch, certificate binding and allowed capabilities. `authenticatedPeerCalls` derives capabilities from the verified delegation and ties move-upload admission and lease borrower evidence to the session lifetime. Evacuation calls and multipart migration uploads use their own admission paths. [Mailbox](../../../packages/host/src/daemon/mailbox.ts) · [Noise session adapter](../../../packages/host/src/local/noise-session.ts) · [Peer calls](../../../packages/host/src/daemon/peer-call.ts#L209) · [Peer move and upload evidence](../../../packages/host/src/daemon/peer-evidence.ts)
- The dispatch chain is transport SSP dispatch and method schemas → daemon admission → `openHostServices` local switch → `dispatchRuntimeCall` → mounted method where applicable. The latter checks trace reads, policy/records, account settings and access, account/project methods, dependent directory, inference, built-in host/thread/workspace reads and update, then the mount table. The ordering matters for `control.halt`, `access.*`, and the sandbox branch of `thread.create`. Keep principal and project-grant checks at the same effective boundary. A feature callback's typed return, error detail, and durable side effect are part of parity. [Protocol dispatch](../../../packages/protocol/src/ssp/dispatch.ts) · [Host service switch](../../../packages/host/src/daemon/services.ts#L1056) · [Runtime dispatch](../../../packages/host/src/daemon/runtime-calls.ts#L42)
- RP has a separate hello, registration, and method path. `services.ts` handles creation/promotion and lifecycle callbacks, trial restrictions, checkpoint/restore, maintenance imports/fork leases/unloading, command-start receipts, and projection. `runtime.ts` handles fenced telemetry, conversation updates, policy, interaction changes, broker availability, placement, inference, installed RP mounts, and injected adapters. `RunnerRpcError` retains its protocol number/code/detail. Preserve the limited maintenance and unloaded/rebinding peer method paths. [Runner handlers](../../../packages/host/src/daemon/services.ts#L613) · [Runtime RP dispatcher](../../../packages/host/src/daemon/runtime.ts#L402)

### Subscription, fan-out, backpressure, and resume

- The daemon's `ChannelPublisher` resolves explicit mounted sources and the trace, thread, conversation, or project fallback sources. Host facts feed the `host` channel and signed publication. `ThreadChannels` invalidates thread snapshots separately from `ConversationChannels`, which holds runner readership and uses `thread.entries`, `thread.subscribe`, and `thread.unsubscribe`. Read ownership changes and writer epochs decide whether the old position still applies. The relay plan affects stream delivery. Preserve reader release, end causes, and the difference between fresh head and replay. [Channel wiring](../../../packages/host/src/daemon/runtime.ts#L606) · [Conversation daemon reader](../../../packages/host/src/daemon/conversation-channels.ts) · [Host facts](../../../packages/host/src/daemon/facts.ts)
- `ChannelStream` owns a shared watch, cursor ring and reusable baseline/in-flight snapshot. `Subscriber` tracks sent and applied cursor, sequence, sync epoch, generation, and unacknowledged flight. Resume can continue from a covered cursor. A ring miss, incompatible view, unknown/foreign/restored history, or changed writer can require the source's reset/window/snapshot path. Check `ConversationChannel` for the 50-entry window, known tail threshold of 100, and `freshFromHead` semantics. ACKs from a stale generation cannot advance the applied cursor. [Publisher and stream](../../../packages/host/src/session/publisher.ts) · [Subscriber](../../../packages/host/src/session/subscriber.ts) · [Conversation cursor contract](../../../packages/host/src/session/conversation-channel.ts#L50)
- `PublisherConnection` accounts for queued bytes and sink pressure. Stale pressure pauses updates and arms a timer. Hard pressure or a missed drain closes/reconnects with the prescribed reason. Drain resumes subscriptions when pressure drops. `SocketOutput` handles queue bytes, write batching and socket drain. Snapshot, replay, blob sidecar and live update behavior must survive slow and disconnected clients. [Connection flow control](../../../packages/host/src/session/publisher.ts#L341) · [Socket queue](../../../packages/host/src/local/socket-output.ts)
- The independently signed directory uplink runs presence, project readership, thread keys, proof, retirement, reconnect and publication reconciliation. Placement publication ties local creation to stable receipt keys. Thread retirement events and owner notices must reappear after a disconnected transport. [Directory publisher](../../../packages/host/src/daemon/mounts/directory-publisher.ts) · [Creation placements](../../../packages/host/src/daemon/mounts/creation-placement.ts) · [Owner notice outbox](../../../packages/host/src/daemon/owner-notice-queue.ts)

### Thread ownership, turn delivery, steering, and stop

1. `reserveLocalThread` uses a request digest/ledger and returns the existing reservation on the same request and digest. The creation row, arbiter at the selected epoch, workspace and profile pin, creation witness, optional initial delivery, and placement receipt have separate stages. Inspect same-id conflicting payloads, launch selection for native/external/staff/sandbox, abort cleanup, and remembered failures before moving creation logic. The working tree includes distinct event-triggered and scheduled-thread origin handling. The initial delivery uses `followUp`; preserve its prompt, origin, and identity fields. [Thread creation](../../../packages/host/src/daemon/thread-create.ts#L145) · [Epoch source](../../../packages/host/src/daemon/creation-epoch.ts) · [Failed creation](../../../packages/host/src/daemon/failed-creation.ts)
2. Local work is fenced by thread placement/lifecycle, suspension/admission, and the attached runner instance and generation. Registry registration and read-to-work promotion require the current writer identity. Read/view and maintenance lifetimes differ from a work owner. `prepareLocalRunner` holds a reader, waits for reader change, loads or joins the peer, verifies it still owns the session, and preserves the `prepareKeepsLoaded` versus one-result search behavior. [Thread runner lookup](../../../packages/host/src/daemon/thread-runner.ts) · [Registration and promoted writer](../../../packages/host/src/runners/registry.ts) · [Runner lifecycle](../../../packages/host/src/runners/runtime.ts)
3. `thread.submit` transforms owner-pasted secrets with a stable handle, tries eligible plain owner input locally first, and uses custody routing on the specific `custody_route` fallback. Card answer text and binary uploads take their own routes. A free-form answer accepts text only and joins content parts without a separator. It must match the owner card and conversation. Retry of an answered card uses the prior revision. Paired approvals bind the call digest and reuse an answer-derived request id before reading the closure. `submitLocal` validates conversation id, prepares image and attachment content, stages across move boundaries with settlement, resolves caller provenance, and inserts input with `whenBusy` unchanged. Held work can return `status: queued` with a reason. A wake is requested if the delivery is free to run or the acknowledgement says a wake was scheduled. Local owner, authenticated device, and host-as-service have different attribution and scheduling tiers. A retry must keep request id, conversation, sender, attachment identity and references intact. [Service submission](../../../packages/host/src/daemon/services.ts#L1233) · [`submitLocal`](../../../packages/host/src/daemon/submission.ts#L147) · [Pasted text](../../../packages/host/src/daemon/pasted-secrets.ts) · [Card answers](../../../packages/host/src/daemon/interaction-answer.ts)
4. The host scheduler grants a run slot or slot-free delivery as appropriate. `RunnerHandoff` atomically selects/marks work subject to running instance, placement, lifecycle and suspension checks, ships bounded batches to the runner, and distinguishes pending, handed, and accepted receipts. `whenBusy: steer` versus `followUp` and durable project steering arrive through distinct producer paths. Preserve delivery sequence, conversation and named run checks, retry identity, and the actual Pi/vendor placement of steering versus follow-up. `runner.update` signals conversation publication, while `runner.summary`, wake and unloading drive residency/projection. [Scheduler](../../../packages/host/src/scheduler/index.ts) · [Runner handoff](../../../packages/host/src/runners/handoff.ts) · [Host runner dispatch](../../../packages/host/src/daemon/services.ts#L786) · [Runner package](../../../packages/runner/src)
5. `thread.interrupt` records a named abort with `queue: keep | withdraw` and waits for the named result. `thread.withdraw` distinguishes a still-pending row, already placed/accepted work, an in-flight handed delivery, unknown thread, stale owner, and idempotency conflict. `ownerControls` discovers the active run and parked wait targets, cascades to descendants, applies durable stop/undo and suspensions, and publishes owner audit. Host halt closes new starts, waits for starting work and drains runners. Account halt and resume run through owner settings at the authoritative record, with policy mail, runner drain, and custody lease revocation. `host.drain` is a separate service drain path. Preserve stop/undo effect receipts and the account-halt proof feature. [Interrupt and withdraw](../../../packages/host/src/daemon/services.ts#L1286) · [Control implementation](../../../packages/host/src/daemon/owner-controls.ts) · [Account owner settings](../../../packages/host/src/daemon/owner-settings.ts) · [Drain mount](../../../packages/host/src/daemon/mounts/host-drain.ts)
6. On transfer/stale ownership, durable placement and epoch identify the only eligible writer. Stale fencing marks the old copy moved before draining/archiving it. A conflict fork only reads a verified snapshot for the matching old epoch. Reconciliation checks registry/lock/process identity again before signaling a contender. Move activation waits for verified placement/adoption evidence. Deletion coordinates placement retirement, runner exit, diagnostics erasure, trash and purge; recovery repeats unfinished steps with the same identity. Fork and workspace rewind similarly retain request ledger, snapshot/branch and qualified workspace path. [Stale owner](../../../packages/host/src/daemon/stale-owner.ts) · [Retirement and purge](../../../packages/host/src/daemon/thread-delete.ts) · [Fork ledger](../../../packages/host/src/daemon/fork-ledger.ts) · [Restore ledger](../../../packages/host/src/daemon/workspace-restore-ledger.ts)

### Heartbeats, metrics, and diagnostics

- `DaemonHeartbeat` pulses once per second using `systemClock`, warns when late by more than 50 ms, and calculates the maximum of its recent ten samples under the `loopDelayP99` name. `observeHeartbeat` checks the same atomic cell, treats an observer gap above three seconds as sleep, and expires after 32 seconds without observed change. Scheduler sleep/backward jumps publish an owner notice and trigger runner probes. Runner heartbeat/restart and daemon/store-worker liveness are separate. [Watchdog](../../../packages/host/src/daemon/watchdog.ts) · [Host scheduler callbacks](../../../packages/host/src/daemon/services.ts#L1390)
- `diagnostics.doctor.run` combines owner scope, host findings, optional computer inspection, and inference Doctor. Bundle and log operations have their own scoped reads. RP telemetry is current-peer checked and feeds the shared trace store; derived channels, OTLP export, redaction, dropped log counters, retention and thread erasure have independent lifetimes. Do not shift diagnostic observations onto the runner write path. [Doctor findings](../../../packages/host/src/daemon/doctor-findings.ts) · [Trace calls](../../../packages/host/src/daemon/trace-calls.ts) · [Bundle mount](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts) · [OTLP export](../../../packages/host/src/daemon/mounts/otlp-export.ts)

## 4. Parity-critical inventory

### Commands and protocol entry points

| Dispatcher | Exact method set or selector |
| --- | --- |
| Daemon CLI modes | [`daemonCommand`](../../../packages/host/src/daemon/index.ts#L34) and [`daemonModeCommand`](../../../packages/host/src/daemon/modes.ts). Handles `status [--json]`, `start`, `start --detached [--json]`, default service and `--trial`, `--foreground`, and `--foreground --ephemeral --enroll-file <absolute path>`. SIGTERM and SIGINT request shutdown once and exit immediately on repetition. |
| First host SSP switch | `control.stop`, `control.undo`, `control.pause`, `control.resume`, `control.halt`, `diagnostics.logs.tail`, `diagnostics.crashes.list`, `diagnostics.crashes.get`, `workspace.checkpoint`, `workspace.restore`, `thread.fork`, `thread.delete`, `thread.visit`, `thread.rename`, `thread.pin`, `thread.archive`, `thread.unarchive`, `host.settings.get`, `host.settings.set`, `thread.runner`, `thread.create`, `thread.submit`, `thread.interrupt`, `thread.withdraw`, `thread.suspend`, `thread.resume`, `host.pause`, `host.resume`. [`session.call`](../../../packages/host/src/daemon/services.ts#L1058) |
| Runtime SSP and policy | `diagnostics.trace.find`, `diagnostics.trace.get`, `diagnostics.metrics.find`, `diagnostics.tools.failures`, `audit.query`, `audit.explain`, `access.get`, `access.set`, `preauth.list`, `preauth.set`, `preauth.remove`, `rules.list`, `rules.set`, `rules.remove`, account-scope `control.halt`, `account.read`, `account.op`, `project.list`, `project.read`, `project.op`, `host.resolveDependent`, `fs.list`, `workspace.read`, `workspace.diff`, `workspace.list`, `thread.prepare`, `interaction.answer`, `thread.entries`, `thread.search`, `host.facts`, `host.update`. Consult the shared owner settings binding for its decoded method and variant set. [Runtime SSP](../../../packages/host/src/daemon/runtime-calls.ts#L42) · [Owner settings](../../../packages/host/src/daemon/owner-settings.ts) · [Policy settings method set](../../../packages/policy/src/owner-settings.ts#L123) |
| Inference and peer SSP | `credential.lease.acquire`, `usage.forward`, `diagnostics.doctor.run`, `thread.setInference`, `host.power`, and the `inference.*` selector. The concrete delegated methods include `inference.session.import`, `inference.transfer.start`, `inference.transfer.seal`, `inference.transfer.acknowledge`, `inference.qualification.run`, `inference.profile.tombstone`, `inference.profiles.list`, `inference.profile.registration`, `inference.signin.start`, `inference.signin.complete`, `inference.signin.cancel`, `inference.models.list`, `inference.signout`, `inference.profile.borrow`, `inference.profile.update`, `inference.consent.grant`, `inference.notice.ack`, `inference.limit.probe`, `inference.preflight`, and `inference.usage.query`. `hostInference.call` handles the three peer/diagnostic cases before calling the shared inference dispatcher. [Daemon inference](../../../packages/host/src/daemon/inference.ts#L523) · [Inference method switch](../../../packages/inference/src/credential-service/local-calls.ts#L62) |
| Restricted owner and peer entry points | `host.removal.inspect` and `host.removal.prepare` require the private owner listener. `thread.adopt`, `move.prepare`, `move.verify`, `move.status`, `move.transfer`, `blob.put.begin`, `blob.put.part`, and `blob.put.end` pass through the peer evidence or protocol layer as applicable. Preserve source/destination role and migration id rather than routing them as ordinary thread input. [Removal](../../../packages/host/src/daemon/removal.ts#L136) · [Peer calls](../../../packages/host/src/daemon/peer-call.ts) · [Peer evidence](../../../packages/host/src/daemon/peer-evidence.ts) |
| RP ingress and notifications | `runner.hello` is the runner listener handshake. The first dispatcher handles `runner.wake`, `runner.summary`, `runner.heartbeat`, `runner.unloading`, `command.started`, `workspace.checkpoint`, and `workspace.restore`. The runtime dispatcher handles `telemetry.ingest`, `telemetry.tail`, `runner.update`, `policy.snapshot.get`, `policy.record`, `policy.access.set`, `interaction.changed`, `broker.ensure`, `placement.check`, shared inference and mounted methods. Preserve the special `inference.context` maintenance import path, the fork-lease method set, and the superseded observer restrictions. [First dispatcher](../../../packages/host/src/daemon/services.ts#L613) · [Runtime dispatcher](../../../packages/host/src/daemon/runtime.ts#L402) |
| RP inference contract | `inference.replay.ready`, `inference.stream.begin`, `inference.stream.finish`, `inference.availability`, `inference.hold.current`, `inference.hold.wait`, `inference.accessDenied`, `inference.limitExceeded`, `inference.unavailable`, `inference.model.rebind`, `inference.reasoning.epoch`, `inference.capability.epoch`, `credential.token`, `credential.unauthorized`, `inference.context`, `capability.learned`, `inference.acquire`, `inference.renew`, `inference.release`, `usage.report`. Context augments the reply with usage budget and proxy, usage reports use `usage.ack`, and stream begin/finish require a bound runner. [`runnerInferenceParams`](../../../packages/protocol/src/ssp/methods/credential.ts#L162) · [Daemon binding](../../../packages/host/src/daemon/inference.ts#L603) |
| SSP transport frames | `hello`, `sub`, `unsub`, `ack`, `ping`, `pong`, `pack`, `call`, `cancel`, `bye` enter session handling. Snapshot, update, response, error and end share connection lifetime and backpressure. The method schema table, dispatch, migration uploads, and blob pulls are owned by the protocol and local session files. [SSP server](../../../packages/host/src/local/ssp.ts#L122) · [Protocol dispatch](../../../packages/protocol/src/ssp/dispatch.ts) |
| Installed mounts outside this slice | [`harnesses`](../../../packages/host/src/harnesses/mount.ts#L132) installs `harness.list`, `harness.probe`, `harness.auth.start`, `harness.auth.complete`, `harness.auth.cancel`, `harness.thread.create`, `harness.review.dispatch`, `harness.review.dismiss`. [`bindHostMemoryRp`](../../../packages/host/src/project/memory-rpc.ts#L13) installs `memory.read`, `memory.write`, `memory.standing`, `memory.salience`, `inference.decide`. [`recordHookControls`](../../../packages/host/src/project/record-hook-hub.ts#L87) installs `events.routes.declare` and the hook hub binding. [`harnessOrchestration`](../../../packages/host/src/daemon/mounts/harness-orchestration.ts) mounts RP `harness.orchestrate.inventory`, `harness.orchestrate.spawn`, `harness.orchestrate.inspect`, `harness.orchestrate.message`, `harness.orchestrate.control`, `harness.orchestrate.info` and worker notification observation. |

### Static mount registrations

Entries list methods at their call sites. The installed set comes from [`mounts/index.ts`](../../../packages/host/src/daemon/mounts/index.ts). Helper files can contribute registrations via an installed mount. Uplink frame wrapping and nested named method sets retain their own schemas. Settings, jobs and dynamic channel/source bindings are listed at their defining file in the index.

| Mount file | Protocol | Methods |
| --- | --- | --- |
| [`mounts/account-questions.ts`](../../../packages/host/src/daemon/mounts/account-questions.ts) | RP | [`account.question.apply`](../../../packages/host/src/daemon/mounts/account-questions.ts#L97), [`account.question.interaction`](../../../packages/host/src/daemon/mounts/account-questions.ts#L132) |
| [`mounts/agent-notice.ts`](../../../packages/host/src/daemon/mounts/agent-notice.ts) | RP | [`agent.notify`](../../../packages/host/src/daemon/mounts/agent-notice.ts#L46) |
| [`mounts/agent-preauth.ts`](../../../packages/host/src/daemon/mounts/agent-preauth.ts) | RP | [`policy.preauth.set`](../../../packages/host/src/daemon/mounts/agent-preauth.ts#L13) |
| [`mounts/agent-rules.ts`](../../../packages/host/src/daemon/mounts/agent-rules.ts) | RP | [`policy.rules.set`](../../../packages/host/src/daemon/mounts/agent-rules.ts#L21) |
| [`mounts/apple-personal.ts`](../../../packages/host/src/daemon/mounts/apple-personal.ts) | SSP | [`apple.status`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.calendar.list`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.calendar.create`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.reminders.list`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.reminders.write`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.contacts.search`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141), [`apple.notes.search`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L141) |
| [`mounts/apple-personal.ts`](../../../packages/host/src/daemon/mounts/apple-personal.ts) | RP | [`apple.personal.agent`](../../../packages/host/src/daemon/mounts/apple-personal.ts#L180) |
| [`mounts/audit-checkpoints.ts`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts) | SSP | [`audit.checkpoints`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L99), [`audit.verify`](../../../packages/host/src/daemon/mounts/audit-checkpoints.ts#L99) |
| [`mounts/audit-purge.ts`](../../../packages/host/src/daemon/mounts/audit-purge.ts) | SSP | [`audit.purge`](../../../packages/host/src/daemon/mounts/audit-purge.ts#L6) |
| [`mounts/browser-pairing.ts`](../../../packages/host/src/daemon/mounts/browser-pairing.ts) | SSP | [`browser.pair.begin`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L217), [`browser.pair.list`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L217), [`browser.pair.revoke`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L217), [`browser.hosts.list`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L217), [`browser.preferences.set`](../../../packages/host/src/daemon/mounts/browser-pairing.ts#L217) |
| [`mounts/browser-stream.ts`](../../../packages/host/src/daemon/mounts/browser-stream.ts) | SSP | [`browser.input`](../../../packages/host/src/daemon/mounts/browser-stream.ts#L735) |
| [`mounts/card-grants.ts`](../../../packages/host/src/daemon/mounts/card-grants.ts) | RP | [`policy.preauth.card.apply`](../../../packages/host/src/daemon/mounts/card-grants.ts#L16) |
| [`mounts/change-watch.ts`](../../../packages/host/src/daemon/mounts/change-watch.ts) | RP | [`changeWatch.register`](../../../packages/host/src/daemon/mounts/change-watch.ts#L145), [`changeWatch.input`](../../../packages/host/src/daemon/mounts/change-watch.ts#L176) |
| [`mounts/change-watch.ts`](../../../packages/host/src/daemon/mounts/change-watch.ts) | Hub | [`change.watch.nudge`](../../../packages/host/src/daemon/mounts/change-watch.ts#L133) |
| [`mounts/channel-acknowledgements.ts`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts) | Hub | [`ch.out.ack`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L24), [`ch.ledger.metrics`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L37), [`ev.source.metrics`](../../../packages/host/src/daemon/mounts/channel-acknowledgements.ts#L56) |
| [`mounts/channel-file-stage.ts`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts) | RP | [`channel.file.stage`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L10), [`channel.mirror.origin`](../../../packages/host/src/daemon/mounts/channel-file-stage.ts#L26) |
| [`mounts/commerce-handoffs.ts`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts) | SSP | [`commerce.handoff.get`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L52) |
| [`mounts/commerce-handoffs.ts`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts) | RP | [`commerce.handoff.put`](../../../packages/host/src/daemon/mounts/commerce-handoffs.ts#L25) |
| [`mounts/commerce.ts`](../../../packages/host/src/daemon/mounts/commerce.ts) | SSP | [`commerce.identity.get`](../../../packages/host/src/daemon/mounts/commerce.ts#L213), [`commerce.identity.sign`](../../../packages/host/src/daemon/mounts/commerce.ts#L213) |
| [`mounts/commerce.ts`](../../../packages/host/src/daemon/mounts/commerce.ts) | RP | [`commerce.identity.get`](../../../packages/host/src/daemon/mounts/commerce.ts#L240), [`commerce.identity.sign`](../../../packages/host/src/daemon/mounts/commerce.ts#L240) |
| [`mounts/container-hosts.ts`](../../../packages/host/src/daemon/mounts/container-hosts.ts) | SSP | [`container.engines`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L34), [`container.create`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L183), [`container.start`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L183), [`container.stop`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L183), [`container.recreate`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L183), [`container.destroy`](../../../packages/host/src/daemon/mounts/container-hosts.ts#L183) |
| [`mounts/device-call.ts`](../../../packages/host/src/daemon/mounts/device-call.ts) | SSP | [`device.call`](../../../packages/host/src/daemon/mounts/device-call.ts#L334) |
| [`mounts/diagnostics-bundle.ts`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts) | SSP | [`diagnostics.bundle.create`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L135), [`diagnostics.bundle.read`](../../../packages/host/src/daemon/mounts/diagnostics-bundle.ts#L135) |
| [`mounts/directory-publisher.ts`](../../../packages/host/src/daemon/mounts/directory-publisher.ts) | SSP | [`keys.threads`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L292) |
| [`mounts/directory-publisher.ts`](../../../packages/host/src/daemon/mounts/directory-publisher.ts) | Hub | [`presence`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L276), [`error`](../../../packages/host/src/daemon/mounts/directory-publisher.ts#L304) |
| [`mounts/effect-settlements.ts`](../../../packages/host/src/daemon/mounts/effect-settlements.ts) | RP | [`policy.settlement.apply`](../../../packages/host/src/daemon/mounts/effect-settlements.ts#L16) |
| [`mounts/errand-finish.ts`](../../../packages/host/src/daemon/mounts/errand-finish.ts) | RP | [`errand.finish`](../../../packages/host/src/daemon/mounts/errand-finish.ts#L14) |
| [`mounts/event-history.ts`](../../../packages/host/src/daemon/mounts/event-history.ts) | SSP | [`events.batch.get`](../../../packages/host/src/daemon/mounts/event-history.ts#L43), [`events.rules.list`](../../../packages/host/src/daemon/mounts/event-history.ts#L43), [`events.groups.list`](../../../packages/host/src/daemon/mounts/event-history.ts#L43), [`events.group.get`](../../../packages/host/src/daemon/mounts/event-history.ts#L43) |
| [`mounts/event-sources.ts`](../../../packages/host/src/daemon/mounts/event-sources.ts) | SSP | [`events.sources.list`](../../../packages/host/src/daemon/mounts/event-sources.ts#L36) |
| [`mounts/event-sources.ts`](../../../packages/host/src/daemon/mounts/event-sources.ts) | Hub | [`hook.health.result`](../../../packages/host/src/daemon/mounts/event-sources.ts#L25) |
| [`mounts/export-receipt.ts`](../../../packages/host/src/daemon/mounts/export-receipt.ts) | SSP | [`audit.export.record`](../../../packages/host/src/daemon/mounts/export-receipt.ts#L6) |
| [`mounts/guard-history.ts`](../../../packages/host/src/daemon/mounts/guard-history.ts) | SSP | [`guard.stats`](../../../packages/host/src/daemon/mounts/guard-history.ts#L61) |
| [`mounts/host-config.ts`](../../../packages/host/src/daemon/mounts/host-config.ts) | SSP | [`host.config.apply`](../../../packages/host/src/daemon/mounts/host-config.ts#L20) |
| [`mounts/host-drain.ts`](../../../packages/host/src/daemon/mounts/host-drain.ts) | SSP | [`host.drain`](../../../packages/host/src/daemon/mounts/host-drain.ts#L132) |
| [`mounts/host-logs.ts`](../../../packages/host/src/daemon/mounts/host-logs.ts) | SSP | [`host.logs`](../../../packages/host/src/daemon/mounts/host-logs.ts#L17) |
| [`mounts/host-storage.ts`](../../../packages/host/src/daemon/mounts/host-storage.ts) | SSP | [`host.storage`](../../../packages/host/src/daemon/mounts/host-storage.ts#L128), [`thread.export.file`](../../../packages/host/src/daemon/mounts/host-storage.ts#L149) |
| [`mounts/hosted-search.ts`](../../../packages/host/src/daemon/mounts/hosted-search.ts) | RP | [`inference.hostedSearch.settings`](../../../packages/host/src/daemon/mounts/hosted-search.ts#L12), [`inference.hostedSearch.audit`](../../../packages/host/src/daemon/mounts/hosted-search.ts#L30) |
| [`mounts/local-membership.ts`](../../../packages/host/src/daemon/mounts/local-membership.ts) | SSP | [`host.membership.initialize`](../../../packages/host/src/daemon/mounts/local-membership.ts#L17) |
| [`mounts/local-placement.ts`](../../../packages/host/src/daemon/mounts/local-placement.ts) | SSP | [`host.placement.freeze`](../../../packages/host/src/daemon/mounts/local-placement.ts#L177), [`host.placement.commit`](../../../packages/host/src/daemon/mounts/local-placement.ts#L192) |
| [`mounts/local-speech.ts`](../../../packages/host/src/daemon/mounts/local-speech.ts) | SSP | [`speech.transcribe`](../../../packages/host/src/daemon/mounts/local-speech.ts#L40) |
| [`mounts/mcp-apps.ts`](../../../packages/host/src/daemon/mounts/mcp-apps.ts) | SSP | [`apps.request`](../../../packages/host/src/daemon/mounts/mcp-apps.ts#L7) |
| [`mounts/mcp-elicitation.ts`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts) | SSP | [`interaction.secrets.put`](../../../packages/host/src/daemon/mounts/mcp-elicitation.ts#L10) |
| [`mounts/mcp-named-secrets.ts`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts) | SSP | [`capability.secret.list`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L13), [`capability.secret.set`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L13), [`capability.secret.delete`](../../../packages/host/src/daemon/mounts/mcp-named-secrets.ts#L13) |
| [`mounts/mcp-owner-servers.ts`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts) | SSP | [`capability.tools`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L52), [`capability.server.probe`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.server.restart`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.oauthGroup.auth.begin`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.oauthGroup.auth.signOut`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.auth.begin`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.auth.status`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.auth.cancel`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82), [`capability.auth.signOut`](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts#L82) |
| [`mounts/mcp-prompts.ts`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts) | SSP | [`mcp.prompts.list`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts#L13), [`mcp.prompts.get`](../../../packages/host/src/daemon/mounts/mcp-prompts.ts#L13) |
| [`mounts/mcp-remote-callback.ts`](../../../packages/host/src/daemon/mounts/mcp-remote-callback.ts) | Hub | [`oauth.code`](../../../packages/host/src/daemon/mounts/mcp-remote-callback.ts#L5) |
| [`mounts/migration-activation.ts`](../../../packages/host/src/daemon/mounts/migration-activation.ts) | Hub | [`migration.activate`](../../../packages/host/src/daemon/mounts/migration-activation.ts#L7) |
| [`mounts/moves.ts`](../../../packages/host/src/daemon/mounts/moves.ts) | SSP | [`thread.move.plan`](../../../packages/host/src/daemon/mounts/moves.ts#L22) |
| [`mounts/otlp-export.ts`](../../../packages/host/src/daemon/mounts/otlp-export.ts) | RP | [`telemetry.export.settings`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L41), [`telemetry.export.content`](../../../packages/host/src/daemon/mounts/otlp-export.ts#L51) |
| [`mounts/owner-ledger.ts`](../../../packages/host/src/daemon/mounts/owner-ledger.ts) | SSP | [`ledger.query`](../../../packages/host/src/daemon/mounts/owner-ledger.ts#L87) |
| [`mounts/owner-notice-push.ts`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts) | Hub | [`ch.out`](../../../packages/host/src/daemon/mounts/owner-notice-push.ts#L30) |
| [`mounts/payment-authorisation.ts`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts) | RP | [`policy.spend.authorise`](../../../packages/host/src/daemon/mounts/payment-authorisation.ts#L21) |
| [`mounts/payment-settings.ts`](../../../packages/host/src/daemon/mounts/payment-settings.ts) | SSP | [`payments.status`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L90), [`payments.preferences.set`](../../../packages/host/src/daemon/mounts/payment-settings.ts#L90) |
| [`mounts/personal-mail.ts`](../../../packages/host/src/daemon/mounts/personal-mail.ts) | SSP | [`personal.mail.google.setup`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.google.connect`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.google.read`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.google.send`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.imap.register`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.imap.read`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.smtp.send`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.connect`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.list`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.sync`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.read`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33), [`personal.mail.microsoft.send`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L33) |
| [`mounts/personal-mail.ts`](../../../packages/host/src/daemon/mounts/personal-mail.ts) | RP | [`personal.mail.agent`](../../../packages/host/src/daemon/mounts/personal-mail.ts#L76) |
| [`mounts/placed-timers.ts`](../../../packages/host/src/daemon/mounts/placed-timers.ts) | SSP | [`thread.timers.list`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L18), [`thread.timers.control`](../../../packages/host/src/daemon/mounts/placed-timers.ts#L18) |
| [`mounts/policy-replica.ts`](../../../packages/host/src/daemon/mounts/policy-replica.ts) | SSP | [`policy.settings.get`](../../../packages/host/src/daemon/mounts/policy-replica.ts#L12), [`policy.settings.put`](../../../packages/host/src/daemon/mounts/policy-replica.ts#L12) |
| [`mounts/progress-observations.ts`](../../../packages/host/src/daemon/mounts/progress-observations.ts) | RP | [`policy.progress.run`](../../../packages/host/src/daemon/mounts/progress-observations.ts#L39) |
| [`mounts/project-hire-catalogue.ts`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts) | SSP | [`project.hire.catalogue`](../../../packages/host/src/daemon/mounts/project-hire-catalogue.ts#L34) |
| [`mounts/project-moves.ts`](../../../packages/host/src/daemon/mounts/project-moves.ts) | SSP | [`project.move`](../../../packages/host/src/daemon/mounts/project-moves.ts#L56), [`project.move.stage`](../../../packages/host/src/daemon/mounts/project-moves.ts#L132), [`project.move.adopt`](../../../packages/host/src/daemon/mounts/project-moves.ts#L165) |
| [`mounts/project-staff-activity.ts`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts) | SSP | [`project.staff.activity`](../../../packages/host/src/daemon/mounts/project-staff-activity.ts#L31) |
| [`mounts/provider-credentials.ts`](../../../packages/host/src/daemon/mounts/provider-credentials.ts) | SSP | [`sandbox.provider.set`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L40), [`sandbox.provider.remove`](../../../packages/host/src/daemon/mounts/provider-credentials.ts#L68) |
| [`mounts/record-wakes.ts`](../../../packages/host/src/daemon/mounts/record-wakes.ts) | SSP | [`events.policy.get`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.policy.set`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.schedules.list`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.schedules.control`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.group.ack`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.rule.put`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215), [`events.rule.remove`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L215) |
| [`mounts/record-wakes.ts`](../../../packages/host/src/daemon/mounts/record-wakes.ts) | RP | [`submission.settled`](../../../packages/host/src/daemon/mounts/record-wakes.ts#L281) |
| [`mounts/release-advisories.ts`](../../../packages/host/src/daemon/mounts/release-advisories.ts) | RP | [`release.advisories.match`](../../../packages/host/src/daemon/mounts/release-advisories.ts#L144) |
| [`mounts/sandbox-bringup.ts`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts) | SSP | [`thread.create`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L216), [`sandbox.resize`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L249), [`sandbox.activity`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L386), [`sandbox.exportReady`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L386), [`sandbox.pauseReady`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L386), [`sandbox.selfKept`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L386), [`sandbox.enrolled`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L404), [`sandbox.pauseRequest`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L404), [`sandbox.update`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L404), [`sandbox.grant`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L404), [`sandbox.release`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L404) |
| [`mounts/sandbox-lifecycle.ts`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts) | Hub | [`mail.pending`](../../../packages/host/src/daemon/mounts/sandbox-lifecycle.ts#L246) |
| [`mounts/sandbox-preflight.ts`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts) | SSP | [`sandbox.preflight`](../../../packages/host/src/daemon/mounts/sandbox-preflight.ts#L128) |
| [`mounts/secrets.ts`](../../../packages/host/src/daemon/mounts/secrets.ts) | SSP | [`secrets.list`](../../../packages/host/src/daemon/mounts/secrets.ts#L49), [`secrets.providers.status`](../../../packages/host/src/daemon/mounts/secrets.ts#L49), [`secrets.1password.configure`](../../../packages/host/src/daemon/mounts/secrets.ts#L49), [`secrets.1password.refresh`](../../../packages/host/src/daemon/mounts/secrets.ts#L49) |
| [`mounts/spaces.ts`](../../../packages/host/src/daemon/mounts/spaces.ts) | SSP | [`spaces.list`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.get`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.create`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.update`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.query`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.mutate`](../../../packages/host/src/daemon/mounts/spaces.ts#L646), [`spaces.delete`](../../../packages/host/src/daemon/mounts/spaces.ts#L646) |
| [`mounts/spaces.ts`](../../../packages/host/src/daemon/mounts/spaces.ts) | RP | [`spaces.agent`](../../../packages/host/src/daemon/mounts/spaces.ts#L671) |
| [`mounts/staff-lifecycle.ts`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts) | SSP | [`message.deliver`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L23), [`project.staff.lifecycle.apply`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L29), [`project.staff.lifecycle.observe`](../../../packages/host/src/daemon/mounts/staff-lifecycle.ts#L29) |
| [`mounts/stop-budgets.ts`](../../../packages/host/src/daemon/mounts/stop-budgets.ts) | SSP | [`caps.list`](../../../packages/host/src/daemon/mounts/stop-budgets.ts#L19), [`caps.set`](../../../packages/host/src/daemon/mounts/stop-budgets.ts#L19) |
| [`mounts/terminal.ts`](../../../packages/host/src/daemon/mounts/terminal.ts) | SSP | [`terminal.open`](../../../packages/host/src/daemon/mounts/terminal.ts#L138), [`terminal.write`](../../../packages/host/src/daemon/mounts/terminal.ts#L241), [`terminal.resize`](../../../packages/host/src/daemon/mounts/terminal.ts#L252), [`terminal.close`](../../../packages/host/src/daemon/mounts/terminal.ts#L263) |
| [`mounts/thread-archives.ts`](../../../packages/host/src/daemon/mounts/thread-archives.ts) | SSP | [`thread.export`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L85), [`thread.import`](../../../packages/host/src/daemon/mounts/thread-archives.ts#L96) |
| [`mounts/thread-recovery.ts`](../../../packages/host/src/daemon/mounts/thread-recovery.ts) | SSP | [`thread.recover`](../../../packages/host/src/daemon/mounts/thread-recovery.ts#L12), [`recovery.snapshot.read`](../../../packages/host/src/daemon/mounts/thread-recovery.ts#L36) |
| [`mounts/thread-settings.ts`](../../../packages/host/src/daemon/mounts/thread-settings.ts) | SSP | [`thread.configure`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26), [`thread.continue`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26), [`thread.skill.undo`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26), [`thread.compact`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26), [`thread.tool.stop`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26), [`thread.title.regenerate`](../../../packages/host/src/daemon/mounts/thread-settings.ts#L26) |
| [`mounts/tool-environment.ts`](../../../packages/host/src/daemon/mounts/tool-environment.ts) | SSP | [`host.env.refresh`](../../../packages/host/src/daemon/mounts/tool-environment.ts#L5) |
| [`mounts/workspace-comparison.ts`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts) | RP | [`workspace.diff`](../../../packages/host/src/daemon/mounts/workspace-comparison.ts#L16) |
| [`mounts/workspace-handoff.ts`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts) | RP | [`workspace.handoff`](../../../packages/host/src/daemon/mounts/workspace-handoff.ts#L28) |
| [`mounts/workspace-rewind.ts`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts) | SSP | [`thread.rewind`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts#L15), [`thread.rewind.preview`](../../../packages/host/src/daemon/mounts/workspace-rewind.ts#L26) |
| [`mounts/workspace-search.ts`](../../../packages/host/src/daemon/mounts/workspace-search.ts) | SSP | [`workspace.search`](../../../packages/host/src/daemon/mounts/workspace-search.ts#L8), [`workspace.ports`](../../../packages/host/src/daemon/mounts/workspace-search.ts#L24) |
| [`mounts/workspace-status.ts`](../../../packages/host/src/daemon/mounts/workspace-status.ts) | RP | [`workspace.status`](../../../packages/host/src/daemon/mounts/workspace-status.ts#L27) |

### Forwarded peer methods and launcher messages

- `RemoteSessionTrust` has separate validity, current membership head, admission type, subject key and delegated-generation checks. The receiver in `hostMailbox` rechecks them during the call lifetime. Host-to-host project reads and operations pass through `grantedPeerCall`. Sealed mail uses `consumeMailboxItem`, address/request binding, and `applyMail` outcome mapping. [Remote and sealed transport](../../../packages/host/src/daemon/mailbox.ts#L155)
- `PeerProjectCall.method` is the explicit outbound peer carrier contract. It includes `sandbox.provider.replica`, policy settings, commerce signing, event reports/routes, host config/facts, harness list/create, thread submit/entries/configure/interrupt/archive/unarchive/rename, `directory.page`, `workspace.list`, `recovery.snapshot.read`, account memory and approvals/coverage, project memory v2, staff creation/grants/lifecycle/activity, project moves, usage, project read/op, messaging, `run_observed`, device calls, blob reads/uploads, and Spaces. Its fields also carry `host`, optional project grant, request id, and raw body. Inspect the tagged `UplinkFrame`, owned control type, and `UplinkSession` route attachments before changing the carrier. [Exact peer method union](../../../packages/host/src/daemon/uplink-control.ts#L7)
- Daemon–launcher input accepts `update.staged`, `shutdown`, and matching prepared-trial `commit`. Output uses `prepared`, `ready`, `update.request`, and `stopping`. Pending calls and runners are individual typed stop items. The JSON line decoder caps control lines at 16,384 bytes. Preserve update staging acknowledgement/error mapping and the trial's `busy` response with a 1,000 ms retry hint. [Daemon control](../../../packages/host/src/daemon/control.ts#L8) · [Launcher wire types](../../../packages/host/src/service/control.ts) · [Trial SSP](../../../packages/host/src/local/ssp.ts#L96)

### Fences, durable effects, and observable states

| Boundary | Parity check |
| --- | --- |
| Daemon and Unix listener | Maintain one daemon lease per private home. Borrowed finalizers finish before lock release. Relate socket authority to trusted UID, token and socket identity. Preserve stale-file repair, replacement detection, and the owner-only removal socket. [Preflight](../../../packages/host/src/daemon/preflight.ts) · [Listeners](../../../packages/host/src/daemon/listeners.ts) |
| Thread writer, view and maintenance | Route by thread id, placement epoch, residency/lifecycle, runner mode, attached registry identity, and writer epoch. Verify the expected owner before writes and re-check after awaits that can replace it. Fenced SQL must verify its row-count result. Maintenance move import and fork leases have narrower methods and an expiry/lifetime. [Reconciliation](../../../packages/host/src/daemon/reconciliation.ts) · [Runner registry](../../../packages/host/src/runners/registry.ts) · [Journal handoff](../../../packages/host/src/runners/handoff.ts) |
| Durable delivery | Keep request id, payload digest, caller attribution, conversation id, delivery id and sequence stable across retries. Preserve handed/accepted distinction, named-run binding, requeue on detached/lost owner, and inbound/upload receipts. Verify the committed submission settlement after reconnection. [`Deliveries`](../../../packages/host/src/deliveries.ts) · [`returnHanded`](../../../packages/host/src/daemon/reconciliation.ts#L56) · [Settlement callback](../../../packages/host/src/daemon/mounts/record-wakes.ts#L281) |
| Prompt and steering | Preserve text, structured content and image order, stored secret handles, origin and requester attribution, card references, initial/scheduled/event/errand inputs, and scope-filtered memory. Preserve conversation-target rejection and the original `whenBusy` discriminant. Project steering, paired replies, host peer messages, and owner prompt ingress remain distinguishable at the runner. [Creation](../../../packages/host/src/daemon/thread-create.ts) · [Submission](../../../packages/host/src/daemon/submission.ts) · [Project steering](../../../packages/host/src/daemon/mounts/project-steering.ts) · [Owner trigger](../../../packages/host/src/daemon/owner-trigger.ts) |
| Context, compaction and tools | `thread.configure` sanitizes resolved options before resolving a harness/model and forwarding, `thread.continue` has different params, and `thread.compact` goes through the same owner and placement envelope. The policy snapshot selects the effective thread/run scope, revision and compiled profile. Preserve exact runner-side context, compaction, token and tool request payloads. Broker bindings own secret, browser, personal data, speech, MCP, and tool environment integration. [Thread settings](../../../packages/host/src/daemon/mounts/thread-settings.ts) · [Policy](../../../packages/host/src/daemon/policy.ts) · [Inference](../../../packages/host/src/daemon/inference.ts) · [Broker](../../../packages/host/src/runners/broker.ts) |
| Placement, custody and policy | Bind account, certificate head, principal, host, epoch, generation and key to the same authorized input. Retain authoritative record fences before policy edits, project moves, signed adoption or tool work. Fence old writer before making a new writer eligible. Custody revocations and job/profile usage retain their session and epoch. [Peer evidence](../../../packages/host/src/daemon/peer-evidence.ts) · [Stale owner](../../../packages/host/src/daemon/stale-owner.ts) · [Custody revocations](../../../packages/host/src/daemon/mounts/inference-revocations.ts) |
| Crash and retry | Preserve local request ledgers, recovery records and retry schedules for creation, fork, deletion, workspace restore, account policy, placement, budgets, outbox delivery and external acts. Completion marks are compatibility contracts. In particular, Apple personal writes retain distinct ambiguous pending-write guidance and definite unavailability. Spaces has its own pending/resumed request verifier and mutation settlement. [Fork ledger](../../../packages/host/src/daemon/fork-ledger.ts) · [Thread deletion](../../../packages/host/src/daemon/thread-delete.ts) · [Apple personal](../../../packages/host/src/daemon/mounts/apple-personal.ts) · [Spaces](../../../packages/host/src/daemon/mounts/spaces.ts) |
| Output and bookkeeping | Preserve summary and cursor versions, subscriber replay/reset, negotiated body encodings, request outbox and usage cursors, retention tombstones, and diagnostics erasure. Audit/trace publication consumes committed state, so recovery can replay publication. [Thread summaries](../../../packages/host/src/daemon/thread-summary.ts) · [Directory publication](../../../packages/host/src/daemon/mounts/directory-publisher.ts) · [Diagnostics erasure](../../../packages/host/src/daemon/thread-diagnostics-erasure.ts) |

### Ordering and failure cases to carry forward

- A policy revision and a committed activity batch have separate publication rules. The runtime updates the matching runner's inference binding, publishes the directory and thread invalidations, and serializes mount observers in their own commit-order promise chain. A failed observer must leave that chain usable. [Committed activity](../../../packages/host/src/daemon/runtime.ts#L316)
- Opening the local inference service can itself trigger directory refresh. The service must resolve before awaiting any refresh that reads the inference service. The profile rebinding and profile retirement paths deliberately avoid that dependency cycle. [Service open and directory refresh](../../../packages/host/src/daemon/inference.ts#L303) · [Binding refresh](../../../packages/host/src/daemon/inference.ts#L406)
- The direct device-call carrier and the remote browser dispatcher distinguish unavailable before sending from unknown after sending. A lost reply or timeout after dispatch can describe a completed device side effect. Carry the existing unknown outcome and original request id through both paths. [Device call](../../../packages/host/src/daemon/device-call.ts#L58) · [Remote device route](../../../packages/host/src/daemon/mounts/device-call.ts#L206)
- `ConversationChannels.#attach` handles legacy peers without projection support. It recognizes a tagged response with the subscription/entries probe and rejects simultaneous projections when they cannot be disambiguated. Detach resolves the probe waiters and sends `thread.unsubscribe` only for the registered live route. [Conversation routing](../../../packages/host/src/daemon/conversation-channels.ts#L82)
- Sandbox reports validate current eligible sandbox state and epoch before routing. Credential, usage, inference relay, move, and blob calls additionally validate enrollment and the optional reported epoch before attaching the grant-derived peer principal and link lifetime. The custody dispatcher also handles `sandbox.placement.read`, `sandbox.placement.apply`, activity, pause readiness and export readiness. [`receiveReport`](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts#L278)
- Spaces retains the pending ledger whenever a write could have committed. Its retry checks the durable receipt or a pending verifier. Deletion first removes Space metadata and keeps the pending ledger until file cleanup completes. An interrupted retry must finish cleanup without reinstating broken metadata. [Space idempotency](../../../packages/host/src/daemon/mounts/spaces.ts#L119) · [Space deletion](../../../packages/host/src/daemon/mounts/spaces.ts#L584)
- Thread deletion keeps the failed creation answerable by original create request id after the catalogue row is purged. Retirement intent, deletion tombstone, and trash record use separate keys. Directory identity is checked before moving or purging files. The default trash retention is seven days. [Deletion](../../../packages/host/src/daemon/thread-delete.ts#L66) · [Creation refusal retention](../../../packages/host/src/daemon/thread-delete.ts#L388) · [Trash purge](../../../packages/host/src/daemon/thread-delete.ts#L629)
- Thread configure resolves native and external harness settings before forwarding. Maintain manual profile choice, effective/persisted harness fallback, the tool sandbox and access checks, binary override resolution and auth behavior. Only the host computes `_resolvedBinaryPath`, `_resolvedProfileDir`, and `_resolvedCodexAuthMode`. After the writer operation, the derived catalogue mutation uses `thread.configure.meta:<thread>:<request>`. Preserve that replay boundary and the distinct Pi transition. [Harness and model options](../../../packages/host/src/daemon/mounts/thread-settings.ts#L130) · [Catalogue mutation](../../../packages/host/src/daemon/mounts/thread-settings.ts#L244)

## 5. Architectural smells, duplication, god files, and hot-path allocations

These are source findings and measurement candidates. The file lengths are from this checkout. CPU, memory, and rewrite speedups require runtime evidence.

| Finding | Evidence and optimization boundary |
| --- | --- |
| Composition and hot dispatch share very large files | `services.ts` (1,454 lines) mixes the dependency graph, supervised launch and exits, recovery, RP and SSP, access, fork, and deletion. `runtime.ts` (910 lines) mixes adapter selection, runner dispatch, relay, and projections with boot-time mount setup. Extract responsibilities around ownership and protocol paths. Keep the current ordering and lifetimes while replacing the implementation. [Services](../../../packages/host/src/daemon/services.ts) · [Runtime](../../../packages/host/src/daemon/runtime.ts) |
| Several independently stateful mounts have high internal coupling | `browser-stream.ts` (806 lines) combines parsing, relay connections, controller ownership, fan-out, input and snapshot handling. `sandbox-bringup.ts` (755) couples provisioning to reporting, custody, provider routing and budget state. `spaces.ts` (747) couples caller fences, spec validation, scoped storage, request ledger, audit and receipt recovery. `directory-publisher.ts` (699) combines signed publication, project visibility and presence. These files contain real state machines. Partition against those states and their write transactions. [Browser](../../../packages/host/src/daemon/mounts/browser-stream.ts) · [Bring-up](../../../packages/host/src/daemon/mounts/sandbox-bringup.ts) · [Spaces](../../../packages/host/src/daemon/mounts/spaces.ts) · [Directory](../../../packages/host/src/daemon/mounts/directory-publisher.ts) |
| Tiny registration modules obscure the owning subsystem | `project-artifacts.ts`, `project-steering.ts`, `project-peer.ts`, and `record-hook-controls.ts` funnel into adjacent project code. `mounts/index.ts` also imports outside the slice. Keep a declarative installation list with source owners and method identities. [Installation list](../../../packages/host/src/daemon/mounts/index.ts) |
| Similar checks appear in multiple dispatchers | Capability mounts independently resolve an owner device or reject project grants and body bytes. RP mounts independently check mode, current peer and record fences. Owner and runner workspace paths both check sandbox and qualified paths. Compare principals, payload admissibility, error mapping and borrow windows before sharing a boundary. [Browser pairing](../../../packages/host/src/daemon/mounts/browser-pairing.ts) · [Payment settings](../../../packages/host/src/daemon/mounts/payment-settings.ts) · [MCP servers](../../../packages/host/src/daemon/mounts/mcp-owner-servers.ts) · [Services](../../../packages/host/src/daemon/services.ts#L715) |
| Per-call and per-update allocation | `DaemonCalls.run` creates a symbol and map entry per call. The runtime session wrapper constructs a dispatch context object per invocation. `ThreadChannels` builds card maps/sets and JSON/UTF-8 delta bodies. `thread-summary.ts` parses stored JSON and encodes projections. Its bounded cache already reuses the immutable validated runner projection when the stored summary text matches. Measure retained heap and per-update allocation before altering public shapes or sharing mutable buffers. [Admission](../../../packages/host/src/daemon/calls.ts#L30) · [Runtime session call](../../../packages/host/src/daemon/runtime.ts#L835) · [Thread deltas](../../../packages/host/src/daemon/thread-channels.ts#L61) · [Thread summary](../../../packages/host/src/daemon/thread-summary.ts) |
| Subscriber fan-out and binary work | `ChannelStream` already shares watch/ring/baseline by stream. Each subscriber retains its own in-flight state and pressure. `browser-stream.ts` parses the frame header, sends JSON acknowledgements, encodes projection state, and hashes JPEG frames for blob identity. Measure unique stream projections, sink queue sizes, replay/reset frequency and frame copies under fast and slow readers. Preserve shared immutable bytes and separate resend/ACK behavior. [Publisher](../../../packages/host/src/session/publisher.ts) · [Subscriber](../../../packages/host/src/session/subscriber.ts) · [Browser binary path](../../../packages/host/src/daemon/mounts/browser-stream.ts#L155) |
| Broad host refresh and serialized recovery | `openHostFacts` gathers many parallel sources, builds fresh collections, and publishes a combined snapshot. Directory reconciliation adds authenticated publication work. Reconciliation pages ordered runner rows and verifies process identity per row, while shutdown waits for pending daemon calls and lock borrowers. Compare large-inventory refresh, churn, reconnect and recovery under a stopped or slow subscriber. Keep lock/epoch fences and changed-revision semantics intact. [Facts refresh](../../../packages/host/src/daemon/facts.ts#L446) · [Reconciliation scan](../../../packages/host/src/daemon/reconciliation.ts#L191) · [Borrowed lock](../../../packages/host/src/daemon/preflight.ts#L105) |
| Transaction hot paths and retention | Handoff updates durable queues under writer/suspension checks. Workspace and deletion use durable receipts and filesystem operations. Deletion (767 lines) combines execution, retry and retention/purge. Measure worker queue wait, SQLite transaction time, delivery batch size and inode/fsync work under realistic activity. Higher concurrency has to preserve the same commit order and waiter outcomes. [Delivery handoff](../../../packages/host/src/runners/handoff.ts) · [Workspace restore](../../../packages/host/src/daemon/workspace-restore.ts) · [Deletion](../../../packages/host/src/daemon/thread-delete.ts) |

## Coverage and provenance

- Read and parsed the full contents of **234 non-test TypeScript source files** (38,152 lines). The index covers each path once and resolves 611 export declarations and re-exported names. Babel's TypeScript parser walked all source ASTs, including the export-free membership worker. The per-file anchors include 192 nested declarations and private methods. The SQL and outcome links flag literal evidence in this slice. Dynamically constructed calls, schemas, and predicates resolve through their named implementation owners. The mount table resolves 182 method/control registrations, including array, object-key, and imported method sets.
- Source base `ee847b2dd45fa25a217b95d572878b5c93648827` plus the working-tree version of [`thread-create.ts`](../../../packages/host/src/daemon/thread-create.ts). The event-origin branch in that file is work in progress present in the snapshot. The index and source links describe the checkout as inspected.
- Reproduce the path set with `rg --files --hidden --no-ignore packages/host/src/daemon | sort`. Compare it with the linked rows of section 2. The surrounding protocol, service, runner, project, and broker links identify the neighboring implementation owners.

