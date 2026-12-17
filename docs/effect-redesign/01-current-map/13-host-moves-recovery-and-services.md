# Hudson Host atlas — moves, recovery and services

## 1. Overview

This atlas maps the Host code in the working tree for the Effect v4 and Effect UI redesign. It follows the runtime path from an admitted delivery through project or runner routing, then traces the records that survive daemon death, host changes, and software updates. Parity means preserving externally observable behavior, model-facing bytes, committed records and their ordering, and the result of retrying a partially completed operation. The file index gives the source of truth for exact schemas, SQL, text, and edge branches.

| Journey or concern | Start here | Follow the authority |
| --- | --- | --- |
| Teleport, UJ-09 | [daemon move mount](../../../packages/host/src/daemon/mounts/moves.ts), [move coordinator](../../../packages/host/src/moves/register.ts) | [Source journal](../../../packages/host/src/moves/journal.ts), [protocol arbiter](../../../packages/protocol/src/arbiter/index.ts), [destination engine](../../../packages/host/src/move/destination.ts) |
| Daemon restart, writer fencing and damage | [daemon bootstrap](../../../packages/host/src/daemon/bootstrap.ts), [runner reconciliation](../../../packages/host/src/daemon/reconciliation.ts) | [Host catalogue recovery](../../../packages/host/src/recovery/database.ts), [thread quarantine](../../../packages/host/src/recovery/quarantine.ts), [thread recovery](../../../packages/host/src/recovery/restore-thread.ts) |
| PM, Chief, staff, hooks and orchestrated workers | [local project service](../../../packages/host/src/project/local.ts), [runner seat](../../../packages/host/src/project/runner-home.ts), [stock service bridge](../../../packages/host/src/project/stock-service.ts) | [Project and record writer](../../../packages/host/src/store/server-project.ts), [orchestration mount](../../../packages/host/src/daemon/mounts/harness-orchestration.ts), [event home](../../../packages/host/src/project/record-home.ts) |
| Delivery, admission, timer and view | [delivery ingress](../../../packages/host/src/deliveries.ts), [scheduler](../../../packages/host/src/scheduler/index.ts), [admission](../../../packages/host/src/admission/index.ts) | [single-writer store](../../../packages/host/src/store/server.ts), [session publisher](../../../packages/host/src/session/publisher.ts), [subscriber](../../../packages/host/src/session/subscriber.ts) |
| Account/project/thread export, backup and deletion, UJ-22 | [thread archives](../../../packages/host/src/daemon/mounts/thread-archives.ts), [export audit mount](../../../packages/host/src/daemon/mounts/export-receipt.ts), [delete coordination](../../../packages/host/src/daemon/thread-delete.ts) | [snapshot verification](../../../packages/host/src/recovery/thread-snapshots.ts), [maintenance runner](../../../packages/host/src/moves/maintenance.ts), [account-bound removal](../../../packages/host/src/daemon/removal.ts), [local uninstall](../../../packages/host/src/removal/uninstall.ts) |
| launchd/systemd and update recovery | [service dispatcher](../../../packages/host/src/service/command.ts), [management](../../../packages/host/src/service/management.ts), [platform adapter](../../../packages/host/src/service/platform/index.ts) | [launcher](../../../packages/host/src/service/launcher.ts), [service state](../../../packages/host/src/service/state.ts), [release verification](../../../packages/host/src/service/signed-release.ts) |

Read [UJ-09](../../../e2e/journeys/UJ-09.journey.ts) for questions surviving handoff, mobile streaming resubscription, M0–M9 kill/retry, host-kept and self-kept routes, and seven-day retention. Read [UJ-22](../../../e2e/journeys/UJ-22.journey.ts) for scoped exports, import as a fork, backup verification, deletion across transports, account deletion with an offline Host, and importing previous history into a new account. The journeys state the acceptance contract. This is a static map of current code. It carries no run receipt.

## 2. Complete file-by-file index

The index at the end of this atlas is part of this section. It expands every in-scope file into linked declarations and source anchors. Scope is all non-test files beneath `packages/host/src` other than M11's `daemon/` and M12's `containers/`, `harnesses/`, `local/`, `remote/`, `runners/`, `sandbox/`, `sandboxes/`, `ssh/` and `workspace/`. References to those directories below identify join points across maps. Both `move/` and `moves/` belong here.

The coverage pass read each file in full, traversed the TypeScript syntax trees through to their leaves and scanned the native installer script. It indexed 273 files (272 TypeScript and 1 installer script), 47,349 source lines, 2,415 declaration anchors and 603 contract anchors. The source fingerprint records paths and bytes from the working tree in index order.

Source fingerprint (SHA-256) `62ad4a0e4c73cab0189419960b3fff9cd2496383fb249f862b6c02fee79d6f2e`.

| Scope | Non-test files |
| --- | ---: |
| `admission/` | 8 |
| `catalogue/` | 4 |
| Root | 16 |
| `commands/` | 2 |
| `move/` | 2 |
| `moves/` | 44 |
| `orchestration/` | 11 |
| `project/` | 87 |
| `proxy/` | 4 |
| `recovery/` | 13 |
| `removal/` | 8 |
| `scheduler/` | 8 |
| `schema/` | 4 |
| `service/` | 31 |
| `session/` | 9 |
| `spaces/` | 2 |
| `store/` | 17 |
| `supervise/` | 3 |
| **Total** | **273** |

## 3. Critical state machines and durability mechanics

### Teleport — source journal, arbiter and destination journal

Three records govern one move. The source's `migrations` record drives work. The arbiter owns placement, fences by epoch and binds the accepted signed digest. The destination's `migrations` row tracks verified installation and activation. The thread catalogue and the runner's on-disk placement and writer lock enforce their own fences. Preserve their transition order and their temporarily different states during recovery.

