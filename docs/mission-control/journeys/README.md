# Mission Control · How people use it

[Product brief](../README.md) · [Feature map](../../feature-map.md) · [Verification contract](engineering.md) · [Abuse and recovery](stress.md)

Start with one person on a Monday morning. The owner has a message to answer, a customer problem nobody understands yet, work waiting for a decision and a launch approaching. Their agents know the project. The owner should be able to get to the right evidence, do something useful and leave.

Run [Can I still shape the work?](judgment.md) across the personal, launch and design journeys. It specifies the seeded choices, observable effects, counterexamples and human measures for J66–J72.

## Choose a journey

- [My day, MC01–11](personal.md) starts at first sign-in. Receive a message, triage twelve agents, get interrupted, come back after a week, adjust the experience and reach a truthful stopping point.
- [Fieldnotes, MC12–22](launch.md) follows a product from its first brief through launch and into month three of a 90-day commitment. [Launch morning](launch.md#mc16--launch-morning-decide-from-one-screen) puts support, public communications, customer feedback, bug reports, product and engineering in one Inbox.
- [Directing agents, MC23–32](agents.md) covers profiles, a large mixed team, browser work, quota, independent review, conditional starts, control across machines and recovery.
- [Design and release, MC33–40](design.md) starts with a private markup loop. Add other people only after the personal experience works. Revisit every requested change against the released version.
- [Work people already bring to Hudson, MC41–50](continuity.md) covers personal errands, channels, connected apps, automation, long jobs, an account hold, forks and recovery.
- [Directing the Beyond studio, MC51](studio.md) follows a strategic insight into a visual working session with the designer and back to the brief. Run all three paths and five faults.

Each journey has a starting state, actions and observable evidence. The [map](../../feature-map.md) connects them to the 77 detailed acceptance cases. Pair each with the [fault catalog](stress.md). The [engineering contract](engineering.md) defines which claims can be checked automatically, which need a running system and where informed judgment matters.

[Deciding in the work](../16-decisions.md) adds J66–J72 to existing journeys. Run the linked cases against their stated fixtures. The counts below describe baseline and fault variants, not the number of assertions, study participants or product passes.

## The first morning to put in someone’s hands

Use MC03 → MC02 → MC16 → MC34 → MC05 → MC39 → MC11 with the same owner and data. All turns advance the same clock. Do not reset between stops. The owner signs in once and never invites a colleague. A native team is sufficient.

1. Give them the goal “Make sure customers are safe and decide whether the announcement can go out.” Do not point at controls. Before showing the history, record what they expect to hear about.
2. Pause after they inspect the first report. Ask “What happens if you do nothing?” and “Who is doing what now?” Introduce an unrelated interruption, then deliver a correction. Watch how they find the change.
3. Ask them to point out a flaw in the preview and have it fixed privately. Watch whether they can verify the fix without finding a worker transcript. Confirm which actions actually occurred at the synthetic destinations.
4. When they leave, ask which work still needs attention. On later mornings make Inbox and their previous workflow equally available. Record voluntary return and reasons for bypassing Inbox.

If they need a private checklist of what Hudson might have missed, record the first missing fact. Reproduce the omission before tuning the ranking or changing prompts.

## What the owner experiences

Run this connected example with the launch project and controlled destinations. The words illustrate the quality of explanation. Evaluate meaning and evidence independently of the exact phrasing. This is a day in the product, separate from the five-checkpoint stress fixture.

**09:00 · A familiar question.** Alex asks about old links. The first line of the draft says “Your existing links will work for 90 days after launch.” The owner checks the agreement, adds a sentence in their own voice and sends. The same thread now shows who received it. The owner returns to the other waiting decision before its 09:18 cutoff.

**09:34 · A decision with a clock.** A successful import appears just above the first question. A customer has reported private notes in an export. [The question about pausing the launch](launch.md#mc16--launch-morning-decide-from-one-screen) explains that the team is still checking. The owner can see both facts and the 10:00 posting time without opening a transcript.

**09:36 · One destination is silent.** The owner pauses two posts. One platform confirms. The other times out. Hudson says “The newsletter is still on hold. One post is paused. We’re checking the second with the scheduler.” A link opens that exact scheduled post. The owner can still answer the customer. A later receipt settles the second pause without another click.

**09:40 · Work I can do myself.** The owner opens a preview and marks where a date is unclear. The existing project decision answers a worker’s question about the time zone. The owner never has to relay it. While writing a private reply, they leave for a meeting.

**10:20 · Back where I was.** The original draft and scroll position return. Above the draft Hudson says “We’ve reproduced the export issue on phones too. Your draft says it only affects desktop.” The old Send action is unavailable until the owner inspects the change. They amend the sentence. Engineering’s failed first fix stays attached to the same investigation. The owner can follow it or go back to the preview.

**16:10 · A green build and an open problem.** The release job succeeded, but one region still serves the older version. Hudson offers the affected region’s evidence and a recovery choice. Public copy stays held until the owner has verified the outcome and approved that copy. The person can explain exactly what customers will see.

**17:05 · A real stopping point.** The corrected service has been verified, the owner has resolved the remaining asks and read the promised updates, and three workers are still running. The closing illustration appears once. The owner can leave knowing what will bring them back.

Repeat with a quiet day. No new asks arrive. One worker finishes routine research, the person starts a new thought directly in Chats and later expands **Show completed work** to find the original evidence. The Inbox never invents urgency, celebrates on every visit or makes the person process a summary before working.

## Take one story into a test session

Run `bun scripts/mission-control.ts --plan MC16` for the launch decision. It returns one JSON record with the task, evidence, five disruptions, related acceptance cases and relevant operations. Run the baseline, reset the same fixture and apply each disruption separately. Save the first difference between what the person could see and what the source actually did. Then run the combinations in [the fault catalog](stress.md#combine-failures).

Omit the ID to export every record. There are 51 baselines and 139 individual fault runs. The 190 planned runs include six studio runs added after the earlier 184-run implementation snapshot. Each has a stable identifier such as MC16-A13. Every exported record starts as **planned**. For a study give the person the goal only. Keep expected results, fixtures and scoring outside the participant’s view and out of the agent’s context.

## What counts as coverage

Run `bun scripts/mission-control.ts --check`. A green result means all declared journeys have traceable structure, every listed capability has a failure case, and each J case and design chapter is mapped. A file name or synthetic fixture is insufficient evidence of product behavior. Keep the design inventory open to new scenarios. Never collapse mapped, executed, passed, observed in production and preferred by users into one percentage.
