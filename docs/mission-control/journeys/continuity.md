# Work people already bring to Hudson

[Journey guide](README.md) · [Feature map](../../feature-map.md) · [Failure cases](stress.md)

Hudson covers not only interactive product work, but also personal-assistant workflows, connected apps, unattended jobs and multiple devices. These scenarios extend the [existing journeys](../../../scripts/journey-catalog.ts) through the Inbox. In every case open the real source and return to the same place. Do not introduce a second permission system or turn Inbox into a settings screen.

## MC41 · Answer from my phone before opening the laptop

**Start** on a train with a personal errand, a project question and a confidential note from Chief. A channel notification and the desktop point at the same project question. A second person has a similar display name.

**Do** open the allowed excerpt on the phone. Follow its link to check the terms. Answer once and lose the connection. On desktop inspect whether it reached the project. Send a separate personal reply to Chief. Try the old notification after a different person signs in.

**Prove** one answer reaches one destination. Personal and project audiences stay separate. An ambiguous or untrusted identity gets a sign-in path without a private preview. A device that missed the answer can reconcile it. The old notification cannot answer a successor question.

## MC42 · Approve one purchase and go back to work

**Start** with an errand to reserve a room for a launch workshop. The test merchant quotes £180 including fees with free cancellation until Friday. The company card is available only through the approved payment flow.

**Do** compare two offers. Inspect the seller, dates, total, currency and cancellation terms. Choose one. Let the quote expire and the replacement add £25. Decline it. Accept a fresh £180 quote for the right room once. Interrupt checkout just after the test merchant accepts.

**Prove** the revised price never inherits approval. One booking, one charge and one customer-visible confirmation survive restart. Until the merchant confirms, offer a status check. Show a route to cancellation and its actual result. No card details in chat, activity, logs or notifications.

## MC43 · Connect a source that sends too much

**Start** with a test integration for incident reports, two projects with the same service name and a backlog from before the launch.

**Do** connect it to the right project. Inspect the first event and let the owner define a routing rule. Receive a batch, a replay and a later escalation. Correct one misroute, disconnect and reconnect with a narrower authorized history.

**Prove** the user can tell why an event appeared and who received it. Old events retain their original time. Correct the source scope, remove inaccessible copies and explain any already delivered disclosure to an authorized owner. The escalation survives grouping. A rule changes only through an authorized edit.

## MC44 · Finish a request inside a connected app

**Start** with an MCP App offering a shipping estimate in a private thread. A second connected server asks for a similar field. Neither owns the account’s identity.

**Do** open the estimate in context. Inspect the requesting service, fields and destination. Decline the second request. Fill the first through its authorized form. Close it during submission and return. Repeat with a text-only client and a request requiring secure input.

**Prove** each held call gets only its own response or decline. A form preview has no effect. A secure field never enters ordinary chat or model context. A text client offers a safe handoff or reports that completion is unavailable. Closing the view does not imply submission.

## MC45 · Teach the project a workflow and take it back

**Start** with a project-specific release-writing skill and a second project using a different editorial style. The owner wants a short weekly summary, subject to the existing send policy.

**Do** inspect the capability, enable it where permitted, preview the first result and revise it. Disable the capability while a second draft is being prepared. Undo the change, inspect the effective version and ask for another preview.

**Prove** visible provenance distinguishes existing access, new requests and the owner’s writing preference. No permission changes follow from skill text or repeated use. The other project stays unchanged. An already created draft retains its origin. A later run uses only currently enabled capabilities.

## MC46 · Leave a large job running for days

**Start** with an approved three-day import audit in a remote sandbox. The owner has a local container for reproduction and a Linux host reachable over SSH. Give the audit an explicit spending boundary.

**Do** close the laptop. Let the job hit its limit overnight. Check the last verified batch on the phone. Refuse more spend, inspect a small reproduction locally and approve a smaller continuation. Interrupt the parent host, recover the signed work on an eligible peer and inspect the final report.

**Prove** the owner can see what finished and what remains unknown. No assumed budget increase or paid retry. The resumed job identifies its actual host and progress boundary. No overlapping custody. Missing batches remain visible. Reproduce the same decision with a local-only job and no remote setup.

## MC47 · Stop everything when the scope looks wrong

**Start** with automatic work on two enrolled hosts, a third asleep, one held permission and one already committed external send. A worker appears to be acting on the wrong project.

**Do** use the existing account hold. Inspect acknowledgments. Reopen on a second device. Bring the offline machine back. Narrow the offending grant, decline the pending request and resume deliberately. Inspect what happens to work admitted before the hold.

**Prove** distinguish an account hold from stopping one mission. State which hosts have confirmed and what still may have happened. A returning host applies current policy before admitting work. Prior effects remain inspectable. Resume cannot restore revoked scope, replay expired permission or imply reversal of an external send.

## MC48 · Try another direction without losing what shipped

**Start** with an approved public message, its actual delivery receipt and a conversation that led to an unsatisfactory design.

