# 13 · One project across machines

[Agent picker](12-agent-picker.md) · T3 tool study · [Mission ownership](11-delegation.md) · [Acceptance](07-delivery.md)

**Keep talking to the same PM while work runs elsewhere.** Each machine contributes the agents, files and tools available there. The orchestrator selects the destination and follows each run. The Inbox groups the result by the decision a person can make.

## The interaction

“Build it on the Studio Mac and have Opus check it on the laptop.”

The PM keeps the goal and requested destinations. The orchestrator returns a Team line under that reply.

**Build** · 4 Gemini · Studio Mac → **Review** · 2 Opus · Laptop

When the machines and profiles are ready and the work is authorized, execution begins. The PM stays available. The laptop can show “3 of 4 ready” without streaming the other Mac’s transcript. The reviewers receive the agreed integrated version when available. A person on a third device can inspect the same outcome if authorized.

| Person’s intent | What moves | What stays put |
|---|---|---|
| Open on my phone | Authorized view, reading position and current state | The running work and its existing host |
| Run the builders on the Mac | Minimal briefs, authorized inputs and references to the intended version | The PM conversation, mission owner and other assignments |
| Ask the reviewer there | A question addressed to the exact remote assignment through the orchestrator | Other workers and the main composer’s recipient |
| Move this work to the laptop | An explicitly authorized, resumable transfer of ownership, required context and eligible edits | Account credentials, other missions and unrelated local files |

Opening a surface never moves a job. Sending a task to another machine does not relocate the PM. Moving the mission requires a separate explicit intent and one authoritative owner at a time.

### Machine controls

Default to the project’s current execution host for work available there. In the stage picker show **This Mac**, enabled named machines and **Automatic**. Always show the chosen remote machine next to the stage. On a review device use a stable label such as “Studio Mac” in place of a relative name that could change meaning. Keep a local-only setup uncluttered.