| Source state before the effect | Effect and checkpoint on success |
| --- | --- |
| `requested` | `reserveMove` uses `mig_ + requestId`, compares the canonical address on retry, and inserts only for a live `here` owner at the current epoch without a competing active move. It inserts drive and start-deadline schedules in the same transaction. The engine checks the deadline, loads the source in recovery mode, and records `beginSent` against the still-current step and deadline before calling the arbiter. `advanceSource` writes `intent`, switches the catalogue to `migrating_out`, applies the migrating suspension and holds pending deliveries. [Reservation and CAS](../../../packages/host/src/moves/journal.ts#L62), [engine](../../../packages/host/src/moves/engine.ts#L142) |
| `intent` | `quiesceAndCarry` requires the exact work runner at the source epoch and its matching migration binding. The quiesce RPC passes the live-command wait/kill policy and the earlier of the move deadline and a 120-second bound. Read the delivery high-water mark, page pending/held/handed rows in sequence, promote move uploads, carry using migration- and sequence-derived request IDs and keep the original request ID, sender, timestamp and receipt. Require stored+duplicate = 1. Unsupported create/resume rows produce the existing busy outcome. Record the quiesce reply and carry watermark at `quiesced`. [Source runner](../../../packages/host/src/moves/source-runner.ts) |
| `quiesced` | Export through the work runner if attached, await reader departure, then use a matching maintenance runner. With no attached writer, use maintenance directly. Pack workspaces with the preflight base-commit and shared-tree decisions. Sign the manifest, compare its state digest to the runner's export result and record signed envelope, artefacts, totals and digest at `exported`. [Engine](../../../packages/host/src/moves/engine.ts), [manifest](../../../packages/host/src/moves/manifest.ts), [workspaces](../../../packages/host/src/moves/workspace-export.ts) |
| `exported` | Device bridge and peer, local realm or sandbox carrier preserve distinct transport lifetimes. Client completion and peer transfer feed the same durable source state. Ack/progress is separate from verification. Record `transferred` after transfer. [Carrier selection](../../../packages/host/src/moves/carrier.ts), [client pipe](../../../packages/host/src/moves/client-pipe.ts), [bridge](../../../packages/host/src/moves/owner-bridge.ts), [receive routes](../../../packages/host/src/moves/receive-routes.ts), [transfer](../../../packages/host/src/moves/transfer.ts) |
| `transferred` | Compare destination's returned signed digest exactly. Authority confirms it and source records `verified`. Arbiter accepts matching destination identity and epoch while in intent. Destination may persist its verification before the source journals it. [Incoming fence and verification](../../../packages/host/src/moves/receiver.ts), [account authority](../../../packages/host/src/moves/hub-authority.ts), [local authority](../../../packages/host/src/moves/local-arbiter.ts) |
| `verified` | Advance to `releasing` before touching source release. This is the source's cancellation cutoff. On retry the engine runs the release operation against its journal reservation and exact mirror identity. Only then does the catalogue become `released`. [Maintenance reservation](../../../packages/host/src/moves/maintenance.ts#L86), [journal](../../../packages/host/src/moves/journal.ts) |
| `released` | Commit to the arbiter. Normal handoff requires the source, remembered verifier and digest. The arbiter settles on the destination at E+1 and retains an activation obligation. Persist `committed` at the source. [Arbiter transition](../../../packages/protocol/src/arbiter/index.ts#L388), [commit caller](../../../packages/host/src/moves/engine.ts) |
| `committed` | Activate the verified destination, forward late deliveries, tombstone the source and clear move spool. Mark `moved`, preserve its moved-to host and schedule retention purge. Source stays at its old epoch. [Engine](../../../packages/host/src/moves/engine.ts), [late deliveries](../../../packages/host/src/moves/late-deliveries.ts), [retention](../../../packages/host/src/moves/retention.ts) |

The destination authenticates the source, target, account, migration ID, epoch and manifest on entry and rechecks the placement fence before authority-sensitive work. `receiving` reserves the tuple and workspace target. A returning copy can replace an older `moved` row only under the conditional epoch check. Artefacts are copied into private staging with offset, per-chunk and whole-object digests. Transfer-only intake stops at staging. A sealed snapshot is opened only with the destination key. Import verification checks the runner bundle and account, materializes bindings using the signed plan, then re-captures the advertised checkpoint tree. The destination persists `verified` with a `migrating_in` thread at E+1. It constructs path aliases at the newest entry ID and per-conversation cwd mappings by most-specific source prefix, preserving the POSIX/Windows path rules and traversal restrictions. The migration notice and altered paths are data in the activation plan. [Receiver](../../../packages/host/src/moves/receiver.ts), [sealed database](../../../packages/host/src/moves/snapshot.ts), [workspace materialization](../../../packages/host/src/moves/workspace-import.ts).

`MoveEngine.activate` checks the destination journal, account and authoritative activation tuple, CASes `verified → activating`, installs the private directory with resumable verification, and uses maintenance to persist the new on-disk epoch and activation state. It transitions the catalogue to `here` under the `activating` fence, records the settled arbiter row, then records `activated` with the head and returns the activation acknowledgement. An already installed directory must prove that it belongs to this activation. `activateVerifiedMove` coalesces concurrent activations by account/thread/migration/epoch and disconnects and drains a custody reader before activating. The caller only reports success once the destination runner/head can be confirmed. Keep activation replay and acknowledgement behavior separate from source release. [Destination engine](../../../packages/host/src/move/destination.ts), [activation wrapper](../../../packages/host/src/moves/activate.ts), [pending activation query](../../../packages/host/src/moves/pending-activation.ts).

Cancel has two durable branches. A `requested` move for which begin was never sent can be discarded without raising the epoch, guarded by the original `here` placement. If begin might have reached the authority, write `cancel-requested` and retain `cancelDuringBegin`; resolve the authoritative placement before deciding whether begin/cancel is still needed. A real cancellation queues `cancelling` only with arbiter epoch E+1 and before `releasing`. Drain the exact matching writer, reconcile a mirror still at `here` E, use maintenance to install the raised epoch, promote late uploads, lift the move's suspension and requeue held deliveries. A repeated cancellation or deadline callback is bound to the migration, epoch and current phase. The arbiter's first deadline can cancel bare intent, while verification triggers source-status reconciliation with the later deadline. A released source cannot be restarted at E to roll back. [Cancellation](../../../packages/host/src/moves/cancel.ts), [source status](../../../packages/host/src/moves/source-status.ts), [arbiter](../../../packages/protocol/src/arbiter/index.ts), [overdue notices](../../../packages/host/src/moves/overdue.ts).

Replay after kill uses durable journal steps, stored request IDs and the authority's response. In-memory in-flight claims only coalesce concurrent attempts. A kill after begin but before intent must reconcile `beginSent`; after export/transfer, resume from the verified spool and digest; after verify but before source step persistence, use the same digest; after release, complete cutover without reacquiring the source as a writer. A kill during activation resumes `activating`; a kill after forwarding relies on delivery admission and request receipts; a kill after filesystem retirement must respect the recorded retention identity. Late ingress after the carry watermark uses blob staging and ordered forward/settlement. Delay deletion of the old copy for seven days, and detach the old epoch's directory separately when a thread comes back before purge. [Coordinator jobs and effect receipts](../../../packages/host/src/moves/register.ts), [late attachment staging](../../../packages/host/src/moves/late-uploads.ts), [retention](../../../packages/host/src/moves/retention.ts).

`localPlacementCutover` also has freeze/export and commit ports for custody transfer. `runMoveMaintenance` contains the dispatch for live-move export, release, tombstone, cancellation, import verification, activation, owner export/import verification, salvage, custody operations and sandbox epoch changes. Follow the operation discriminants and their source/target-specific validation before consolidating any of these. They intentionally use different acknowledgements, process registration and output schemas. [Cutover port](../../../packages/host/src/moves/cutover.ts), [maintenance dispatch](../../../packages/host/src/moves/maintenance.ts#L232).

#### Move boundary details

- `moveCoordinator` installs SSP `thread.move`, `thread.move.cancel` and `thread.move.partsReady`. `reserveMove` installs `move.drive` and `move.start-deadline`. The coordinator independently wires `move.cancel-request`, `move.cancel`, `move.deadline` and `move.source-status` and subscribes to settled-to-source updates to queue a cancel at the raised epoch. Programmatic `requestSourceMove` drives completion and rejects a cancellation result. A repeated drive of `moved` goes through `completed` for audit and sandbox settlement. Preserve same-realm vs account selection and the carrier preference of initiating thread-specific client, host client, direct peer and relay. [Coordinator](../../../packages/host/src/moves/register.ts), [carrier resolution](../../../packages/host/src/moves/carrier.ts).
- Preflight records displayed source activity, bytes, model/harness and runner capabilities, repository identity and base commit, omitted/sensitive paths, collisions and live commands. Destination planning checks releases, compatible profiles, scratch/disk and sandbox access and calculates shared mounts or import disposition. Keep the explicit permission/approval context consumed at import. The returned plan is also an owner-facing explanation of what travels and why. [Preflight](../../../packages/host/src/moves/preflight.ts), [signed peer planning](../../../packages/host/src/moves/hub-plan.ts), [shared mounts](../../../packages/host/src/moves/shared-mount.ts), [import approval](../../../packages/host/src/moves/import-admission.ts).
- `receiveMoveArtifacts` remeasures a retained file and rejects divergent retained content. It reads ranges of at most 1 MiB, checks short reads and partial write progress, fsyncs each completed temporary file, links it into place, verifies a concurrent `EEXIST` winner, and syncs directories. A restart can reuse a fully verified retained artefact. The staged database's digest and the outer signed manifest digest identify different things. Verify which hash a receipt or SQL row carries before replacing either. [Transfer](../../../packages/host/src/moves/transfer.ts), [manifest](../../../packages/host/src/moves/manifest.ts), [destination receipt](../../../packages/host/src/move/destination.ts).
- Verified first-deadline handling asks the source and schedules a second deadline. `reserveReleaseStatus` requires the authenticated host, migration, thread, epoch and digest. It reports released for `released/committed/moved`, false for an already requested or in-progress cancel, and reserves `cancel-requested` before reporting false from `transferred` or `verified`. During `releasing` it has no verdict. The second deadline can mark the verified move overdue and notify the owner. Preserve these distinct timers and the difference between an authenticated negative release report and the absence of a response. [Source decision](../../../packages/host/src/moves/source-status.ts), [arbiter deadline](../../../packages/protocol/src/arbiter/index.ts#L342), [overdue notice](../../../packages/host/src/moves/overdue.ts).
- Post-watermark forwarding pages sixteen entries by sequence, stages attachments, inserts using the original request ID and only then deletes the source row under the exact source migration fence. Destination requires an `activated` journal, `here` placement, E+1 and the authenticated source. Preserve sender/tier/interactivity, delivery time and settlement receipt; Unix local-owner sender normalization happens at this boundary. Cleanup of staged uploads follows successful forwarding. [Late deliveries](../../../packages/host/src/moves/late-deliveries.ts), [late transport](../../../packages/host/src/moves/late-transfer.ts).

### Recovery — catalogue, process and thread data

- **Host catalogue.** `openHostCatalogue` checks file type/ownership and opens under a service database maintenance lease. A new home can start empty; an established home with missing/empty/corrupt state starts the journal. The health check copies the original database and applicable sidecars before SQLite `quick_check`; recognized SQLite corruption is recoverable, while unrelated I/O or security failures propagate. The `preserve → build → install` journal permits interrupted renames, rejects ambiguous original or replacement files, archives original sidecars, rebuilds under a transaction with a recovery notice marker, checks and truncates WAL, fsyncs the replacement, and reserves its closed digest before installation. The installed-file digest handles a kill after rename. Archive the recovery record and sync the home before completing. This reconstructs mirrored catalogue state, and the notice makes the incident visible. It cannot infer every missing unmirrored row. [Database recovery](../../../packages/host/src/recovery/database.ts), [mirror rebuild](../../../packages/host/src/recovery/mirrors.ts), [notice](../../../packages/host/src/recovery/notice.ts).
- **Host daemon restart.** `daemon/reconciliation.ts` owns process reaping. It scans the runner table in instance order, matches PID, boot ID and process start, and returns handed work from detached registrations under a matching row condition. A genuine live process gets a reconnect interval based on the monotonic clock. Expiry rechecks the registration and process identity before SIGTERM and escalates after ten seconds. Contention also requires the current placement, no different registered writer and the actual held lock. A new daemon or reused PID must never gain authority from a stale lock stamp alone. Distinguish machine restart, unload, verified exit and reconnect timeout for crash accounting. `recovery/locked-runner.ts` and `registration.ts` support mirror reconstruction and release pinning; `runners/restart.ts` owns restart and damage/quarantine scheduling. [Reconciler](../../../packages/host/src/daemon/reconciliation.ts), [registration](../../../packages/host/src/recovery/registration.ts), [restart consumer](../../../packages/host/src/runners/restart.ts).
- **Mirrors.** The catalogue rebuild verifies private directories and thread-id agreement, handles closed-summary fallback, preserves identity/binding information and reports incomplete legacy data rather than fabricating a verified fork origin. It keeps publication revisions monotonic against mirrored revisions, records duplicate or invalid suspensions and workspace bindings as issues, and only restores a runner row from a live lock plus qualifying spawn registration. Worktree ownership is verified through Git's actual metadata path. `Suspensions` maintains thread/host/profile scopes in catalogue state and mirrors relevant changes to loaded runners or closed storage. Discovery and publication paths consume the same suspension precedence and stored revision. [Mirror rebuild](../../../packages/host/src/recovery/mirrors.ts), [suspension write](../../../packages/host/src/recovery/suspensions.ts), [closed mirror write](../../../packages/host/src/store/suspension-mirror.ts), [published revision](../../../packages/host/src/recovery/published-revision.ts).
- **Damage and restore.** A pre-ready exit with code 70 and the matching structured damage marker can reserve `quarantine:<thread>`. `pending → held` uses the exact placement epoch, a private path, actual writer-lock acquisition, same dev/ino and durable rename. A kill after rename is handled by observing the quarantine directory; both copies present is a conflict. Owner recovery uses a request receipt bound to thread and peer, runs with the thread unloaded and tries verified local snapshots in candidate order. It can return a read-only salvage inspection or a peer-required result. An explicit peer path requires an enrolled same-account peer, routes bounded verified snapshot parts, and verifies archive identity/source/destination/epoch and digest. A staged restore writes and fsyncs its publication marker and records `restoring` before publication. Resume checks that exact marker around rename, lifts the damaged suspension, atomically fences the quarantine deletion and stores the final receipt. Salvage output is never activated as a writable thread. [Quarantine](../../../packages/host/src/recovery/quarantine.ts), [owner restore and startup replay](../../../packages/host/src/recovery/restore-thread.ts), [snapshot retention](../../../packages/host/src/recovery/thread-snapshots.ts), [peer snapshot transport](../../../packages/host/src/recovery/peer-snapshot.ts).

### Project, organisation and harness bridge

- **Seats and authority.** `localProjectCall` and `projectChannels` expose the device-facing read, command and change-feed paths. `runnerProjectHome` and `projectRunnerRequest` resolve a runner's bound seat, local or remote home and placement epoch. `stockProjectService` gives the project package a pooled service with fenced submit/snapshot/page ports and commit listeners backed by `HostStoreWorker`. `runner-seat.ts`, `chief-home.ts`, `chief-provision.ts`, `account.ts` and `account-writer.ts` route account and Chief ownership. Keep project home epoch, staff placement, runner instance/epoch and evidence of an owner-triggered run distinct. [Project call](../../../packages/host/src/project/local.ts), [runner request](../../../packages/host/src/project/runner-home.ts), [stock ports](../../../packages/host/src/project/stock-service.ts), [remote grant](../../../packages/host/src/project/run-grant.ts).
- **Birth and lifecycle.** `localManagerHost`, `localStaffHost`, `provisionLocalChief` and `recordThreadScopes` resolve actual host/profile/harness placement and create, observe or recover a reserved thread through Host creation. Follow the persisted identity/binding, purpose and repository/workspace defaults, inherited access and model selection, request-derived birth keys, lifecycle targets and callback evidence. `recordThreadScopes` owns the record-originated role-template lookup and creation seam into `daemon/thread-create.ts`. The live working tree includes changes at that seam. For manager replacement, follow `previousManagerNotes`; for moving home, follow the project manifest/part staging and install receipt in `move-home.ts`, `move-copy.ts` and `store/project-move-install.ts`. This project-home handoff and runner Teleport have different resources and receipts. [Staff creation](../../../packages/host/src/project/staff-create.ts), [record creation](../../../packages/host/src/project/record-thread-create.ts), [project move](../../../packages/host/src/project/move-home.ts).
- **Events and effects.** `HostRecordWakes` loads/evicts account and project record homes, uses home fences, recovers registrations and re-drives on sleep/wake. Record hook controls, route snapshots, hook health, event offers, source seats and local channel events join the record package. Outboxes dispatch local or remote effects, report through manager/Chief/channel gateways and preserve stable effect and receipt identity. `ProjectRunJournal` opens and recovers unsettled runs, stages observations and sends payments, suspension and renewal results. `staff-grant-renewal.ts` and `run-observation.ts` bind grant currency to the remote home; `message-evidence.ts` and `message-settlements.ts` preserve evidence and settlement keys. Keep report suppression, usage-window and budget hold/lift conditions intact. [Record homes](../../../packages/host/src/project/record-home.ts), [outbox targets](../../../packages/host/src/project/outbox.ts), [outbox scheduling](../../../packages/host/src/project/outbox-scheduler.ts), [run journal](../../../packages/host/src/project/run-journal.ts).
- **Memory and standing.** Follow `memory-rpc.ts → memory-rpc-rw.ts / memory-rpc-salience.ts` for RP calls, then `memory-scope.ts`, `memory-remote.ts`, `memory-sync.ts` and `account-memory-read.ts` for seat checks, scoped routing, mirrors, salience, standing, and forget. Preserve scope identity, authorization and grant/freshness checks, local/remote differences and the notice path when memory work fails. Prompt parity includes the ordered memory content that is actually delivered, and the condition under which no memory content is delivered. [Memory scope](../../../packages/host/src/project/memory-scope.ts), [remote memory](../../../packages/host/src/project/memory-remote.ts), [mirror and forget](../../../packages/host/src/project/memory-sync.ts), [salience delivery](../../../packages/host/src/project/memory-salience-delivery.ts).
- **Delegation, prompts and steers.** `orchestration/access.ts` provides active-runner, non-sealed, owner-origin and target-scope gates. `spawn.ts` is the remote/local fork in worker launch, workspace/profile/harness/model and owner provenance resolution. Preserve `spec.prompt ?? input.prompt`, the existing empty-value behavior, the `hudson/harness-orchestrate-prompt/v1` request identity and exact submission data on each route. `message.ts` checks the asymmetric local/remote relationships, distinguishes verified owner origin from service origin, uses `hudson/harness-orchestrate-message/v1`, defaults to `followUp`, and reports held/review where appropriate. `formatAgentEnvelope` owns exact `hudson_message` newlines, the peer authority attribute, attribute escaping and reserved-tag escaping in message bodies. `control.ts` owns orchestration abort/steer request and delivery behavior; `inspect.ts`, `inventory.ts`, `worker-observations.ts`, and `worker-notifications.ts` own the returned observations and agent notices. Preserve transcript formatting and truncation, team and parent scoping, active-run targeting, and model-facing output for every accepted command. [Orchestration mount](../../../packages/host/src/daemon/mounts/harness-orchestration.ts), [spawn](../../../packages/host/src/orchestration/spawn.ts), [messages](../../../packages/host/src/orchestration/message.ts), [control](../../../packages/host/src/orchestration/control.ts), [transcript](../../../packages/host/src/orchestration/transcript.ts), [stale steer](../../../packages/host/src/project/stale-steer.ts).

For event-based thread birth, `recordThreadScopes` handles `errand`, `scheduled_thread` and `event_thread` with distinct inputs. `observe` checks the thread and stored create ledger together. `create` checks target host and the live local requester, inherits access unless the brief or role overrides it, resolves the optional event/errand harness, model and effort, and threads role instructions through the scheduled and event agent selection. Explicit external harness selection resolves the binary and carries the configured Codex auth mode. It preserves the birth request identity across retries and signals residency after creation. Follow the role-library lookup under the current account epoch and each composed effect target for its reconciliation result. [Record creation](../../../packages/host/src/project/record-thread-create.ts), [Host birth reservation](../../../packages/host/src/daemon/thread-create.ts).

Worker notices are another model-facing input. `workerObservationStep` derives `completed`, `waiting_user` or `failed` from committed activity with placement and runner CAS, and derives the key from the bound run when present. `mountWorkerNotifications` checks the existing delivery or project run settlement, pins the rendered body to the outbox row, and uses `followUp` for the local service-origin submission. The render path uses the last six entries and a three-second read deadline for a completed worker with the needed conversation/entry pointers, with the assistant-preview and fallback truncations in `readRecentAssistantPreview`. For a moved parent it forwards to the moved-to host or recorded parent host. Preserve the fallback when there is no recent preview, the formatted envelope's exact text and the archived/closed/unknown result distinctions. [Observations](../../../packages/host/src/orchestration/worker-observations.ts), [notification delivery and rendering](../../../packages/host/src/orchestration/worker-notifications.ts).

Prompt templates, tools, transcript semantics and compaction for the actual agent run also cross into the runner and project packages. The Host move transfers the runner-owned state through its export/import and maintenance entry points, rather than rebuilding a transcript from catalogue summaries. For parity use the original role template, delivery bytes, runner state export contract and strict replay at their owning boundaries. The Host summary and orchestration transcript are projections with different fidelity.

### Scheduler, admission, deliveries and sessions

- **Scheduler.** `HostScheduler` is the coalescing wake loop around the injected wall and monotonic clocks. Changes invalidate the alarm. Drift or overdue detection issues the idle gap and sleep callback, and heartbeat and admission are separate deduplicated jobs. In-memory keyed deadlines can be replaced or cancelled during a callback; callback failure re-arms the same registration only while it still owns the key. Durable schedules span `host_schedules` and `host_schedule_runs`. `collectOccurrences` guards the registration by owner, date, cron, zone and jitter, atomically reserves the occurrence and advances/disables the schedule. Invalid calendar rules disable the matching registration. Job identity is schedule ID plus occurrence time, and the handler distinguishes Host job names and account/project timers. An unfinished occurrence retries the same payload and request ID with stored attempt/deadline state. Due thread wakes enter the ordinary delivery ledger in bounded batches. [Scheduler loop](../../../packages/host/src/scheduler/index.ts), [durable occurrences](../../../packages/host/src/scheduler/occurrences.ts), [calendar worker](../../../packages/host/src/scheduler/calendar-worker.ts), [registration](../../../packages/host/src/scheduler/registrations.ts).
- **Admission.** The SQL candidate set only contains eligible local placements, with lifecycle, drain, crash retry and suspension filters. It combines due inbox work, active wakes/recovery, and slot-free abort/write. `rankCandidates` uses interactive priority, ageing, project holdings, age/thread tie breaks and the within-project tier reorder. `RunAdmission` coalesces passes and has per-thread dispatch jobs plus a per-pass visited key by delivery high-water mark and mode. Preserve reserve for interactive work, critical memory behavior, per-project staff caps, existing/rejoined slots, load concurrency and `beforeWake` checks. Eligible slots are charged before load, newly charged slots are unwound on failure, and `#dispatch` rechecks the slot after load. Free work loads in prepare mode; other triggers are wake, submit and recover. Active or short-near wakes hold a slot under the existing rules. `DiskPressure` persists host suspension and hysteresis across restart. Queue positions update the catalogue revision only for changes. The power inhibitor also covers in-flight transfers and keeps its grace deadline. [Candidate/ranking SQL](../../../packages/host/src/admission/candidates.ts), [dispatcher](../../../packages/host/src/admission/index.ts), [queue](../../../packages/host/src/admission/queue.ts), [pressure](../../../packages/host/src/admission/disk.ts), [inhibitor](../../../packages/host/src/admission/inhibitor.ts).
- **Deliveries and projection.** `prepareDelivery`, `admissionStep` and `HostStoreWorker.admitDelivery` form the durable admission path. Compare the payload/sender digest for repeat requests and read the prior answer under the same identity. Distinguish received, held (including migration and usage holds), pending, handed, settlement and withdrawal. A wake delivery has its own deterministic identity. Preserve the placement guard, SQL sequence and per-thread ordered redelivery when a runner disappears. Committed delivery summaries and catalogue activity are projections. Their revision and attention changes are observable by devices. [Ingress](../../../packages/host/src/deliveries.ts), [operation](../../../packages/host/src/delivery-operation.ts), [withdrawal](../../../packages/host/src/withdrawal.ts), [delivery summary migration](../../../packages/host/src/schema/delivery-summary.ts), [catalogue activity](../../../packages/host/src/catalogue/activity.ts).
- **SSP sessions.** `ChannelPublisher` multiplexes stream lifecycles across connections. `ChannelStream` owns shared history plus encodings, with per-recipient live notice handling. `Subscriber` owns snapshot generation, generation-matched ACK state, replay iterator, ring index, and sync cancellation. A retained cursor may continue from ring; an unavailable or stale ring position falls back to the source snapshot with the appropriate last applied or last sent cursor. Only first-generation fresh starts pass `freshFromHead`. Preserve authoritative cursor and view comparison, update ACK bounds, bounded in-flight slots, invalid future-ACK errors, pause/drain, gap/reset and terminal/end behavior. Encode after picking the actual recipient/body/compression path. `ConversationChannel` loads durable conversation windows with runner ownership/writer hints. `HostChannel` batches summary and context publication and groups attention. `BlobPartSender` has its own acknowledgement path. [Publisher](../../../packages/host/src/session/publisher.ts), [subscriber](../../../packages/host/src/session/subscriber.ts), [bounded history](../../../packages/host/src/session/channel.ts), [conversation channel](../../../packages/host/src/session/conversation-channel.ts), [host channel](../../../packages/host/src/session/host-channel.ts).
- **Store and schemas.** `HostStoreWorker` bounds the producer queue, batches outbound writes, correlates replies and emits commit/trace/audit notifications. `serveHostStore` owns per-file `FileQueue` serialisation, priorities, priority promotion and database lifetime. Priority can overtake waiting ordinary work, with FIFO within priority and no preemption of active work. `messages.ts` is the worker command/reply ABI. `writerSql` carries the transaction over a disposable `MessageChannel`; `serveWriterSql` owns commit or rollback and detects record outbox insertions. Keep the current ordering of the successful worker reply, durable commit and post-commit publication. Preserve explicit migration families, existing default/nullable columns, request ledgers, meaning of a returned SQL row or change count, WAL maintenance, close/reopen behavior, and file-specific account/project fences. [Worker client](../../../packages/host/src/store/index.ts), [store server](../../../packages/host/src/store/server.ts), [writer SQL](../../../packages/host/src/store/host-sql.ts), [host schema](../../../packages/host/src/schema/migrations.ts), [release-qualified migrations](../../../packages/host/src/schema/release.ts).

### Export, deletion, uninstall and OS service

- **Archive lifecycle.** `stageOwnerExport` resolves the current local thread, enters the unloaded-thread boundary and returns the selected archive or JSONL in private staging. Archive format also retains a verified snapshot. The owner archive is read and verified through the maintenance runner and the thread-export protocol contract. Follow the caller in [thread import/export](../../../apps/cli/src/commands/thread.ts), [account export](../../../apps/cli/src/commands/export-hub.ts), [Hub account archive](../../../packages/hub/src/account-archive.ts) and the [UJ-22 driver](../../../e2e/journeys/UJ-22.drive.ts) for account/project archive aggregation and import as a fork. Verified same-identity recovery and import by a new owner/new thread ID are different operations. Preserve the exact payload, manifest, and audit receipt digest. [Thread archive mount](../../../packages/host/src/daemon/mounts/thread-archives.ts), [export audit](../../../packages/host/src/daemon/mounts/export-receipt.ts), [archive protocol](../../../packages/protocol/src/thread-export.ts), [maintenance operations](../../../packages/host/src/moves/maintenance.ts).
- **Thread and account deletion.** The thread-delete coordinator reserves against a live placement epoch and durable request, publishes the catalogue tombstone/departure, drains the writer and removes associated state under the recorded epoch. Filesystem deletion first moves an identity-checked directory into retained trash when applicable. Purge is separately recoverable, checks the expected old directory and honors the recorded seven-day trash window. Transport-specific deletion paths must converge on these same durable effects. The Hub account archive route publishes erasure intent and the daemon uplink verifies account and log head, rebinds to current enrolment, verifies the final chain and records the durable local erase observation. Keep the revocation grace, conditional Hub receipt and local completion signaling, including for an enrolled Host that reconnects to an outstanding intent. Desktop Host removal is the separate signed membership flow. Keep account deletion, tombstone propagation, retirement, Host uninstall and optional storage purge distinct. [Thread deletion](../../../packages/host/src/daemon/thread-delete.ts), [daemon removal](../../../packages/host/src/daemon/removal.ts), [account erase receive/receipt](../../../apps/cli/src/commands/daemon-uplink.ts#L517), [native erase marker](../../../apps/cli/src/commands/account-erasure.ts), [desktop removal and reconnect](../../../packages/host/src/removal/desktop.ts), [pending desktop journal](../../../packages/host/src/removal/desktop-journal.ts).
- **Local uninstall and installer ownership.** `uninstallHost` reports planned or executed steps using installer provenance, owner/force handling, unit validation and a distinct confirmation for purging live threads. It holds the uninstall lock, checkpoints and stops the service (and Linux runner slice where applicable), attempts session revocation and Hub departure, finishes manager stop, verifies remaining owned locks/paths/sockets and removes only the selected artefacts. Unconfirmed steps flow into the existing report and pending-cleanup paths. A dry run is observational. `signInstallerReceipt`, `verifyInstallerReceipt`, `signInstallerRemoval` and `verifyInstallerRemoval` preserve installer principal/source/key binding. Keep proof of file identity across inspection and deletion. [Uninstall](../../../packages/host/src/removal/uninstall.ts), [path ownership](../../../packages/host/src/removal/paths.ts), [SSH receipt](../../../packages/host/src/removal/installer-receipt.ts).
- **OS installation.** `serviceCommand` routes run and managed-service operations. `manageService` owns install/reconfigure/stop dispatch and ownership checks. `createServicePlatform` selects launchd mode/domain, systemd user service/slice or detached behavior according to the installed state and host capability. `render.ts` owns exact argument/environment/unit serialization and resource settings. Unit replacement is staged and synced. `serviceRun` and `runServiceProcess` pick and execute the installed launcher/daemon. Service environment capture and executable identity are inputs to runner launch, with managed tool exclusions and fallback rules. [Service CLI](../../../packages/host/src/service/command.ts), [management](../../../packages/host/src/service/management.ts), [platform](../../../packages/host/src/service/platform/index.ts), [renderers](../../../packages/host/src/service/platform/render.ts), [static installer](../../../packages/host/src/service/install.sh), [tool environment](../../../packages/host/src/service-environment.ts).
- **Release/update state.** `runLauncher` owns the process lease and handshakes, safe restart and crash accounting. `service.json` update phases are `staged → stopping → trial → committed`, with `rolled_back` and recovery paths. Stage and preflight validate signed provenance/digest, supported targets, schema compatibility and space. Version leases fence against release pruning. `prepareSwap` takes the old catalogue snapshot before trials. A trial starts with the matching request ID, commits through the launcher handshake, and may report ready only after commit. Timeout, crash or interrupted manager start follows rollback evidence and restores the matching pretrial copy. Separate online staging, offline application and release turnover entry points preserve refusal notices, crash diagnostics and owner-visible partial outcomes. [Launcher](../../../packages/host/src/service/launcher.ts), [state and rollback](../../../packages/host/src/service/state.ts), [swap](../../../packages/host/src/service/releases.ts), [offline update](../../../packages/host/src/service/offline-update.ts), [signed staging](../../../packages/host/src/service/signed-release.ts), [pins](../../../packages/host/src/service/release-pins.ts).

## 4. Parity-critical inventory

| Contract | Observable or persisted evidence to preserve |
| --- | --- |
| One writable owner | Placement tuple, writer lock, registration's PID/boot/process birth, exact host instance, epoch, maintenance reservation and authenticated peer checks. Source release precedes commit/activation. The new epoch is exactly E+1 for normal handoff or authoritative cancel. Preserve custody/stored and enrolled/local authority distinctions. |
| Move/cancel races | The begin-sent boundary, no-epoch-change never-begun expiry, authoritative cancel E+1, release cutoff, cancellation receipt and pending schedules, journal CAS and all stale-owner/conflict branches. Preserve deadline policy and outcome distinctions. |
| Transfer and activation | Signed canonical manifest authenticity, artefact names/sizes/digests, opaque encrypted parts where requested, verified database and state, workspace integrity and path/intent rules, complete activation metadata and authoritative head acknowledgement. Preserve device-bridge disposal, transfer progress/ack and corruption/refusal behavior. |
| Agent state and context | Runner-owned history and current conversations, inputs and unanswered questions, tasks, tools, compaction context, agent/harness state, durable pending/held work, queued commands, bindings and their cwd, migration notices, and exact preservation of source ordering through the carry watermark. Keep the original runner bundle checks as evidence of parity. |
| Delivery and peer behavior | Request-derived keys, sender trust and tier fields, local vs remote gates, attached bytes and transcribed metadata, message formatting, busy handling, resume semantics, review/hold state, cancellation and staged upload promotion/cleanup. Late work preserves original order and idempotency. |
| Recovery and restart | Logical identity, recognizable corruption vs unsafe files, exactly-once rebuild marker and digest, original archive, quarantine and restore states, delivery replay after loss, live process reacquisition, PID-reuse protection, crash-loop timing and no writable salvage. |
| Project/Chief/staff | Home fences, owner and agent grants, creation observation and identity backfill, routing of duties and recurring work, scope and ordering of memory/steers/briefings, outbox leases and settlement IDs, plan/budget/report conditions, signed project-home move and event-home recovery. |
| Scheduler and admission | Persisted occurrence IDs/retry state and wall/monotonic semantics, deterministic dispatch ranking and wake timing, slot-free abort/write, caps/reserve/rejoin/hold/power behavior, state hooks for shutdown and queue changes. |
| Read-side stream | Revision ordering, snapshot vs replay reasons, rotation and eviction, grace, distinct sent/applied cursors, flow control, ACK handling, confidentiality of live-recipient notices and byte-equivalent encoding. |
| Preservation and erasure | Export schema, exact scope and digest audit, same-owner verification and separate fork import, request-scoped tombstones and delayed erase, path/lock ownership, run-on-reconnect account revocation, selected purge semantics, honest dry-run/partial/cleanup-pending states. |
| Installation and update | Platform domain/ownership, service file bytes, transactional replacement, exact release metadata/signature and pin policy, snapshot/restore order, trial readiness and refusal/crash notice behavior. |

Include these kill/retry assertions in parity runs at the actual I/O boundaries: before and after move reservation/begin, queue freeze, quiesce/carry, each export/publish/verify checkpoint, source release/commit, destination rename and activation, late delivery acknowledgement and source retirement; before and after catalogue file moves, rebuild commit, snapshot restore fsync/journal/rename/receipt; after durable timer claim and before its completion; and across service snapshot, manager stop, trial start and readiness acknowledgement. Assert the user observable, current owner, monotonic epoch/sequence, and all outstanding request receipts. Keep original oracle journeys and fault injectors as the baseline while adding traces to identify a mismatch. This is a test plan for the redesign. No runtime results are claimed here.

## 5. Architectural smells, duplication, god files and hot-path allocations

These are static candidates. Measurements have to establish any memory or throughput gain. Preserve the transition and byte-level comparisons above as acceptance gates for each change.

| Observation and source | Bounded opportunity and parity trap |
| --- | --- |
| `SourceMoveEngine`, `moveCoordinator`, `MoveEngine`, `runMoveMaintenance` and daemon mounts share a substantial implicit contract through `DaemonContext`, `DaemonMountServices`, SQL predicates and callbacks. [Source](../../../packages/host/src/moves/engine.ts), [coordinator](../../../packages/host/src/moves/register.ts), [destination](../../../packages/host/src/move/destination.ts), [maintenance](../../../packages/host/src/moves/maintenance.ts) | Specify explicit typed ports for authority, journal, transport, runner I/O and filesystem publication. Narrow requirements at the service boundary. Maintain distinct authority records and close/abort ownership. Compare every kill point before removing a predicate. |
| `store/index.ts` and `store/server.ts` are broad service/writer facades. Host, policy, project/record, traces, audit, binary delivery, and event notifications cross one large worker command union. Host SQL and record SQL use the same port mechanics with distinct post-commit semantics. [Client](../../../packages/host/src/store/index.ts), [server](../../../packages/host/src/store/server.ts), [worker ABI](../../../packages/host/src/store/messages.ts), [SQL port](../../../packages/host/src/store/host-sql.ts) | Decompose by transaction/authority domains, centralizing mechanical transaction transport and cleanup. Sample structured-clone cost, RPC/event count and transient memory. A faster read pool must preserve writer fences, commit order, priority promotion, closure and notifications. |
| `orchestration/spawn.ts` has several remote/local creation envelopes and prompt construction branches. `project/local.ts`, `runner-home.ts` and `memory-remote.ts` also parse and route different principals across the same project/home seams. [Spawn](../../../packages/host/src/orchestration/spawn.ts), [local dispatch](../../../packages/host/src/project/local.ts), [memory](../../../packages/host/src/project/memory-remote.ts) | Instrument per-turn path and allocation before extracting decision logic. Capture differential output for each branch. Sharing launch resolution must retain local/remote provenance, structured metadata, empty/undefined inputs, and separately classified failure and held responses. |
| `rankCandidates` allocates class/project buckets, sortable wrapper arrays, a second output array and per-project reorder arrays on each pass. The admission loop also creates per-pass sets/maps, concatenated keys and a fresh spread for a promise race. `AdmissionQueue.update` creates new positions and JSON change data, which SQL scans more than once. [Ranker](../../../packages/host/src/admission/candidates.ts), [loop](../../../packages/host/src/admission/index.ts), [queue](../../../packages/host/src/admission/queue.ts) | Measure large idle and active queues with mixed priorities/staff and project distribution. Replace only allocation with equivalent ordering and request/revision behavior. Compare exact dequeue histories and queue snapshots. |
| `Subscriber`, `ChannelStream` and the channel history can retain hydrated operations, cached encodings and snapshot/replay state concurrently. Notices create recipient-specific views, and compression is sync or async depending on policy. [Ring](../../../packages/host/src/session/channel.ts), [encoding](../../../packages/host/src/session/publisher.ts), [subscriber](../../../packages/host/src/session/subscriber.ts) | Profile bytes retained per view, update, subscriber and codec; use actual fan-out and slow/resume workloads. Shared immutable encoded bytes are possible only for equivalent recipient/view/codec cases. Preserve byte-based eviction, generation/ACK and sensitive recipient isolation. |
| Move and recovery stream chunks, but sign/verify, manifest detail, JSON parse/encode at carrier boundaries, per-conversation cwd work, workspace re-checkpointing and SQL publication can amplify allocation or I/O. Catalogue recovery can walk the entire thread tree and execute synchronous Git checks. [Transfer](../../../packages/host/src/moves/transfer.ts), [receiver](../../../packages/host/src/moves/receiver.ts), [mirror rebuild](../../../packages/host/src/recovery/mirrors.ts) | Measure peak RSS and wall time under a big bundle, partial transfer, duplicate verification and many retained copies. Preserve digest and fsync/checkpoint ordering. Keep cold recovery profiles separate from the steady-state run loop. |
| `service/platform/index.ts`, `service/doctor.ts`, `service/launcher.ts` and `service/management.ts` mix platform evidence, state reads, mutation, status interpretation and output. Service and uninstall both validate installation and unit identity. [Platform](../../../packages/host/src/service/platform/index.ts), [Doctor](../../../packages/host/src/service/doctor.ts), [launcher](../../../packages/host/src/service/launcher.ts), [uninstall evidence](../../../packages/host/src/removal/paths.ts) | Separate platform query from service policy where contracts allow, sharing evidence decoding only when the trust assumptions match. Service startup and Doctor need their own measurements. Preserve platform-specific domains, status strings, lease lifetimes and exact observed fallbacks. |
| `SpaceDatabaseManager` does path resolution, schema inspection, per-slug lock/receipts, query isolation and mutations. `ChildSupervisor` folds readiness, lifecycle, stdio and process ownership into one object. [Spaces](../../../packages/host/src/spaces/store.ts), [supervision](../../../packages/host/src/supervise.ts) | Profile startup, worker creation and child fallback before changing them. Match SQL isolation, user-visible errors, termination, registrations and PID evidence. |

## File index for section 2

Names are given as `symbol@line` in the linked working-tree revision. **Public** includes exports and re-exports. **Internal** includes module-scope definitions, class methods and named nested functions and object-literal methods. **Contracts** gives line anchors for selected literal protocol/schedule names, durable state identifiers and model-facing source seams. The underlying implementation owns the complete text, schema, execution order and behavior. Re-export entries point at the local re-export and include its originating module when present.

### Top-level files

Host entry point, deliveries, filesystem and host identity, settings, supervision, environment/wake hooks, release locator and removal exports.

- [channel-file-stage.ts](../../../packages/host/src/channel-file-stage.ts) · 36 lines
  - **Public** `OutboundChannelUpload@6`, `channelFileStaging@16`.
- [commerce-identity.ts](../../../packages/host/src/commerce-identity.ts) · 83 lines
  - **Public** `commerceIdentity@27`.
  - **Internal** `parameters@9`, `signing@10`, `privateProfile@11`, `readIdentity@17`, `loadOrCreate@34`, `sign@66`.
- [deliveries.ts](../../../packages/host/src/deliveries.ts) · 229 lines
  - **Public** `admissionStep from ./delivery-operation.ts@11`, `DeliveryKind from ./delivery-operation.ts@12`, `DeliveryOptions from ./delivery-operation.ts@13`, `DeliverySender from ./delivery-operation.ts@14`, `DeliveryAck@22`, `DeliveryCodec@31`, `committedDeliverySummaries@43`, `Deliveries@68`, `Deliveries.onUsageLimitHold@74`, `Deliveries.constructor@82`, `Deliveries.priorAnswer@93`, `Deliveries.insert@116`, `Deliveries.insertWake@172`, `Deliveries.withdraw@217`, `Deliveries.recordWithdrawal@220`.
  - **Internal** `first@35`, `DeliveryPublisher@39`, `PublishRows@42`, `enqueue@50`, `[Symbol.dispose]@77`.
  - **Contracts** `delivery:…@104`, `wake:…@177`.
- [delivery-operation.ts](../../../packages/host/src/delivery-operation.ts) · 130 lines
  - **Public** `DeliveryKind@9`, `DeliverySender@10`, `DeliveryOptions@22`, `admission@31`, `deliveryInsert@33`, `ignoreDuplicate@41`, `admissionStep@43`, `deliveryDigest@72`, `DeliveryWrite@83`, `prepareDelivery@93`.
  - **Internal** `seatClosed@29`.
  - **Contracts** `delivery:…@127`.
- [executable.ts](../../../packages/host/src/executable.ts) · 24 lines
  - **Public** `findExecutable@5`.
- [hub-release.ts](../../../packages/host/src/hub-release.ts) · 151 lines
  - **Public** `pinnedUpdateKeys from ./service/release-source.ts@6`, `HubRelease@8`, `object@30`, `readHubRelease@58`.
  - **Internal** `tag@34`, `semver@35`, `member@37`, `hex@54`.
  - **Contracts** `release.json@60`.
- [identity.ts](../../../packages/host/src/identity.ts) · 53 lines
  - **Public** `HostIdentity@10`, `loadHostIdentity@29`.
  - **Internal** `NewHost@12`, `existingIdentity@20`.
- [layout.ts](../../../packages/host/src/layout.ts) · 41 lines
  - **Public** `HostLayout from ./paths.ts@8`, `resolveHostLayout from ./paths.ts@8`, `ensureHostLayout@10`, `ensureHostLayoutAsync@15`, `inspectHostSocketDirectory@22`.
  - **Internal** `result@25`.
  - **Contracts** `host.socket_directory@24`.
- [main.ts](../../../packages/host/src/main.ts) · 67 lines
  - **Public** `runDaemonCommand@8`, `runDaemonWithClock@16`, `runDaemonWithAdapters@25`.
  - **Internal** `output@47`, `report@48`.
- [paths.ts](../../../packages/host/src/paths.ts) · 107 lines
  - **Public** `LayoutOptions@5`, `inspectHostPaths@31`, `resolveHostLayout@101`, `HostLayout@107`.
  - **Internal** `runtimeDirectory@14`.
  - **Contracts** `runner.sock@49`, `host.json@65`, `service.env@71`, `host.sqlite@73`, `audit.sqlite@74`, `policy.sqlite@75`.
- [removal-lifecycle.ts](../../../packages/host/src/removal-lifecycle.ts) · 19 lines
  - **Public** `removalTarget from @hudson/protocol/ssp@2`, `removalInspection from @hudson/protocol/ssp@2`, `removalPreparation@4`, `uninstallHost from ./removal/uninstall.ts@12`, `UninstallPorts from ./removal/uninstall.ts@12`, `finishPendingRemoval from ./removal/desktop.ts@13`, `approveSshRemoval from ./removal/installer-state.ts@14`, `readSshInstallation from ./removal/installer-state.ts@14`, `signedInstallerReceipt from ./removal/installer-receipt.ts@16`, `verifyInstallerReceipt from ./removal/installer-receipt.ts@17`, `verifyInstallerRemoval from ./removal/installer-receipt.ts@18`.
- [service-environment.ts](../../../packages/host/src/service-environment.ts) · 261 lines
  - **Public** `readServiceEnvironment@10`, `readManagedToolPaths@79`, `captureToolEnvironment@233`, `toolEnvironmentSource@251`, `toolExclusions@256`.
  - **Internal** `execute@43`, `ephemeral@44`, `capturePaths@60`, `previousToolEnvironment@64`, `cacheDirectories@99`, `add@102`, `capture@135`, `canonicalExcludes@229`, `captures@232`, `clear@244`.
- [service-wakes.ts](../../../packages/host/src/service-wakes.ts) · 41 lines
  - **Public** `ServiceWakes@5`, `ServiceWakes.constructor@8`, `ServiceWakes.set@12`.
  - **Contracts** `service:…@15`, `wake:…@32`.
- [settings.ts](../../../packages/host/src/settings.ts) · 269 lines
  - **Public** `HostSettings@89`, `HostSettings.timing@97`, `HostSettings.constructor@101`, `HostSettings.register@107`, `HostSettings.whenSet@118`, `HostSettings.inferenceProxy@127`, `HostSettings.sandboxRequired@130`, `HostSettings.admission@133`, `HostSettings.revision@139`, `HostSettings.commandServerPatterns@142`, `HostSettings.commandMaxTtlMs@145`, `HostSettings.checkpointFileLimit@148`, `HostSettings.checkpointRetention@154`, `HostSettings.runnerLimits@170`, `HostSettings.snapshot@180`, `HostSettings.load@183`, `HostSettings.#observe@188`, `HostSettings.set@222`.
  - **Internal** `Value@20`, `harnessProfileList@29`, `value@30`, `fields@40`, `defaults@41`, `setter@81`, `parameters@83`, `prefix@84`, `generation@85`, `settingsSql@86`, `baseKey@87`, `[Symbol.dispose]@112`, `[Symbol.dispose]@122`.
  - **Contracts** `inference.proxy@47`, `runner.memoryHigh@58`, `runner.memoryMax@59`, `runner.tasksMax@60`, `host.settings.set@81`, `host.settings.generation@85`, `host.settings.defaults@87`, `inference.proxy@128`, `runner.memoryHigh@171`, `runner.memoryMax@172`, `runner.tasksMax@173`, `host.settings.get@204`, `settings:…@249`, `host.settings@250`.
- [supervise.ts](../../../packages/host/src/supervise.ts) · 544 lines
  - **Public** `ProcessIdentityReader from ./supervise/identities.ts@15`, `supervisorLogMessages@17`, `ChildLaunch@25`, `SupervisedChild@35`, `ChildExit@42`, `ChildStartupError@53`, `ChildStartupError.constructor@55`, `SupervisorOptions@65`, `ChildSupervisor@157`, `ChildSupervisor.constructor@174`, `ChildSupervisor.phase@183`, `ChildSupervisor.lastExit@186`, `ChildSupervisor.start@190`, `ChildSupervisor.resume@209`, `ChildSupervisor.setIdle@219`, `ChildSupervisor.touch@224`, `ChildSupervisor.release@232`, `ChildSupervisor.#transfer@242`, `ChildSupervisor.stop@291`, `ChildSupervisor.[Symbol.asyncDispose]@306`, `ChildSupervisor.#requestStop@312`, `ChildSupervisor.#clearTimer@322`, `ChildSupervisor.#launch@327`, `ChildSupervisor.#cycleOnce@349`, `ChildSupervisor.#runChild@386`.
  - **Internal** `SupervisorLogMessage@23`, `Phase@82`, `readiness@84`, `untilAbort@90`, `appendRunnerLog@97`, `appendTail@109`, `[Symbol.asyncDispose]@121`, `releaseOwnership@129`, `alive@131`, `sendSignal@135`, `settled@250`, `drainPipes@423`, `onClose@430`, `active@469`, `stop@499`.
  - **Contracts** `child.exit@355`, `child.crash_loop@370`, `child.stderr@443`, `child.stdout@447`.
- [withdrawal.ts](../../../packages/host/src/withdrawal.ts) · 73 lines
  - **Public** `WithdrawalResult@7`, `withdrawDelivery@20`.
  - **Internal** `result@6`, `recorded@8`, `Recorded@13`, `WithdrawalStep@14`, `transaction@32`, `save@41`.
  - **Contracts** `withdraw:…@29`, `delivery:…@68`.

### admission/

Slot ranking and caps, host pressure, durable queue position and sleep inhibition.

- [admission/candidates.ts](../../../packages/host/src/admission/candidates.ts) · 103 lines
  - **Public** `Candidate@22`, `Holding@23`, `candidates@25`, `rankCandidates@47`.
  - **Internal** `candidate@7`, `compareAge@67`, `orderProjectsByTier@87`.
- [admission/disk.ts](../../../packages/host/src/admission/disk.ts) · 48 lines
  - **Public** `DiskPressure@6`, `DiskPressure.constructor@11`, `DiskPressure.sample@20`.
- [admission/index.ts](../../../packages/host/src/admission/index.ts) · 352 lines
  - **Public** `SleepInhibitor from ./inhibitor.ts@14`, `hostSleeps from ./pressure.ts@16`, `MemoryPressure from ./pressure.ts@17`, `PressureBoundary from ./pressure.ts@18`, `systemPressure from ./pressure.ts@19`, `AdmissionRuntime@22`, `AdmissionOptions@35`, `RunAdmission@53`, `RunAdmission.constructor@68`, `RunAdmission.holds@73`, `RunAdmission.position@76`, `RunAdmission.queuedThreads@79`, `RunAdmission.facts@82`, `RunAdmission.release@91`, `RunAdmission.wake@103`, `RunAdmission.grant@124`, `RunAdmission.#drive@137`, `RunAdmission.holdForTransfer@260`, `RunAdmission.#power@288`, `RunAdmission.#releaseSuspended@301`, `RunAdmission.#dispatch@318`, `RunAdmission.[Symbol.asyncDispose]@346`.
  - **Internal** `release@265`.
  - **Contracts** `runner.concurrentLoads@165`.
- [admission/inhibitor.ts](../../../packages/host/src/admission/inhibitor.ts) · 131 lines
  - **Public** `SleepInhibitor@13`, `SleepInhibitor.constructor@24`, `SleepInhibitor.deadline@27`, `SleepInhibitor.setHeld@34`, `SleepInhibitor.#update@46`, `SleepInhibitor.#stop@116`, `SleepInhibitor.[Symbol.asyncDispose]@126`.
  - **Internal** `InhibitorOptions@6`, `launch@64`, `ready@82`, `onExit@89`, `onCrashLoop@90`.
- [admission/pressure.ts](../../../packages/host/src/admission/pressure.ts) · 104 lines
  - **Public** `MemoryPressure@6`, `PressureBoundary@7`, `systemPressure@36`, `hostSleeps@88`.
  - **Internal** `run@12`, `linuxReading@14`, `macosLevel@28`, `memory@51`, `availableBytes@80`.
  - **Contracts** `memory.max@66`, `memory.pressure@69`.
- [admission/queue.ts](../../../packages/host/src/admission/queue.ts) · 89 lines
  - **Public** `AdmissionQueue@9`, `AdmissionQueue.constructor@13`, `AdmissionQueue.size@17`, `AdmissionQueue.position@20`, `AdmissionQueue.update@23`.
  - **Internal** `prefix@7`.
- [admission/settings.ts](../../../packages/host/src/admission/settings.ts) · 21 lines
  - **Public** `admissionDefaults@6`, `AdmissionTiming@21`.
  - **Contracts** `inference.projectReportIntervalMs@8`, `runner.maintenanceDeadlineMs@12`, `runner.heartbeatTimeoutMs@13`, `runner.concurrentLoads@14`, `runner.viewCapacity@15`, `runner.idleWithoutSubscribersMs@16`, `runner.idleWithSubscribersMs@17`.
- [admission/staff-limits.ts](../../../packages/host/src/admission/staff-limits.ts) · 66 lines
  - **Public** `StaffRunLimits@9`, `StaffRunLimits.constructor@14`, `StaffRunLimits.limit@36`, `StaffRunLimits.#read@47`, `StaffRunLimits.[Symbol.dispose]@62`.
  - **Internal** `cap@7`.
  - **Contracts** `project.sqlite@50`.

### catalogue/

Runner activity, derived state, publication and summary query.

- [catalogue/activity.ts](../../../packages/host/src/catalogue/activity.ts) · 375 lines
  - **Public** `CatalogueActivityValue@15`, `CommittedActivity@23`, `QueuedRunnerSummary@30`, `observeQueuedRunnerSummaries@48`, `CatalogueActivity@96`, `CatalogueActivity.constructor@117`, `CatalogueActivity.record@142`, `CatalogueActivity.#trace@204`, `CatalogueActivity.#submit@208`, `CatalogueActivity.#persist@267`, `CatalogueActivity.[Symbol.asyncDispose]@362`, `CatalogueActivity.#finish@366`.
  - **Internal** `PublicationStage@42`, `PublicationTrace@43`, `observations@44`, `Options@55`, `limit@62`, `owns@63`, `writable@68`, `bindingsSql@69`, `sql@75`, `schedule@123`, `arm@126`, `[Symbol.dispose]@132`, `write@139`, `seen@176`.
- [catalogue/derive-activity.ts](../../../packages/host/src/catalogue/derive-activity.ts) · 107 lines
  - **Public** `projectRunnerActivity@4`, `restoredActivity@97`.
  - **Internal** `since@19`.
- [catalogue/runner-summary.ts](../../../packages/host/src/catalogue/runner-summary.ts) · 270 lines
  - **Public** `RunnerSummaryProjection@57`, `RunnerSummaryProjection.#drain@65`, `RunnerSummaryProjection.#facts@98`, `RunnerSummaryProjection.constructor@106`, `RunnerSummaryProjection.hello@109`, `RunnerSummaryProjection.report@125`, `RunnerSummaryProjection.patched@133`, `RunnerSummaryProjection.#report@136`, `RunnerSummaryProjection.#unloaded@178`, `RunnerSummaryProjection.refresh@192`, `RunnerSummaryProjection.disconnected@198`, `RunnerSummaryProjection.#project@202`.
  - **Internal** `State@19`, `Options@27`, `ProjectionRead@34`, `WaitingRead@42`, `facts@47`.
  - **Contracts** `runner.summary@127`, `runner.wake@127`, `runner.unloading@127`, `runner.unloading@131`, `runner.summary@134`, `runner.summary@138`, `runner.wake@138`, `runner.unloading@138`, `runner.summary@149`, `runner.wake@151`, `runner.summary@159`.
- [catalogue/summary-query.ts](../../../packages/host/src/catalogue/summary-query.ts) · 36 lines
  - **Public** `summaryRowsQuery@29`.
  - **Internal** `columns@4`.

### commands/

Persisted command registration, exit detection and inspection.

- [commands/exit-watcher.ts](../../../packages/host/src/commands/exit-watcher.ts) · 266 lines
  - **Public** `commandRegistration@14`, `CommandRegistration@24`, `CommandExitWatcher@25`, `CommandExitWatcher.constructor@39`, `CommandExitWatcher.#directory@58`, `CommandExitWatcher.started@61`, `CommandExitWatcher.reconcile@102`, `CommandExitWatcher.#clearDeadline@111`, `CommandExitWatcher.#removeWatch@114`, `CommandExitWatcher.#refresh@118`, `CommandExitWatcher.#check@138`, `CommandExitWatcher.#deliver@221`, `CommandExitWatcher.[Symbol.asyncDispose]@259`.
  - **Internal** `inspect@125`.
  - **Contracts** `command.started@69`.
- [commands/inspect.ts](../../../packages/host/src/commands/inspect.ts) · 56 lines
  - **Public** `inspectCommand@16`.
  - **Internal** `journalIdentity@8`.

### move/

Destination install and activation engine and maintenance runner plan.

- [move/destination.ts](../../../packages/host/src/move/destination.ts) · 282 lines
  - **Public** `ActivateThread@20`, `ActivatedThread@21`, `MoveEngine@116`, `MoveEngine.constructor@127`, `MoveEngine.activate@142`.
  - **Internal** `head@22`, `activationIdentity@23`, `receipt@33`, `manifest@48`, `installDirectory@59`, `finish@212`.
  - **Contracts** `migration.activate@20`, `migration.activated@21`, `migration.activated@275`.
- [move/runner-plan.ts](../../../packages/host/src/move/runner-plan.ts) · 30 lines
  - **Public** `plannedMoveActivation@7`.

### moves/

Source coordinator, journal, transfer, authority, workspaces, late deliveries and retention.

- [moves/activate.ts](../../../packages/host/src/moves/activate.ts) · 170 lines
  - **Public** `maintainMoveActivation@16`, `loadActivationHead@70`, `activateLocalMove@91`, `activateVerifiedMove@125`.
  - **Internal** `activating@123`, `activate@146`.
  - **Contracts** `thread.activationHead@40`, `thread.activationHead@80`, `migration.activate@162`.
- [moves/artifact.ts](../../../packages/host/src/moves/artifact.ts) · 43 lines
  - **Public** `measureArtifact@9`.
  - **Internal** `artifact@8`, `finish@18`.
  - **Contracts** `project.sqlite@10`.
- [moves/audit.ts](../../../packages/host/src/moves/audit.ts) · 34 lines
  - **Public** `auditCompletedMove@8`.
  - **Internal** `history@6`.
- [moves/bridge-destination.ts](../../../packages/host/src/moves/bridge-destination.ts) · 161 lines
  - **Public** `bridgeRequest@21`, `OwnerBridgePeer@39`, `applyOwnerMoveControl@48`, `bridgeWireJson@161`.
  - **Internal** `incoming@34`, `Request@38`, `placement@105`.
- [moves/cancel.ts](../../../packages/host/src/moves/cancel.ts) · 201 lines
  - **Public** `queueMoveCancellation@19`, `finishMoveCancellation@52`, `cancelAtArbiter@136`, `requestMoveCancellation@161`.
  - **Internal** `discardBeforeIntent@117`.
  - **Contracts** `move:cancel:@47`, `runner.drain@68`, `move:cancel-request:@194`.
- [moves/capabilities.ts](../../../packages/host/src/moves/capabilities.ts) · 62 lines
  - **Public** `moveKind@10`, `inspectMoveRelease@18`.
  - **Internal** `reply@11`.
- [moves/carrier.ts](../../../packages/host/src/moves/carrier.ts) · 75 lines
  - **Public** `MoveCarrier@8`, `waitForMoveOperation@17`, `CarrierKind@23`, `registerMoveCarrier@26`, `registerThreadMoveCarrier@47`, `selectMoveCarrier@65`, `registeredPeerMoveCall@72`.
  - **Internal** `Legs@24`, `routes@25`, `[Symbol.dispose]@39`, `threads@46`, `[Symbol.dispose]@59`.
- [moves/chunks.ts](../../../packages/host/src/moves/chunks.ts) · 6 lines
  - **Public** `moveChunkBytes from @hudson/protocol/ssp@3`, `moveChunks@4`.
- [moves/client-pipe.ts](../../../packages/host/src/moves/client-pipe.ts) · 97 lines
  - **Public** `bindMoveClientLifetime@12`, `moveClientLifetime@16`, `claimMoveClient@21`, `awaitMoveClient@47`, `receiveClientParts@61`.
  - **Internal** `connections@11`, `claims@17`, `[Symbol.dispose]@39`, `ready@57`.
  - **Contracts** `thread.move@13`, `thread.move.bridge@13`, `move:drive:@90`.
- [moves/cutover.ts](../../../packages/host/src/moves/cutover.ts) · 131 lines
  - **Public** `localPlacementCutover@22`.
  - **Internal** `frozen@14`, `snapshotKey@21`, `freezeAndExport@24`, `commit@91`.
  - **Contracts** `CREATE TRIGGER freeze_arbiter_@85`.
- [moves/engine.ts](../../../packages/host/src/moves/engine.ts) · 345 lines
  - **Public** `MoveAuthority@26`, `localMoveAuthority@32`, `SourceMoveEngine@174`, `SourceMoveEngine.constructor@179`, `SourceMoveEngine.run@184`, `SourceMoveEngine.#drive@192`.
  - **Internal** `assertLocal@36`, `begin@50`, `cancel@75`, `confirm@113`, `commit@146`, `step@238`.
  - **Contracts** `migration.begin@60`, `migration.cancel@95`, `migration.verified@117`, `migration.commit@158`.
- [moves/enrolled-carrier.ts](../../../packages/host/src/moves/enrolled-carrier.ts) · 133 lines
  - **Public** `EnrolledMoveLink@11`, `OpenMovePeer@15`, `enrolledMoveCarriers@73`.
  - **Internal** `enrolledPeer@16`, `connection@22`, `acquire@29`, `invoke@48`, `call@62`, `[Symbol.dispose]@66`, `refresh@84`, `http@118`.
- [moves/hub-authority.ts](../../../packages/host/src/moves/hub-authority.ts) · 435 lines
  - **Public** `subscribePlacement@28`, `sendPlacementControl@56`, `settledAccountMembership@68`, `readSettledAccountHome@80`, `hubMoveAuthority@88`, `readAccountPlacementFrame@334`, `registerAccountThreadPlacement@362`, `readAccountMovePlacement@412`.
  - **Internal** `Placement@24`, `HostStore@25`, `subscribers@26`, `sessions@27`, `[Symbol.dispose]@36`, `Command@41`, `Step@87`, `[Symbol.dispose]@102`, `execute@190`, `onPlacement@261`, `begin@321`, `cancel@322`, `confirm@323`, `commit@324`, `[Symbol.dispose]@325`, `exchangePlacement@389`.
  - **Contracts** `thread.placement@24`, `migration.begin@45`, `migration.verified@46`, `migration.commit@47`, `migration.cancel@48`, `migration.activated@49`, `thread.adopt@50`, `thread.reclaim@51`, `thread.placement@52`, `thread.placement@112`, `thread.placement@118`, `migration.cancel@209`, `migration.begin@212`, `migration.commit@220`, `thread.placement@226`, `thread.placement@344`, `thread.placement@352`, `thread.placement@374`.
- [moves/hub-plan.ts](../../../packages/host/src/moves/hub-plan.ts) · 148 lines
  - **Public** `destinationReport from @hudson/protocol/ssp@21`, `hubPlanner@22`.
  - **Internal** `codes@12`, `[Symbol.dispose]@40`, `plan@106`, `[Symbol.dispose]@141`.
  - **Contracts** `migration.plan@47`, `migration.plan@50`, `migration.plan.result@70`, `migration.plan.result@89`, `migration.plan.result@91`, `migration.plan@127`.
- [moves/import-admission.ts](../../../packages/host/src/moves/import-admission.ts) · 77 lines
  - **Public** `registerMoveImport@16`, `lookupMoveImport@53`, `approveImportContext@56`.
  - **Internal** `Verification@8`, `imports@15`, `verify@32`, `[Symbol.dispose]@48`.
- [moves/journal.ts](../../../packages/host/src/moves/journal.ts) · 266 lines
  - **Public** `moveAddress@11`, `SourceMove@56`, `MoveAddress@57`, `loadSource@59`, `reserveMove@73`, `advanceSource@151`, `cancelSource@232`.
  - **Internal** `step@19`, `detail@34`, `journal@43`, `nextStep@140`.
  - **Contracts** `move:drive:@126`, `move:start-deadline:@132`, `move:start-deadline:@193`.
- [moves/late-deliveries.ts](../../../packages/host/src/moves/late-deliveries.ts) · 171 lines
  - **Public** `forwardedDelivery from @hudson/protocol/ssp@13`, `forwardMoveDeliveries@40`, `assertForwardingDestination@96`, `receiveForwardedDelivery@111`, `mountLateMoveDeliveries@144`.
  - **Internal** `{ kind, tier }@14`, `unixOwnerSender@15`, `forwardedSender@21`, `selected@29`.
  - **Contracts** `CREATE TRIGGER move_forward_late_delivery@150`, `move.forward@159`.
- [moves/late-transfer.ts](../../../packages/host/src/moves/late-transfer.ts) · 112 lines
  - **Public** `moveAttachment@20`, `publishLateUpload@26`, `receiveLateTransfer@65`.
  - **Internal** `MoveAddress@25`.
  - **Contracts** `blob.put.@101`.
- [moves/late-uploads.ts](../../../packages/host/src/moves/late-uploads.ts) · 139 lines
  - **Public** `movingDeliveryPlacement@14`, `lateUploadRoot@18`, `moveUploadDirectory@26`, `deliveryUploads@56`, `promoteLateUploads@75`, `discardLateUploads@104`, `settleMoveUpload@114`.
  - **Internal** `uploads@55`.
- [moves/local-arbiter.ts](../../../packages/host/src/moves/local-arbiter.ts) · 195 lines
  - **Public** `readLocalPlacement@33`, `writePlacement@88`, `applyLocalPlacement@110`.
  - **Internal** `ResourceCommand@16`, `LocalInvocation@17`, `Evidence@20`, `stored@21`.
  - **Contracts** `move:deadline:@163`, `move:source-status:@176`, `move:deadline:@183`, `move:deadline:@184`.
- [moves/maintenance.ts](../../../packages/host/src/moves/maintenance.ts) · 680 lines
  - **Public** `PlacementMaintenanceMove@40`, `isRestoringEpochRunner@59`, `finishMoveMaintenance@118`, `runMoveMaintenance@232`, `sourceDirectory@637`, `setSandboxThreadEpoch@644`.
  - **Internal** `Runtime@36`, `restoreExportProof@44`, `RestoreExport@45`, `RegisteredAdmission@46`, `ActivationOperation@47`, `restoringEpoch@55`, `SourceMaintenance@83`, `AdmittedMaintenance@84`, `activationInstances@85`, `sourceReservation@86`, `Operation@150`, `maintenanceOutput@216`, `abort@473`.
- [moves/manifest.ts](../../../packages/host/src/moves/manifest.ts) · 176 lines
  - **Public** `measureArtifact from ./artifact.ts@2`, `signedManifest from @hudson/protocol/ssp@24`, `MigrationManifest from @hudson/protocol/ssp@25`, `WorkspaceArtifact from @hudson/protocol/ssp@26`, `registerMoveSigningKeys@33`, `migrationSigningKeys@42`, `signMoveManifest@59`, `moveManifestHash@121`, `verifyMoveManifest@124`.
  - **Internal** `hash@21`, `migrationManifest@22`, `SigningKeys@28`, `signers@32`, `[Symbol.dispose]@37`, `runnerManifest@48`.
  - **Contracts** `migration.json@118`.
- [moves/overdue.ts](../../../packages/host/src/moves/overdue.ts) · 61 lines
  - **Public** `overdueMoveNotices@9`, `recordOverdueMove@43`.
  - **Contracts** `move:cancel:@34`.
- [moves/owner-bridge.ts](../../../packages/host/src/moves/owner-bridge.ts) · 438 lines
  - **Public** `ownerMoveBridge@253`.
  - **Internal** `args@28`, `open@35`, `signature@36`, `signedRequest@37`, `answer@38`, `signedAnswer@48`, `requestDomain@49`, `answerDomain@50`, `fingerprint@51`, `BridgeContext@53`, `Queued@57`, `bridgeQueue@58`, `wake@61`, `outgoing@65`, `address@129`, `artifactParams@134`, `plan@142`, `transfer@153`, `verify@162`, `activate@175`, `next@207`, `reply@218`, `[Symbol.dispose]@244`, `Binding@252`.
  - **Contracts** `move:plan@147`, `migration.activated@181`, `thread.move.bridge@259`.
- [moves/peer-carrier.ts](../../../packages/host/src/moves/peer-carrier.ts) · 249 lines
  - **Public** `PeerMoveCall@27`, `peerMoveCarrier@44`, `uploadPeerBlob@196`.
  - **Internal** `UnscopedCall@20`, `empty@33`, `progress@34`, `boundary@39`, `plan@55`, `transfer@66`, `verify@114`, `activate@131`, `forward@146`, `forward@155`, `request@214`.
  - **Contracts** `move:plan@60`, `blob.put.begin@85`, `blob.put.@162`, `blob.put.part@164`, `blob.put.begin@218`, `blob.put.begin@220`, `blob.put.part@240`, `blob.put.part@242`, `blob.put.end@248`.
- [moves/pending-activation.ts](../../../packages/host/src/moves/pending-activation.ts) · 43 lines
  - **Public** `queryPendingActivations@10`.
  - **Internal** `pending@5`.
  - **Contracts** `move:pending-activations@12`, `thread.placement@30`.
- [moves/preflight.ts](../../../packages/host/src/moves/preflight.ts) · 627 lines
  - **Public** `needsSchema from @hudson/protocol/ssp@27`, `MoveNeeds@28`, `sensitiveWorkspacePath@67`, `WorkspaceInventory@76`, `workspaceInventory@85`, `inspectSource@202`, `inspectDestination@371`, `DestinationReport@596`, `SourceReport@600`, `movePlan@601`.
  - **Internal** `Services@29`, `mirror@41`, `binding@49`, `command@57`, `sensitiveCredentialDirs@58`, `inspect@142`, `holds@275`, `add@404`.
  - **Contracts** `thread.inspect@252`.
- [moves/progress.ts](../../../packages/host/src/moves/progress.ts) · 75 lines
  - **Public** `moveSummarySql@7`, `parseMoveSummary@20`, `bumpMoveSummary@23`, `acknowledgeMoveBytes@32`, `onMoveProgress@58`, `publishMoveProgress@72`.
  - **Internal** `count@8`, `summary@9`, `listeners@54`, `[Symbol.dispose]@66`.
- [moves/realm.ts](../../../packages/host/src/moves/realm.ts) · 139 lines
  - **Public** `RealmControl@10`, `LocalMoveRealm@27`, `registerLocalMoveRealm@32`, `connectedLocalRealm@45`, `localRealmPlacement@46`, `responsibleMoveRealm@64`, `registerDesktopMoveRealm@66`.
  - **Internal** `authorities@31`, `[Symbol.dispose]@40`, `desktops@63`, `permitted@71`, `read@95`, `send@107`, `[Symbol.dispose]@135`.
  - **Contracts** `migration.begin@15`, `migration.verified@16`, `migration.commit@17`, `migration.cancel@18`, `migration.activated@19`, `thread.placement@20`, `thread.adopt@21`, `thread.reclaim@22`, `thread.placement@109`, `migration.verified@110`, `migration.activated@110`.
- [moves/receive-routes.ts](../../../packages/host/src/moves/receive-routes.ts) · 229 lines
  - **Public** `verifyPeerMovePlan@33`, `peerMoveIdentity@51`, `receiveRoutes@97`.
  - **Internal** `address@24`, `incoming@29`, `placement@152`.
  - **Contracts** `move.transfer@101`, `move.prepare@125`, `move.verify@133`, `migration.verified@161`, `migration.verified@167`, `move.status@174`.
- [moves/receiver.ts](../../../packages/host/src/moves/receiver.ts) · 357 lines
  - **Public** `IncomingMoveAuthority@21`, `verifyIncomingMove@33`.
  - **Internal** `imported@28`, `fence@62`, `accepting@80`.
- [moves/register.ts](../../../packages/host/src/moves/register.ts) · 500 lines
  - **Public** `requestSourceMove@64`, `moveCoordinator@74`.
  - **Internal** `target@38`, `movement@45`, `deadline@49`, `internalRequest@57`, `Request@58`, `Run@59`, `coordinators@63`, `plan@146`, `reserve@187`, `completed@230`, `destination@236`.
  - **Contracts** `thread.move.cancel@99`, `move.cancel-request@106`, `move:sync-cancel:@121`, `move.cancel@142`, `thread.move@263`, `thread.move.partsReady@287`, `move.drive@317`, `move.start-deadline@332`, `move.deadline@337`, `migration.deadline@353`, `move.source-status@393`, `migration.source-status@472`.
- [moves/relay.ts](../../../packages/host/src/moves/relay.ts) · 117 lines
  - **Public** `MoveRelay@27`, `sendSealedMoveChunk@33`.
  - **Internal** `retained@28`, `source@62`.
  - **Contracts** `blob.put.begin@103`.
- [moves/retention.ts](../../../packages/host/src/moves/retention.ts) · 125 lines
  - **Public** `keepReleasedCopy@24`, `retainReturningCopy@92`, `moveRetention@108`.
  - **Internal** `cutoff@16`, `scheduled@17`, `absent@22`, `checkCopy@38`, `detachCopy@60`.
  - **Contracts** `move:purge:@33`, `move.purge@109`.
- [moves/runner-workspace.ts](../../../packages/host/src/moves/runner-workspace.ts) · 1 lines
  - **Public** `readRunnerWorkspace from ../workspace/runner-bindings.ts@1`.
- [moves/sandbox-destination.ts](../../../packages/host/src/moves/sandbox-destination.ts) · 32 lines
  - **Public** `SandboxMoveDestination@5`, `registerSandboxMoveDestination@19`, `sandboxMoveDestination@30`.
  - **Internal** `destinations@18`, `[Symbol.dispose]@25`.
- [moves/shared-mount.ts](../../../packages/host/src/moves/shared-mount.ts) · 89 lines
  - **Public** `sharedBinding from @hudson/protocol/ssp@13`, `sharedTree from @hudson/protocol/ssp@13`, `registerSharedMoveMounts@20`, `trustedSharedMoveRoot@29`, `inspectSharedTrees@43`.
  - **Internal** `Resolver@14`, `resolvers@19`, `[Symbol.dispose]@24`, `fence@61`.
- [moves/snapshot.ts](../../../packages/host/src/moves/snapshot.ts) · 140 lines
  - **Public** `snapshotPeerKey from @hudson/protocol/ssp@16`, `sealedDatabase@37`, `sealMoveDatabase@67`, `openMoveDatabase@116`.
  - **Internal** `digest@17`, `exportIdentity@18`, `capsule@26`, `missing@38`, `readCapsule@39`, `address@46`, `keyAddress@58`.
- [moves/source-runner.ts](../../../packages/host/src/moves/source-runner.ts) · 210 lines
  - **Public** `QuiescingMove@41`, `quiesceAndCarry@57`, `exportRunner@159`.
  - **Internal** `queued@21`, `writer@48`.
  - **Contracts** `thread.quiesce@81`, `thread.deliver@116`, `thread.carry@141`, `thread.export@172`.
- [moves/source-status.ts](../../../packages/host/src/moves/source-status.ts) · 37 lines
  - **Public** `reserveReleaseStatus@4`.
- [moves/telemetry.ts](../../../packages/host/src/moves/telemetry.ts) · 58 lines
  - **Public** `migrationStep@7`, `migrationTelemetry@35`.
  - **Internal** `Trace@5`, `send@50`.
  - **Contracts** `migration.id@20`, `context@21`.
- [moves/transfer.ts](../../../packages/host/src/moves/transfer.ts) · 176 lines
  - **Public** `moveBlobSource@20`, `receiveMoveArtifacts@64`, `isMoveTransportFile@155`, `discardMoveTransport@157`.
  - **Internal** `artifactPath@19`, `missing@53`, `syncDir@56`.
- [moves/workspace-export.ts](../../../packages/host/src/moves/workspace-export.ts) · 292 lines
  - **Public** `packMoveWorkspaces@73`.
  - **Internal** `binding@21`, `gitId@31`, `maxBundle@32`, `tarTree@33`, `fence@98`, `git@172`, `source@179`, `makeCommit@206`, `bundle@249`.
- [moves/workspace-import.ts](../../../packages/host/src/moves/workspace-import.ts) · 338 lines
  - **Public** `materialiseMoveWorkspaces@178`.
  - **Internal** `receipt@30`, `present@38`, `git@46`, `unpackTar@59`, `validateArchiveTree@89`, `buildTree@98`, `applyWorkspace@156`, `read@252`.

### orchestration/

Harness RP access, launch, message, control, inventory, inspection and worker notice projection.

- [orchestration/access.ts](../../../packages/host/src/orchestration/access.ts) · 92 lines
  - **Public** `AccessLevel@9`, `isCallerRunOwnerTriggered@11`, `orchestrationAccess@20`, `OrchestrationAccess@92`.
  - **Internal** `assertActiveWorkRunner@21`, `resolveThreadAccessPolicy@26`, `requireNonSealedCaller@81`.
- [orchestration/control.ts](../../../packages/host/src/orchestration/control.ts) · 568 lines
  - **Public** `mountThreadControl@49`.
  - **Internal** `resolveActiveRunFromSummary@29`, `loadRemoteMap@94`.
  - **Contracts** `harness.orchestrate.control@56`, `hudson/harness-orchestrate-rename/v1@126`, `thread.rename@133`, `hudson/harness-orchestrate-@153`, `thread.archive@160`, `thread.unarchive@160`, `hudson/harness-orchestrate-stop/v1@180`, `thread.interrupt@197`, `hudson/harness-orchestrate-configure/v1@242`, `thread.configure@249`, `hudson/harness-orchestrate-rename/v1@303`, `hudson/harness-orchestrate-unarchive/v1@322`, `hudson/harness-orchestrate-archive/v1@341`, `hudson/harness-orchestrate-stop/v1@360`, `hudson/harness-orchestrate-configure/v1@504`, `thread.configure@511`.
- [orchestration/inspect.ts](../../../packages/host/src/orchestration/inspect.ts) · 417 lines
  - **Public** `mountThreadInspection@40`.
  - **Internal** `activeConversationFor@25`, `canReadThread@68`, `canInspectThread@81`.
  - **Contracts** `harness.orchestrate.inspect@47`.
- [orchestration/inventory.ts](../../../packages/host/src/orchestration/inventory.ts) · 387 lines
  - **Public** `mountOrchestrationInventory@184`, `mountOrchestrationInfo@299`.
  - **Internal** `listHostWorkspaces@26`, `listKnownProjects@44`, `SENSITIVE_SETTINGS_KEY@169`, `sanitizeSettingsValue@171`.
  - **Contracts** `harness.orchestrate.inventory@191`, `harness.orchestrate.info@305`, `host.facts@316`.
- [orchestration/launch.ts](../../../packages/host/src/orchestration/launch.ts) · 237 lines
  - **Public** `launchBinary@30`, `launchInferenceProfile@45`, `nativeRoleModel@65`, `LaunchInventory@75`, `hostLaunchInventory@79`, `listHostHarnesses@102`, `resolveLaunchChoice@110`, `isInteractiveOnlyHarness@130`, `resolvePersistedHarness@138`, `launchSelectionKey@157`, `selectLaunchModel@161`, `remoteLaunchRequest@207`.
  - **Internal** `selectedModel@150`.
- [orchestration/message.ts](../../../packages/host/src/orchestration/message.ts) · 219 lines
  - **Public** `mountPeerMessages@20`.
  - **Contracts** `harness.orchestrate.message@27`, `hudson/harness-orchestrate-message/v1@67`, `thread.submit@103`, `content@106`, `whenBusy@117`, `content@169`, `whenBusy@186`.
- [orchestration/records.ts](../../../packages/host/src/orchestration/records.ts) · 19 lines
  - **Public** `parseJsonObject@5`, `asNonEmpty@17`.
  - **Internal** `jsonObjectSchema@3`.
- [orchestration/spawn.ts](../../../packages/host/src/orchestration/spawn.ts) · 791 lines
  - **Public** `mountWorkerSpawn@181`.
  - **Internal** `mergeBrowserAccess@42`, `resolveDefaultWorkspacePath@66`, `isGitWorkspacePath@109`, `ACCESS_RANK@131`, `parseAccessLevel@138`, `resolveCanonicalPath@146`, `isPathWithinRoot@164`, `workerRequestAt@250`, `resolveSharedInferenceProfileId@291`, `resolveSharedBinary@307`, `getHostHarnesses@321`, `reserveWorker@579`.
  - **Contracts** `harness.orchestrate.spawn@187`, `prompt@239`, `hudson/harness-orchestrate-spawn/v1@253`, `hudson/harness-orchestrate-team/v1@281`, `harness.thread.create@477`, `hudson/harness-orchestrate-remote-track/v1@487`, `prompt@517`, `hudson/harness-orchestrate-prompt/v1@521`, `thread.submit@530`, `content@533`, `whenBusy@535`, `prompt@705`, `hudson/harness-orchestrate-prompt/v1@709`, `content@726`, `whenBusy@736`.
- [orchestration/transcript.ts](../../../packages/host/src/orchestration/transcript.ts) · 78 lines
  - **Public** `formatAgentEnvelope@16`, `summarizeTranscriptEntry@33`, `withClockTimeout@65`.
  - **Internal** `escapeXmlAttr@4`, `reservedHudsonTag@11`, `escapeHudsonBody@14`, `[Symbol.dispose]@74`.
- [orchestration/worker-notifications.ts](../../../packages/host/src/orchestration/worker-notifications.ts) · 310 lines
  - **Public** `mountWorkerNotifications@20`.
  - **Internal** `projectCompletion@28`, `reconcile@60`, `send@78`, `pump@174`, `flush@217`, `[Symbol.asyncDispose]@236`, `readRecentAssistantPreview@246`, `renderWorkerNotice@277`.
  - **Contracts** `hudson/harness-orchestrate-notify/v1@64`, `hudson/harness-orchestrate-notify/v1@82`, `content@133`, `whenBusy@147`, `worker.notice@162`, `worker.notice@189`.
- [orchestration/worker-observations.ts](../../../packages/host/src/orchestration/worker-observations.ts) · 87 lines
  - **Public** `workerNotice@7`, `WorkerNotice@25`, `workerObservationStep@27`.

### project/

Account, Chief, manager, staff, run and record bridges, profile choices, project-home transfer, events, report routing, outboxes and memory.

- [project/account-channel.ts](../../../packages/host/src/project/account-channel.ts) · 75 lines
  - **Public** `accountChannel@9`.
  - **Internal** `read@10`, `open@25`, `flush@30`, `cursor@57`, `snapshot@58`, `[Symbol.dispose]@68`.
- [project/account-memory-read.ts](../../../packages/host/src/project/account-memory-read.ts) · 220 lines
  - **Public** `bindProjectAccountMemoryRead@99`, `readGrantedAccountMemory@118`, `readManagerStanding@170`.
  - **Internal** `receive@24`, `transaction@83`, `readAtAccount@150`.
  - **Contracts** `hudson/account-memory/read-audit/v1@46`, `account.memory.read@103`, `account.memory.read@162`, `hudson/account-memory/manager-standing/v1@193`.
- [project/account-writer.ts](../../../packages/host/src/project/account-writer.ts) · 86 lines
  - **Public** `nativeAccountRequest@32`.
  - **Internal** `read@14`, `transaction@61`.
  - **Contracts** `account.read@57`.
- [project/account.ts](../../../packages/host/src/project/account.ts) · 193 lines
  - **Public** `registeredAccount@21`, `localAccountCall@44`.
  - **Internal** `home@20`.
  - **Contracts** `account.sqlite@26`, `memory.mirror.error@52`, `memory.forget.error@52`, `account.read@80`, `account.op@80`, `account.read@84`, `account.op@87`, `account.read@91`, `account.op@97`, `memory.mirror.error@126`, `memory.forget.error@172`, `memory.mirror.error@189`.
- [project/agent-reports.ts](../../../packages/host/src/project/agent-reports.ts) · 133 lines
  - **Public** `acceptManagerReport@42`, `submitAgentReport@84`.
  - **Internal** `Call@17`, `Seat@18`, `Report@19`, `record@20`, `transaction@53`.
  - **Contracts** `events.report@108`.
- [project/artifact-source.ts](../../../packages/host/src/project/artifact-source.ts) · 83 lines
  - **Public** `openProjectArtifact@11`.
  - **Internal** `openFromProject@18`.
- [project/briefing-plan.ts](../../../packages/host/src/project/briefing-plan.ts) · 27 lines
  - **Public** `briefingNearUsageLimit@6`.
  - **Internal** `nearLimitPercent@4`.
- [project/channel-cards.ts](../../../packages/host/src/project/channel-cards.ts) · 53 lines
  - **Public** `ProjectCardGateway@13`, `projectCardTarget@21`.
  - **Internal** `acknowledgement@6`.
- [project/channel-decisions.ts](../../../packages/host/src/project/channel-decisions.ts) · 245 lines
  - **Public** `answerChannelProjectDecision@63`, `answerRecordDecision@96`, `deviceProjectDecision@203`.
  - **Internal** `ChannelAnswer@18`, `candidateRecords@27`, `readHireHost@161`, `deviceAnswer@199`.
- [project/chief-approvals.ts](../../../packages/host/src/project/chief-approvals.ts) · 111 lines
  - **Public** `bindChiefApprovalReads@35`, `readChiefApprovals@60`.
  - **Internal** `Page@10`, `Facts@11`, `localApprovals@13`.
  - **Contracts** `account.approvals.read@40`, `account.approvals.read@96`.
- [project/chief-coverage.ts](../../../packages/host/src/project/chief-coverage.ts) · 179 lines
  - **Public** `bindChiefHostCoverage@14`, `reportChiefHostPresence@22`, `chiefPeerSession@78`, `bindChiefCapabilityCoverage@104`, `forwardBrokerCoverage@142`.
  - **Internal** `homesByStore@13`, `[Symbol.dispose]@17`, `CapabilityObservation@76`, `routes@77`, `applyCapabilityCoverage@79`, `[Symbol.dispose]@115`.
  - **Contracts** `host.disconnected@58`, `account.coverage.observe@122`, `account.coverage.observe@171`.
- [project/chief-directory.ts](../../../packages/host/src/project/chief-directory.ts) · 192 lines
  - **Public** `bindChiefDirectoryChannels@25`, `readNativeChiefInventory@33`, `bindChiefDirectoryInventory@43`.
  - **Internal** `Inventory@15`, `Store@16`, `InventoryRead@17`, `inventories@22`, `Channels@23`, `channelReaders@24`, `[Symbol.dispose]@28`, `read@50`, `[Symbol.dispose]@188`.
  - **Contracts** `host.facts@97`, `project.hire.catalogue@104`.
- [project/chief-home.ts](../../../packages/host/src/project/chief-home.ts) · 181 lines
  - **Public** `chiefRunnerRequest@31`.
  - **Internal** `directoryInventory@75`, `project@84`, `run@118`.
  - **Contracts** `account.chief.read@35`, `account.chief.apply@35`, `account.chief.read@51`.
- [project/chief-provision.ts](../../../packages/host/src/project/chief-provision.ts) · 96 lines
  - **Public** `provisionLocalChief@14`.
  - **Internal** `ChiefProvisionPorts@12`.
  - **Contracts** `account.create@30`.
- [project/create-budget.ts](../../../packages/host/src/project/create-budget.ts) · 55 lines
  - **Public** `withProjectCreationBudget@10`.
  - **Internal** `send@17`.
  - **Contracts** `hudson.project-creation-budget.v1@35`.
- [project/directory-summary.ts](../../../packages/host/src/project/directory-summary.ts) · 36 lines
  - **Public** `directorySummaryContext@8`.
  - **Contracts** `host.json@15`.
- [project/duty-prechecks.ts](../../../packages/host/src/project/duty-prechecks.ts) · 71 lines
  - **Public** `localDutyPrechecks@12`.
  - **Internal** `forStaff@21`, `run@26`, `observe@50`, `settled@66`.
- [project/event-fence.ts](../../../packages/host/src/project/event-fence.ts) · 25 lines
  - **Public** `withEventHome@4`.
- [project/event-offers.ts](../../../packages/host/src/project/event-offers.ts) · 121 lines
  - **Public** `acceptEventOffers@14`.
  - **Internal** `open@27`, `projects@53`, `observeAdmissions@68`, `poke@76`, `ack@94`.
- [project/external-acts.ts](../../../packages/host/src/project/external-acts.ts) · 244 lines
  - **Public** `createProjectExternalActProjection@19`.
  - **Internal** `cursorKey@13`, `pendingPrefix@14`, `pageSize@15`, `paymentCursorKey@16`, `paymentCursor@17`, `readAudit@24`, `apply@34`, `paymentPass@87`, `actPass@186`.
  - **Contracts** `audit.query@26`.
- [project/governor-accounting.ts](../../../packages/host/src/project/governor-accounting.ts) · 134 lines
  - **Public** `hostProjectAccounting@52`.
  - **Internal** `amount@13`, `lastRemoteTotals@14`, `home@60`, `isHome@75`, `localTotals@76`, `committedRun@104`, `submit@114`.
- [project/grant-transport.ts](../../../packages/host/src/project/grant-transport.ts) · 53 lines
  - **Public** `projectGrantTransport@12`.
  - **Internal** `recipient@17`, `deliver@24`, `observe@40`.
  - **Contracts** `project.grant.install@31`, `project.grant.observe@43`.
- [project/granted-read.ts](../../../packages/host/src/project/granted-read.ts) · 134 lines
  - **Public** `readGrantedProject@10`.
- [project/hire-catalogue.ts](../../../packages/host/src/project/hire-catalogue.ts) · 111 lines
  - **Public** `localHireCatalogue@14`, `encodeHireCatalogue@82`, `decodeHireCatalogue@98`.
  - **Internal** `addConnection@32`.
  - **Contracts** `host.json@16`.
- [project/hook-health.ts](../../../packages/host/src/project/hook-health.ts) · 24 lines
  - **Public** `connectHookHealth@6`, `hookHealth@22`.
  - **Internal** `links@5`, `[Symbol.dispose]@16`.
- [project/hosted-binding.ts](../../../packages/host/src/project/hosted-binding.ts) · 63 lines
  - **Public** `bindHostedProjectReader@14`, `readHostedProjectBinding@56`.
  - **Internal** `Reader@8`, `readers@13`, `read@19`, `[Symbol.dispose]@51`.
  - **Contracts** `project.grant.current@32`.
- [project/lifecycle.ts](../../../packages/host/src/project/lifecycle.ts) · 63 lines
  - **Public** `localProjectLifecycleTarget@15`.
  - **Internal** `transition@8`, `applied@20`, `send@36`, `send@44`.
- [project/local-channel-events.ts](../../../packages/host/src/project/local-channel-events.ts) · 105 lines
  - **Public** `bindLocalChannelEvents@14`, `acceptLocalChannelEvent@28`.
  - **Internal** `bindings@12`, `[Symbol.dispose]@22`, `projects@65`, `poke@80`, `observeAdmissions@89`.
- [project/local-effect-targets.ts](../../../packages/host/src/project/local-effect-targets.ts) · 73 lines
  - **Public** `localEffectReceipt@8`, `acceptedProjectDelivery@14`, `projectSignalTarget@29`.
  - **Internal** `decode@34`, `send@49`, `reconcile@65`.
  - **Contracts** `delivery:…@23`.
- [project/local-preferences.ts](../../../packages/host/src/project/local-preferences.ts) · 151 lines
  - **Public** `ownerSettingsAccount@14`, `savedOwnerPreferences@17`, `priorLocalReceipt@38`, `localPreferences@54`.
  - **Internal** `key@15`, `saved@16`, `effective@22`, `receiptKey@35`, `transaction@82`.
  - **Contracts** `account.op@44`, `account.read@61`.
- [project/local.ts](../../../packages/host/src/project/local.ts) · 304 lines
  - **Public** `LocalMemoryErrorLogger@64`, `localProjectCall@70`, `projectChannels@247`.
  - **Internal** `registration@25`, `owner@30`, `dispatchProjectCall@96`, `source@254`, `open@263`, `attach@266`, `cursor@291`, `snapshot@292`, `[Symbol.dispose]@298`.
  - **Contracts** `account.sqlite@40`, `memory.mirror.error@65`, `memory.forget.error@65`, `account.read@80`, `account.op@80`, `project.list@105`, `project.op@111`, `project.read@140`, `memory.mirror.error@156`, `project.op@161`, `memory.mirror.error@189`, `memory.mirror.error@199`, `memory.forget.error@224`, `memory.mirror.error@241`.
- [project/manager-create.ts](../../../packages/host/src/project/manager-create.ts) · 100 lines
  - **Public** `ManagerProfiles@11`, `defaultProjectProfile@15`, `localManagerHost@37`.
  - **Internal** `observe@43`, `create@60`.
- [project/manager-notes.ts](../../../packages/host/src/project/manager-notes.ts) · 57 lines
  - **Public** `previousManagerNotes@9`.
  - **Contracts** `project.grant.current@38`.
- [project/memory-children.ts](../../../packages/host/src/project/memory-children.ts) · 454 lines
  - **Public** `registeredMemoryChildren@99`, `bindNativeMemoryChildren@102`.
  - **Internal** `execFileAsync@6`, `collectRepoContext@8`, `pushHeadings@30`, `RecordHome@97`, `bindings@98`, `[Symbol.dispose]@110`, `nativeMemoryChildren@116`, `withChild@119`, `turn@141`, `finish@173`, `sources@192`, `availability@212`, `recoverOrRun@231`, `resolveSource@273`, `readCompletedRun@418`.
  - **Contracts** `hudson/memory/turn/v1@146`, `memory.child.turn@156`, `hudson/memory/finish/v1@176`, `memory.child.finish@183`, `memory.child.sources@200`, `memory.mirror.error@247`, `reconcile:…@250`, `consolidation:…@370`, `memory.mirror.error@396`, `sync:…@399`, `memory.dream.error@407`, `dream:…@409`.
- [project/memory-mirror-observer.ts](../../../packages/host/src/project/memory-mirror-observer.ts) · 168 lines
  - **Public** `MemoryMirrorControls@12`, `bindMemoryMirrorObserver@21`.
  - **Internal** `syncTargetMirror@104`, `reconcileTargetMirror@131`, `[Symbol.dispose]@164`.
  - **Contracts** `memory.mirror.error@88`, `observe:…@90`, `memory.mirror.error@119`, `sync:…@121`, `memory.mirror.error@150`, `reconcile:…@152`.
- [project/memory-notice-delivery.ts](../../../packages/host/src/project/memory-notice-delivery.ts) · 17 lines
  - **Public** `memoryNoticeDelivery@3`.
- [project/memory-preferences.ts](../../../packages/host/src/project/memory-preferences.ts) · 429 lines
  - **Public** `bindMemoryPreferences@52`.
  - **Internal** `observationMethods@46`, `ObservationMethod@47`, `Observation@48`, `placement@49`, `cited@50`, `receive@54`, `applyForwarded@95`, `send@261`.
  - **Contracts** `account.memory.preference@46`, `account.memory.citation@46`, `account.memory.preference@79`, `memory.preference.observe@80`, `memory.citation.observe@81`, `memory.forward.apply@111`, `account.memory.forget.register@123`, `project.memory.forget.erase@165`, `memory.mirror.error@203`, `forget-sync:…@205`, `account.memory.apply@215`, `account.memory.preference@238`, `memory.forget.register@272`, `hudson/memory/forget-register/v1@301`, `account.memory.forget.register@311`, `hudson/memory/account-forward/v1@339`, `account.memory.apply@355`, `hudson/memory/preference-observation/v1@377`, `account.memory.preference@384`, `hudson/memory/citation-observation/v1@399`, `account.memory.citation@403`.
- [project/memory-remote.ts](../../../packages/host/src/project/memory-remote.ts) · 593 lines
  - **Public** `HostMemoryV2Seat@46`, `RemoteMemoryTarget@48`, `resolveRemoteAccountTarget@57`, `resolveRemoteProjectTarget@80`, `listRemoteProjectTargets@115`, `forwardMemoryV2Read@149`, `forwardMemoryV2Write@182`, `forwardMemoryV2Standing@221`, `forwardMemoryV2Salience@253`, `bindHostMemoryV2Ssp@330`.
  - **Internal** `resolveLocalHostedTarget@293`, `requireEnrolledHost@344`, `onForget@462`.
  - **Contracts** `project.memory.v2.read@165`, `project.memory.v2.write@200`, `project.memory.v2.standing@237`, `project.memory.v2.salience@273`, `project.memory.v2.read@358`, `hudson/memory/ssp-read/v1@374`, `project.memory.v2.write@413`, `memory.forget.error@475`, `forget:…@478`, `project.memory.v2.standing@493`, `project.memory.v2.salience@533`.
- [project/memory-rpc-rw.ts](../../../packages/host/src/project/memory-rpc-rw.ts) · 426 lines
  - **Public** `handleMemoryReadRp@38`, `handleMemoryWriteRp@279`.
  - **Internal** `RpEnvelope@36`, `onForget@399`.
  - **Contracts** `hudson/memory/rp-read/v1@76`, `hudson/memory/rp-read-remote/v1@197`, `hudson/memory/rp-write/v1@324`, `memory.forget.error@412`, `forget:…@415`.
- [project/memory-rpc-salience.ts](../../../packages/host/src/project/memory-rpc-salience.ts) · 363 lines
  - **Public** `handleMemoryStandingRp@35`, `handleMemorySalienceRp@179`.
  - **Internal** `RpEnvelope@33`.
  - **Contracts** `hudson/memory/rp-standing/v1@120`, `hudson/memory/rp-standing-remote/v1@137`, `memory.mirror.error@145`, `remote-standing:…@148`, `hudson/memory/rp-salience-remote/v1@231`, `memory.salience.error@266`, `remote:…@269`, `memory.salience.error@354`, `salience:…@357`.
- [project/memory-rpc.ts](../../../packages/host/src/project/memory-rpc.ts) · 91 lines
  - **Public** `bindHostMemoryRp@13`.
  - **Contracts** `memory.read@22`, `memory.write@27`, `memory.standing@32`, `memory.salience@37`, `inference.decide@43`.
- [project/memory-salience-delivery.ts](../../../packages/host/src/project/memory-salience-delivery.ts) · 60 lines
  - **Public** `deliverTurnSalience@15`.
  - **Contracts** `salience:…@40`, `memory.dream.error@52`, `immediate:…@55`.
- [project/memory-scope.ts](../../../packages/host/src/project/memory-scope.ts) · 360 lines
  - **Public** `HostMemorySeat@17`, `seatForThreadKind@19`, `assertMemoryCallerAllowed@27`, `resolveProjectForThread@67`, `resolveScopeTargets@211`, `resolveRemoteTargets@316`, `resolveThreadMemorySeat@351`.
  - **Internal** `parseLevel@54`, `lookupProject@87`.
- [project/memory-sync.ts](../../../packages/host/src/project/memory-sync.ts) · 555 lines
  - **Public** `withScopeMirrorLock@32`, `sanitizeProjectMirrorSlug@57`, `resolveMirrorScopeDir@98`, `mirrorScopeDir@138`, `readHostSensitiveFacts@142`, `reconcileScopeMirror@159`, `syncScopeMirror@199`, `syncScopeMirrorIfStale@240`, `removeProjectMirror@294`, `buildHostForgetRouting@322`, `reconcileHostMemoryForget@428`.
  - **Internal** `scopeMirrorQueues@30`, `lookupProjectMirrorSlug@69`, `mirrorBelongsToOtherProject@91`, `standaloneThreads@333`, `erase@334`, `scopes@406`, `erase@407`.
  - **Contracts** `hudson/memory/forget-erase/v1@353`, `project.memory.forget.erase@363`, `account.sqlite@439`, `hudson/memory/forget-register/v1@489`, `account.memory.forget.register@499`.
- [project/message-evidence.ts](../../../packages/host/src/project/message-evidence.ts) · 79 lines
  - **Public** `projectMessageEvidence@7`.
  - **Internal** `now@9`, `signingKey@11`, `resolveSeat@31`.
- [project/message-settlements.ts](../../../packages/host/src/project/message-settlements.ts) · 376 lines
  - **Public** `ProjectReceiptKeys@31`, `withProjectReceipts@196`.
  - **Internal** `RecordHome@32`, `registration@37`, `terminal@38`, `ProjectMessageSettlements@40`, `ProjectMessageSettlements.constructor@46`, `ProjectMessageSettlements.#placed@57`, `ProjectMessageSettlements.#records@76`, `ProjectMessageSettlements.#observe@104`, `ProjectMessageSettlements.settled@142`, `ProjectMessageSettlements.recover@163`, `provisionChief@205`, `open@217`, `serviceTimer@229`, `openSession@234`, `resume@263`, `wake@265`, `dispatchProjectOutbox@266`, `maintainProject@267`, `call@277`, `[Symbol.asyncDispose]@311`, `start@318`, `runnerMessage@323`, `reconnected@359`.
  - **Contracts** `submission.status@174`, `messages@204`, `host.membership.initialize@278`, `thread.notify@324`, `account.chief.read@337`, `account.chief.apply@337`, `project.op@343`, `project.observe@343`, `project.read@343`.
- [project/move-copy.ts](../../../packages/host/src/project/move-copy.ts) · 161 lines
  - **Public** `ProjectMoveManifest@20`, `projectMovePartBytes@21`, `projectMoveFileExists@24`, `lockProjectMoveDirectory@35`, `loadStagedProjectMove@46`, `receiveProjectMovePart@75`, `installMovedProject@126`.
  - **Internal** `databaseName@22`, `[Symbol.asyncDispose]@40`, `stageDirectory@42`, `settleManifest@57`.
  - **Contracts** `project.sqlite@22`.
- [project/move-home.ts](../../../packages/host/src/project/move-home.ts) · 394 lines
  - **Public** `projectMoveRefs@104`, `projectMoveReceipt@107`, `settledProjectAt@111`, `activeProjectMove@115`, `moveProjectHome@214`, `activateProjectCopy@366`.
  - **Internal** `Placement@41`, `Change@42`, `ProjectMoveRoute@46`, `desktopPlacementCommand@51`, `wrongPlacement@98`, `projectPlacementCommand@125`, `readManifest@142`, `peerStage@149`, `transferProject@172`, `command@226`, `hubPlacementSettled@364`.
  - **Contracts** `thread.placement@41`, `thread.placement@44`, `migration.begin@44`, `migration.commit@44`, `thread.placement@58`, `thread.placement@63`, `thread.placement@70`, `thread.placement@94`, `project.move.stage@162`, `project.sqlite@238`, `project.sqlite@268`, `thread.placement@284`, `migration.begin@305`, `migration.commit@338`, `project.move.adopt@351`.
- [project/native-device.ts](../../../packages/host/src/project/native-device.ts) · 74 lines
  - **Public** `nativeDeviceMembership@13`, `nativeDevice@67`.
  - **Internal** `activation@8`.
- [project/organisation-catalogue.ts](../../../packages/host/src/project/organisation-catalogue.ts) · 113 lines
  - **Public** `projectOrganisationCatalogue@12`.
  - **Internal** `RecordId@10`, `publish@25`, `schedule@48`, `changed@79`, `[Symbol.dispose]@112`.
- [project/outbox-scheduler.ts](../../../packages/host/src/project/outbox-scheduler.ts) · 254 lines
  - **Public** `projectOutboxRetrySchedule@13`, `ProjectOutboxScheduler@37`, `ProjectOutboxScheduler.constructor@55`, `ProjectOutboxScheduler.resume@78`, `ProjectOutboxScheduler.wake@102`, `ProjectOutboxScheduler.#arm@110`, `ProjectOutboxScheduler.dispatch@120`, `ProjectOutboxScheduler.#run@128`, `ProjectOutboxScheduler.[Symbol.dispose]@248`.
  - **Internal** `RecordThreadScopes@20`, `RecordId@23`, `Targets@24`, `unavailableRecord@31`.
- [project/outbox.ts](../../../packages/host/src/project/outbox.ts) · 101 lines
  - **Public** `localProjectEffectTargets@20`.
  - **Internal** `admission@16`, `deliver@38`, `observe@60`, `target@84`, `send@92`, `reconcile@95`.
- [project/peer-lifecycle.ts](../../../packages/host/src/project/peer-lifecycle.ts) · 170 lines
  - **Public** `applyRemoteSeatEffect@86`, `remoteStaffLifecycleScopes@88`.
  - **Internal** `applyRemoteSeatEffect@17`, `target@103`, `remote@104`, `reconcile@150`, `send@151`.
  - **Contracts** `project.staff.lifecycle.observe@30`, `hudson/project-staff-lifecycle/v1@33`, `thread.writable@58`, `staff.replace_checkpoint@111`, `hudson/project-staff-lifecycle/v1@123`, `project.staff.lifecycle.observe@131`, `project.staff.lifecycle.apply@131`.
- [project/peer-messages.ts](../../../packages/host/src/project/peer-messages.ts) · 212 lines
  - **Public** `receivePeerMessage@44`, `remoteProjectMessageScopes@84`.
  - **Internal** `incoming@24`, `recipientKey@115`, `put@134`, `send@144`, `reconcile@147`, `source@155`, `deliver@174`, `observe@201`.
  - **Contracts** `content@33`, `whenBusy@41`.
- [project/plan-limit.ts](../../../packages/host/src/project/plan-limit.ts) · 60 lines
  - **Public** `observeProjectPlanLimit@8`.
  - **Internal** `placed@6`.
  - **Contracts** `hudson/project-plan-limit/v1@48`.
- [project/record-home.ts](../../../packages/host/src/project/record-home.ts) · 387 lines
  - **Public** `HostRecordWakes@169`, `HostRecordWakes.constructor@178`, `HostRecordWakes.#drainWrites@211`, `HostRecordWakes.#load@256`, `HostRecordWakes.get@267`, `HostRecordWakes.forThread@270`, `HostRecordWakes.onSleep@282`, `HostRecordWakes.#recoverRegistrations@298`, `HostRecordWakes.evict@374`, `HostRecordWakes.[Symbol.asyncDispose]@377`.
  - **Internal** `ObserveAdmissions@18`, `ObserveBatch@23`, `recordUnavailable@28`, `placed@32`, `placedEventRecord@40`, `wakeThread@71`, `RecordMcpBinding@76`, `loadRecordHomes@79`, `observeBatch@105`, `observeAdmissions@107`, `fetch@109`, `chiefApprovals@111`, `briefingNotices@121`, `briefingNearUsageLimit@129`, `environment@132`.
  - **Contracts** `service:…@332`.
- [project/record-hook-hub.ts](../../../packages/host/src/project/record-hook-hub.ts) · 199 lines
  - **Public** `recordMcpWebhookKeys@28`, `recordHookHub@45`, `recordHookControls@87`.
  - **Internal** `isDeclaration@18`, `links@26`, `Target@27`, `request@51`, `mintHookUrl@68`, `mintEmailAddress@73`, `sharedInstallation@80`, `[Symbol.dispose]@94`, `home@143`, `send@151`, `reconcile@163`, `send@178`, `reconcile@186`.
  - **Contracts** `events.routes.declare@101`.
- [project/record-hook-routes.ts](../../../packages/host/src/project/record-hook-routes.ts) · 133 lines
  - **Public** `receiveHookRoutes@50`, `publishHookRoutes@88`.
  - **Internal** `Target@12`, `Declaration@13`, `Call@14`, `position@15`, `route@22`.
  - **Contracts** `hudson/hook-declaration/v1@125`.
- [project/record-source-seat.ts](../../../packages/host/src/project/record-source-seat.ts) · 108 lines
  - **Public** `recordSourceSeat@10`, `projectSourceAccount@87`.
  - **Internal** `transaction@70`.
- [project/record-sources.ts](../../../packages/host/src/project/record-sources.ts) · 450 lines
  - **Public** `mountRecordSources@54`.
  - **Internal** `methods@46`, `[Symbol.dispose]@66`, `sourceService@72`, `sourceKeys@94`, `key@119`, `readConsent@127`, `consentRef@158`, `mailboxConnected@162`, `connected@175`, `environment@204`, `poke@213`, `setupEffects@230`, `connector@249`, `request@254`, `send@278`, `reconcile@282`, `sourceBlock@399`.
  - **Contracts** `inference:…@144`, `events.report.submit@345`, `events.source.tool@368`, `events.disposition.tool@417`.
- [project/record-thread-create.ts](../../../packages/host/src/project/record-thread-create.ts) · 251 lines
  - **Public** `recordThreadScopes@31`.
  - **Internal** `RecordCreation@28`, `Scope@29`, `observe@37`, `create@46`, `roleTemplate@192`, `send@201`, `reconcile@204`, `archived@235`.
  - **Contracts** `instructions@176`, `instructions@180`.
- [project/remote-runner-home.ts](../../../packages/host/src/project/remote-runner-home.ts) · 154 lines
  - **Public** `bindProjectPeerRoute@20`, `peerAccountHome@28`, `callRemoteProject@45`, `remoteRunnerHome@63`.
  - **Internal** `links@19`, `[Symbol.dispose]@23`, `grant@68`, `validate@75`, `apply@87`, `observe@118`, `read@137`.
  - **Contracts** `hudson/project.op/v1@91`, `project.op@102`, `project.read@125`, `project.read@144`.
- [project/remote-staff-calls.ts](../../../packages/host/src/project/remote-staff-calls.ts) · 206 lines
  - **Public** `receiveRemoteStaffCall@26`.
  - **Internal** `RemoteCall@21`, `isRemoteCall@22`, `loadGrantWriter@64`, `authorize@68`, `reservation@98`.
  - **Contracts** `project.staff.grant.renew@35`, `project.staff.activity@36`, `project.staff.create@113`, `project.staff.creation@159`, `project.staff.grant.install@165`, `project.staff.grant.observe@193`.
- [project/remote-staff-effects.ts](../../../packages/host/src/project/remote-staff-effects.ts) · 172 lines
  - **Public** `remoteStaffScopes@20`.
  - **Internal** `authority@39`, `create@46`, `observe@107`, `deliver@123`, `observe@143`.
  - **Contracts** `project.staff.create@85`, `project.staff.creation@113`, `hudson/project-staff-grant/v1@126`, `project.staff.grant.install@134`, `project.staff.grant.observe@149`.
- [project/remote-staff-policy.ts](../../../packages/host/src/project/remote-staff-policy.ts) · 189 lines
  - **Public** `remoteStaffPolicyCacheKey@25`, `handoverPolicyMessage@47`, `projectStaffPolicy@52`, `readRemoteStaffPolicy@103`.
  - **Internal** `policy@13`, `cachedPolicy@23`, `cachedPolicyReadDeadlineMs@24`, `matchingStaffPin@26`.
  - **Contracts** `project.read@147`.
- [project/report-notifier.ts](../../../packages/host/src/project/report-notifier.ts) · 58 lines
  - **Public** `ReportGateway@9`, `managerThread@11`, `gatewayReportNotifier@22`.
  - **Internal** `NotifyFrame@8`, `notify@26`, `reportChannel@52`, `postOnce@53`, `edit@54`.
  - **Contracts** `hudson/project/status-update/v1@36`.
- [project/repository-policy.ts](../../../packages/host/src/project/repository-policy.ts) · 24 lines
  - **Public** `localRepositoryPolicy@5`.
- [project/run-grant.ts](../../../packages/host/src/project/run-grant.ts) · 240 lines
  - **Public** `grantedPeerCall@36`, `verifyPeerProjectGrant@152`.
  - **Internal** `address@21`, `Admitted@26`, `admissions@34`, `closedSeatRefusals@35`.
  - **Contracts** `project.read@50`, `project.op@119`, `project.read@164`, `project.op@202`, `project.read@204`, `project.read@208`, `project.op@230`.
- [project/run-journal.ts](../../../packages/host/src/project/run-journal.ts) · 583 lines
  - **Public** `runJournalOutboxSchedule@41`, `ProjectRunJournal@76`, `ProjectRunJournal.constructor@78`, `ProjectRunJournal.open@82`, `ProjectRunJournal.resumeUncertain@85`, `ProjectRunJournal.#suspension@97`, `ProjectRunJournal.#payments@129`, `ProjectRunJournal.stage@171`, `ProjectRunJournal.reportPayments@269`, `ProjectRunJournal.reportSuspension@317`, `ProjectRunJournal.enqueueRenew@370`, `ProjectRunJournal.send@413`.
  - **Internal** `scopeId@49`, `observation@50`, `Observation@61`, `targetPrefix@62`, `effect@63`, `runState@64`, `RunState@69`, `settled@70`, `put@215`, `input@441`, `reconcile@463`, `send@509`.
  - **Contracts** `hudson/project-run-observation/v1@219`, `hudson/project-run-payments/v1@289`, `hudson/project-run-suspension/v1@342`, `project.read@479`.
- [project/run-observation.ts](../../../packages/host/src/project/run-observation.ts) · 100 lines
  - **Public** `receiveRunObservation@26`.
  - **Internal** `address@18`, `operations@24`.
- [project/runner-home.ts](../../../packages/host/src/project/runner-home.ts) · 203 lines
  - **Public** `runnerProjectHome@22`, `projectRunnerRequest@123`.
  - **Internal** `submit@78`, `read@79`, `read@88`, `projectBinding@112`.
  - **Contracts** `project.op@127`, `project.observe@127`, `project.read@127`, `project.read@133`, `project.observe@189`.
- [project/runner-seat.ts](../../../packages/host/src/project/runner-seat.ts) · 51 lines
  - **Public** `runnerProjectSeat@7`, `currentChiefHome@23`, `currentChief@44`.
  - **Internal** `role@6`.
- [project/scoped-access.ts](../../../packages/host/src/project/scoped-access.ts) · 186 lines
  - **Public** `scopedHome@24`, `recordAccess@66`.
  - **Internal** `recordHome@19`, `submit@144`, `submit@145`.
  - **Contracts** `hudson/scoped-access/v1@162`.
- [project/spend-window.ts](../../../packages/host/src/project/spend-window.ts) · 59 lines
  - **Public** `observeHostSpend@7`.
  - **Contracts** `CREATE TABLE project_spend_observation_seq@25`.
- [project/staff-activity.ts](../../../packages/host/src/project/staff-activity.ts) · 157 lines
  - **Public** `probeStaffReservation@10`, `inspectRunnerActivity@62`, `registeredStaffProbe@86`, `bindStaffProbe@89`.
  - **Internal** `Probe@78`, `WorkerProbe@79`, `providers@82`, `probe@93`, `workerActivity@118`, `[Symbol.dispose]@153`.
  - **Contracts** `thread.inspect@68`, `project.staff.activity@112`.
- [project/staff-create.ts](../../../packages/host/src/project/staff-create.ts) · 89 lines
  - **Public** `observeReservedStaffThread@12`, `localStaffHost@38`.
  - **Internal** `LocalStaffHost@31`, `observe@43`, `create@47`.
- [project/staff-grant-renewal.ts](../../../packages/host/src/project/staff-grant-renewal.ts) · 275 lines
  - **Public** `currentRemoteStaffGrant@26`, `staffGrantRenewalAt@36`, `staffGrantRenewalSchedule@41`, `renewStaffGrants@48`.
  - **Internal** `Current@20`, `currentReaders@25`, `[Symbol.dispose]@60`, `forget@112`, `install@116`, `schedule@149`, `lookup@183`, `read@261`.
  - **Contracts** `project.staff.grant.renew@67`, `hudson/project.grant.renew/v1@135`, `project.staff.grant.renew@220`.
- [project/staff-lifecycle.ts](../../../packages/host/src/project/staff-lifecycle.ts) · 196 lines
  - **Public** `staffLifecycleTarget@15`.
  - **Internal** `target@20`, `suspension@32`, `reconcile@39`, `send@85`.
  - **Contracts** `thread.read_only@33`, `thread.writable@33`, `staff.replace_checkpoint@52`, `thread.writable@64`, `thread.writable@65`, `thread.writable@74`, `thread.read_only@76`, `thread.writable@77`, `staff.replace_checkpoint@102`, `thread.inspect@107`, `thread.writable@136`, `staff.revoke@147`, `staff.replace_checkpoint@160`.
- [project/staff-workspace.ts](../../../packages/host/src/project/staff-workspace.ts) · 74 lines
  - **Public** `localStaffWorkspaces@11`, `reopenStaffWorktrees@36`.
- [project/stale-steer.ts](../../../packages/host/src/project/stale-steer.ts) · 131 lines
  - **Public** `applyPeerStaleSteer@20`, `reportStaleSteer@68`.
  - **Internal** `job@18`.
  - **Contracts** `hudson/project-stale-steer/v1@78`, `project.op@101`.
- [project/status-delivery.ts](../../../packages/host/src/project/status-delivery.ts) · 71 lines
  - **Public** `projectStatusDelivery@9`.
  - **Internal** `packet@15`, `send@43`, `reconcile@62`.
  - **Contracts** `hudson/project/presentation/v1@24`, `hudson/project/status-card/v1@37`.
- [project/stock-service.ts](../../../packages/host/src/project/stock-service.ts) · 84 lines
  - **Public** `wakeProjectMessageOutbox@17`, `resumeRecordOutboxes@21`, `provisionAccountChief@25`, `bindProjectBackground@29`, `stockProjectService@39`.
  - **Internal** `Background@10`, `backgrounds@15`, `[Symbol.dispose]@33`, `background@49`, `fence@54`, `submit@69`, `restore@70`, `projectSnapshot@71`, `readProjectPage@73`, `observeProjectCommits@75`, `maintainProject@77`, `dispatchProjectOutbox@79`.
  - **Contracts** `project.sqlite@66`.
- [project/thread-notification.ts](../../../packages/host/src/project/thread-notification.ts) · 85 lines
  - **Public** `dispatchRunnerProjectMessage@20`.
  - **Internal** `source@15`.
- [project/usage-budget.ts](../../../packages/host/src/project/usage-budget.ts) · 53 lines
  - **Public** `projectUsageBudgetScopes@6`, `openBudgetedProjectRuns@28`, `projectUsageBudgetInScope@45`.
  - **Internal** `openRunRow@22`.
- [project/work-progress.ts](../../../packages/host/src/project/work-progress.ts) · 94 lines
  - **Public** `recordProjectWorkProgress@22`.
  - **Internal** `state@10`, `transitions@11`, `Progress@17`, `lifecycle@18`, `historicalWorkProgress@64`.
  - **Contracts** `work-state:…@54`.
- [project/worker-membership.ts](../../../packages/host/src/project/worker-membership.ts) · 98 lines
  - **Public** `projectLocalWorkerMembership@7`.
- [project/workspace-overlap.ts](../../../packages/host/src/project/workspace-overlap.ts) · 121 lines
  - **Public** `observeGitWorkspaceChanges@54`, `createWorkspaceChangeObserver@101`.
  - **Internal** `maxTrackedPaths@6`, `runGit@8`, `onAbort@20`, `parsePorcelainZ@31`, `observe@108`, `clear@116`.
  - **Contracts** `offline:…@64`, `untracked:…@73`.

### proxy/

Dependent exec, loopback and proxy lifecycle.

- [proxy/bridge.ts](../../../packages/host/src/proxy/bridge.ts) · 123 lines
  - **Public** `bridgeProxy@70`.
  - **Internal** `ClientHello@18`, `ClientHello.constructor@22`, `ClientHello._transform@27`, `ClientHello._flush@65`, `failed@84`, `finished@85`, `disconnected@87`, `outputClosed@90`, `inputClosed@91`.
- [proxy/dependent-method.ts](../../../packages/host/src/proxy/dependent-method.ts) · 6 lines
  - **Public** `dependentMethodName from @hudson/protocol/ssp@2`, `dependentParams from @hudson/protocol/ssp@3`, `dependentResult from @hudson/protocol/ssp@4`, `Dependent from @hudson/protocol/ssp@5`.
- [proxy/dependent.ts](../../../packages/host/src/proxy/dependent.ts) · 170 lines
  - **Public** `lookupDependent@27`, `openDependentExec@93`, `dependentLoopback@150`.
  - **Internal** `lookupTimeoutMs@24`, `containerRef@25`.
- [proxy/index.ts](../../../packages/host/src/proxy/index.ts) · 180 lines
  - **Public** `proxyReadinessSchedule@21`, `ProxyOptions@29`, `proxyCommand@127`.
  - **Internal** `connectReady@40`, `startInstalled@57`, `connectLocal@77`.

### recovery/

Catalogue reconstruction, process witnesses, quarantine, snapshot retrieval and recovery publication.

- [recovery/closed-summary.ts](../../../packages/host/src/recovery/closed-summary.ts) · 35 lines
  - **Public** `closedSummary@5`, `readClosedSummary@14`.
- [recovery/database.ts](../../../packages/host/src/recovery/database.ts) · 280 lines
  - **Public** `RecoveryBoundary@122`, `openHostCatalogue@228`.
  - **Internal** `files@33`, `workspace@34`, `journal@35`, `stateSchema@36`, `State@47`, `notice@49`, `present@52`, `syncDirectory@55`, `checkFile@63`, `sqliteCorruption@69`, `removeProbeFiles@80`, `healthy@87`, `save@119`, `BoundaryObserver@129`, `recover@131`.
  - **Contracts** `host.sqlite@33`, `host.sqlite-wal@33`, `host.sqlite-shm@33`, `host.sqlite-journal@33`, `host.sqlite@82`, `host.json@251`.
- [recovery/loaded-suspensions.ts](../../../packages/host/src/recovery/loaded-suspensions.ts) · 84 lines
  - **Public** `loadedSuspensionMirror@9`.
  - **Internal** `revision@23`, `ok@69`, `error@73`, `declined@83`.
  - **Contracts** `thread.patch@54`.
- [recovery/locked-runner.ts](../../../packages/host/src/recovery/locked-runner.ts) · 77 lines
  - **Public** `readRunnerLockRecord@31`, `readLockedRunner@56`, `lockedRelease@69`.
  - **Internal** `runnerStamp@9`, `withLockedStamp@18`.
  - **Contracts** `thread.lock@19`.
- [recovery/mirrors.ts](../../../packages/host/src/recovery/mirrors.ts) · 421 lines
  - **Public** `RebuildCounts@75`, `rebuildCatalogue@282`.
  - **Internal** `instant@14`, `lifecycle@15`, `placement@16`, `object@17`, `projectBinding@18`, `mirror@19`, `binding@53`, `Mirror@72`, `Binding@73`, `Row@74`, `git@86`, `workspace@116`, `insert@161`, `serialize@168`, `recoverThread@171`, `now@246`, `runner@251`.
  - **Contracts** `recovery_issue:…@415`.
- [recovery/notice.ts](../../../packages/host/src/recovery/notice.ts) · 37 lines
  - **Public** `recoveryNoticeKey@4`, `RecoveryNotice@23`, `readRecoveryNotice@24`.
  - **Internal** `count@5`, `notice@6`.
- [recovery/peer-snapshot.ts](../../../packages/host/src/recovery/peer-snapshot.ts) · 170 lines
  - **Public** `chunkRequest@18`, `readRecoveryChunk@31`, `fetchRecoveryCopy@77`.
  - **Internal** `chunkBytes@17`, `chunkReply@25`, `read@88`, `fetch@99`, `[Symbol.asyncDispose]@164`.
- [recovery/published-revision.ts](../../../packages/host/src/recovery/published-revision.ts) · 42 lines
  - **Public** `persistPublishedThread@6`.
- [recovery/quarantine.ts](../../../packages/host/src/recovery/quarantine.ts) · 120 lines
  - **Public** `quarantineKey@25`, `damageRecord@26`, `quarantinePath@39`, `existingDirectory@46`, `readQuarantine@56`, `finishQuarantine@69`.
  - **Internal** `record@19`.
  - **Contracts** `thread.lock@88`.
- [recovery/registration.ts](../../../packages/host/src/recovery/registration.ts) · 150 lines
  - **Public** `RunnerRegistration@40`, `writeRunnerRegistration@41`, `readRunnerRegistration@67`, `registeredRunnerVersions@85`, `setRunnerBrokerAdmission@110`, `removeRunnerRegistration@144`.
  - **Internal** `brokerAdmission@13`, `stamp@18`, `directory@34`, `path@37`.
- [recovery/restore-thread.ts](../../../packages/host/src/recovery/restore-thread.ts) · 403 lines
  - **Public** `resumeRecoveries@134`, `recoverOwnerThread@158`.
  - **Internal** `recoveryResult@31`, `publication@38`, `Result@48`, `Services@49`, `recoveryReceipt@50`, `replyKey@55`, `prior@56`, `finishPublication@78`, `verify@88`, `verified@213`, `publish@244`.
- [recovery/suspensions.ts](../../../packages/host/src/recovery/suspensions.ts) · 212 lines
  - **Public** `SuspensionScope@7`, `Suspension@11`, `LoadedThreadMirror@12`, `suspensionMirrorPrefix@19`, `firstSuspensionSql@22`, `suspensionReasonSql@36`, `Suspensions@38`, `Suspensions.constructor@44`, `Suspensions.change@57`, `Suspensions.#write@155`, `Suspensions.flushThread@179`, `Suspensions.drain@188`.
  - **Internal** `inferenceDetailSql@20`, `run@181`.
  - **Contracts** `suspension:…@136`.
- [recovery/thread-snapshots.ts](../../../packages/host/src/recovery/thread-snapshots.ts) · 163 lines
  - **Public** `hash@21`, `Backup@22`, `readSnapshotManifest@23`, `backupPaths@38`, `copySnapshot@46`, `keepVerifiedSnapshot@76`, `snapshotCandidates@145`.
  - **Internal** `snapshotDirectory@74`.

### removal/

Local/SSH uninstall and Desktop Host retirement, installer evidence and reports.

- [removal/desktop-journal.ts](../../../packages/host/src/removal/desktop-journal.ts) · 82 lines
  - **Public** `desktopRemovalJournal@8`.
  - **Internal** `recordUninstall@52`.
  - **Contracts** `desktop.ssh.remove@18`.
- [removal/desktop.ts](../../../packages/host/src/removal/desktop.ts) · 191 lines
  - **Public** `RemovalIdentity@10`, `DesktopRemovalRequest@11`, `DesktopRemovalResult@16`, `DesktopRemovalPorts@21`, `RemovalMembership@52`, `signHostRemoval@68`, `removeDesktopHost@101`, `RemovedHostPorts@158`, `finishPendingRemoval@166`.
  - **Internal** `Outcome@15`, `revoked@43`, `RevocationReceipt@157`.
- [removal/installer-pin.ts](../../../packages/host/src/removal/installer-pin.ts) · 38 lines
  - **Public** `sshInstallerSource@4`, `sshInstallerPin@5`, `serviceInstallerOwnership@10`.
- [removal/installer-receipt.ts](../../../packages/host/src/removal/installer-receipt.ts) · 160 lines
  - **Public** `sshInstallation@11`, `SshInstallation@17`, `installerBinding@18`, `signedInstallerReceipt@25`, `signedInstallerAuthorization@32`, `SshInstallerReceipt@33`, `signInstallerReceipt@37`, `signInstallerRemoval@49`, `verifyInstallerReceipt@119`, `verifyInstallerRemoval@128`.
  - **Internal** `enrollmentDomain@8`, `removalDomain@9`, `signature@10`, `authorization@26`, `Sign@34`, `Expected@35`, `validDevice@62`, `authenticatedReceipt@96`.
- [removal/installer-state.ts](../../../packages/host/src/removal/installer-state.ts) · 57 lines
  - **Public** `readSshInstallation@6`, `approveSshRemoval@24`.
- [removal/paths.ts](../../../packages/host/src/removal/paths.ts) · 309 lines
  - **Public** `Artifact@23`, `installation@35`, `artifacts@110`, `checkUnit@201`, `guardRemovalLock@243`, `OwnedSocket@251`, `removeArtifact@253`.
  - **Internal** `within@30`, `checkInstaller@36`, `checkRoot@68`, `check@76`, `expectedUnit@92`, `home@114`, `removeTree@185`.
  - **Contracts** `host.json@129`, `service.env@129`, `host.sqlite.maintenance.lock@172`.
- [removal/report.ts](../../../packages/host/src/removal/report.ts) · 50 lines
  - **Public** `Revocation@3`, `RemovalStep@4`, `RemovalReport@10`, `readRemovalReport@34`.
  - **Internal** `removalReport@19`.
- [removal/uninstall.ts](../../../packages/host/src/removal/uninstall.ts) · 274 lines
  - **Public** `RemovalReport from ./report.ts@3`, `Revocation from ./report.ts@3`, `UninstallOptions@17`, `UninstallPorts@25`, `uninstallHost@39`.
  - **Internal** `step@55`, `effect@97`, `[Symbol.dispose]@178`.

### scheduler/

Durable and in-memory timers, wake work, calendar computation, occurrence claims and replay.

- [scheduler/calendar-worker.ts](../../../packages/host/src/scheduler/calendar-worker.ts) · 58 lines · Worker message loop for calendar calculation, with result/error reply.
  - **Internal** `calculate@10`, `after@14`, `scheduled@15`.
- [scheduler/calendar.ts](../../../packages/host/src/scheduler/calendar.ts) · 84 lines
  - **Public** `CalendarRequest@7`, `CalendarResult@13`, `CalendarMessage@18`, `CalendarReply@23`, `HostCalendar@35`, `HostCalendar.constructor@37`, `HostCalendar.calculate@42`, `HostCalendar.[Symbol.asyncDispose]@80`.
  - **Internal** `replySchema@24`, `stop@53`, `[Symbol.dispose]@64`.
- [scheduler/candidates.ts](../../../packages/host/src/scheduler/candidates.ts) · 75 lines
  - **Public** `dueWakes@12`, `inboxCounters@23`, `admissionDue@39`, `nextDatabaseDeadline@54`.
  - **Internal** `eligible@6`, `unloaded@7`, `unwritten@8`, `wakeRow@10`.
- [scheduler/index.ts](../../../packages/host/src/scheduler/index.ts) · 248 lines
  - **Public** `ScheduleOccurrence from ./occurrences.ts@15`, `HostSchedule from ./registrations.ts@16`, `HostSchedulerOptions@20`, `HostScheduler@31`, `HostScheduler.constructor@51`, `HostScheduler.#timing@59`, `HostScheduler.start@62`, `HostScheduler.setDeadline@77`, `HostScheduler.cancelDeadline@84`, `HostScheduler.changed@88`, `HostScheduler.idle@101`, `HostScheduler.#job@114`, `HostScheduler.#tick@129`, `HostScheduler.#drive@216`, `HostScheduler.#stop@233`, `HostScheduler.[Symbol.asyncDispose]@241`.
  - **Internal** `Deadline@19`.
  - **Contracts** `deadline:…@155`, `deadline:…@159`, `schedule:…@177`, `schedule:…@179`, `deadline:…@208`.
- [scheduler/migrations.ts](../../../packages/host/src/scheduler/migrations.ts) · 17 lines
  - **Public** `hostScheduleMigrations@3`.
  - **Internal** `apply@6`.
  - **Contracts** `CREATE TABLE host_schedule_runs@7`, `CREATE INDEX host_schedule_retries@13`.
- [scheduler/occurrences.ts](../../../packages/host/src/scheduler/occurrences.ts) · 229 lines
  - **Public** `occurrenceRetrySchedule@7`, `ScheduleOccurrence@33`, `ScheduleHandlers@40`, `collectOccurrences@49`, `pendingOccurrences@137`, `projectTimerOccurrence@156`, `runOccurrence@173`.
  - **Internal** `time@16`, `registration@17`, `run@25`, `collect@57`, `scheduleOccurrence@147`.
  - **Contracts** `schedule-invalid:…@84`, `schedule:…@100`, `schedule:…@149`, `schedule:…@181`.
- [scheduler/registrations.ts](../../../packages/host/src/scheduler/registrations.ts) · 104 lines
  - **Public** `HostSchedule@8`, `HostSchedules@15`, `HostSchedules.constructor@20`, `HostSchedules.set@31`, `HostSchedules.cancel@82`.
  - **Contracts** `host-schedule:…@56`, `host:…@66`, `host-schedule:…@89`.
- [scheduler/settings.ts](../../../packages/host/src/scheduler/settings.ts) · 6 lines
  - **Public** `schedulerDefaults@1`, `SchedulerTiming@6`.

### schema/

Migration families, SQL catalogue/ledger shape, audit and delivery projections.

- [schema/delivery-summary.ts](../../../packages/host/src/schema/delivery-summary.ts) · 17 lines
  - **Public** `deliverySummaryMigration@4`.
  - **Internal** `counted@2`, `queued@3`, `apply@6`.
  - **Contracts** `CREATE TRIGGER delivery_activity_added@7`, `CREATE TRIGGER delivery_queue_changed@10`, `CREATE TRIGGER delivery_queue_removed@13`.
- [schema/lifecycle-audit.ts](../../../packages/host/src/schema/lifecycle-audit.ts) · 44 lines
  - **Public** `lifecycleAuditMigration@3`.
  - **Internal** `apply@5`.
  - **Contracts** `CREATE TABLE host_lifecycle_audit@6`, `CREATE TRIGGER host_lifecycle_audit_delivery@10`, `CREATE TRIGGER audit_@41`.
- [schema/migrations.ts](../../../packages/host/src/schema/migrations.ts) · 261 lines
  - **Public** `hostMigrations@192`, `hostSchemaVersions@243`, `migrateHostDatabase@249`.
  - **Internal** `tables@9`, `apply@195`, `apply@202`, `apply@213`, `apply@231`, `hostRequestMigrations@240`, `apply@241`, `transaction@251`.
  - **Contracts** `CREATE TABLE kv@10`, `CREATE TABLE threads@11`, `CREATE INDEX threads_recent@44`, `CREATE INDEX threads_project@45`, `CREATE TABLE runners@46`, `CREATE TABLE deliveries@56`, `CREATE INDEX deliveries_due@74`, `CREATE TABLE wakes@75`, `CREATE INDEX wakes_due@82`, `CREATE TABLE host_schedules@83`, `CREATE INDEX host_schedules_due@93`, `CREATE TABLE suspensions@94`, `CREATE TABLE arbiter@101`, `CREATE TABLE migrations@106`, `CREATE TABLE sandboxes@113`, `CREATE TABLE custody@141`, `CREATE TABLE commands@149`, `CREATE TABLE workspaces@153`, `CREATE TABLE bindings@162`, `CREATE TABLE container_hosts@169`, `ALTER TABLE commands@204`, `ALTER TABLE commands@206`, `CREATE INDEX bindings_thread_created@215`, `CREATE INDEX bindings_workspace@218`, `CREATE INDEX migrations_thread_role@221`, `CREATE INDEX workspaces_kind_repo@224`, `CREATE INDEX commands_thread@226`, `CREATE TABLE spaces@233`.
- [schema/release.ts](../../../packages/host/src/schema/release.ts) · 31 lines
  - **Public** `HostSchemaFamily@4`, `HostReleaseSchema@5`, `migrateHostFamily@16`.
  - **Internal** `HUDSON_VERSION@9`, `HUDSON_PREVIOUS_HOST_SCHEMA@10`, `release@12`, `previous@13`.

### service/

Service CLI, launcher, release policy, recovery, Doctor, platform and native installer.

- [service/advisory-components.ts](../../../packages/host/src/service/advisory-components.ts) · 109 lines
  - **Public** `readInstalledAdvisoryComponents@82`.
  - **Internal** `bom@11`, `componentsForRelease@22`.
- [service/advisory-feed.ts](../../../packages/host/src/service/advisory-feed.ts) · 13 lines
  - **Public** `readSignedAdvisories@4`.
- [service/bootstrap.ts](../../../packages/host/src/service/bootstrap.ts) · 77 lines
  - **Public** `LauncherClock@5`, `launcherClock@11`, `systemClock@19`, `availableDiskBytes@21`, `acquireLauncher@26`.
  - **Internal** `now@13`, `monotonic@14`, `wait@15`, `[Symbol.dispose]@42`, `[Symbol.dispose]@51`, `[Symbol.dispose]@58`.
- [service/bundled-release.ts](../../../packages/host/src/service/bundled-release.ts) · 40 lines
  - **Public** `installBundledRelease@5`.
- [service/command.ts](../../../packages/host/src/service/command.ts) · 42 lines
  - **Public** `inspectLinuxRunnerScopes from ./platform/index.ts@5`, `ServiceCommandOptions@7`, `serviceCommand@20`.
- [service/control.ts](../../../packages/host/src/service/control.ts) · 129 lines
  - **Public** `ServiceRequest@3`, `StopItem@15`, `PendingShutdown@34`, `isPendingShutdown@35`, `consumeNotices@105`.
  - **Internal** `stopItem@17`, `DaemonNotice@54`, `notice@60`.
- [service/doctor.ts](../../../packages/host/src/service/doctor.ts) · 977 lines
  - **Public** `HostDoctorSystem@25`, `paymentDoctorRows@140`, `onePasswordDoctorRows@179`, `browserDoctorRows@417`, `hostDoctorRows@571`.
  - **Internal** `readUnit@66`, `missing@72`, `optional@75`, `finding@83`, `unknown@91`, `peerCredential@94`, `releases@101`, `fileOrAppExists@129`, `pathExecutable@354`, `detectDoctorChromium@362`, `inspect@585`, `hostFacts@594`, `manager@658`.
  - **Contracts** `service.versions@111`, `service.versions@119`, `host.clock_skew@629`, `host.clock_skew@632`, `host.clock_skew@636`, `host.sandbox@639`, `host.sandbox@645`, `service.installed@649`, `service.enabled@650`, `service.active@651`, `service.platform@652`, `service.linger@654`, `service.user_manager@654`, `service.launchd_modes@655`, `service.login_items@655`, `service.versions@656`, `service.platform@713`, `service.installed@721`, `service.installed@728`, `service.installed@730`, `service.enabled@739`, `service.enabled@745`, `service.enabled@750`, `service.active@753`, `service.active@759`, `service.active@764`, `service.user_manager@770`, `service.user_manager@772`, `service.linger@782`, `service.linger@784`, `service.launchd_modes@794`, `service.launchd_modes@796`, `service.login_items@807`, `service.login_items@816`, `service.login_items@823`, `service.versions@827`, `host.clock_skew@847`, `host.sandbox@847`, `host.descriptors@863`, `host.descriptors@867`, `host.filesystem@873`, `host.filesystem@877`, `host.git@883`, `host.git@889`, `host.git@896`, `host.git@898`, `host.peer_credentials@907`, `host.peer_credentials@908`, `host.runner_scopes@952`, `host.peer_credentials@966`.
- [service/install-release.ts](../../../packages/host/src/service/install-release.ts) · 81 lines
  - **Public** `releaseDigest@16`, `installNativeRelease@23`.
  - **Internal** `execute@15`, `[Symbol.asyncDispose]@34`.
- [service/install.sh](../../../packages/host/src/service/install.sh) · 215 lines · Standalone or signed update bootstrap. Shell delegates to Perl with an embedded Ruby fallback for macOS signature verification. Follow platform selection, pinned manifest and advisory validation, extraction and version publication.
  - **Internal** `fail@21`, `bytes@22`, `write_file@27`, `digest@35`, `program@39`, `https@46`, `fetch@49`, `private_directory@58`, `sync_dir@65`, `standalone@69`, `target@80`, `base@81`, `home@92`, `manifest@97`, `verified@105`, `SystemEd25519@116`, `tar_list@159`.
- [service/launcher-crash.ts](../../../packages/host/src/service/launcher-crash.ts) · 89 lines
  - **Public** `LauncherRedactor@21`, `createLauncherRedactor@25`, `writeDaemonCrashReport@55`.
  - **Internal** `credentialPatterns@9`, `diagnostic@27`, `uuidv7@40`.
- [service/launcher.ts](../../../packages/host/src/service/launcher.ts) · 430 lines
  - **Public** `LauncherOptions@36`, `runLauncher@329`.
  - **Internal** `supervise@46`, `send@99`, `shutdown@104`, `updateResult@178`.
  - **Contracts** `service.env@59`, `host.sqlite.pre-@253`.
- [service/management.ts](../../../packages/host/src/service/management.ts) · 407 lines
  - **Public** `manageService@103`.
  - **Internal** `absent@26`, `current@29`, `settledStatus@37`, `lock@50`, `[Symbol.dispose]@54`, `installFlags@58`, `recorded@238`.
  - **Contracts** `service.log@341`, `service.log@396`.
- [service/native-archive.ts](../../../packages/host/src/service/native-archive.ts) · 152 lines
  - **Public** `extractNativeArchive@56`, `extractNativeArchiveWithExtras@65`.
  - **Internal** `blockSize@5`, `maxDecodedBytes@6`, `primaryEntryName@7`, `browseEntryName@8`, `zero@10`, `octal@14`, `memberHeader@23`, `extractArchive@75`.
- [service/offline-update.ts](../../../packages/host/src/service/offline-update.ts) · 217 lines
  - **Public** `offlineUpdateWaitSchedule@31`, `applyOfflineUpdate@102`.
  - **Internal** `Options@40`, `terminal@48`, `restoreService@76`.
  - **Contracts** `host.sqlite.pre-@189`.
- [service/platform/command.ts](../../../packages/host/src/service/platform/command.ts) · 68 lines
  - **Public** `CommandResult@5`, `ManagerCommand@6`, `runManagerCommand@15`, `runDiagnosticCommand@40`, `ServiceProblem@48`, `ServiceStatus@61`.
  - **Internal** `execute@13`.
- [service/platform/index.ts](../../../packages/host/src/service/platform/index.ts) · 671 lines
  - **Public** `ManagerCommand@28`, `ServiceStatus@28`, `ServiceTarget@28`, `inspectLinuxRunnerScopes@68`, `inspectRunnerScopes@76`, `createServicePlatform@139`.
  - **Internal** `Options@30`, `managerEnvironment@43`, `runnerScopeSupport@53`, `command@154`, `must@158`, `recordedTarget@165`, `target@191`, `validateSystemTarget@208`, `privileged@221`, `launch@228`, `definition@234`, `writeUnit@240`, `systemctl@289`, `linger@293`, `managerOnline@304`, `managerReady@311`, `unitInstalled@336`, `launchStatus@343`, `inspect@377`, `stop@425`, `start@441`, `removeUnit@453`, `uninstall@462`, `prepare@469`, `retirePrevious@502`, `activate@535`, `repoint@554`, `runnerScope@587`, `status@665`.
  - **Contracts** `host.runner_scopes@90`.
- [service/platform/render.ts](../../../packages/host/src/service/platform/render.ts) · 123 lines
  - **Public** `ServiceTarget@8`, `systemdUnit@28`, `launchdPlist@76`, `sliceLimits@115`.
  - **Internal** `LinuxTarget@6`, `MacTarget@7`, `executable@14`, `systemdPath@20`, `xml@62`.
  - **Contracts** `service.log@83`.
- [service/platform/unit-file.ts](../../../packages/host/src/service/platform/unit-file.ts) · 45 lines
  - **Public** `syncDirectory@14`, `stageUnitFile@20`, `replaceUnitFile@42`.
  - **Internal** `[Symbol.dispose]@16`, `commit@32`, `[Symbol.dispose]@36`.
- [service/prune-releases.ts](../../../packages/host/src/service/prune-releases.ts) · 111 lines
  - **Public** `pruneReleases@38`.
  - **Internal** `retirement@13`, `finishRetirement@18`, `[Symbol.asyncDispose]@45`.
- [service/release-pins.ts](../../../packages/host/src/service/release-pins.ts) · 86 lines
  - **Public** `UnitDefinition@13`, `releasePins@22`.
  - **Internal** `directories@14`.
- [service/release-source.ts](../../../packages/host/src/service/release-source.ts) · 102 lines
  - **Public** `receive@5`, `releaseUrl@59`, `pinnedUpdateOrigin@65`, `pinnedUpdateKeys@68`, `signedBytes@78`, `signedDocument@85`, `readSignedManifest@93`, `nativeReleaseTargets@99`.
  - **Internal** `HUDSON_UPDATE_KEYS@3`, `HUDSON_UPDATE_ORIGIN@4`, `downloadError@12`, `document@41`.
- [service/release-use.ts](../../../packages/host/src/service/release-use.ts) · 15 lines
  - **Public** `leaseRelease@5`.
  - **Internal** `[Symbol.asyncDispose]@14`.
- [service/releases.ts](../../../packages/host/src/service/releases.ts) · 233 lines
  - **Public** `installedBuildId@36`, `installedExecutable@43`, `installedExecutableAsync@52`, `daemonEnvironment@65`, `fetchSignedRelease@111`, `preflightRelease@148`, `SnapshotSpaceError@184`, `prepareSwap@186`, `beginTrial@199`, `isInstalled@225`.
  - **Internal** `run@16`, `releaseDirectory@18`, `verifyReceipt@23`.
  - **Contracts** `host.sqlite@192`, `host.sqlite.maintenance.lock@209`, `host.sqlite-wal@211`, `host.sqlite@213`.
- [service/run.ts](../../../packages/host/src/service/run.ts) · 134 lines
  - **Public** `pointBinary@24`, `ServiceRunOptions@51`, `serviceRun@61`, `runServiceProcess@118`.
  - **Internal** `HUDSON_VERSION@4`, `repoint@72`, `terminate@120`.
- [service/signed-release.ts](../../../packages/host/src/service/signed-release.ts) · 137 lines
  - **Public** `stageSignedRelease@20`.
  - **Internal** `writeBrowse@110`.
- [service/state.ts](../../../packages/host/src/service/state.ts) · 246 lines
  - **Public** `MacMode@22`, `ServiceManager@23`, `UpdatePhase@24`, `PendingUpdate@25`, `ServiceState@39`, `isMacHelperExecutable@56`, `isReleaseVersion@69`, `isServiceState@102`, `readServiceState@132`, `tryLease@153`, `writeServiceState@166`, `copyDatabase@197`, `rollbackUpdate@219`.
  - **Internal** `record@65`, `isPending@73`, `descriptor@138`, `[Symbol.dispose]@142`, `syncDir@148`, `[Symbol.dispose]@163`, `validateDatabase@171`.
  - **Contracts** `host.sqlite.pre-@94`, `host.sqlite.maintenance.lock@160`, `host.sqlite@206`, `host.sqlite.maintenance.lock@229`, `host.sqlite@232`.
- [service/turnover.ts](../../../packages/host/src/service/turnover.ts) · 28 lines
  - **Public** `releaseTurnover@12`.
  - **Internal** `policy@5`.
- [service/update-feed.ts](../../../packages/host/src/service/update-feed.ts) · 180 lines
  - **Public** `FeedHost@20`, `offeredRelease@91`.
  - **Internal** `checkpoint@29`, `rememberFeed@32`, `[Symbol.asyncDispose]@42`, `nativeDescriptor@60`.
- [service/update-policy.ts](../../../packages/host/src/service/update-policy.ts) · 14 lines
  - **Public** `checkReleaseChange@2`.
- [service/update-refusals.ts](../../../packages/host/src/service/update-refusals.ts) · 120 lines
  - **Public** `updateRefusal@30`, `refusalAudit@58`, `saveUpdateRefusal@80`, `deliverUpdateRefusals@92`.
  - **Internal** `rejection@11`.
- [service/verified-update-target.ts](../../../packages/host/src/service/verified-update-target.ts) · 32 lines
  - **Public** `hasVerifiedTarget@13`, `rememberVerifiedTarget@24`.
  - **Internal** `targetPath@5`.

### session/

SSP subscriptions, snapshots, bounded ring, encoding/acks, attention and blob transfer.

- [session/attention.ts](../../../packages/host/src/session/attention.ts) · 112 lines
  - **Public** `HostAttentionItem@3`, `groupedAttention@43`.
  - **Internal** `Cause@7`, `failures@21`, `title@29`, `Container@38`, `isProject@39`.
- [session/blob-part-sender.ts](../../../packages/host/src/session/blob-part-sender.ts) · 117 lines
  - **Public** `BlobPartSender@20`, `BlobPartSender.ack@25`, `BlobPartSender.send@28`.
  - **Internal** `Source@7`, `Output@12`, `wait@68`.
- [session/channel.ts](../../../packages/host/src/session/channel.ts) · 169 lines
  - **Public** `LiveRecipient@12`, `Cursor@13`, `Data@14`, `Update@15`, `ChannelSnapshot@20`, `End@25`, `ChannelWatch@26`, `ChannelSource@34`, `FrameSink@44`, `SubscriptionCommand@51`, `sameView@53`, `sameCursor@60`, `UpdateHistory@70`, `UpdateHistory.constructor@79`, `UpdateHistory.append@83`, `UpdateHistory.#evictOldest@96`, `UpdateHistory.charge@104`, `UpdateHistory.discard@111`, `UpdateHistory.at@117`, `UpdateRing@122`, `UpdateRing.constructor@127`, `UpdateRing.size@130`, `UpdateRing.clear@133`, `UpdateRing.evict@137`, `UpdateRing.after@140`, `UpdateRing.at@150`, `UpdateRing.charge@154`, `UpdateRing.append@159`.
- [session/conversation-channel.ts](../../../packages/host/src/session/conversation-channel.ts) · 156 lines
  - **Public** `RunnerWindow@18`, `RunnerView@24`, `ConversationReader@37`, `ConversationChannel@50`, `ConversationChannel.constructor@53`, `ConversationChannel.open@57`.
  - **Internal** `RunnerPosition@12`, `History@13`, `toCursor@63`, `ready@94`, `cursor@95`, `snapshot@96`, `[Symbol.dispose]@151`.
- [session/host-channel.ts](../../../packages/host/src/session/host-channel.ts) · 329 lines
  - **Public** `HostChannel@67`, `HostChannel.constructor@86`, `HostChannel.#cursor@109`, `HostChannel.#emit@112`, `HostChannel.#flush@123`, `HostChannel.#regroup@167`, `HostChannel.currentContext@189`, `HostChannel.observeContext@193`, `HostChannel.observeSummaries@203`, `HostChannel.put@217`, `HostChannel.auditCheckpoint@245`, `HostChannel.profileUpdated@250`, `HostChannel.signInNotice@254`, `HostChannel.updateContext@258`, `HostChannel.open@270`, `HostChannel.[Symbol.dispose]@318`.
  - **Internal** `encoder@12`, `ChangedThread@13`, `RemovedThread@19`, `version@21`, `visible@24`, `changedFields@27`, `normalizeFactsForDirectory@40`, `directoryContextChanged@57`, `schedule@104`, `write@105`, `stamp@170`, `[Symbol.dispose]@197`, `[Symbol.dispose]@211`, `cursor@281`, `snapshot@282`, `[Symbol.dispose]@309`.
- [session/index.ts](../../../packages/host/src/session/index.ts) · 19 lines
  - **Public** `BlobPartSender from ./blob-part-sender.ts@1`, `ChannelSnapshot from ./channel.ts@3`, `ChannelSource from ./channel.ts@4`, `ChannelWatch from ./channel.ts@5`, `Cursor from ./channel.ts@6`, `End from ./channel.ts@7`, `FrameSink from ./channel.ts@8`, `SubscriptionCommand from ./channel.ts@9`, `Update from ./channel.ts@10`, `ConversationChannel from ./conversation-channel.ts@13`, `ConversationReader from ./conversation-channel.ts@14`, `RunnerView from ./conversation-channel.ts@15`, `RunnerWindow from ./conversation-channel.ts@16`, `HostChannel from ./host-channel.ts@18`, `ChannelPublisher from ./publisher.ts@19`, `PublisherConnection from ./publisher.ts@19`.
- [session/native-compression.ts](../../../packages/host/src/session/native-compression.ts) · 30 lines
  - **Public** `encodeNativeSspBody@10`.
  - **Internal** `finish@19`.
- [session/publisher.ts](../../../packages/host/src/session/publisher.ts) · 465 lines
  - **Public** `ChannelStream@27`, `ChannelStream.constructor@49`, `ChannelStream.canResume@68`, `ChannelStream.watch@77`, `ChannelStream.snapshot@123`, `ChannelStream.encode@152`, `ChannelStream.attach@176`, `ChannelStream.detach@181`, `ChannelStream.#stop@190`, `ChannelStream.end@199`, `ChannelStream.[Symbol.dispose]@203`, `ChannelPublisher@211`, `ChannelPublisher.constructor@226`, `ChannelPublisher.registerSources@230`, `ChannelPublisher.register@239`, `ChannelPublisher.#stream@257`, `ChannelPublisher.connect@315`, `ChannelPublisher.resolveStream@325`, `ChannelPublisher.forgetConnection@328`, `ChannelPublisher.[Symbol.dispose]@331`, `PublisherConnection@341`, `PublisherConnection.constructor@351`, `PublisherConnection.forgetSubscriber@364`, `PublisherConnection.receivesNotice@367`, `PublisherConnection.compression@372`, `PublisherConnection.paused@377`, `PublisherConnection.send@380`, `PublisherConnection.#disconnect@389`, `PublisherConnection.#slow@397`, `PublisherConnection.checkPressure@405`, `PublisherConnection.drain@418`, `PublisherConnection.receive@431`, `PublisherConnection.[Symbol.dispose]@457`.
  - **Internal** `Audience@23`, `emptyDelta@25`, `clear@146`, `[Symbol.dispose]@234`, `[Symbol.dispose]@250`.
- [session/subscriber.ts](../../../packages/host/src/session/subscriber.ts) · 281 lines
  - **Public** `Subscriber@15`, `Subscriber.constructor@33`, `Subscriber.start@38`, `Subscriber.#cancel@42`, `Subscriber.pause@52`, `Subscriber.baselineChanged@56`, `Subscriber.refresh@61`, `Subscriber.#begin@64`, `Subscriber.#snapshot@84`, `Subscriber.#write@133`, `Subscriber.#encodeUpdate@144`, `Subscriber.#available@150`, `Subscriber.update@157`, `Subscriber.ack@196`, `Subscriber.#advance@209`, `Subscriber.#drain@236`, `Subscriber.end@269`, `Subscriber.[Symbol.dispose]@274`.
  - **Internal** `Flight@13`.

### spaces/

Per-space database routing, receipts and isolated SQL read worker.

- [spaces/query-worker.ts](../../../packages/host/src/spaces/query-worker.ts) · 150 lines
  - **Public** `SpaceQueryResult@6`, `IsolatedReadRequest@13`, `IsolatedReadResponse@20`, `executeIsolatedReadQuery@44`.
  - **Internal** `normalizeCellValue@24`, `normalizeRow@36`, `isSpaceQueryWorkerPayload@96`, `runSpaceQueryChild@108`, `stop@110`.
- [spaces/store.ts](../../../packages/host/src/spaces/store.ts) · 744 lines
  - **Public** `SpaceQueryResult from ./query-worker.ts@31`, `SpaceRequestStamp@61`, `StoredSpaceRequestReceipt@66`, `SpaceDatabaseManagerOptions@74`, `SpaceMutateResult@81`, `SpaceInitializeResult@87`, `SpaceDatabaseManager@92`, `SpaceDatabaseManager.constructor@102`, `SpaceDatabaseManager.withSlugLock@109`, `SpaceDatabaseManager.#resolveFilePath@147`, `SpaceDatabaseManager.hasDatabaseFile@165`, `SpaceDatabaseManager.#openSpace@173`, `SpaceDatabaseManager.#inspectTablesTx@221`, `SpaceDatabaseManager.#inspectDatabase@254`, `SpaceDatabaseManager.#queryWorkerEntry@259`, `SpaceDatabaseManager.#runIsolatedReadQuery@267`, `SpaceDatabaseManager.#runChildReadQuery@286`, `SpaceDatabaseManager.#runWorkerReadQuery@394`, `SpaceDatabaseManager.readRequestReceipt@480`, `SpaceDatabaseManager.hasAbandonedCreateReceipt@522`, `SpaceDatabaseManager.inspectTables@546`, `SpaceDatabaseManager.query@558`, `SpaceDatabaseManager.mutate@596`, `SpaceDatabaseManager.initialize@664`, `SpaceDatabaseManager.removeUnlocked@710`, `SpaceDatabaseManager.remove@731`, `SpaceDatabaseManager.[Symbol.asyncDispose]@735`.
  - **Internal** `DEFAULT_QUERY_LIMIT@33`, `MAX_QUERY_LIMIT@34`, `DEFAULT_QUERY_TIMEOUT_MS@35`, `WORKER_TERMINATE_GRACE_MS@36`, `ENSURE_SPACE_REQUESTS_TABLE_SQL@37`, `OpenSpaceEntry@39`, `buildChildEnv@44`, `decodeIsolatedResponse@55`, `killAndAwaitChild@325`, `terminateChild@334`, `stopAndAwaitWorker@401`, `terminateWorker@426`.
  - **Contracts** `CREATE TABLE IF@37`.

### store/

Host writer worker, per-file queues, project and audit commands, projections and SQL ports.

- [store/audit-port.ts](../../../packages/host/src/store/audit-port.ts) · 192 lines
  - **Public** `AuditPoint@7`, `AuditStorageEvent@8`, `serveAuditPort@23`, `workerAuditPort@114`.
  - **Internal** `ToDaemon@11`, `ToStore@19`, `closed@37`, `[Symbol.dispose]@107`, `send@120`, `now@141`, `monotonic@142`, `sleep@143`, `setTimer@144`, `[Symbol.dispose]@149`, `time@157`, `sign@161`, `replay@179`, `report@182`, `committed@185`, `[Symbol.dispose]@188`.
- [store/catalogue-checkpoint.ts](../../../packages/host/src/store/catalogue-checkpoint.ts) · 68 lines
  - **Public** `maintainCatalogueWal@8`.
  - **Internal** `idleMs@5`, `checkpointPages@6`, `idle@27`, `stop@41`, `transaction@51`, `close@59`, `discard@63`.
- [store/committed-summaries.ts](../../../packages/host/src/store/committed-summaries.ts) · 34 lines
  - **Public** `DeliveryProjection@6`, `attachCommittedSummaries@8`.
- [store/hire-catalogue-port.ts](../../../packages/host/src/store/hire-catalogue-port.ts) · 80 lines
  - **Public** `HireCatalogueQuery@7`, `lookupHostHireCatalogue@10`, `serveHostHireCatalogue@55`.
  - **Internal** `Reply@8`.
- [store/host-sql.ts](../../../packages/host/src/store/host-sql.ts) · 143 lines
  - **Public** `writerSql@10`, `serveWriterSql@84`.
  - **Internal** `Statement@5`, `Command@6`, `Reply@7`, `interrupted@8`, `runTransaction@15`, `rollback@35`, `execute@42`, `run@56`, `get@57`, `all@59`, `transaction@79`, `readTransaction@80`.
  - **Contracts** `CREATE TEMP TRIGGER hudson_record_enqueue@105`, `CREATE TEMP TRIGGER hudson_account_view_changed@109`, `CREATE TEMP TRIGGER hudson_record_memory_dirty@116`.
- [store/index.ts](../../../packages/host/src/store/index.ts) · 948 lines
  - **Public** `SqlStep from ./messages.ts@53`, `StepResult from ./messages.ts@53`, `StoreOperation from ./messages.ts@53`, `StoreRow from ./messages.ts@53`, `StoreTarget from ./messages.ts@53`, `StoreBackpressureError@59`, `StoreBackpressureError.constructor@63`, `HostStoreWorker@69`, `HostStoreWorker.observeTraceBatches@73`, `HostStoreWorker.observeProjectWrites@84`, `HostStoreWorker.observeRecordWrites@90`, `HostStoreWorker.observeProject@102`, `HostStoreWorker.bindRemoteHireCatalogue@124`, `HostStoreWorker.constructor@137`, `HostStoreWorker.#releaseCapacity@184`, `HostStoreWorker.#flushWrites@191`, `HostStoreWorker.#send@210`, `HostStoreWorker.observeAuditCheckpoints@240`, `HostStoreWorker.observePolicyEvidence@249`, `HostStoreWorker.notePolicyEvidence@257`, `HostStoreWorker.openPolicyAudit@261`, `HostStoreWorker.recorderHealth@308`, `HostStoreWorker.inferenceAuditReceipt@315`, `HostStoreWorker.auditReceipt@318`, `HostStoreWorker.appendInferenceAudit@325`, `HostStoreWorker.purgeAudit@336`, `HostStoreWorker.auditBundle@343`, `HostStoreWorker.auditHostedSearch@353`, `HostStoreWorker.auditCapability@359`, `HostStoreWorker.auditBroker@365`, `HostStoreWorker.#writeBrokerAudit@371`, `HostStoreWorker.auditOrganisation@382`, `HostStoreWorker.auditLifecycle@392`, `HostStoreWorker.publishOwnerPolicyAudit@402`, `HostStoreWorker.recordOwnerAccess@407`, `HostStoreWorker.appendPolicyAudit@415`, `HostStoreWorker.flushPaymentReceipts@424`, `HostStoreWorker.readOwnerAudit@431`, `HostStoreWorker.latestPolicyAudit@438`, `HostStoreWorker.projectProvisionTarget@445`, `HostStoreWorker.recordSql@481`, `HostStoreWorker.hostSql@494`, `HostStoreWorker.policySql@497`, `HostStoreWorker.#sql@500`, `HostStoreWorker.inspectCommand@508`, `HostStoreWorker.writeTraceBatch@520`, `HostStoreWorker.stageBundleTraces@537`, `HostStoreWorker.readTraceQuery@547`, `HostStoreWorker.closedSummary@554`, `HostStoreWorker.inspectLockedThreadCreation@561`, `HostStoreWorker.mirrorSuspensions@578`, `HostStoreWorker.runnerLock@585`, `HostStoreWorker.runnerReceipt@592`, `HostStoreWorker.changeRunnerReceipt@599`, `HostStoreWorker.setRunnerAdmission@605`, `HostStoreWorker.readServiceState@611`, `HostStoreWorker.publicProfiles@617`, `HostStoreWorker.open@623`, `HostStoreWorker.release@628`, `HostStoreWorker.admitDelivery@633`, `HostStoreWorker.deliveryReceipt@640`, `HostStoreWorker.apply@655`, `HostStoreWorker.submit@672`, `HostStoreWorker.nativeAccount@676`, `HostStoreWorker.submitAccount@688`, `HostStoreWorker.submitAccountOwned@691`, `HostStoreWorker.initializeAccount@707`, `HostStoreWorker.readAccount@744`, `HostStoreWorker.publishProjectOutcome@750`, `HostStoreWorker.publishRecordOutcome@753`, `HostStoreWorker.submitOwned@761`, `HostStoreWorker.restoreProject@773`, `HostStoreWorker.projectShells@792`, `HostStoreWorker.projectDirectory@802`, `HostStoreWorker.readProjectPage@808`, `HostStoreWorker.projectSnapshot@820`, `HostStoreWorker.projectSnapshotAt@823`, `HostStoreWorker.snapshotProjectMove@829`, `HostStoreWorker.verifyProjectMoveCopy@846`, `HostStoreWorker.installProjectMove@858`, `HostStoreWorker.holdProjectMove@866`, `HostStoreWorker.releaseProjectMove@871`, `HostStoreWorker.hireCatalogue@879`, `HostStoreWorker.readRecord@886`, `HostStoreWorker.read@897`, `HostStoreWorker.metrics@916`, `HostStoreWorker.#close@923`, `HostStoreWorker.[Symbol.asyncDispose]@930`, `SourceRelease@937`.
  - **Internal** `Waiter@55`, `requestWindow@57`, `[Symbol.dispose]@78`, `[Symbol.dispose]@93`, `[Symbol.dispose]@110`, `[Symbol.dispose]@127`, `accept@144`, `fail@171`, `[Symbol.dispose]@243`, `[Symbol.dispose]@252`, `[Symbol.asyncDispose]@294`, `run@450`, `reconcile@473`, `send@474`, `sourceRelease@938`.
  - **Contracts** `account.op@681`.
- [store/messages.ts](../../../packages/host/src/store/messages.ts) · 366 lines
  - **Public** `OwnerAccessAudit@26`, `RunnerLockQuery@39`, `RunnerReceiptChange@40`, `RunnerAdmissionStamp@51`, `ProjectFence@59`, `RecordFence@60`, `AccountReceipt@61`, `LocalAccountRequest@64`, `ProjectRestore@74`, `ProjectRead@76`, `AccountBootstrap@81`, `AccountRead@82`, `WorkerTraceBatch@83`, `TraceQuery@86`, `StoreTarget@95`, `StoreRow@96`, `SqlStep@97`, `StepResult@103`, `StoreOperation@104`, `CreationInspection@110`, `ClosedSummaryQuery@113`, `OwnerAuditRead@114`, `RecorderHealth@118`, `StoreCommand@122`, `Request@252`, `StoreReply@253`, `Response@356`.
  - **Internal** `ReadOptions@75`.
  - **Contracts** `account.op@68`, `account.read@68`, `audit.query@115`, `audit.explain@116`, `audit.checkpoints@117`.
- [store/policy-audit.ts](../../../packages/host/src/store/policy-audit.ts) · 255 lines
  - **Public** `openPolicyAuditFile@23`.
  - **Internal** `checkpointCommitted@44`, `configure@45`, `notice@46`, `availableBytes@75`, `append@78`, `replay@96`, `notice@108`, `offer@116`, `publish@129`, `purge@135`, `receipt@140`, `appendInference@141`, `operation@157`, `ownerAccess@189`, `flush@223`, `read@227`, `receive@236`, `latest@243`, `[Symbol.asyncDispose]@251`.
  - **Contracts** `policy.sqlite@45`, `audit.checkpoints@230`, `audit.query@232`.
- [store/project-move-install.ts](../../../packages/host/src/store/project-move-install.ts) · 99 lines
  - **Public** `InstallProjectMove@21`, `installProjectMoveStorage@29`.
  - **Internal** `syncProjectDirectory@13`.
- [store/project-provision.ts](../../../packages/host/src/store/project-provision.ts) · 84 lines
  - **Public** `ProvisionCall@8`, `ProvisionInput@9`, `ProvisionResult@16`, `provisionReservedProject@19`.
  - **Internal** `ProjectDatabase@17`, `transaction@72`.
- [store/server-audit.ts](../../../packages/host/src/store/server-audit.ts) · 157 lines
  - **Public** `PolicyAuditHandle@6`, `PolicyAuditCommand@10`, `StoreAuditContext@34`, `isPolicyAuditCommand@43`, `handlePolicyAuditCommand@68`.
- [store/server-project.ts](../../../packages/host/src/store/server-project.ts) · 214 lines
  - **Public** `ProjectStoreCommand@13`, `StoreProjectContext@31`, `isProjectStoreCommand@45`, `handleProjectStoreCommand@64`.
  - **Internal** `ProjectStorage@10`, `Tx@11`, `transaction@82`, `transaction@163`, `readTransaction@163`, `now@168`, `monotonic@169`, `setTimer@170`, `sleep@171`.
  - **Contracts** `project.sqlite@79`.
- [store/server.ts](../../../packages/host/src/store/server.ts) · 978 lines
  - **Public** `serveHostStore@445`.
  - **Internal** `ProjectStorage@50`, `accountCatalogueBindings@51`, `catalogueBindings@52`, `project@53`, `operations@54`, `accountOperations@55`, `projectStorage@57`, `port@61`, `home@62`, `lifetime@63`, `ownedDatabase@66`, `close@74`, `openFile@77`, `openDatabase@98`, `close@112`, `projectStorageMessage@130`, `failure@141`, `acknowledge@154`, `reject@157`, `Write@161`, `Tx@170`, `executeSteps@172`, `receiptResults@194`, `apply@200`, `transaction@213`, `checkRecordHome@227`, `applyWrite@254`, `committedSummariesModule@281`, `WriteGroup@285`, `QueuedWork@286`, `FileQueue@288`, `FileQueue.constructor@297`, `FileQueue.enqueue@302`, `FileQueue.#schedule@307`, `start@311`, `FileQueue.#insert@326`, `FileQueue.#next@331`, `FileQueue.write@344`, `FileQueue.active@423`, `FileQueue.flush@432`, `FileQueue.close@439`, `closePolicyAudit@452`, `releaseFile@462`, `evictIdleProjectHandles@473`, `closeFiles@490`, `file@498`, `readHireHost@521`, `roleCatalogue@535`, `hireTemplateLookup@536`, `directorySources@544`, `transaction@564`, `readTransaction@573`, `directory@585`, `transaction@591`, `readTransaction@592`, `terminate@605`, `receive@618`, `getPolicyAudit@767`, `setPolicyAudit@768`, `getOperations@784`, `getAccountOperations@788`, `enqueueFile@793`, `flushFile@794`.
  - **Contracts** `audit.sqlite@119`, `account.sqlite@124`, `project.sqlite@127`, `messages@131`, `account.sqlite@546`, `project.sqlite@550`, `project.sqlite@558`, `policy.sqlite@589`, `account.sqlite@648`, `project.sqlite@706`, `account.sqlite@715`, `project.sqlite@716`.
- [store/spend-audit.ts](../../../packages/host/src/store/spend-audit.ts) · 71 lines
  - **Public** `publishSpendAudit@23`.
  - **Internal** `settlement@5`.
- [store/suspension-mirror.ts](../../../packages/host/src/store/suspension-mirror.ts) · 104 lines
  - **Public** `mirrorSuspensions@14`.
  - **Internal** `projectBinding@9`, `previousRevision@99`.
  - **Contracts** `thread.lock@67`.
- [store/trace-file.ts](../../../packages/host/src/store/trace-file.ts) · 68 lines
  - **Public** `openTraceFile@11`, `traceDiagnostics@26`, `droppedTraceSpans@31`, `writeTraceBatch@34`, `readTraceQuery@54`, `stageBundleTraces@62`.
  - **Internal** `Diagnostics@8`, `readers@9`, `close@21`, `now@55`.
- [store/worker.ts](../../../packages/host/src/store/worker.ts) · 6 lines · Receives the worker bootstrap message and starts serveHostStore.
  - **Internal** `release@3`, `{ serveHostStore }@5`.

### supervise/

Process identity acquisition, worker and bounded stderr buffer.

- [supervise/identities.ts](../../../packages/host/src/supervise/identities.ts) · 81 lines
  - **Public** `ProcessIdentityReader@8`, `ProcessIdentityReader.read@15`, `ProcessIdentityReader.#wake@66`, `ProcessIdentityReader.[Symbol.asyncDispose]@71`.
  - **Internal** `requestWindow@6`, `failed@42`.
- [supervise/identity-worker.ts](../../../packages/host/src/supervise/identity-worker.ts) · 23 lines · Reads process identities for the owning supervisor.
  - **Internal** `port@4`.
- [supervise/output.ts](../../../packages/host/src/supervise/output.ts) · 27 lines
  - **Public** `StderrTail@3`, `StderrTail.append@8`, `StderrTail.text@16`.
