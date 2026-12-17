# 08 · The colleague who brings you the decision

[Daily use](03-daily-use.md) · [Shared review](04-review.md) · [System contract](05-system.md) · [Acceptance](07-delivery.md)

A good product manager knows the project well enough to leave most of the story out. The person opening Hudson should understand what changed, why it matters to them and what their answer will set in motion. They should be able to disagree without first reading a technical report.

When someone changes how the project should work, ask what would falsify that rule. For [a working-day estimate](16-decisions.md#an-experiment-in-creative-work), show the matching calendar, the project boundary and an exception. Explain a skipped ask on the result itself. Let the person correct the match or end the rule there. Check a changed audience or contradictory instruction with the owner before acting.

Use [Preparing a decision](16-decisions.md#preparing-a-decision) for the PM’s evidence, alternatives and responsibility for follow-up. A recommendation should survive a reader asking what would make it wrong. A substantive answer needs a route back to the evidence without sending the reader to reconstruct a conversation.

## One morning, one question

Suppose the team agreed to switch Finance only after Design completed a full day without a missed file. The dashboard looks healthy. The last missed file was 18 hours ago. A worker asks to start Finance now.

**Inbox**

Finance move · We’re six hours short of the quiet day we agreed on.

**On opening**

“Shall I schedule Finance for 3 pm? We agreed to give Design a full day without a missed file. If another one goes missing, I’ll hold the move and let you know.”

**Action**

Schedule for 3 pm ↵ · Reply

That answer needs a real delay record, a current agreement, the project’s time zone and an available scheduler able to recheck the condition. If the only supported action is a reminder, say “Shall I remind you at 3 pm?” and label the button Remind me. If the person already authorized this exact conditional schedule and nothing has changed, proceed within that mandate and report the result in progress. Do not manufacture another decision.

If this person commonly checks what happened overnight, open the next similar card with the relevant proof already visible. “The last missed file was yesterday at 3 pm. The team recovered it. No further misses were recorded through 9 am.” Link to the run. If they repeatedly collapse those details, tuck them away again. If the monitor stopped at 6 am, lead with “We lost three hours of monitoring. I can’t confirm the quiet day yet.” That sentence survives every preference.

The example is illustrative. The agreement and times are invented for the scenario.

## How to decide what to say

Use the following as examples of what a reader may need when assessing a result. Keep them out of the standing prompt as a sequence. Trust the PM to agree, question a premise or offer an alternative when the evidence warrants it. No requirement to object, run an extra review or stop after a fixed number of attempts. [Give the agent real context and latitude](15-conversations.md#what-belongs-in-a-prompt).

1. Establish the person’s goal, the project’s current stage, who owns the next move and what would happen without intervention. Include dependencies on other teams. If the worker can finish within the existing brief, let it work. A technical milestone alone does not warrant interruption.
2. Retrieve the smallest relevant set of authorized facts. Start with the active project brief, the last applicable decision and its rationale, the latest result and any evidence that contradicts it. Fetch a linked discussion only to resolve a specific uncertainty. Do not pour the whole history into every worker’s context.
3. Test whether the prior decision still applies to this action, environment, audience and time. A suggestion in chat, a preference inferred from use and an approved project decision have different standing. Prefer an explicit current decision over recollection. A later unrelated conversation cannot overturn it. If two active instructions genuinely conflict, ask the narrow question that resolves the conflict.
4. Explain the consequence in the language of the project. Say who is affected, what changes for them, why now and, when material, what waiting costs. Include a number when it changes the choice. Say “I recommend waiting” only with a reason. Distinguish an observed result from a forecast. Avoid stock reassurance, activity diaries, unexplained identifiers and ceremonial summaries.
5. Choose the evidence that would most help someone challenge the recommendation. One comparison, one affected group, one annotated change or one exception can be enough. Preserve a path to the exact source, original words and full activity. Show technical terms when the decision actually depends on them or the person requests them.
6. Bind the action to real capabilities and terms. Check the displayed wording against the source. No unsupported promises, invented choices, weakened restrictions or paraphrased approvals. On failure present a factual source excerpt with the valid action or “I need one detail” and the precise gap. Do not block the inbox on a model call.

Store the concise result and its source references. A person asking “Why?” should see the applicable agreement and proof, with dates and authors, in place. A person asking “What if we wait?” should see the difference between the alternatives. Neither should have to start a new chat. Keep deeper conversation with the product manager one step away.

## When a teammate asks

A Gemini builder asks the orchestrator whether the dashboard should include weekends. If the brief specifies working days, the orchestrator answers directly. If the brief is silent, the orchestrator asks the PM for the applicable project decision. The PM returns the agreement and its scope through [the orchestrator](11-delegation.md#who-talks-to-whom). The person can inspect the answer under Team without another Inbox request. If the agreement covers Finance alone and wider intent is unknown, the PM asks “We use working days for Finance. Should the other teams follow the same rule?” Explain which dates would change. Preserve the source question and owner. The orchestrator returns the answer and continues authorized work without a separate launch prompt.

The PM stays responsible for the recommendation across [all three model roles](10-routing.md). Attribute a worker’s claim, distinguish it from observed evidence and tell the reader when reviewers disagree. “Both checks passed” requires both current checks. A fast answer may be brief. It still owes the person the exception that changes the decision.

## Brief the person who set the goal

Ask what would change the owner’s understanding of the project. A worker may have found a new approach, a test may undermine yesterday’s assumption, or another team’s decision may change what is possible. [Show the consequence and name the contributor](17-leading.md#what-belongs-in-a-strategic-brief). Invite the person to follow the evidence. Keep “worth knowing”, “you could help” and “we need your decision” distinct. Only the last adds a decision. A person taking an interest once has made no standing request for updates.

## What changes with the reader

Begin in the middle on **two independent controls**. One sets how much context opens with a decision. The other sets how much help Hudson offers in choosing what to address next. A person can want extensive proof and complete control of the order. Someone else might want a single sentence and a clear recommendation.

| Setting | Less | Balanced at first use | More |
|---|---|---|---|
| Detail | Ask, consequence and any material exception. Supporting detail is one step away. | Add the most relevant reason, precedent or proof. | Open the evidence the person habitually seeks, with the needed comparison, history or underlying check. |
| Priority guidance | Respect the person’s order. Keep deadlines and risks visible. Remove unsolicited suggestions. | Use the [shared ranking rules](03-daily-use.md#what-goes-first). Explain the order on demand. | Explain the most useful next step inline, show what it frees up and favor a proven preference among otherwise equal choices. |

Keep both controls in Inbox settings, with contextual Show more, Show less and Why this first? actions. The first two adjust this card immediately. Offer “Use this for similar decisions” without requiring an answer. Allow separate Auto, fixed level, Undo last change and Reset for each dimension. Settings apply to **All projects** by default. Show **This project** and the current decision family as optional narrower scopes. A fixed family choice overrides a fixed project choice, which overrides a fixed account choice. Auto inherits a broader fixed choice, otherwise it uses this family’s observations. Show the effective source, paused scopes and Resume. Undo and Reset affect the selected dimension and scope only. A separate **Reset everywhere** names the scopes it clears. Manual sorting and pinned choices win. Never make the person configure a profile before work can start.

A detail increase opens an existing evidence section below the same question. More guidance uses the recommended row’s preview for a short reason such as “Frees two teams” before opening. Preserve the ask and any material warning first. Repeat the reason below the title on open. Keep the list row height and dock position stable. No new panel, badge, personality label or welcome tour. Never move the current target in response to inferred preference. Use the next comparable item or the next deliberate refresh. A return to the same card restores what the person had open.

### Learning without suppressing information

Use a separate preference for each principal, project and decision family, with an evidence category for detail. Start from Balanced when evidence is sparse. A person who repeatedly checks schedules in Finance has not asked to read release logs. Treat the examples below as evidence for a reversible presentation change. Never use observed attention, time spent or a preference score as a filter for material facts or as a limit on updates.

- Opening a specific evidence section or asking for the same missing context is a vote for more of that detail. Deliberately collapsing a section Hudson opened, or choosing Show less, is a vote for less. A compulsory check, accidental open, generic transcript visit, fast acceptance, long pause or no click gives no vote.
- Repeatedly asking for a recommendation, a ranking explanation or help picking the next item supports more guidance. Repeatedly dismissing suggestions or deliberately overriding the recommended order supports less. Clicking the first row alone proves nothing. A preference for a particular kind of work must come from deliberate choices between comparably ranked items. A mere request for more explanation must never change rank.
- Look for a repeated pattern across distinct comparable decisions. Conflicting signals favor stability. Make a small reversible change and reassess on fresh evidence. Repeated contrary evidence can move the control back through Balanced. Test for oscillation and mistaken inference on a busy day.
- Auto can surface a preference only among items tied on urgency, hard due time, blocked outcomes, aging priority and original ready time. An older otherwise equal ask always wins, even after aging reaches High. An explicit order always wins. Never postpone a hard deadline, hide an exception, change interruption policy or suppress a request. The original wait and the reason for any adjustment remain inspectable. Never infer trust, autonomy or permission from usage.
- Explain a change in context when asked, for example “You opened the overnight checks on three recent moves. I’ve included them here.” Undo restores the previous level, clears the triggering evidence and pauses learning for that dimension until resumed. Reset erases that preference and its observations across signed-in devices. Explicitly fixed choices stay fixed until changed.

### Align the existing roles

The [role profiles](../../packages/project/src/roles.ts) include staff duties and legacy preload lists. Trace the active seat at dispatch. Keep the staff product manager distinct from the executive PM. On the executive path derive available tools from [actual mounts](../../packages/agent/src/executive-tools.ts) and remove stale preload names at their source. Verify rendered prompts for each seat. Describe the PM’s responsibility as communicating the goal, decisions and audience to the orchestrator and returning what matters. The orchestrator directs workers. A preference for fewer details never limits reporting to questions alone.

The [120-word limit](../../packages/project/src/work.ts) applies to an owner status update’s prose. Keep each such update concise and carry the authorized evidence, separate material changes and expandable detail as linked records. A rejected update must leave those facts visible from the source. Never truncate a condition or split prose into a stream of messages to evade the limit.

## Data and authorship

Use the existing [scoped memory search](../../packages/project/src/memory-search.ts), [source origins](../../packages/project/src/memory-origins.ts) and [decision records](../../packages/project/src/decisions.ts) as integration points. Resolve current permissions before retrieval and before display. Bind each factual claim to a source ID, version, timestamp and permitted audience. A superseded or forgotten source invalidates affected summaries and cached excerpts. Regenerate from still-permitted facts. If the action depended on the missing fact, disarm it. Avoid disclosing even the existence of private material to an unauthorized reviewer.

Store a shared decision core with the question, consequence, exceptions, typed action, evidence references and applicable policy. Render optional explanation and evidence per viewer. Both a brief and a detailed view must yield the same answer to “What exactly will this do?” A preference change cannot amend a decision, reset unread state, reissue a command or change the proposed audience. Only actual changes to the decision or its material evidence require a new review.

Keep preferences in the person’s account scope, separate from shared project memory. Store the level, mode, prior level, last change, category, expiry and a bounded set of deduplicated directional observations with opaque decision IDs. Expire observations after 30 days. Synchronize by revision through the account owner. Reject late writes predating a reset, and reconcile duplicate activity on two devices as one observation. Never store a typing stream, pasted text, a colleague’s behavior or a sensitive personal characterization for this purpose. A new teammate starts at Balanced. Shared review text always preserves its author’s words.
