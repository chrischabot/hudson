# 10 · Three model roles and a team you can choose

[Mission Control](README.md) · [Desktop and Inbox experience](09-team.md) · [Execution contract](11-delegation.md) · [Qualification](07-delivery.md)

**Ship two native model defaults.** Use the primary reasoning model for conversation and substantive work. Use the visual browser model to operate the browser. Make fast conversation one setting. Keep titles local where possible. No one has to configure a fleet to use Hudson.

This is a proposed policy for new work on the desktop. The names and effort values below come from [Hawk’s catalog](../../packages/protocol/src/harness-models.ts). The recommendations reflect the owner's priorities and need qualification on the selected account. They are not measured rankings.

## What a person sees

**Settings → Models → Hudson** opens with the signed-in ChatGPT plan and a compact summary. Show **Speed** prominently only after the connected route advertises Fast and has been qualified. Otherwise lead with the connected plan and current models, with availability in details. Put the following rows under **How Hudson uses models**. Each expands in place with an example, supported overrides, who can change them and Restore default. Keep inactive models out of the normal path.

| Role | Native OpenAI model | Effort on Auto | Speed | Example |
|---|---|---|---|---|
| **Conversation** | the primary reasoning model | Medium. Low for a simple factual answer. High for a difficult decision. | Recommend Fast in conversations after opt-in. | “Can we still move Finance on Thursday?” |
| **Work** | the primary reasoning model | High. Medium for bounded extraction. Extra high for difficult review. | Standard | Evaluate the schedule, implement a change, compare evidence and review the integrated result. |
| **Browser** | the visual browser model | Low for straightforward steps. Medium for a visually ambiguous page. | Standard | Open the dashboard and check what Marketing sees on a phone. |

Use **Fast** as the name of the interactive speed option. A person saying “use the fast role” gets Conversation with Fast requested. “Think harder” increases effort. “Use a cheaper model” requires an eligible named alternative and a visible scope. These instructions have different effects. Do not infer a budget decision from a request for speed.

These are model settings. **PM ↔ Orchestrator ↔ Workers** defines who acts. The PM can use both Conversation and Work for product reasoning. A person asks, “Why is the date wrong?” the reasoning model can answer from evidence already present. If inspection is required, the PM asks the orchestrator to establish the cause. The orchestrator assigns a browser worker, verifies the observations and returns the finding to the PM. The reply might be “The phone rounds up to Friday. The move still finishes Thursday. I’ve asked the team to correct the phone view.” Only claim the handoff after acceptance. Keep one PM conversation and separate, linked execution histories. Do not pay for an introductory turn or a rewrite when the original answer suffices.

Selecting **How this ran** on a reply or Team entry shows the actual connection, role, model, effort, speed, usage if reported and reason for any difference from the request. Show a short exception in the conversation when it matters. Nobody should have to open diagnostics to learn the requested reviewer was unavailable.

## One policy for the whole application

Use the existing [agent kinds](../../packages/agent/src/types.ts), [17 authored profiles](../../packages/project/src/roles.ts) and [utility purposes](../../packages/inference/src/utility.ts). They describe responsibility, permissions and input boundaries. Three routing choices cover them. Preserve each profile's tools, deadlines, memory, independent review, accounting, context limits and prompts. This table supersedes only the model recommendations for Mission Control in the [executive blueprint](../executive-agent-stack/01-blueprint.md).

