# Mission Control design review

[Specification](README.md) · [Delivery gates](07-delivery.md) · 14 December 2026

Gemini ran at Extra High through Antigravity. It read the overview, all 15 chapters, the research notes and the dated-history change at 4dcfde7e. It sampled 19 of the 82 stills. The review covered the written design and repository integration. It did not run the desktop app or qualify any provider. We checked its findings against Hawk, the earlier corrections at 6dac4008 and the relevant images.

The most consequential change is the [release sequence](07-delivery.md#deliver-in-working-slices). A single owner can use Inbox, run a team, inspect its work and catch up before cross-account collaboration is available. The complete sharing journey still has to pass with independently authenticated participants.

## What changed

The numbers follow the detailed findings in the review. The opening summary used different numbers for several issues. Journey IDs refer to proposed acceptance cases.

| Finding | Decision and evidence to require |
|---|---|
| F01 · Account boundary | [Named review](05-system.md#sharing-between-accounts) needs its own invitations, grant exchange, relay and preview origin. Prove one recipient can lose access without interrupting others. J06, J58. |
| F02 · Dated history | Correct the moving page during source revalidation, invalid-range handling and local continuation. [Recap coverage](14-return.md#time-and-evidence-contract) still requires occurrence provenance, calendar resolution, safe evidence and explicit gaps. J45, J46, J63. |
| F03 · Runtime fit | [Worker contracts](11-delegation.md#wiring-changes-required-in-hawk) and [profile probes](12-agent-picker.md#what-changes-in-hawk) must handle actual instance identity, native seats, utility effort and local titles. Reject silent fallback. J22, J26, J59. |
| F04 · Machines | [Enrolled hosts](13-machines.md#hudson-implementation-contract) need scoped grants, large artifact transfer and a route that works after a client closes. A bridge-only connection can pause coordination. J39, J61. |
| F05 · Authority | [Home and seat rules](15-conversations.md#which-seat-can-act) separate peer contact, conditional dispatch and child control. Preserve the original authorization through restart. J48, J62. |
| F06 · System coverage | [Service contracts](05-system.md#contracts-for-the-rest-of-the-experience) cover the later chapters. A busy conversation cannot suppress an Inbox event. J51, J57. |
| F07 · Four builders | [Isolated worker inputs](11-delegation.md#one-instruction-covers-the-agreed-chain) and one integrator let four workers return patches without concurrent uncontrolled writes. Repository restrictions still apply. J60. |
| F08 · Ambiguous Opus | [Project choices](12-agent-picker.md#project-choices) separate favorites, defaults and disclosure rights. A fully resolved request starts on Send. J38, J59. |
| F09 · Source button | [Team rows](09-team.md#what-arrives-in-mission-control) open the relevant people or agents. An individual goes straight to chat. A synthesis belongs to the PM. J31, J65. |
| F10 · Live drafts | [Shared writing](04-review.md#live-writing-in-a-shared-review) keeps drafts separate from submitted totals. Only submitted comments can be answered or resolved. J16, J17, J58. |
| F11 · Offline effects | [Outbox](05-system.md#state-concurrency-and-failures) admits only explicitly eligible informational answers offline. Consequential approval requires a fresh online action. J04. |
| F12 · Visible updates | [Updates](14-return.md#what-earns-space) have a compact cue, revision-specific acknowledgment and full disclosure. Quiet hours and ongoing work remain legible when clear. J51, J55, J57. |
| F13 · Quota | [Connection selection](15-conversations.md#choosing-a-connection) uses only approved pools and fresh comparable observations. A shared subscription counts once. J53. |
| F14 · Navigation | [Entry and return](03-daily-use.md#entry-and-return) preserve Chief, Hosts, Account, Chats, compact access and old links. J02, J65. |
| F15 · Usage | [Measure nested calls](10-routing.md#interactive-work-under-load) and qualify Fast before promoting it. The cited prices concern other versions. Actual the primary reasoning model usage remains unverified. J22, J23. |
| F16 · Return | [Keyboard behavior](03-daily-use.md) keeps the primary button focused for repeat decisions. A heading never submits. Review and execution have different labels. J03, J20. |
| F17 · Direct chat | [Worker chat](15-conversations.md#one-click-into-the-stream) has a scoped recipient, Change plan and interrupted-write recovery. [Role guidance](08-colleague.md#align-the-existing-roles) separates status prose from evidence. J47, J54, J60. |
| F18 · Adaptation | [Preferences](08-colleague.md#learning-without-suppressing-information) cannot starve older work. Explain the next choice in the list and expose the effective scope. J18, J64. |
| F19 · Visual comparison | [Local reference and CI](07-delivery.md#visual-checkpoints-versus-production-truth) use separate comparisons. A 274 px rail plus a 5 px gap accounts for the measured 279 px. |
| F20 · Rollback | [Delivery gates](07-delivery.md) preserve existing review access and snoozes. Require stateful verification and applicable formal models. J12, J58. |
| F21 · Layout geometry | Layout notes and [geometry](02-visual-and-motion.md) correct the reviewer rail, bell, subtitle and first staged comment. |

## Scope of the code correction

The [PM and Chief journeys](../../e2e/executive/p2/history-window.test.ts) and [checkpoint journeys](../../e2e/runner/checkpoint-history.test.ts) cover a narrow part of F02. A new qualifying owner message arrives while the reader classifies the earlier page. The recheck stays on that page and still requires identical authorized evidence. Invalid event bounds have their own error. Local chronological search reports whether another page exists and the entry to continue from.

The review recommended more readable recaps. Raw source excerpts and older seat generations remain protected. A complete recap needs source-backed facts and permission to read them. The remaining entries above specify product behavior to build and verify.