**Automatic** can use only hosts allowed for this project and objective. Apply explicit machine, model, harness, account, scope and version requirements first. Prefer data locality and existing valid sessions. For equivalent choices consider [reported quota on eligible profiles](15-conversations.md#choosing-a-connection), current queue, available memory, free disk and signs of CPU, memory, I/O or disk pressure. Never move an accepted job just because another host is quieter. Never infer spare capacity from missing measurements. If a choice changes the payer, audience or available work, ask about that specific difference.

Select a stage to see the destination project, connection, worker count, progress, verified input version, last update, own pending questions and actual results. Keep machine load and technical diagnostics one level deeper. Show status text only when useful.

- **Studio Mac is offline. Last update 10:14.** Keep the last verified state and reconnect automatically. Say whether other work continues. A loss of contact is not a failure receipt.
- **The laptop has an earlier dashboard.** Offer to send the approved version or select a host that already has it. Never review the wrong files.
- **Work account needs to reconnect on Studio Mac.** Open the connection action on the correct host. Retain the stage and its approved inputs. Do not request a password or pairing code in the conversation.
- **Stop requested · Waiting for Studio Mac.** Preserve this state across restarts until the remote stop or a terminal outcome is known. A permission refusal remains visible.

## What T3 actually does

The tool study records the live shape and test runs. The following details came from the local T3 code.

1. The parent asks for a destination environment. T3 forwards calls with the caller’s constraints. A link has a separate access ceiling and expiry. The destination owns its project IDs and agent catalog.
2. In RemoteDelegation.resolveRemoteProject, an explicit destination project wins. Otherwise T3 compares canonical repository identities over paginated remote projects. Zero or multiple matches need a specific project. Folder names are insufficient. Remote delegation uses the destination checkout.
3. RemoteDelegation.resolveRemoteInstance asks the peer for its providers. It verifies driver and instance compatibility, favors a matching inherited instance among eligible candidates and can choose the first eligible driver instance. A different instance needs an explicit model when none can be inherited. Hawk must preserve the named payer and resolve ambiguous accounts explicitly.
4. T3 creates a thread on the destination with a stable request key and delegatedFrom. The origin records its own task with remoteChild, including destination environment, thread and run when available. The child runs there. The source follows the specific result and can resume following open tasks after restart.
5. A follow-up can reuse a thread but have its own run. T3 follows dependent work and distinguishes pending, started and terminal results. Its tests cover later unrelated replies, older peers, cancellation while disconnected and recovery. A separate handoff service packages and imports a move and records a confirmation state before a potentially lost acknowledgment.

## Hudson implementation contract

Extend [mission peers](../../packages/host/src/mission-peer.ts), [bridge](../../packages/host/src/mission-bridge.ts), [mission routing](../../packages/project/src/mission-routing.ts), [movement](../../packages/host/src/mission-move.ts), [carry](../../packages/host/src/mission-carry.ts), [thread protocol](../../packages/protocol/src/ssp/thread.ts) and [Inbox projection](05-system.md). Use Hudson’s own host and Home identities. Keep external profile references separate from native inference profiles. The following are proposed capabilities, not an assertion that Hawk already implements them.

Hawk verifies [account enrollment](../../packages/host/src/enrollment.ts), the project’s signed peer configuration and the operation grant. T3’s pairwise links are reference behavior. In Hawk read-only access and expiry belong to a scoped grant. Removing membership invalidates the route. A matching repository, account label or discovery result confers no right to act.

The current owner-client bridge can go idle after 20 seconds. A closed view can leave a local worker running while its result cannot travel. Qualify direct signed peer transport or a persistent authenticated host relay for unattended coordination. For a bridge-only path show **Needs an open connection** before relying on it, persist pending delivery and show **Waiting for connection** on loss. Reattach by cursor without starting again. An awake worker cannot start a dependent stage on behalf of an unreachable coordinator.

Keep [peer envelopes](../../packages/protocol/src/executive.ts) within 128 KiB including signatures and encoding. The inline mission publish path accepts at most 16 KiB of file bytes. Use encrypted, resumable [part transfer](../../packages/host/src/move-parts.ts) or an equivalent scoped blob path for larger evidence and change sets. Pass only a manifest ID, size, expiry, audience, content digest and part hashes through the control channel. Check receiver rights, capacity and digest before exposing the result. Drop incomplete or revoked transfers and expire temporary parts. Transferring an artifact never initiates an ownership move.

| Capability | Request | Required result |
|---|---|---|
| Discover machines | Account, project, actor and optional host | Stable host ID, approved label, reachability, last successful contact, project grant rights and expiry, capability revision and optional load with sample time. |
| Find agents | Host, destination project, allowed role, query, optional harness and instance, page cursor | Eligible instances, model slugs, supported options, defaults, favorites, permitted launch types, constraints and continuation. Never return a remote environment or directory dump. |
| Find work | Authorized host set, project, query, state filters, include workers and per-host cursor | Parent outcomes with matching snippets and exact source links. Report covered and unavailable hosts. Expand a hit for its assignment, child thread and relevant run. |
| Read context | Host, thread, run or item, view, cursor, character offset and limit | Bounded messages or activity, author, source, revision, completeness, next position and continuation. Summary first. Explicit reads for deeper evidence. |
| Delegate | Objective, mission generation, assignment, attempt, request key, destination host and project, profile generation, model plus options, input digest, scoped grant, deadline and return criteria | Remote acceptance or precise refusal. Bind worker thread, run, actual target, local task ID and both directions of lineage. |
| Follow | Assignment, remote run, sequence and expected generation | Stage state, whether dependent work remains, current question or permission reference, return digest and actual usage when known. Resume from the last acknowledged event. |
| Interact | Assignment, attempt, current pending request ID or run, expected revision, action and command ID | Accepted, already answered, queued, applied, refused, stale or uncertain with the precise scope. Keep reply, steer, cancel, permission and new work distinct. |
| Move ownership | Mission, current owner and epoch, target, approved manifest, stable transfer ID, recovery checkpoint | Destination readiness, durable import receipt, new owner epoch and continuation. Retain a route from the former location. |

Expose discovery, scoped queries and [peer conversation controls](15-conversations.md#tools-for-native-orchestrators) to the orchestrator. The PM sees project-facing capability summaries, material changes and evidence by reference. A worker can ask about its own assignment and submit results. A remote delegate never inherits the owner’s entire machine directory or access to every other peer.

### Search that works with a dozen agents

**Find a model** searches the permitted catalogs for the current project. **Find work** starts with the current project, with explicit expansion to all accessible projects, machines, closed items and worker runs. Search “Marketing behind” across subject, project, named people, work references and allowed message text. A result says which project and source matched, shows a short matching passage and opens the exact passage beside its decision. Back restores query, filters, focus and scroll.

Use the same authorized query for a person and the orchestrator, narrowed to each actor’s scope. An agent can first list by project, status, host and parent, search for a decision, then read only the matching item and surrounding messages. Group by logical outcome across hosts. Preserve every matching worker under the parent even when general thread search excludes children. Search workers by assignment ID or source directly. Do not let background activity count as human recency.

Rank exact subject and work references first, then relevant human decisions and content. Show local results immediately and merge remote batches at a stable boundary. Keep focus fixed while results arrive. “No results on Laptop · Studio Mac offline” must never become an unqualified empty state. Mark partial coverage and provide a retry. Clear revoked excerpts and derived counts immediately. Never pass thread search snippets to workers as authoritative instructions.

### From launch to verified result

1. **Resolve on the destination.** Bind the workspace by Home/project identity and verify the actual source revision, required local changes, supported tools and exact signed-in profile. A matching repository name or commit alone cannot prove uncommitted work is present. For a project without a Git remote, use its explicit project binding and content manifest. Never clone or copy a workspace as an implicit side effect.
2. **Protect the inputs.** Authorize each crossing. Transfer only referenced inputs through a scoped, expiring mechanism. Verify size and digest on arrival. Keep private drafts, host secrets, raw provider sessions and unrelated transcripts local. Workers in separate checkouts return attributable change sets to a single authorized integrator. Disjoint files still require a combined check.
3. **Admit once.** Persist the origin intent before sending it. The target verifies the authenticated peer, membership, account, current mission generation, profile, budget, allowed operations and assignment scope, applying the most restrictive rights. Deduplicate by requesting Home, mission generation, assignment and attempt. The same request with changed terms fails. Persist the acceptance and run reference before acknowledging. A dropped reply reconciles by key before any new launch.
4. **Follow the right run.** Bind each event to origin task, destination host, thread, run, attempt and sequence. Ignore repeats. On a gap request a snapshot from the last accepted cursor. A queued turn has not started. A completed provider turn with dependent work is still in progress. Preserve requested and executed model separately. Never use the latest unrelated message as the result. Require evidence for the agreed artifact version.
5. **Bring questions home.** A remote worker’s ordinary question goes to the owning mission. The orchestrator answers within scope or asks the PM. A typed permission travels through its original approver path with destination and exact terms visible. An answer returns to that specific request. Deduplicate the one visible ask even when two devices are open.
6. **Recover without duplication.** Reattach to open assignments on restart. Keep cancellation intent durable and retry delivery when reachable within authority. If authority expires, offer the matching recovery. Never report cancellation merely because the local view closed. After a generation change late evidence is historical. A replacement writer needs proof the old writer stopped or lost write authority. A timeout alone is insufficient.
7. **Integrate and settle.** Verify returned artifact references, reconcile conflicts, run checks on the combined result, then send the same digest to every required reviewer. Send one verified outcome or unresolved decision to the PM. If the initiating laptop sleeps, a worker can continue within its local grant. New stages require a reachable authoritative orchestrator. Show **Waiting for coordinator** when that authority is unavailable.

Use Hawk’s [mission move](../../packages/host/src/mission-move.ts) and [placement arbiter](../../specs/tla/README.md) for an explicit move. Check destination eligibility, freeze new admissions, checkpoint pending work and let the destination verify the staged snapshot. Verification alone grants no write authority. The source releases before commit. Route to the new owner only after the arbiter settles activation. On lost replies reconcile by stable transfer ID against Home. A cancellation after Begin restores the source at the advanced epoch. Fence old sends even when the same machine resumes. Existing remote assignments keep their identity and reconnect after revalidating the new owner and grant. Do not claim that moving the view moved a live provider session.