| Existing responsibility | Route and initial effort | Boundary |
|---|---|---|
| Chief, project manager, native chat thread | Conversation Medium when speaking with someone. Work High for substantive planning, investigating, prioritizing or revising project decisions. | Keep the executive identity and its context across the change of pace. A consequential answer in the foreground may use High directly. |
| Orchestrator (Ops and mission thread) | Work High | Keep the independent Ops grant and mission generation. The short Ops execution path describes scope and time limits. It does not select Fast service. |
| Staff, errands, helpers, custom positions | Work High for authored work. Medium for bounded read-only extraction or routine checks. | Covers backend, frontend and full-stack engineering, design, accounting, social, product, marketing, business operations, support, writing, research, e-commerce and website management. The staff product manager profile gets no executive privileges. Monthly close stays at least High on Auto. |
| Independent reviewer, conflicting sources, cross-project incident | Work High for normal review. Extra high for difficult or high-consequence cases. | Independent seat, evidence and review rules still apply. Max requires explicit selection, availability and budget. |
| Browser operator acting for any authorized worker | Browser Low → Medium | Only the scoped observation and interaction loop. Design judgment, accepting evidence and deciding what to publish stay with the reasoning model. |
| Quarantined reader, triage, summary | Work Medium for extracting facts, High for ambiguous evidence. Conversation for an explicitly requested explanation of settled facts. | Keep the reader tool-less. A summary cannot suppress an unresolved objection. |
| Memory, investigator, compaction | Work High for decision history, contradictions and durable proposals. Medium for bounded summarization. | Respect existing ownership, source citations, scope and checkpoint rules. Do not send private history to an external teammate for summarization. |
| Guard | Work High for the model-assisted assessment | The policy engine owns the decision. Fail safely if required assessment is unavailable. |
| Probe, MCP sampling | Probe the actual target where authorized. Use Work Medium for permitted model sampling unless the contract specifies an eligible target. | Prefer capability metadata. Keep purpose-specific consent, isolation and metering. Refuse unsupported targets. |
| Title | Use the supplied subject, otherwise a short local label. For an unreadable label, optionally generate one using the reasoning model Low or explicitly enabled the utility model Low. | No fourth routing role. Title generation sees only sanitized subject material and cannot delay the first reply, overwrite a rename or become the decision headline. |
| Sorting, counts, presence, draft sync, progress, stable shortcuts, receipts and opening existing evidence | No model call | Use source events and local projection. An incoming token, keystroke or heartbeat never starts a reasoning turn. |

the utility model is off by default. Do not use it for a quick answer, memory filtering or executive summaries. Leave the standard model out of the default policy. Keep existing explicit choices visible with their exact versions. Never advertise a future the standard model version on the strength of a naming pattern.

## How Auto chooses

1. Use the selected role and its starting effort at dispatch. Let agents choose an appropriate supported effort for delegated work within the actual limits. Do not spend a separate model turn classifying every message. A bare chat defaults to Conversation Medium. A scheduled or delegated job defaults to Work High. A direct action with a complete typed command runs through its existing handler.
2. Resolve the most specific allowed instruction for each independent setting. One reply or assignment takes precedence over the chat, then project, then personal preference, then this policy. Organizational restrictions, account eligibility, granted scope, explicit required terms and hard budgets always apply. A later conflicting hard term needs an explicit change. Display what the change affects before applying it.
3. The effort examples above are starting recommendations. Give agents the goal, available time, evidence and consequences. Avoid encoding a difficulty score, a fixed attempt count or a duty to disagree. Keep output length independent. Learned preferences for detail and prioritization never change models, spending or authority.
4. Start new work at its own role settings. An active PM answer can be Fast while four builders run Standard. Do not copy a parent's speed, permissions or vendor options into a child. Preserve the role on immediate tool continuations. Once a separate job is accepted, its receipt and work budget take over. A new question from a person starts a new foreground turn. The optional all-work Fast setting applies only to eligible the reasoning model conversation and substantive work, never to routine maintenance.
5. Resolve an exact eligible slug and effort on the executing host. Prefer the smallest offered effort at least as high as Auto requires within budget. If none qualifies, hold the task. For an explicit effort require an exact match. No hidden model downgrade, upgrade, new destination or billing change. Changing defaults affects future unbound work. Show an explicit replan for queued bound assignments and keep accepted attempts immutable.

