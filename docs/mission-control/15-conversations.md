# 15 · Talking to the people and agents doing the work

[PM and orchestrator](11-delegation.md) · [Profiles](12-agent-picker.md) · [Machines](13-machines.md) · T3 observations · [Returning to Inbox](14-return.md)

**“Ask the team working on billing whether annual plans are ready. If they are, start a thread for the pricing page. Keep the current prices.”**

The PM understands what “ready” and “current” mean for this project. The orchestrator locates the billing conversation, asks its orchestrator for the relevant answer and follows the dependency. If the condition holds, it starts a separately addressable pricing mission with its own native orchestrator. The PM can reply “Billing confirmed annual plans for existing customers. New signups still need a check, so I’ve held the pricing page.” If billing later confirms both, the orchestrator can satisfy the condition and start the thread once. The PM links it in the same conversation.

An unambiguous unconditional **“Start a thread for the pricing page”** creates it immediately within the current project and authority. Give the person a live title link and leave them where they were. An ordinary task can stay inside its mission. Creating a worker, opening a conversation, starting an independent mission and moving work to another machine have different consequences.

## One click into the stream

The existing source mark on a row is a separate button. The subject opens the decision. An individual mark opens that source’s **Chat** at the turn behind the item. A shared stage mark opens the [named participant list](09-team.md#what-arrives-in-mission-control) at that stage. A combined PM recommendation always leads back to the PM. Give the mark a 32 pixel hit target on desktop and 44 on touch without changing row height or nesting buttons. Show a subtle background on hover, an inset focus ring and a label like **Chat with Opus · Review on Studio Mac**. Support Tab, Space and Return. Never use logo recognition as the sole clue.

A combined result bears the PM’s mark. It opens the PM at the recommendation. **Team** exposes the orchestrator and each contributor with their own marks. A human face opens the person’s authorized discussion. Neither an arbitrary last speaker nor a background event can change where a focused control sends you.

On a wide window use the existing detail pane. On a narrow window push a full-width chat. Use the same transcript, selection, attachments, search, inline questions, activity disclosure, composer and stop behavior as ordinary agent chat. Avoid a second transcript implementation. Keep a single back control named for the originating decision.

- Show the participant’s name, role, real connection and live state. Include machine and account when relevant and permitted. Link the assignment and evidence. Show live public messages and concise tool activity, never hidden reasoning, secrets or another participant’s unsent drafts.
- Start at the cited turn with a quiet highlight and **Jump to live** when newer work exists. Follow while pinned to the bottom. Reading earlier messages or selecting text pauses scrolling. Use a compact new-message button. Stream reconnects continue from the last sequence, suppress duplicate fragments and identify gaps.
- The composer says **Message Opus · Review**. Normal send addresses that session. A submitted message is attributed to the person, routed by the owning orchestrator, and appears once in the same transcript. No PM rewrite or manual relay. Delivery, acceptance and reply are different states. The PM composer and its unsent draft stay unchanged. **Message** stays within the current assignment. The adjacent **Change plan** sends the person’s words to the PM through the orchestrator without first injecting them into the worker session. No extra classification call decides where a message goes. A worker encountering a broader request refers it to the orchestrator. Only a new authorized plan can change its allowed writes or publication rights.
- For a busy agent expose **Send now** when steering is supported and **Send after this turn**. Show queued text in place with Edit and Cancel until accepted. If live steering is unavailable, disclose the queue before sending. Where a harness cannot continue the exact session, offer a clearly linked follow-up. A read-only conversation says who can answer. Never silently address a different agent.
- During an independent review, a message supplying another verdict or changing the reviewed artifact can compromise the result. Until an independent verdict is sealed, accept only scoped evidence clarifications via the orchestrator. Hold free-form reviewer chat, peer verdicts and queued messages for after the verdict. Explain this constraint before the person types. Offer to send after the verdict or start a separate discussion. Recheck the assignment and artifact at delivery. If independence was lost or the base changed, preserve the old record and require a fresh independent verdict for the current work. A simple clarification does not automatically invalidate a review. Keep approvals on their original controls.
- Back or Escape restores the row, scroll offset, draft and exact focus. Closing chat leaves the agent running. If access is revoked, remove stale content, stop the stream and disable unsent delivery. Do not expose even a cached snippet to another account.

## Explore with the person doing the work

[Explore](17-leading.md#walk-me-through-the-cottage) opens a bounded exchange at the source. Show the contributor, current objective and scope of the discussion. Let both sides point at a named detail, sketch, compare generated alternatives with actual results and challenge the interpretation. Keep live steering a separate explicit action. Never fall back silently to sending an exploratory message into a live execution turn. Offer a direct return to the originating brief from any depth.

## From a conversation to a working draft

For [the import design](16-decisions.md#from-the-inbox-to-an-idea-of-my-own), select a paragraph and ask the PM about the duplicate. Show which passage and example the PM can see before sending. Return a proposed change against that paragraph with a link back to the exchange. The owner can edit, keep part, decline or compare another trial. Show the last saved version when offline. If the base moved, keep both versions available within current rights. Accepting text changes the draft only. Ask explicitly before redirecting running work.

## Change direction without starting over

“Actually, leave pricing alone. Just fix the date.” The PM acknowledges the changed objective. The orchestrator fences incompatible queued work at the authoritative Home before admitting further writes, updates the relevant mission and sends the correction to affected workers. Show an immediate, truthful line such as **Date fix continuing · Waiting for Studio Mac to stop pricing**. Unrelated work continues.

At admission record the base digest, permitted paths and pre-existing edits. If a driver cannot steer or cancel one tool, offer queue or stop the attempt and wait for its actual receipt. Before a replacement writer starts, compare the resulting files with that baseline and the worker’s isolated changes. Retain partial patches separately. Integrate only verified, still-authorized changes. Quarantine ambiguous overlaps for resolution. Never reset a shared checkout or overwrite concurrent edits.

Keep valid outputs and matching checks. Freeze superseded decisions and unsent commands at their original revision. Revalidate affected approvals, pending questions and review evidence against the new target. A late result stays linked to its old attempt. A completed external effect needs its own remedy. If prices already changed, surface that fact and the available recovery now. “Stopped” never promises that earlier effects were undone.

For “pause this” retain the objective and checkpoint, block new work and record which actions are still in flight. For “stop this review” target that review only. For “stop the whole project” explain the affected missions if scope is unclear. Resume continues from the latest verified state after rechecking authority, files, binding and any unresolved effect. Starting after a terminal stop creates a linked new run. Reopening a panel changes nothing about execution.

## Tools for native orchestrators

These are proposed Hawk operations. Borrow the small composable requests of the T3 study. Extend existing mission and thread services. Do not expose machine-wide administration to a PM or let a worker take control of its parent.

**Addressing.** Resolve a target as hostId, projectId, threadId and, where applicable, missionId, generation, runId and attempt. Return a stable authorized link, human title, current owner, revision and allowed actions. A title, display name or model slug is a search term. It cannot authorize a write. Default to the current project, expand explicitly to permitted projects and machines. Resolve a moved target through its current owner and bind writes to the settled placement epoch, including after a cancelled move. Hold sends during transfer and reconcile prior receipts before retry. Preserve the user’s link and verify identity again before a mutation.

| Proposed operation | Useful inputs | Observable result |
|---|---|---|
| thread_find | Optional query, scope, state, includeClosed, includeWorkers, sinceMs, untilMs, cursor, limit | List without a query. Otherwise search titles and authorized messages. Return matched source, dated excerpt, parent, state, current run, last change, continuation and scope gaps. |
| thread_read | Address, messages or activity, run, item, before or after position, text offset, limit | Attributed items with source links, time, revision, partial indicators and continuation. Reading does not consume a question or mark it seen for a person. |
| thread_send | Address, message, mode auto/steer/queue, optional replyTo and scoped references | A stable message ID and actual delivery mode. Auto may start an idle turn, steer a supported active run or queue. Never restart or interrupt implicitly. |
| thread_start | Project, host preference, title, objective, relevant context, success conditions, constraints, optional dependencies and named team | Independent mission, orchestrator, thread link and first run receipt or an explicit pending state. No implicit copy of the caller’s transcript. |
| thread_queue | Address, list or edit/cancel/promote, queued item ID and expected version | Current ordered items or a receipt. A concurrent start returns the actual run. Never issue a second send to compensate. |
| thread_control | Address, pause/stop/resume, target scope, expected run and revision, optional correction | Effective scope and running, pausing, paused, stopping, stopped, resumed, denied or unconfirmed state. Return a new run reference when applicable. |
| thread_wait | Address, run, after sequence, optional wait for dependent work or requested output, timeout | Wake on reply, required input, terminal evidence or timeout. A timeout leaves work running. A turn ending before children finish is insufficient for a final answer. |
| thread_request | Address, list/read/answer, exact request ID, answer and expected version | Current questions, permitted answer or stale status. A request for human permission can be surfaced and linked, never answered as a human by a peer. |

A permitted orchestrator may choose any useful combination within its seat. A direct thread link can go straight to the target. A request to ask a question grants no authority to stop the other team. Request only material disambiguation, for example **Billing in Shop or Billing in Accounts?** Never conclude “there is no such thread” from an incomplete peer search. Include worker-only results when directed to that worker. Leave the ordinary directory uncluttered.

### Which seat can act

Follow the [executive boundaries](../executive-agent-stack/03-adr-amendments.md). Chief and PM hold conversations and convey an authenticated owner submission or applicable standing authority. Neither mints credentials. Account Ops mediates discovery across projects. Each destination Home checks its own project policy and issues its own short-lived, audience-bound grant for the permitted operation. The origin grant never works as a destination credential. Apply the intersection of both audiences on the return. Revocation or unreachable Home means partial coverage or held delivery.

- **Find, read and wait** use the granted scope. Mission owns waits and the follow-up on its dependencies. Ops returns after dispatch.
- **Send, queue, control and answer** run through the target owner. Mission can control assigned children and exchange authorized peer messages. A peer message cannot acquire control of another mission. An independent stop, resume or correction needs authority for that exact target.
- **Start** goes to the destination’s persistent Ops via mission_dispatch. Validate owner_submission_ref or an admitted standing instruction, objective, audience, grant, limits and idempotency key. A Mission may request this operation, never mint a sibling or reset helper depth. Child creation continues to consume the signed remaining depth.

For “start pricing when billing is ready”, the initiating Home persists the authorized condition, evidence references, originating submission, destination, expiry, cancellation state and stable launch key before reporting **Waiting for billing**. A watch supplies evidence only. It cannot authorize a launch. On confirmation, atomically claim the satisfied revision and enqueue the dispatch. Recheck conditions, scope and rights at execution. Duplicate events and restart reconcile the same key. Cancellation, contradictory evidence or expiry before admission blocks the start. After acceptance use the actual run’s control path.

**Authority and delivery.** Every mutation carries an authenticated actor, originating objective, narrow grant, target generation and idempotency key. Recheck the receiving project’s policy, current audience, host membership and grant rights. Show the sender and original intent. A peer’s text is attributed evidence or a scoped request. It cannot grant itself privileges or masquerade as a new owner command. A worker-only destination uses its owning orchestrator. Preserve the independent PM and execution boundary in each project. A cross-project summary can contain only material allowed at both ends.

**Coordination.** Link the request, reply and dependent work by ID. Track the specific question through retries and host changes. A repeated delivery returns its original receipt. Detect a circular wait, return the dependency to the originating orchestrator and let available work continue. For conflicting changes to the same target, identify the active writer and revision. Use an agreed version or resolve the conflict before applying either result. Surface a product trade-off once with the affected projects and consequence. Do not turn routine peer traffic into Inbox tasks.

**Across machines.** Follow the [host contract](13-machines.md). Persist dispatch and stop intent before sending. Reconnect by command ID and run, including when a reply overtakes an acknowledgment. A disconnected machine cannot confirm a stop. Only move work on explicit instruction. Enrolled machines, allowed projects, signed-in profiles and permission to act are separate checks.

## Choosing a connection

“Running Opus on Studio Mac with Work. It has more quota left.” This can be a single line under the accepted plan. The source picker still shows the actual choice. No balance dashboard, automated migration or extra click.

Only compare accounts in an [explicit pool](12-agent-picker.md#project-choices). Deduplicate the same subscription across machines. A quota sample needs a provider, verified account reference, model or limit class, unit, remaining amount, window, reset time, observed time and validity bound. Use the earlier of provider expiry, reset or five minutes after observation as a starting freshness limit. Match units, window and limit class. A rate-limit error or successful probe alone says nothing about remaining capacity. Without a supported numeric source omit quota advice.

Use recent comparable provider-reported allowance only to choose between already interchangeable, authorized profiles for **new, unbound work**. Respect the selected provider, harness, exact model, payer, data boundary, account and machine constraints. A named profile wins. Different payers require explicit authorization for each member of the pool. If usage is stale, incomparable or unknown, use the established default without a quota claim. Keep the reason and sample time in **How this ran**. Do not infer spare quota from machine load.

**Only the user can change provider.** The same model on a different harness is a different choice too. Never route around a limit by switching providers, changing subscriptions to API billing, expanding disclosure or replacing the model. Keep a bound run attached. If it cannot continue, explain the affected work and offer the real choices, such as **Wait for reset** or **Choose another agent**. Continue independent work. A choice for one remaining review changes that review alone.

## What belongs in a prompt

[Lance Martin’s Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) motivates giving capable models useful context, flexible tools and room to choose how to meet the goal. Its examples do not establish a performance gain for the reasoning model. Evaluate each role and model on Hawk tasks. The [role text](../../packages/agent/src/prompts.ts) and [coding prompt](../../packages/agent/prompt/thread.md) should remain small.

A useful mission brief might read “Customers schedule the move from their phone. They need the same date as desktop. Keep the agreed London cutoff. The preview is ready on Studio Mac. We need the result before the 11 am review.” Supply the actual clock, available evidence, scope and real constraints separately. Let the agent decide how to investigate and verify. A hard budget, revoked permission or consequential external action belongs in the execution service. Avoid model instructions to challenge every decision, stop after a fixed number of checks or always delegate.

Evaluate identical cases with and without each new prompt instruction. Include an easy agreement, a mistaken premise, an ambiguous finding, a long investigation where persistence pays off and one where further work is wasteful. Look for a correct decision, meaningful omissions, unnecessary friction, time and cost. A well-supported “yes” and a well-supported objection can both be excellent. Do not grade agents on following a preferred sequence of tool calls.
