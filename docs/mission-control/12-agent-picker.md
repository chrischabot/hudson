# 12 · Pick a worker once

[Team](09-team.md) · [Delegation](11-delegation.md) · [Across machines](13-machines.md) · T3 tool reference

**“Four Gemini builders on the studio Mac, then two Opus reviewers on my work account.”** The PM captures that instruction. The orchestrator finds the exact agents, starts the build, waits for the integrated result and starts both reviews. If the project, profiles and permissions are ready, there are **zero further launch clicks**. Close the picker, keep talking to the PM or leave. The run survives the view. A [bridge-only machine](13-machines.md#hudson-implementation-contract) may still need the client for delivery. Show that exception before dispatch.

## One list, four ways in

- In a project conversation, plain language is sufficient. Never require a trip through a picker to repeat an unambiguous instruction.
- Select **Build** or **Review** on the Team line to change just that stage. The title reads **Build with** or **Review with**. A compact line underneath names the project, number of agents and selected machine. Opening the picker never changes the PM or orchestrator.
- In an ordinary worker chat, open **Thread settings** from its current model. The selection applies to that thread. If the thread is a mission worker, the orchestrator owns changes to its remaining work.
- **Settings → Models → Coding agents** manages connections, display names and defaults. Return to the same view after setup. The picker works without a settings visit when a default profile is ready.

The selectable unit is **one model through one harness profile on one machine**. Every worker is a full, separately addressable agent session. Four builders may use one profile, subject to its limits. Selecting four profiles is never required to get four agents.

## The reference image

The supplied T3 Code Thread settings image is archived locally in Documents → Hudson-Hawk → Mission-Control → T3-Code → IMG_1162.png. Its account labels stay out of Git. It is a 920 × 2000 portrait image. Measurements below describe the pixels as supplied. Behavior beyond the still is a Hudson design choice or is attributed in the tool study.

| Observed region | Hudson behavior |
|---|---|
| Rounded sheet starts near y142. Close and confirm circles centered near x87 and x833 flank a centered title. | A desktop popover anchored to the selected stage, 420 logical pixels wide where space permits. Compact screens use the sheet. Keep the title and dismiss/confirm controls visible while scrolling. |
| A star, Favorites heading and upward caret near y377. The first group spans x32–888, y420–1654. Twelve rows at about 103 pixels each. | Favorites first when present. Collapsible groups by connection follow in stable personal order. Empty favorites are omitted. Reopening reveals the current selection. Preserve scroll and expansion per scope. |
| Mark with a small account badge near x82. Text begins near x120. Primary model, secondary connection, optional Default badge. Checkmark near x720 and separate star near x806. | Use 52 logical pixel desktop rows, 24 pixel mark, 15 pixel medium model and 13 pixel muted connection. Keep the account readable even if the model truncates. Provide full text on focus. Use a 44 pixel touch target for the star. |
| Two the reasoning model entries, three pairs of Opus and Claude entries, one Gemini, a generic default and two local models. A second section starts below. | The same model can occur several times. Favorites and connection sections share selection state. A check means selected here. A star means saved by this person. Default means that connection’s default. None implies permission or readiness. Other T3 integrations in the screenshot are not promises of Hawk support. |
| Bottom controls float above the scrolling list with a filter button and Find a model. | Pin **Find a model** and filters. Add enough bottom inset for the last row to clear them. In keyboard mode focus search on open. The active option always scrolls fully into view. |

Use the existing Hawk surface, separator, type and focus tokens. Keep the selected tick and star in reserved columns to prevent horizontal jumps. Use the shared motion rules for opening and dismissal. Collapse a section around its stationary header in 140 ms. Keep search results still during keyboard targeting. With reduced motion, update immediately.

### Selection and search

The row says **Claude Opus** with **Claude Code · Work** below. Add **Studio Mac** to the subtitle when remote or ambiguous. Always expose the machine in accessible text and details. On small screens wrap the subtitle before hiding which account or machine pays. The full accessible name includes model, harness, profile, machine, selected, favorite, default and availability. Personal account labels are private to authorized viewers. Other collaborators can see the source harness and authorized work without seeing the owner's account name.

- Search all visible profiles and eligible hosts by model name, exact slug, family, harness, profile alias or machine. Normalize case and spacing. Rank exact matches, then favorites and project defaults, then recent successful choices. Preserve the user’s ordering on ties. An explicit harness, profile or machine in a request is a constraint. Never resolve two different payers by popularity.
- In the list, arrows move the active row. Return selects the focused choice and confirms in a single-choice desktop popover. In a sheet, tap to select and confirm with the check. Escape or Close discards the tentative selection. Star toggles independently and keeps focus. Tab reaches the star, filters and confirm control. Announce the result count once after search settles.
- A stage with existing assignments previews the affected slots, destination and context before **Apply to remaining work**. A new request runs on Send. Selecting a favorite never starts work. An eligible approved stage starts when dependencies settle, including after a background wake.
- Search includes **Machine**, **Agent**, **Profile** and **Available now** filters. Do not hide an unavailable current choice. “Work · Sign in again”, “Studio Mac · Offline” and “Not enabled for this project” have distinct remedies. No matches offers Clear filters and Add connection. A disconnected host means incomplete search coverage.
- A change to an active profile, model, advertised options or machine invalidates stale proposed selections. Keep the named choice visible and revalidate before dispatch. Switch only the remaining authorized work. No silent transfer to a similarly named account.

Use [quota as a tie-breaker](15-conversations.md#choosing-a-connection) for an unbound assignment when the profiles are already interchangeable. A provider change always belongs to the person.

## Profiles belong to the execution host

**Single account.** Probe the supported default installation and existing signed-in context on the chosen host. Show the usable models immediately for an enabled connection. Reuse the vendor session through its supported interface. A positive probe and a later launch must refer to the same profile. A valid login does not need another OAuth round trip.

**Several accounts.** Choose **Add profile → Claude Code → Use existing folder**, select a directory on that machine and give it a short name. Show the verified account if available and its billing connection. Offer **Sign in** only when required for that profile. A remote folder selection stays on the remote host. Never send a local path to a different host. Retain the original task through setup. Removing a connection removes Hudson’s binding and never deletes the external profile.

| Connection | Binding and isolation |
|---|---|
| Claude Code | Resolve an explicit profile directory first, otherwise the configured default environment or normal Claude home. Use the same effective CLAUDE_CONFIG_DIR at discovery, sign-in check, launch and resume. Preserve the OS home and vendor credential access. Isolate each process. Never chmod, clean, copy or replace a user-owned directory. |
| Codex | Distinguish the native Hudson ChatGPT plan, brokered Codex and separate signed-in Codex profiles. Resolve CODEX_HOME per local profile. Show the connection used even when all three offer the reasoning model. |
| Antigravity | Reuse the connection’s signed-in ACP profile with its own GEMINI_HOME and runtime configuration. Keep distinct profiles isolated. Verify the session and advertised models. Do not assume an arbitrary shared directory or a successful login elsewhere identifies this connection. |
| Hudson | Use the chosen native subscription profile and [role policy](10-routing.md). Keep the executive seats native. |

A host-local registration stores a stable instance ID, harness, profile reference, display alias, authentication mode, connection generation, eligibility, available models and option descriptors. The browser and other machines receive only the authorized projection. Keep tokens, environment, absolute profile paths and raw authentication output local. Never import another application's credentials or silently enable API billing.

Key favorites and active selections by owner, host, instance and exact model. Store options separately. Keep selection and default scope explicit. Renaming a profile preserves its identity. Replacing the account behind a folder invalidates the old binding, outstanding approvals and pending disclosures. An entitlement refresh for the same verified account can resume eligible queued work. A different account needs a newly bound choice. Show duplicate aliases with a safe differentiator.

## Project choices

A star saves a favorite. **Use for Opus reviews in this project** binds family and role to the selected model, harness, profile and host, or to an explicitly approved pool. Keep this binding separate from a connection’s Default badge. Explicit instructions win. If Opus appears on both Claude Code and Antigravity without a binding, ask once which connection to use. Offer **Just this time** and **Remember for this project**. Never infer a harness from popularity.

Permission to share is separate. On first use show the destination, account, input categories, operations and duration. Offer one assignment or a revocable project grant. Store the owner’s acceptance with scope, audience, allowed profile generations, expiry and revision. At Send resolve the original authenticated request, project policy and disclosure grant. Use only the intersection of permitted inputs. For owner-only sources require an explicitly released excerpt or a new authorized submission. Enabling a profile alone never expands a source audience. Show the resolved team inline and start without another click when all terms match.

**Allow equivalent accounts** defaults off. A person can group named accounts with the same provider, harness, model, permitted billing terms and disclosure scope. Name each payer when granting that discretion. Never pool work and personal profiles implicitly. Removing a member stops new selections and prompts revalidation of queued work. A saved default cannot survive an account replacement unnoticed.

## What changes in Hawk

This supersedes the blanket interactive-only rule **for authorized mission assignments** in the [earlier runner design](../effect-redesign/03-effect-architecture/02-agent-runner-inference-and-harnesses.md). That rule describes Hawk’s current code. It is not evidence of a provider-wide requirement. The new design preserves direct human turns, actual vendor permission requests, policy and financial limits.

1. Extend [discovery](../../packages/host/src/harness-auth.ts) and [list and probe](../../packages/host/src/ssp/harness.ts) from a harness kind to distinct host-local instances. Replace the assumption in [external work](../../apps/cli/src/external-work.ts) that every named directory is under Hudson’s own home. Distinguish owned transient storage from an existing profile. Audit [Claude](../../packages/runner/src/external-drivers/claude.ts), [Codex](../../packages/runner/src/external-drivers/codex.ts) and [Antigravity](../../packages/runner/src/external-drivers/antigravity.ts). Limit directory creation, permission changes and cleanup to Hudson-owned storage. Never change an imported directory’s permissions. Probe and launch with the same explicit profile environment, without inheriting unrelated auth variables. Discovery currently filters profile-specific overrides, returns static models and defers Antigravity account verification to the session. Distinguish installed, sign-in unverified and ready. Replace the external runner’s unknown-slug fallback with exact live validation or a held assignment.
2. Add a distinct **mission** origin alongside direct human input. Home validates the objective and issues limited authority for the orchestrator to schedule the named stages, workers and permitted follow-ups. Bind the execution host, project, account, instance, model constraints, mission generation, assignment, allowed inputs, actions, limits, expiry and request ID. Check these at admission and execution. Preserve the true sender. Never set a human flag on an agent message.
3. Carry that origin through [descriptors](../../packages/protocol/src/harness-models.ts), [policy](../../packages/runner/src/external-runtime/policy.ts), [queue and recovery](../../packages/runner/src/external-runtime/runtime.ts), [Claude](../../packages/runner/src/external-drivers/claude.ts), [Antigravity](../../packages/runner/src/external-drivers/antigravity.ts) and [Codex](../../packages/runner/src/external-drivers/codex.ts). Validate each submission independently. A mixed queue cannot borrow a neighboring human message’s rights. Update protocol and replay fixtures together.
4. Distinguish the right to use a signed-in profile from the right to perform a specific action. An authorized mission can proceed through its agreed stages without further clicks. A standalone timer, unrelated agent or stale mission cannot acquire authority merely because a profile is signed in. A named connection that genuinely cannot support delegated work should say so at selection time. A vendor approval for a particular effect still goes to the authorized person.
5. Verify default and custom directories in both arrival orders and concurrently, including an expired login, a profile switch and a restart. Record the actual connection used at the launch boundary. Require zero duplicate sign-ins, zero routine Start prompts and zero cross-profile session reuse.
