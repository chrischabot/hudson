# 06 · What the research changes

[Brief](README.md) · [Acceptance plan](07-delivery.md)

A central idea in decision-inbox design is that the same work can move between people and agents without requiring each participant to reconstruct the conversation. The strongest objection is that a confident short summary may be easier to accept than to evaluate. We should test both propositions.

## Scope of design intent

A priority-ordered decision inbox lets people triage waiting questions, route work by tagging collaborators and review artifacts in place. Chat threads break down when many parallel streams compete for attention, while full project and manager conversations remain essential whenever a problem requires deeper design discussion. Hudson keeps both surfaces connected.

## Practitioner perspectives on decision inboxes

Practitioners have reported divergent experiences testing decision-inbox patterns in real workflows. These are first-hand accounts and opinions rather than controlled measurements.

[Maggie Appleton](https://x.com/Mappletons/status/2132886158128333147) describes testing decision inboxes at GitHub Next. She favors [a project lead handling agent conversations](https://x.com/Mappletons/status/2132886952374395076) and wants much more evidence at the point of choice. She questions [agents’ ability to explain visually](https://x.com/Mappletons/status/2132887503086469340), suggests [grouping related decisions and giving people time to explore](https://x.com/Mappletons/status/2132888947118538779), and sees room for [agents to help people debate prototypes and consequences](https://x.com/Mappletons/status/2132891520751575438). Her [examples of tailored interfaces](https://x.com/Mappletons/status/2132898267188830496) and [reservations about generated designs](https://x.com/Mappletons/status/2132898641073631513) motivate our experiment with designed components. The prototype shows test results and an interactive preview. The question is whether each helps someone challenge the proposed action.

[Ayman Nadeem](https://x.com/aymannadeem/status/2132987420526440624) says Nuanced built a prototype and chose to leave it out. Clearing requests felt administrative. Interdependent engineering choices required repeated reconstruction and took much of the pleasure out of building. Nadeem values discovering and shaping unexpected results, describes using both chat and longer documents, and expects fewer isolated choices to block agents. Finding the important work still matters. [Finlay](https://x.com/finlayekins/status/2133067888793940465) suggests rules for routine judgments. [Vamshi Kilari](https://x.com/vamshi_kilari/status/2133038137429655782) believes most human judgment has already shifted to system design and questions how the problem will change as models improve.

Separate two tests. Does a better explanation help someone catch a bad recommendation? With that explanation held constant, where do they want to think, experiment and decide? [Chapter 16](16-decisions.md) describes both. The public X pages exposed a limited set of replies on 16 December. Hartlib holds the author thread and side exchange in S4967 and S4968 and the Nuanced post with three public replies in S4969.

## What should change for the person

Appleton asks for enough room to “spend longer engaged with a single decision” in her [reply on fatigue](https://x.com/Mappletons/status/2132888947118538779). Nadeem would rather “stay in flow and make decisions in the context of what i’m building” in the [Nuanced account](https://x.com/aymannadeem/status/2132987420526440624). Both positions can hold for the same person in the same hour. The person sorting out a release needs a way to find an exception quickly. Once they discover the import design caused it, they need time and space to change the design. Faster answers could mean they never noticed the problem.

The table translates the comments into Hudson requirements. The impact column describes risks we need to test. We have no measurements of their incidence in Hudson. The [connected journeys](journeys/judgment.md) define the observations and failure conditions.

| Perspective and source | Impact on the person | Human goal and visible behavior | Check |
|---|---|---|---|
| Priority ranking and handoff, and [Appleton on the lead](https://x.com/Mappletons/status/2132886952374395076) | Following each worker competes with noticing a real deadline. | Find the exception and its owner. The PM settles routine work, explains urgency and keeps the original conversation reachable. Honor requested updates even on a quiet day. | J69, J72 |
| [Appleton on missing context](https://x.com/Mappletons/status/2132886158128333147), [writing](https://x.com/Mappletons/status/2132887503086469340), [visual tools](https://x.com/Mappletons/status/2132898267188830496) and [their quality](https://x.com/Mappletons/status/2132898641073631513) | A polished recommendation can conceal an unsupported assumption. | Be able to disagree for a reason. See the agreement, exception and alternatives, check a source, vary an input and inspect the consequence in an accessible view. | J66–J68 |
| [Appleton on switching](https://x.com/Mappletons/status/2132888947118538779) and [Nadeem on dependent decisions](https://x.com/aymannadeem/status/2132987420526440624) | Each new card can force someone to reconstruct a plan that has already changed. | Follow a dependency, correct the grouping, stop after a consequential answer and return to the same reasoning. | J68–J69 |
| [Nadeem on the pleasure of making things](https://x.com/aymannadeem/status/2132987420526440624) | Choosing among proposals can crowd out discovery and the person’s own ideas. | Move freely between discussion, writing and trying the result. Keep a surprising part, reject the rest, or start from a blank draft. | J71 |
| [Finlay on “rules and decision heuristics”](https://x.com/finlayekins/status/2133067888793940465) and [Kilari on “designing systems”](https://x.com/vamshi_kilari/status/2133038137429655782) | Repetition wastes attention. A silent rule can apply the wrong judgment at scale. | Set a boundary once, see what it affected and withdraw it. With increasingly capable agents, a day with no asks must still reveal a broken promise. | J72, J69 |
| [Appleton on “debating through prototypes”](https://x.com/Mappletons/status/2132891520751575438) | An appealing summary can erase the argument that would change the outcome. | Try the disputed behavior and correct how one’s position is represented. A dissenter can see the owner’s reason and what actually shipped. | J70, J67 |

The third visible reply to Nadeem, from Wesley Boland, expressed support without proposing a mechanism. S4969 preserves it. The public replies establish neither consensus nor a forecast for model performance.

### What evidence changes the design

**Keep a place to think.** [Barke, James and Polikarpova](https://arxiv.org/abs/2206.15000) observed 20 programmers using Copilot. They distinguish speeding up a known next step from figuring out what to do. [Huang and colleagues](https://arxiv.org/abs/2512.14012) describe experienced developers retaining control of design and implementation for quality reasons in 13 field observations and 99 qualitative survey responses. Neither study identifies a winning home screen. Give the same person a quick path for known work and a way to open up the problem without losing the question. Let them switch at will. Inferring expertise from their last few clicks would make the difficult cases worse.

**Make the explanation editable where it matters.** In [Appleton’s planning talk](https://maggieappleton.com/planning-agents) an agent tries three approaches and compares their impact on callers. [Nadeem’s specification walkthrough](https://www.nuanced.dev/blog/a-new-spec-interface) describes requesting a change to a selected passage and seeing each turn’s edits. These are concrete examples of interaction, with no comparative usability result. Carry the affected passage and results into a comparison. Let the person change a premise and see which conclusions must be checked again. Leave the previous result intact.

**Protect a person’s contribution.** [Zhang, Bu and Dhillon](https://arxiv.org/abs/2601.10236) report lower mental workload and lower ownership in assisted writing. Their 176 participants wrote different kinds of text across conditions, so task and assistance are confounded. [Doshi and Hauser](https://arxiv.org/abs/2312.00506) found higher ratings for writing and enjoyment alongside increased similarity across stories. Writing studies give us reasons to test for these losses in software. They cannot establish that Hudson causes them. Keep a blank starting point and make alternatives available on request. Measure authorship, useful surprise and effort independently. More generations or more accepted suggestions tell us little about enjoyment.

**Give disagreement something to test.** In [Dow and colleagues’ paired ad design study](https://hci.stanford.edu/publications/2011/PrototypingDynamics/PrototypingDynamics-CHI2011.pdf), people who shared several proposals incorporated more of their partner’s ideas in subsequent work. That finding motivates testing more than one prototype when the team disagrees. It supplies no ideal number of choices for every decision. Evaluate whether each participant can identify the other’s objection and its effect on the result. [Cherry and Latulipe’s Creativity Support Index](https://mkremins.github.io/refs/CSI.pdf) separates exploration, expression, immersion, enjoyment, value for effort and collaboration. Use these distinctions to diagnose an experience that is fast yet unpleasant. Our short interview is a local measure.

Hartlib I0033 records these follow-ups in S5038, S5040–S5041, S5044–S5046 and S5048–S5049. The seven studies and frameworks below also inform the gates. Together they support testing how people make choices. They leave the best placement and timing open.

## Seven lines of evidence

### 1. Someone must compare waiting questions across agents

[Wang, Liu and Wang, *When Should AI Agents Ask?*](https://arxiv.org/abs/2610.41129) study a model in which agents can search, ask or advance other work. In that model the best next question can depend on the others waiting. Their evaluation includes synthetic instances. The study does not validate a four-step priority icon, a particular scoring function or a rule for a human team.

**Design consequence.** Compare competing asks at the account level. A fast reply that frees three blocked jobs may matter more than an isolated recent update. Track progress possible without an answer. Show the reason behind ranking. Replay the same stream under chronological, agent-declared and dependency-aware ordering. Look at missed cutoffs, time spent blocked and the oldest overlooked request. Keep manual order controls.

### 2. Review begins before the agent finishes

[Dhanorkar, Passi and Vorvoreanu, *Human oversight of agentic systems in practice*](https://www.microsoft.com/en-us/research/publication/human-oversight-of-agentic-systems-in-practice-examining-the-oversight-work-challenges-and-heuristics-of-developers-using-software-agents/) interviewed 17 experienced developers. Their exploratory account covers setting limits, planning together, watching work and reviewing results. The authors describe relying on tests as a shortcut for correctness. Interview reports explain practices. They do not measure which interface reduces errors.

**Design consequence.** Preserve the manager chat, policy chip, live progress and evidence after execution. 40 green tests could still belong to the wrong revision. Insert this precise mismatch in the usability study. Does the reviewer see it before pressing Merge it? Does the reviewer know where to revise the plan?

### 3. A pleasant interface can produce a bad decision

[Buçinca, Malaya and Gajos, *To Trust or to Think*](https://arxiv.org/abs/2102.09692) compared interventions in an experiment with 199 participants. Requiring more deliberation reduced reliance on incorrect AI advice compared with simpler explanatory designs. Participants rated the most effective interventions least favorably. This was an AI-assisted decision experiment, outside the specific release workflow here.

**Design consequence.** Make routine, reversible decisions feel immediate. For a material change, show the target and exception beside the action. Compare the filmed quick action, a generic confirmation and a compact target-specific review using harmless simulations. Measure wrong approvals and perceived effort separately. If a fast version wins preference while increasing errors, it fails.

### 4. A reviewer needs to return to a place

[Iqbal and Horvitz, *Disruption and Recovery of Computing Tasks*](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/11/CHI_2007_Iqbal_Horvitz-1.pdf#page=9) used application, window and alert activity in a field study. Participants associated delays with losing task context. The authors discuss visual reminders. Their application-level resumption measure is a proxy. It cannot tell us that someone understood a particular decision again.

**Design consequence.** Preserve the evidence version, selected line, scroll anchor, last open question, unsent words and one-step return. Measure the first correct action after interruption, not just the time until the tab is visible. Test returning through a notification, a project conversation, a different device and a cold restart.

### 5. Presence must explain another person’s work

[Gutwin and Greenberg, *Workspace Awareness for Groupware*](https://chi1996.acm.org/proceedings/shortpap/Gutwin2/cg2txt.html) distinguish the identities of people working together, their locations, activity and the objects they use. This is a framework for design. It does not show that exhibiting every cursor improves work.

**Design consequence.** On a shared object, a cursor can mean “I am here”, a pin “I meant this”, a submitted comment “I am asking for this change”. Preserve the latter two after departure. Limit movement to the active view, offer Hide pointers, and provide a static equivalent. Test whether reviewers can match a request to its author and target when cursors are disabled.

### 6. Motion is useful when it protects identity

[Heer and Robertson, *Animated Transitions in Statistical Data Graphics*](https://sites.stat.columbia.edu/gelman/communication/HeerRobertson2007.pdf) report perceptual benefits in controlled chart transitions. [Shanmugasundaram’s thesis on node-link diagrams](https://hci.cs.umanitoba.ca/publications/details/quantifying-the-effects-of-smooth-view-transitions-on-perceptual-constancy) reports that shorter transitions worked as well as longer ones in those studies. Neither establishes a timing curve for a decision inbox.

**Design consequence.** Start from the [visual and motion layout targets](02-visual-and-motion.md). Preserve title, dock and target identity. Compare direct replacement, 160 ms and 330 ms advances with repeated reviews. Ask which item just changed and which action is now armed. Choose the shortest treatment that maintains orientation. No transition should delay the ability to navigate away.

### 7. Accessibility changes the exact implementation

Use [WCAG 2.2](https://www.w3.org/TR/WCAG22/) as the web acceptance baseline. In particular test [focus not obscured](https://www.w3.org/TR/WCAG22/#focus-not-obscured-minimum), [target size](https://www.w3.org/TR/WCAG22/#target-size-minimum), [character shortcuts](https://www.w3.org/TR/WCAG22/#character-key-shortcuts), [status messages](https://www.w3.org/TR/WCAG22/#status-messages) and [reflow](https://www.w3.org/TR/WCAG22/#reflow). Adopt [interaction animation control](https://www.w3.org/TR/WCAG22/#animation-from-interactions) as an additional product requirement beyond AA.

**Design consequence.** Quiet gray type, tiny icon buttons and hover expansion are strong candidates for visual regression and accessibility testing. Separate visible glyph size from hit size. Use accessible text for bars, dots, charts and pins. Ensure actions remain discoverable on touch and keyboard. Changing the appearance of a selected chip alone is insufficient feedback for a screen-reader user.

## Evidence record

Hartlib inquiry I0020, notes N0288 and N0289. The independent reviewer checked seven statements F9937, F9938, F9939, F9940, F9941, F9942 and F9943 and the new section in B0148 edition 10, chapter C233. They cover the modeled ranking result, forms of oversight, two overreliance findings, the presence/location distinction, the field study’s logging method and the short-transition finding. Review scope ends there.

The library could not capture X, LinkedIn, the mirrored post or WCAG directly. Two PDF copies had binary text renditions. The original public media was extracted separately. The web readings and frame measurements are documented here, outside that fact review. The ranking weights, copy, thresholds, confirmation policy and technical designs are Hudson proposals. No study cited here evaluated this design, demonstrated that twelve agents are manageable, or showed that a quieter screen improves delivery. Those are questions for the [journeys and human study](07-delivery.md).
