# 16 · Deciding in the work

[Daily use](03-daily-use.md) · [The PM’s role](08-colleague.md) · [Shared review](04-review.md) · [Evidence](06-research.md#practitioner-perspectives-on-decision-inboxes) · [Acceptance](07-delivery.md#adversarial-journeys)

**Plan, 16 December 2026.** Keep the quiet Inbox as the ordinary starting screen. Someone returning to twelve agents needs to find the one problem worth opening. Someone already designing a product should be able to stay with it. Give both people the same evidence, the same authority and the same answer when they ask what actually happened.

## A morning in Finance

Take the [quiet day example](08-colleague.md#one-morning-one-question). Three questions concern the Finance move. When can we start? Which window should Support cover? What should the announcement say? The person has already set a condition on the move. The PM checks the agreement before asking anything.

> **Finance move · Six hours left in the quiet day**
>
> Design last missed a file at 3 pm yesterday. You asked for 24 hours without a miss. The earliest start is 3 pm today if the next six hours are clear. Support can cover today until 4 pm or tomorrow from 9 am.

The support windows are illustrative. In the product, link the agreement, monitor and roster to their dated sources. Show the covered interval, the unobserved future and the two windows on one timeline, with a text equivalent. If the monitor stopped at 6 am, lead with the gap. A clock reaching 3 pm cannot establish that the condition held.

The person asks **What if we wait until tomorrow?** Keep the current proposal visible. Put the two windows alongside each other, show which support shift and announcement would change, and mark any unknown cost. Let the person propose a third window. When a genuine choice remains, offer the supported actions with their actual destinations. A reminder, a conditional schedule and starting a move have different effects.

If the owner already authorized the exact schedule and the condition can be checked, follow that instruction and report the result. If they choose tomorrow, recalculate the support question and return the draft with the new date. Ask for a fresh send decision if required. The person can follow the change through to its receipt without returning to the list.

## Preparing a decision

The PM owns preparation in a project. The Chief does the same for personal work. The orchestrator settles implementation questions within the brief and brings back evidence and disagreements. The worker conversation remains available for inspection. An individual permission, incoming message or recovery request keeps its actual issuer and terms.

For a substantive choice, the first view should let the reader explain what changed, which agreement matters, who will be affected, and what happens if they leave it alone. Place the strongest reason to question the recommendation beside it. Include the cost of waiting and any real default or expiry. Say when there is no reliable estimate. A missing source cannot become an invented comparison. Keep simple factual questions short.

Give each viable alternative a distinct consequence and its main uncertainty. Explain the recommendation once. Keep materially different alternatives visible before commitment, even when there are three or more. Put additional detail behind disclosure. A long list may use a selector with a comparison view. Inspecting an option never submits it. Reserve direct answers for clear independent choices. Use [scope review](03-daily-use.md#input-action-and-recovery) for consequential actions.

### Close the gap between the PM and the screen

At c0a6c47c the [PM tool](../../packages/agent/src/executive-tools.ts) accepts context, gaps and a recommendation. The [card schema](../../packages/protocol/src/decision-card.ts) also accepts dated checks and artifact digests. The [release path](../../packages/project/src/mission-release.ts) attaches delivered work automatically. The [preview journey](../../e2e/mission-control/review-screen.test.ts) supplies a rich card through a [fixture](../../e2e/mission-control/morning.ts). That proves the viewer can use one. Qualification must start with the PM actually proposing one.

1. Extend the existing decision_propose contract and [request revision](05-system.md#proposed-durable-records) together. Carry the goal, trigger, prior agreement, alternatives keyed to stable option IDs, waiting outcome, recommendation and reason, counterevidence, dependencies and optional view data. Accept a short question without making it fill out a report. Keep text labels separate from option identity.
2. Let the PM reference authorized checks, source passages and artifact versions already held by Hudson. Home resolves the references, checks audience and freshness, and distinguishes a worker report, observation, forecast, failure and gap. Evidence supplied as prose stays attributed. An agent cannot certify its own claim by labeling it passed.
3. Project the same revision into Inbox and the project room. Keep one answer path and one receipt across both. Bind the presented options, evidence and target to the version checked on submit. A material change disarms every open copy, shows the difference and preserves private work. Changing zoom, opening proof or exploring a hypothetical does not revise the proposal.
4. Exercise the actual tool schema with a scripted provider, then the real Home, room, Inbox, review and answer paths. Include absent, expired, conflicting and unauthorized references. Check the visible fallback and the destination independently. Keep a usable original request when synthesis fails. Withhold any action whose essential terms cannot be verified.

## Choose a view for the question

Hudson owns the layout, labels, keyboard behavior, comparison logic and action controls. Agents supply bounded data and references. Start with a short explanation and one useful visual. Expand in place or beside the work. Use a plain comparison when it communicates the difference better. Preserve the same question and disposition across layouts.

| Question | What the person can inspect or change | What must remain clear |
|---|---|---|
| Can this version go out? | Inspect the exact change, failed or skipped tests, reviewer objections, rollout population and rollback path. Compare a pilot with a wider release. | Which build was tested, who receives it and what remains unverified. |
| Which design works? | Try two pinned prototypes at the same route, viewport and input. Synchronize supported interactions and let either side move independently. | Which version is active, where behavior differs and when a preview is static. |
| What should we charge? | Change adoption, volume and price assumptions. Compare outcomes, units and ranges with the current plan. | Which numbers were observed, how estimates were computed and what inputs are missing. |
| Which approach should we build? | Compare constraints, dependencies, cost, reversibility and risks. Open a contrary review beside its claim. | Which constraint changes the recommendation. Avoid a score that hides the trade-off. |
| Can we move the date? | Move a proposed milestone across an embargo, time zones and support windows. Inspect affected work before and after. | What would move, what is already in flight and what cannot be rescheduled. |
| Did the change fix it? | Step through pinned requests on both versions, with the original words and observed result at each target. | Applied, skipped, blocked, failed and missing outcomes remain distinct. |

Use native Effect UI for these common views. An unusual question can include a [sandboxed prototype](04-review.md) with the same host-owned controls outside it. Never run supplied code to calculate an authoritative result. Label assumptions, units, ranges, source times and missing data in text. Offer the same comparison by keyboard and screen reader, stack it on narrow screens and provide a readable fallback when a renderer is unavailable. An inaccessible visual cannot count as inspected evidence.

## Stay with a question

Keep the question, evidence, draft and PM conversation together. A person can ask for the strongest objection, try both versions, or ask what would change the recommendation. Bind each follow-up to item, revision, selected alternative and permitted evidence. Show the answer next to what prompted it. Preserve the original proposal and let the person reset a scenario or return to a previous comparison. Distinguish a private experiment from a request sent to the PM. Make any cost or external action subject to existing policy.

Keep exploratory state per viewer and window, including assumptions, selected versions, viewport, pinned passage and draft. Restore it on Back and interruption. If new facts arrive, show the affected premise and offer to recalculate. Label superseded results, reject late answers against a replaced premise, and recheck access before restoring anything. Adopting a scenario requests new terms. Only a separate valid answer can authorize those terms.

## Pace related work

Keep [global order](03-daily-use.md#what-goes-first) and accurate counts. A relation needs a reason, such as the same release or a recorded dependency. Sharing a project name is insufficient. Offer **Stay with this move** inside the open question, show which choices it affects and allow a wrong association to be removed. A person can always return to the original order. A related set never grants bulk authority.

Use the first real prerequisite to guide the sequence. After its receipt, re-read dependent requests at their authorities. A resolved one needs a recorded reason, a changed one needs new terms, and a still-open one retains its age. A blocked follow-up stays visible with its owner in progress. Missing confirmation, a circular dependency or an offline project leaves uncertainty visible. Never infer a resolution from the PM’s prediction. Respect snoozes, filters and hidden audiences throughout.

Advance automatically only during straightforward independent triage. After exploration or a related choice, keep the result visible and offer the next relevant question, a return to the list or a stopping point. Preserve the current target if an unrelated urgent issue arrives. Show its deadline and a way there and back. People can leave with questions still open.

## Decide together

After single-owner acceptance, extend [shared review](04-review.md) from collecting edits to weighing alternatives. With permission, the PM groups submitted positions by the choice they address. Keep the authors’ words, agreed constraints, disputed assumptions, predicted consequences and unresolved objections inspectable. Let an author correct the grouping. Offer competing prototypes on the same base so participants can test the disputed behavior. Recheck visibility before using a contribution in a shared comparison.

The named decision owner can ask for more evidence, request a revised option, defer or record a choice with reasons. Preserve dissent, abstentions and unanswered requests. Show who agreed to which version. Silence, majority and agent summaries never confer consent. A changed base invalidates affected sign-offs. Record the decision separately from the exact edits selected for application and from release authority.

## From the Inbox to an idea of my own

On launch morning the Fieldnotes PM asks whether an import that contains a duplicate should stop. Support wants no silent overwrites. The latest trial skipped a customer’s correction. I can see the failed example and what happens if I do nothing. I open the example in the project. The question stays beside it. My other work keeps running.

I ask the PM what would happen if we kept both entries. I try that version and a second one that stops the whole import. The useful surprise is a preview of exactly which fields would change. I want that preview, but neither policy works for a thousand rows. I select the paragraph about duplicates in the plan and write **Import the rest. Hold just the conflicts for review.** I can also start with my own idea before requesting suggestions.

Hudson keeps my draft private. **Try this** shows what it would take to test the idea, including what would leave my machine and any cost. I send the relevant passage and example to the PM. I can see the old text, proposed edits and the effect on the trial. I keep the preview and rewrite the heading. I can undo that edit or discard the experiment and return to the original. The proposal remains unanswered. No new approval appears for a private edit.

An alert says a different project will lose its release window in nine minutes. I finish my sentence, open the alert and deal with it. Back brings me to my paragraph and the same two versions. Support has since added a constraint about confidential fields. The PM points to the sentence it affects. The previous trial cannot settle the revised question. I change the example, ask for a fresh test and check that masked values stay hidden.

I can accept the revised approach here. The receipt explains which plan changed, who is implementing it and which release still needs approval. The Inbox copy shows that outcome. Tomorrow the PM can tell me why we held the conflicts and show me what happened to the customer’s correction. I may never open a queue during that second session.

### What the system owes the author

- **Freedom to start anywhere.** A fresh launch starts in Inbox. A restored draft, direct link or project entry opens at its subject. When the next step is known, one clear permitted answer remains enough. Offer deeper work at the relevant passage, preview, check or decision. Never require a mode selection.
- **One place for intent.** Chat carries the exchange. A versioned project document holds the working argument, examples and unresolved questions. A pinned preview or check shows what the proposal does. Let the person select a passage, ask a question, review the proposed difference and accept only specific edits. Keep the selected text, its author, the proposed change and the tested version traceable in both directions. A saved draft can exist without an open decision.
- **Room for discovery.** Provide an empty draft, a way to request a materially different option, a way to combine ideas and a reversible return to the original. Make the changed constraint visible. Cosmetic variants add work. Do not reward retries or treat a long session as evidence of enjoyment.
- **A truthful stopping point.** Let the person leave mid-thought, see what can continue and return to the exact point of uncertainty. Preserve the reason for a choice, which assumption would reopen it and the last confirmed consequence. A promised update or new harm can deserve attention with zero pending decisions.

Use the existing PM, project document, chat and review surfaces. Extend them where any step above is missing. Publishing a revision, asking for work, agreeing on direction and authorizing release retain their own effects. [The system contract](05-system.md#proposed-durable-records) governs recovery and disclosure.

## An experiment in creative work

The [two teams’ accounts](06-research.md#what-should-change-for-the-person) motivate making authorship and scoped delegation requirements for slice 8. The remaining experiments concern presentation and defaults. Compare in-place editing with opening the existing document beside the work. Direct simultaneous editing can wait for the shared boundary. Keep the ability to write, compare, challenge, undo and resume in either design. Use [the same work on both routes](journeys/judgment.md#make-a-third-design) before changing a default.

Try an explicit project instruction such as “Use working days for Finance estimates until this move finishes.” Show a matching example, an exception and the exact scope. Let the person inspect, change or revoke it. Apply it only within existing authority. An ambiguous match, competing agreement or new audience returns to the PM. Repeated clicks never create permission.

Compare the same linked work and evidence in the Inbox and beside the work. Alternate which comes first. Hold the quality of the explanation constant. Observe whether people develop their own alternative, recover their reasoning after interruption, catch a changed premise and notice a separate urgent problem. Ask where they preferred to work, what they felt they could shape and which automation got in the way. Record voluntary return to the project separately from voluntary use of Inbox for finding work. A person who stays productively in the project may have succeeded without clearing the queue.