**Do** fork the conversation before the design choice. Try another draft, rewind it and regenerate a response. Rename the fork. Open the original through its Inbox link. Ask the PM which version customers actually saw and compare both alternatives.

**Prove** lineage and the active target are visible. A fork inherits neither live execution nor an outstanding approval. Rewinding conversation cannot unsend a message, reverse a charge, reintroduce deleted material or transfer read marks to another branch of the conversation.

## MC49 · Update Hudson and restore my work

**Start** with an unsent reply, a pending decision, a settled receipt and a saved export. One enrolled host is offline. Use a disposable account and synthetic archive.

**Do** update the desktop while the reply is open. Interrupt the update and recover. Import the export on another host as a separate conversation. Delete the imported copy, advance the retention clock and inspect search. In a fresh run erase the test account and reconnect the offline host.

**Prove** restore the draft only for its author. An imported historical decision cannot execute. The original survives deletion of the copy. Distinguish removal, retention, purge and acknowledged erasure. Verify search, previews, reminders and active sessions. Explain any inaccessible host or independent exported copy outside the erasure boundary.

## MC50 · Get a morning back without granting blanket permission

**Start** with approved routine checks, one known correspondent and a new contact. A worker can use several tools in one program. The owner wants interruptions only where personal input matters.

**Do** ask for the weekly report, its evidence and a draft summary. Let routine work finish unattended. The worker encounters a first-contact email, a changed payment amount and a legitimate use already covered by an explicit rule. Inspect held decisions, authorize one narrow action and reject another. Revoke a standing permission midway through the next run.

**Prove** the owner can distinguish routine completion from a held action without inspecting each tool call. Each tool checks current authority even when several share one program. A rejected action does not discard safe findings. Only a deliberate policy change creates future authority. A quiet morning still contains requested successes and meaningful exceptions.

## Reuse the existing application journeys

Run the matching entries in [Hudson’s catalog](../../../scripts/journey-catalog.ts) first to establish the underlying behavior. Repeat the linked Mission Control steps through Inbox, then check the same underlying evidence again. Where a client lacks a capability, verify the explicit handoff and the receiving client. A passing underlying test does not demonstrate that the Inbox path works. UJ-30 is an additional target for checkouts with the native-agent suite.

| Existing journey | Inbox journeys | What must survive |
|---|---|---|
| UJ-01 | MC01 | Owner identity, subscription sign-in and project entry |
| UJ-02 | MC09 MC18 | Local thread, workspace evidence and named worker |
| UJ-03 | MC29 MC46 | Linux host selection, access and stable route |
| UJ-04 | MC29 MC30 | Independent Mac identity and receipt |
| UJ-05 | MC18 MC46 | Correct container and reproducible artifact |
| UJ-06 | MC29 MC46 | Remote sandbox scope and credential boundary |
| UJ-07 | MC05 MC10 MC41 | Phone continuation while the desktop sleeps |
| UJ-08 | MC48 | Conversation lineage without effect replay |
| UJ-09 | MC30 | One writer after moving a thread |
| UJ-10 | MC03 MC12 MC22 MC24 MC27 MC51 | Project manager, orchestrator and staff responsibilities |
| UJ-11 | MC14 MC18 MC31 MC33 MC34 MC39 MC40 MC51 | Inspection of actual work and evidence |
| UJ-12 | MC02 MC07 MC17 MC21 MC41 MC51 | Chief across authorized channels |
| UJ-13 | MC42 | Real offer terms and one isolated order |
| UJ-14 | MC03 MC13 MC15 MC16 MC17 MC43 | Event routing, grouping and escalation |
| UJ-15 | MC44 | Connected app, held question and reply destination |
| UJ-16 | MC45 | Capability version, scope and undo |
| UJ-17 | MC26 | Browser and computer control handoff |
| UJ-18 | MC46 | Multi-day job pause, budget and custody |
| UJ-19 | MC04 MC28 MC42 MC47 MC50 | Per-mission stop and distinct account hold |
| UJ-20 | MC05 MC19 MC20 MC32 | Recovery without duplicate action |
| UJ-21 | MC49 | In-flight conversation through an update |
| UJ-22 | MC49 | Authorized export, restore, deletion and evidence of erasure |
| UJ-23 | MC50 | Per-tool authority inside a program |
| UJ-24 | MC11 MC16 MC50 MC51 | Routine autonomy and honest exceptions |
| UJ-25 | MC23 MC24 | Full agent sessions on the requested harnesses |
| UJ-26 | MC28 MC32 | Safe handoff and stale result rejection |
| UJ-27 | MC25 MC29 MC32 | Actual costs, recovery and controls |
| UJ-28 | MC23 MC26 | Browser evidence after an explicit harness change |
| UJ-29 | MC26 MC50 | Real client effect of programmatic tool use |
| UJ-30 | MC07 MC25 MC44 MC50 | Native tools, memory, routing and connection continuity |
