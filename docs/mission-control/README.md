# Mission Control · Hudson-Hawk

**Product specification and research report · Updated 16 December 2026**

[Daily journeys](journeys/README.md) · [Abuse and recovery](journeys/stress.md) · [Engineering and evidence](journeys/engineering.md) · [Design review and decisions](review.md) · [Delivery sequence](07-delivery.md#deliver-in-working-slices)

**The first release is for one person running many agents.** Open Inbox and see what changed, what needs your judgment and what can keep going without you. Make the next decision with the relevant evidence in front of you. Come back after an interruption and pick up exactly where you left off.

**How is the work developing?** The [strategic brief](17-leading.md) answers even when nobody needs a decision. See what changed, what the team learned, which new ideas matter and where you can help. Follow an insight into a working session with its author, try something together and return to the overview. The team keeps its authority throughout.

The [single-user journey](03-daily-use.md#one-person-twelve-agents) must be valuable enough that people choose it again on a busy morning. That is the [first release gate](07-delivery.md#prove-the-single-user-experience-first). Sharing with other people follows that proof. A team of agents is part of the single-user experience.

Mission Control is Hudson’s default starting surface. Keep the label **Inbox** inside it. Projects are still where a person works with the product manager. Chats are still where a conversation can develop. Neither becomes a prerequisite for discovering what happened overnight. A person who enters through a project, link or restored window goes straight there.

The central product requirement is [a colleague who understands the project](08-colleague.md). Bring the relevant agreement forward when it changes the answer. Explain what the person stands to gain or lose in ordinary language. Learn how much evidence and prioritization help they want, independently, in both directions.

**[PM ↔ Orchestrator ↔ Workers](11-delegation.md#who-talks-to-whom)** governs delegated project work. The PM understands the goal and the decisions behind it. The orchestrator assembles the team, handles execution questions and verifies the result. Workers are full Hudson, Claude Code, Codex or Antigravity agents. The PM explains the outcome and brings back any product choice that still needs a person.

**Success can be a morning spent in the project.** Follow [one import problem](16-decisions.md#from-the-inbox-to-an-idea-of-my-own) from a blocked question to an idea the owner writes, tries and verifies. The [source comments and human goals](06-research.md#what-should-change-for-the-person) explain why. The [connected journeys](journeys/judgment.md) measure judgment, continuity, authorship and control alongside speed. Queue clearance has no target.

[Deciding in the work](16-decisions.md) extends the single-owner plan. Keep the list easy to scan. Let someone investigate a recommendation, try alternatives, change the work and resolve related questions without repeatedly starting over. Test whether Inbox helps them find what matters and whether the project lets them keep creating once they get there.

## Read in this order

| Document | Decision it supports |
|---|---|
| [02 · Geometry and motion](02-visual-and-motion.md) | What has to look and feel the same? Layout measurements, typography, sampled colors, interaction states, motion intervals, cursor treatment and artifact anatomy. |
| [03 · Daily use](03-daily-use.md) | What deserves attention? Entry, stable ranking, counts, controls, answers, manager chat, safety, empty states and recovery. |
| [04 · Team review](04-review.md) | How do three people review one object without coordinating in another app? Sharing, access, pins, drafts, return, apply, compare and release. |
| [05 · System contract](05-system.md) | What must exist underneath? Current Hudson integration points, proposed records, authority, transport, persistence, replication and failures. |
| [06 · Evidence](06-research.md) | Which findings influence the design and which assumptions still need a test? |
| [07 · Delivery and acceptance](07-delivery.md) | How do we prove it works? Implementation order, image comparisons, responsive and accessible behavior, 77 acceptance cases and a human study. |
| [08 · The AI colleague](08-colleague.md) | How should Hudson use project history, choose the right words and learn when to offer more help or less? |
| [09 · PM, orchestrator and workers](09-team.md) | How does one request reach four builders and two reviewers and come back as a single decision? |
| [10 · Model roles and speed](10-routing.md) | When should Hudson use deep reasoning, Fast mode or a visual browser model? How can we try a future model without changing the whole product? |
| [11 · Delegation across providers](11-delegation.md) | How do we bind a team to the right connections, return questions and verify every review? |
| [12 · Choose a worker](12-agent-picker.md) | How do signed-in profiles, favorites and search lead directly to a running team? |
| [13 · One project across machines](13-machines.md) | Which machine has the right agent and files? What happens if a laptop sleeps or a remote result arrives late? |
| [14 · Coming back to work](14-return.md) | What changed since Tuesday? Which updates stay visible on a busy day, and when is it safe to celebrate? |
| [15 · Conversations and control](15-conversations.md) | How do I talk to a worker, change direction or ask an orchestrator to find, message, start, stop and resume another thread? |
| [16 · Deciding in the work](16-decisions.md) | How does the PM prepare a choice, show alternatives, pace connected decisions and help people work through disagreement? |
| [17 · Leading a team](17-leading.md) | What has the studio learned, where could I help, and how do I work alongside a designer and leave the team in charge? |

## Design assessment

**Shared in-place review reduces coordination overhead.** When reviewers inspect a prototype and return targeted annotations, the owner receives one consolidated question showing who said what and where, and a single action hands those exact requests back. Revisiting each changed spot in place removes the work of gathering feedback, restating it and remembering how to check it.

Proof can be a real test result, two paragraphs or a small preview. The heading, author, question and action remain in familiar places. A person can learn the rhythm without learning a different workflow for each agent. Rich dashboards belong **inside** a task, keeping the Inbox calm and restrained.

Merging a change, enabling it for everyone and sharing it with collaborators have very different consequences. Hudson keeps stationary controls, makes every destination explicit, and prevents the gesture that answered one card from acting on the next.

## What I would improve

- **Say what is waiting.** “Answered” can mean an agent replied or a person already made the decision. Use the actual outstanding verb and next owner. Let importance explain itself in one line on demand.
- **Keep a stable reading position.** The day’s order should respond to urgency without shuffling what someone is already reading. Bring new work in at a natural boundary. Keep even a quiet, old request discoverable.
- **Respect authorship.** The reviewer should know exactly who will see a note, which version it references and when it becomes a submitted request. Collaborators see the words as they take shape. Only the author submits them for action.
- **Show the exception first.** A single failed, stale or missing check matters more than 40 green results. Put the exception beside the action and keep the underlying record one step away.
- **End with evidence.** The recording ends on a slogan. A real workday needs a durable result, an honest pending state or a recovery action, plus a way back to the work.

## Product decisions

- **One key per action.** Return activates the focused primary button under the same rules as clicking. Repeated deliberate presses should work without manual refocusing between routine cards. A scope review has its own confirmation.
- **Write together.** Shared review participants see typing, corrections and deletions live. Sending commits the contribution to the review.
- **Adapt both ways.** Begin with balanced detail and guidance. Learn from each person’s actions. Preserve their control of both settings and keep authority separate.
- **Keep the same product manager.** Sign in with ChatGPT on desktop. Use the primary reasoning model for Conversation and Work, with optional Fast mode in conversations. Give visual browser operation to a vision-capable browser model. A local title usually needs no model.
- **Choose a team in plain language.** Choose from signed-in profiles or name the agents and machines in conversation. The PM records your team requirements. The orchestrator assigns the work and keeps questions, sources and receipts attached to it. A new decision gets attention once, regardless of team size.
- **Protect attention without withholding news.** Always surface consequential changes and requested updates. Let routine completions expand in place. Celebrate only when the Inbox is genuinely clear.
- **Reach the agent directly.** Open an individual mark to chat, or a group mark to choose a participant. A change of plan travels through the orchestrator. A change of provider requires the user’s decision.
- **Return feedback as it arrives.** Start one evolving bundle with the first submitted response, show who remains, freeze the accepted set and attach late feedback separately.

## Remaining design choices

Exact font assets, source easing, rank weights and public publishing remain configurable. Named review uses the [account boundary](05-system.md#sharing-between-accounts). The project files are a design and implementation brief. No live usability outcome is claimed outside verified runtime journeys.
