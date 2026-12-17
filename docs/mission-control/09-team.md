# 09 · The product manager, the orchestrator and your team

[Mission Control](README.md) · [How the colleague communicates](08-colleague.md) · [Model roles](10-routing.md) · [Execution contract](11-delegation.md) · [Acceptance](07-delivery.md)

The person opening Hudson should need to know just two things. Their product manager remembers the project. They can say who they want working on it.

**[PM ↔ Orchestrator ↔ Workers](11-delegation.md#who-talks-to-whom).** Tell the PM what you want and who should work on it. The orchestrator puts the team together and runs the work. Each worker is a full agent with its own working context. Open Team to see who coordinates the work, who is doing it and what each has returned.

## The experience to build

**You**

“Have four Gemini agents build the move dashboard. Then get two Opus agents to review it. I want to see it before it ships.”

**Product manager**

“You’ll see the dashboard before it ships. The team will check that the numbers are right and that people can tell when they need help.”

**Orchestrator’s plan, shown under the PM reply**

Four Gemini agents will take progress, finish dates, team status and old links. Two Opus agents will independently review the integrated dashboard.

**Team**

Build with 4 × Gemini → Review with 2 × Opus → You decide

The team line summarizes the orchestrator’s accepted plan. In the expanded view show **Coordinated by Hudson** above the six assignments. Keep the PM and orchestrator out of the worker count. Open either stage to see the assignments or change the plan. The PM stays in the same conversation throughout. No visiting six chat windows, choosing a runner in a setup wizard or copying background between providers.

This example assumes the project already maps Gemini builds to Antigravity and Opus reviews to Claude Code, with [approved disclosure](12-agent-picker.md#project-choices) and [isolated worker inputs](11-delegation.md#one-instruction-covers-the-agreed-chain). Send is enough for that authorized work. The orchestrator uses the [signed-in profiles](12-agent-picker.md) on the [chosen machines](13-machines.md). Builders start as capacity permits. The two reviewers start automatically on the integrated result. The person can inspect the plan without approving routine launches. Show an exception only for a real missing prerequisite, permission or choice.

### What happens later

The builders finish. One reviewer discovers that the small preview rounds the completion estimate up to Friday even though the desktop says Thursday. Hudson already knows that both views must show the same day. The orchestrator asks the responsible worker to fix it and schedules a fresh review within the agreed scope wherever the route permits. No decision is needed about honoring a previous decision. The correction and recheck stay inside the original assignment authority.

Now imagine the reviewers disagree on a real product choice. The orchestrator sends the PM the disagreement and both pieces of evidence. Marketing is behind its own schedule, yet the overall move is still on time.

**Inbox row**

Hudson · Move dashboard · Should Marketing show “Behind” if the whole move is on time? · Review needs you

**Opening the row**

“Marketing is a day behind. Finance can still start Thursday. We agreed each team should know when to ask for help, so I’d mark Marketing as behind and leave the overall date alone.”

**Evidence**

The Marketing tile and overall finish date are visible together. The prior agreement opens in place. Underneath, a quiet line reads “Built by 4 Gemini agents · Reviewed by 2 Opus agents”. Open it for each person’s or agent’s contribution, including the disagreement.

**Actions**

Mark Marketing behind ↵ · Reply · More

The answer goes to the PM. It authorizes that decision only. The PM records the reason and returns the decision to the orchestrator. The orchestrator assigns the change, obtains fresh reviews and returns the evidence to the PM. When the person returns, the same item shows what changed. The promised pre-ship review remains. This example assumes the stated project agreement and evidence exist. Otherwise the PM asks the question without inventing either.

## Core desktop experience

Hudson-Hawk remains the desktop app. Its bundled Hudson agent runs on **the primary reasoning model** through the selected OpenAI account’s eligible ChatGPT plan. The Chief, product manager, Ops and mission coordinator always use Hudson’s own role prompts, tools, project memory and permission checks. Native workers and reviewers use the reasoning model too. A scoped browser operator uses the visual browser model for visual steps. See [the three roles](10-routing.md) for the handoff. No external tool can take over one of those coordinating roles, even if it runs the same model.

1. Start with **Sign in with ChatGPT**. Complete OpenAI’s browser sign-in and return to the desktop window. Verify the intended account, consent for plan use and the reasoning model availability. On first successful plan connection, explain which work uses the plan and where to manage usage. Subsequent ordinary launches go straight to Inbox. Honor restored windows and deep links.
2. A person can do ordinary work with only this connection when the reasoning model is available. No coding tools are required for setup. A private account or workspace switch must refresh model access, usage scope and the Inbox. A browser sign-in alone is insufficient to claim inference is available.
3. Keep **Using ChatGPT plan** and **Manage usage** by the model setting. Show account and workspace on inspection. Existing work remains readable within current permissions if the connection expires. Offer Reconnect, Manage usage or Change account according to the actual failure. Never silently change to API billing, another account or an older model.
4. In **Settings → Models**, show Hudson first, then Coding agents. The first section shows the account and Speed. Expand How Hudson uses models for Conversation, Work, Browser, effort and the optional title setting. The second lists Codex, Antigravity and Claude Code, showing each profile, its machine, available models and which account supplies usage. Reuse an existing sign-in. Explain this in ordinary words. Keep executable names, versions and transport diagnostics under Details.
5. Asking for an unconnected agent opens a small setup card in the conversation. “Connect Antigravity to use Gemini. Your OpenAI sign-in still powers Hudson.” Keep the requested plan and where it was going. Return to that plan after sign-in. Never send the project brief to a new destination before access and sharing are authorized.

## Effort and speed are separate

Conversation and Work both default to the reasoning model. The PM can take a moment to think hard and still answer in one sentence. A reader’s choice of shorter answers never cuts the diligence of a review. The following are starting policies for testing, subject to the actual account.

| Work | Default effort | Eligible for Fast in conversations |
|---|---|---|
| A short clarification, wording adjustment or straightforward status answer based on known facts | Low | Yes, while the person is waiting |
| A normal PM conversation, decisions on shared work, evaluating a reply or explaining alternatives | Medium | Yes, including a requested follow-up on the open artifact |
| Planning a mission, implementing work, resolving conflicting evidence or checking a consequential decision | High | Only the foreground discussion, never the delegated work |
| Difficult cross-project trade-off, hard investigation or independent high-risk review | Extra high | Only an explicitly interactive turn within budget |
| Exceptionally demanding work | Max by explicit choice when available | Only by explicit speed choice |
| Operating a page visually | the visual browser model Low or Medium | No |
| Generating a short thread title when a local subject is insufficient | the reasoning model Low, optionally the utility model Low | No |

Keep **Effort · Auto** as the default. A user can set a supported level for a task, conversation or project within the selected role. Honor a specific request. If it cannot run, explain why. the utility model is an optional title-only optimization. It never writes the question, decides importance, summarizes a review or sees a full project history for a title. Prefer the supplied subject or deterministic short title when available.

### Speed control

When supported, **Settings → Models → Hudson → Speed** has three choices. When unverified, show status inside model details and keep Standard active unless a strict requirement holds the turn. Start at Standard unless this person explicitly opts into Fast. Recommend **Fast in conversations** when available. This default avoids unknown extra usage on the first connection.

| Choice | Behavior |
|---|---|
| Standard | Use normal service for all native turns. |
| Fast in conversations | Request Fast while a person is actively talking to Hudson or collaborating in a review. Background tasks keep normal speed. |
| Fast for all eligible the reasoning model work | Include background the reasoning model workers inside the person’s explicit allowance. Titles, probes and routine maintenance stay at Standard. Show the potential impact of parallel work before enabling it. |

The composer’s small speed control offers **Fast for this reply**, **Standard for this reply** and **Use my setting**. A temporary choice expires at the end of the response, including its immediate tool continuations. Per-chat overrides remain visible and resettable. Settings apply to future requests. Never restart useful work to change speed. A user changing their mind mid-answer affects the next eligible request.

A focused PM back-and-forth, a follow-up question about a result, or drafting a response together qualifies as conversation. Typing, presence, scrolling, switching tabs, pressing a known action, loading the next card and displaying an existing summary are local operations. They should feel immediate with no model call. A job started from a chat becomes background work as soon as the handoff is accepted. Its workers do not inherit a foreground speed override.

Before opt-in show the verified usage effect for the current route or “Fast may use your plan faster. The rate for this connection is unknown.” Do not promise twice the speed or a fixed multiplier. If unavailable, keep the same the reasoning model model and effort, show “Using Standard · Fast unavailable” for a requested acceleration and retain the preference. If the user required Fast as a condition, pause instead. Let the user cap boosted work and disable it at once. A Fast icon must never imply a cheaper model or a lower reasoning level.

## Tell the PM who should work on it

| Person says | Interpretation |
|---|---|
| “Build this.” | Native the reasoning model handles the work under the existing project rules. No external transfer implied. |
| “Use Gemini for this.” | Bind the work stage to Gemini through the configured Antigravity connection. Keep the PM on the reasoning model. |
| “Use a team of Gemini agents, then have Opus review it.” | Pick a bounded team sized to independent work, show the proposed numbers and roles. The review starts from the integrated result. Never interpret a model version number as a worker count. |
| “Use four Gemini agents and two Opus reviewers.” | Preserve the exact counts. If only two builders can run at once, queue the remaining two and say so. No silent trimming or worker multiplication. |
| “Use Codex for the import fix.” | Use the external Codex harness for that job. Distinguish it from Hudson running the reasoning model. |
| “Have Opus take over.” | In an open task, delegate the remaining work to Opus and preserve the manager. If the target is unclear, ask which work the person means. |
| “Do that for every dashboard change.” | Offer a project-specific team rule for that class of work, with audience, costs, scope and removal visible. Validate future runs against the applicable standing authorization. |
| “Use the same team as last time.” | Resolve the previous named plan, recheck access and model versions and disclose changes. Never reuse the former team’s authorization or private context. |

The PM preserves explicit team constraints in the objective. The orchestrator resolves the assignments and reports any constraint it cannot honor. Use specific turn instructions before saved project choices and account defaults. Resolve model names and harness names separately. Honor “exactly”, “only”, an explicit version, effort and count. Resolve a family such as Opus to its configured available version and show it in details before work starts. If multiple meaningful choices remain, ask one question naming the difference. Never turn “review with Opus” into “let Opus build it too”.

Keep the [Team line and its controls](11-delegation.md#choosing-a-different-team-without-opening-settings) compact. Select Build or Review to inspect scope, participants, connection, what is shared, work already done and next action. Support changing the remaining plan, pausing, cancelling and retrying one failed assignment. Changing a plan never erases results. A new provider sees only the authorized task brief and selected evidence. Show the destination before any new external disclosure.

## What arrives in Mission Control

Every directed assignment has a record in Inbox for authorized viewers from creation through its final outcome. The default list groups the work by the decision a person can make. Six workers producing one dashboard get one parent row with six individually inspectable returns. Independent asks get independent rows. The same work is reachable from the project, the PM conversation and the originating harness thread. Only a foreground view that actually presents the same material revision advances its seen mark. Visiting an individual worker, previewing a result or following a citation leaves the parent question and unrelated updates unread.

| Source in the 25 px icon slot | Example subject and preview | Right-hand status | Where |
|---|---|---|---|
| Antigravity | Move dashboard · Three sections ready. Finish dates are still running. | 3 of 4 ready | In progress |
| Claude Code | Move dashboard · Two Opus reviewers are checking the same version. | In review | In progress |
| Hudson | Move dashboard · Should Marketing show “Behind” if the whole move is on time? | Review needs you | Needs you |
| Codex | Old share links · One team still needs access to open old links. | Decision needed | Needs you |
| Hudson | Move dashboard · Both reviewers checked the revised date. Ready to share? | Ready to review | Needs you |
| Antigravity | Export totals · The totals now match all three reports. | Verified | Closed, when no next decision remains |

These are example states across time. Never put the dashboard in three tabs for one viewer at the same time. A parent summarized by Hudson still exposes each external source on the opened card. Filtering by a harness matches contributing assignments as well as the current source. A child’s ordinary completion is visible in the timeline and its outcome in the group, without creating another interruption. A failed check or unresolved disagreement must survive grouping.

**Visual identity.** Reuse the [opening list geometry](02-visual-and-motion.md). Show the authentic source mark with its readable name. Use an approved local asset where available and a compact letter fallback otherwise. Keep the provider out of the subject line. A real person’s request leads with their photo. The primary external source leads when its return or question is the reason for the row. Use Hudson when the PM owns a combined recommendation. Avoid a stack of little logos. The row’s accessible name includes role and source. Keyboard focus or hover discloses “Gemini · Antigravity · Builder 2 of 4” and the open card provides the same detail on touch.

On the two grouped progress rows above, the harness mark opens **Team** with the corresponding stage expanded. Name it “Choose one of four Gemini builders” or “Choose one of two Opus reviewers”. Each participant has a direct chat button. Never pick the latest speaker. For an individual source, select the mark to [open that participant’s live chat](15-conversations.md#one-click-into-the-stream). The subject still opens the decision.

**Voice and attribution.** The card names the author of the recommendation separately from who did the work. Label PM synthesis “Your product manager” and preserve the reviewer’s own wording under the finding. A measured result, a reviewer’s opinion and an unresolved assumption must look different in the copy. Show evidence and a route back to the exact run. Under Team, list assignment, requested and actual model, origin, stage, disposition, artifact and any exceptions. Keep tokens, transcript and diagnostics one disclosure deeper.

**One reply destination.** For project decisions Reply goes to the PM by default, with a visible “Reply to your product manager” label. For a standalone chat Reply returns directly to that conversation. Ask reviewer sends a scoped follow-up through the orchestrator to the named agent. A response to a provider permission prompt binds to exactly that prompt. A teammate’s comment continues to follow the [live review rules](04-review.md). Model agents never receive another person’s unsubmitted text. A worker can report, recommend or ask. Only an authorized decision can change the brief, extend access or release the result.