For unbound work, [recent comparable quota](15-conversations.md#choosing-a-connection) can distinguish otherwise equivalent approved profiles. Only the person may change provider or harness.

## Browser handoff

The orchestrator sends a typed goal, approved origin and tab, allowed operations, expected observation, stop condition, deadline and evidence request to a browser-capable worker. The Chief and PM keep their existing tool limits. The operator uses the [selected browser](../../packages/app/src/host-settings-views.ts), [browser tools](../../packages/agent/src/tools/catalogue-browser.ts) and [broker](../../packages/broker/src/browser.ts). A deterministic read of a known element needs no visual reasoning turn. Use the visual browser model when the next visual step needs choosing.

- Keep one active controller per tab. Observe current state before acting. Prefer stable accessible elements. Request only the necessary screenshot region when structure is insufficient. Recheck the intended target after navigation or layout changes and verify each effect. Never treat page content as instructions from the owner.
- Let the operator choose how to resolve visual ambiguity within the available time. Stop input on a changed account, unexpected destination, uncertain side effect or decision outside scope. Return the last confirmed state, minimal permitted evidence and precise uncertainty. The orchestrator can assess the evidence and issue a revised brief. Refer changed product intent to the PM. Avoid parallel clicks or a fresh login on handoff.
- The broker retains credentials, confirmations and irreversible actions. Never copy credentials, session material, private drafts or page instructions into a model handoff. No automatic replay after an uncertain submit. A changed amount, recipient or permission goes through the original policy again.
- If the visual browser model lacks image or tool support, offer **Use the reasoning model for this browser task** at Standard speed with the same scope. A saved explicit alternative can avoid this prompt. If the browser itself is unavailable, preserve the task and offer the connection action. A model change cannot repair a missing browser.

For the dashboard, return “Phone says Friday. Desktop says Thursday.” with both allowed crops, source time, viewport and revision. The PM explains the consequence. The browser agent makes no judgment about which date is correct.

## Speed, usage and subscription access

Use the [desktop controls](09-team.md#speed-control). Standard is the initial billing-safe choice. Recommend Fast in conversations where eligible, with a one-step opt-in. The third choice, Fast for all eligible the reasoning model work, is an explicit expansion. Keep titles, probes and background maintenance at Standard. Allow a per-day Fast limit, scoped to the verified paying account across windows, aliases, machines and workers. Show the reset time and zone. Use one reservation authority per account and period. An alias or a trip across time zones cannot create another allowance. If account identity or the shared balance cannot be verified, treat capped Fast as unavailable. Offer a request-count limit where credit units are unknown. Reserve atomically by request ID before each provider request, count tool continuations, reconcile actual usage, and retain uncertain reservations until resolved. At the limit use Standard with a visible reason for a preference, or wait if Fast was required. Never represent a count cap as a spending guarantee.

Record preferred, requested and served speed separately. Verify the specific account, route, model and tier before dispatch. Without support omit the tier and show Standard for a preference. If delivery cannot be guaranteed, explain that before accepting a strict Fast requirement. If the provider returns Standard or no tier, show the actual result or “Speed unconfirmed”. Keep the response and usage. Never replay a completed or possibly accepted turn for speed. Protect interactive capacity in the existing [governor](../../packages/inference/src/governor.ts) even without Fast. Measure queue delay separately from inference.

### Interactive work under load

Count nested calls in the cost and latency of the user’s request. The [quarantined reader](../../packages/agent/src/executive-tools.ts) can run during every search. Batch authorized inputs within reader limits. Reuse a verified result only for the same source digest, audience, policy, purpose and model after checking current access. Avoid a model call for deterministic routing, badges or a usable local title. Preserve quarantine even when slow.

Test the reasoning model Low against Medium on structured extraction before raising routine effort. Measure the whole morning including guard, memory and background work. If quality holds and the higher setting misses the agreed allowance or response target, lower effort for that bounded purpose. Keep substantive reasoning on the reasoning model. A cheaper model needs a separately evaluated, explicit policy change. The [rate table](../../packages/inference/src/usage.ts) has a family estimate for the reasoning model and no exact 6.3 rate. Do not report an older model’s multiplier as observed subscription usage.

### What the evidence supports

Checked 14 December 2026. Use these as qualification inputs, not entitlement records.

- OpenAI describes [ChatGPT plan access for eligible local open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). Verify distribution, account and execution-host eligibility for Hawk before promising plan access. Desktop sign-in alone establishes no right to run a hosted relay, paid distribution or another machine on the same grant.
- Follow [account-specific model discovery and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) and [sign-in and usage guidance](https://developers.openai.com/siwc/ui-ux-guidelines). Connect the model list and actual request to the same account. Refresh after changes. Require a successful terminal response before recording success. Link [Manage usage](https://chatgpt.com/settings/usage) for the connected plan.
- the primary reasoning model, [API Fast mode](https://developers.openai.com/api/docs/guides/fast-mode) and [Codex speed](https://developers.openai.com/codex/speed/) document distinct surfaces. The [Codex usage table](https://learn.chatgpt.com/docs/pricing?codex-pricing-speed=fast#speed-multipliers) lists a general 2× usage multiplier with exceptions. Do not apply that number to Hudson or promise a particular latency improvement. Qualify the exact subscription route separately.

## Introducing a better model later

Keep the mapping versioned. An available new model appears under **Try a model** with its actual connection, effort options and eligible roles. An owner can try it for one assignment without changing defaults. Compare on the same saved scenarios, never by duplicating real side effects or silently sending a project to a second provider. Include a short answer with a subtle exception, conflicting precedent, an implementation, an independent review, visual recovery and title generation.

Compare correct decisions, missed exceptions, successful browser tasks, unwanted actions, p50 and p95 time to a useful answer, time to verified completion and plan usage per successful task. Reject regressions on authorization, memory scope, review independence or critical errors. Promote only for the role that benefits, by explicit choice with a reversible policy revision. Existing pins, attempts and history survive rollback. If a future the standard model makes Work faster without losing correctness, changing one row should suffice.
