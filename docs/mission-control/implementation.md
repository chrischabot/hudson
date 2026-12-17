# Mission Control · Implementation record

[Brief](README.md) · [Delivery sequence](07-delivery.md#deliver-in-working-slices) · [Evidence rules](journeys/engineering.md#evidence-to-retain)

This page records what has been built and what evidence exists. “Tested” means the named journey ran against a real Hudson host process in this checkout. It does not mean deployed, packaged or preferred by a person. The other chapters remain the specification.

## Where each slice stands

| Slice | State | Evidence |
|---|---|---|
| 1 · Baseline | Captured | With two projects asking, the previous screen listed one request and labelled it “Project”. |
| 2 · Aggregate, coverage and marks | Host side built and tested | [Inbox journeys](../../e2e/mission-control/inbox.test.ts) |
| 3 · List, decision card and dock | Built and tested in a real browser. Launch opens the Inbox on web and desktop. | [Screen journeys](../../e2e/mission-control/inbox-screen.test.ts) |
| 4 · Updates, private annotation and recovery | Built and tested in a real browser with a scripted model. One person can open a page, comment on it, send the comments as one request, follow the work, compare before and after, and accept. | [Change journeys](../../e2e/mission-control/changes.test.ts), [review screen journeys](../../e2e/mission-control/review-screen.test.ts) |
| 5 · Model roles and speed | Conversation and Work roles, effort, Fast, the daily limit, local titles and “How this ran” are built and tested with a scripted provider. A chat can hand a page check to a browser helper that runs on the visual browser model in a real browser. | [Policy journeys](../../e2e/mission-control/models.test.ts), [browser helper journeys](../../e2e/mission-control/browser-operator.test.ts), [settings and composer journeys](../../e2e/mission-control/models-screen.test.ts) |
| 6 · Delegation and agent picker | Built and tested with fake agent programs and a real browser. A named team runs from request to release question. One picker changes who builds, who reviews and who an ordinary chat talks with. Accounts live in Settings. | [Team journeys](../../e2e/mission-control/agents.test.ts), [screen journeys](../../e2e/mission-control/agents-screen.test.ts), [review slots](../../e2e/executive/p2/independent-review.test.ts) |
| 7 · Machines and peer conversations | Machines are built and tested with two Hudson hosts on one computer. The Inbox shows work from both, answers and messages reach the one that holds them, and a computer that is away keeps its last known rows with their age. A manager, the chief or an orchestrator can find other work across projects and computers, ask its orchestrator a question, and hold new work until that orchestrator confirms a condition. | [Machine journeys](../../e2e/mission-control/machines.test.ts), [conversations between teams](../../e2e/mission-control/asks.test.ts) |
| 8 · Single-owner qualification | Built and tested. The trials with people are open. A manager’s own proposal reaches the Inbox and the project with checked sources, comparisons, trials and linked questions. The strategic brief leads from the Inbox to one place, its pictures, its people and the basis of each claim, and back. The owner can sit down with the designer or the orchestrator at a shared board. The owner can change what one place is for, take a question to another team, and read later what it led to. In the project, the owner writes in the plan beside the conversation, sends one passage, tries what comes back and saves their own version. Routine questions can be settled in advance, by an instruction the owner agreed to and can end. A launch morning with 1,166 messages is scored against the plan. Every new screen is measured for names, contrast, target sizes, focus and layout in both themes and at narrow widths. The screens are measured against the layout geometry targets. The packaged Mac app has been through a crash and a relaunch. What is left needs people, in [the trials](study.md). | [Proposal journeys](../../e2e/mission-control/proposals.test.ts), [proposal screen journeys](../../e2e/mission-control/proposals-screen.test.ts), [the way back](../../e2e/mission-control/way-back.test.ts), [brief journeys](../../e2e/mission-control/brief.test.ts), [brief screen journeys](../../e2e/mission-control/brief-screen.test.ts), [sitting down together](../../e2e/mission-control/sitting.test.ts), [the shared board](../../e2e/mission-control/sitting-screen.test.ts), [directing one place](../../e2e/mission-control/directing.test.ts), [directing from the screen](../../e2e/mission-control/directing-screen.test.ts), [writing in the plan](../../e2e/mission-control/document.test.ts), [the plan beside the conversation](../../e2e/mission-control/document-screen.test.ts), [instructions](../../e2e/mission-control/instructions.test.ts), [instructions on screen](../../e2e/mission-control/instructions-screen.test.ts), [the flood](../../e2e/mission-control/flood.test.ts), [the flood with a product manager that believes it](../../e2e/mission-control/fooled.test.ts), [the same questions without a mouse](../../e2e/mission-control/access.test.ts), [layout geometry](../../e2e/mission-control/layout-geometry.test.ts), [the packaged app](../../e2e/mission-control/packaged.test.ts), [a date that has to be confirmed](../../e2e/mission-control/finance.test.ts), [how fast it stays](../../e2e/mission-control/pace.test.ts), [the trial kit](../../e2e/mission-control/study.test.ts) |
| 9–11 · Shared review | Built and tested with separate accounts on separate Hudson hosts, a local relay and real browser windows. **Off by default.** It stays off until the single-owner gate passes with real people. | [Together](../../e2e/mission-control/shared.test.ts), [safety](../../e2e/mission-control/shared-safety.test.ts), [on screen](../../e2e/mission-control/shared-screen.test.ts), [live writing](../../e2e/mission-control/live-screen.test.ts), [disagreement](../../e2e/mission-control/disagree-screen.test.ts), [out and back](../../e2e/mission-control/delivery.test.ts) |
| 12 · Combined qualification | Every planned run is tied to its tests or to what is missing. The morning runs as one piece. The gates that need people, accounts or a second computer are open. | [What is proven](qualification.md), [the first morning](../../e2e/mission-control/day.test.ts) |

[What is proven, and what is not](qualification.md) counts the 190 planned runs. None has been judged by a person.

## Decisions made while building

- **Order comes from recorded facts.** Deadlines, dependencies, assignments and waiting time set the level. An agent saying its own request is urgent changes nothing. It can only mark a request optional.
- **The Inbox never executes anything.** It returns a typed reference to the original question or decision. Answers go through the existing `interaction.answer` and `room.answer` paths with their version and digest checks.
- **One item per outcome.** A mission waiting on a decision is shown as that decision. A worker thread is represented by its mission.
- **A missing source is named.** A project that cannot be read, or that lives on another machine, is listed as unavailable and the result is marked incomplete.
- **Existing snoozes still hold.** They keep their original return time.
- **An ask carries its own facts.** A decision can hold a short title, a few plain paragraphs and checked facts, including what failed or is missing. Adding facts to an open ask makes a new version, so an answer to the old facts is refused.
- **Drafts belong to the person, not the window.** An unsent reply is kept on the device at once and on the host shortly after, because each conversation room has its own browser storage.
- **Answers are online only for now.** Without a connection the Inbox says nothing was sent. Queueing reversible answers offline is still to do.
- **Archived threads moved under Chats**, and the rail lists five recent conversations instead of the full directory.

- **Say it once.** Each answer appears only on the control that gives it. The recommended answer is the prominent button, a second answer sits beside it, and a list appears only when there are several answers and no recommendation. Titles, counts, labels and helper text that repeat something already on screen are left out. A test counts the words on a decision card.
- **One change request, frozen when it is sent.** The exact notes, their versions and the page they describe are stored in the same transaction that creates the orchestrator’s mission. Repeating the request returns the same job. A second request for a version that is still being changed is refused and the notes are kept.
- **Every requested change gets its own answer.** A mission started from comments cannot settle with a prepared result until it reports each numbered change as applied, skipped, blocked or failed. If it ends without one, the missing ones say “No result reported”.
- **The orchestrator receives the request.** Workers get the exact original file through `mission_artifact_read`, which can now save it into the worker’s own write paths. They never receive the person’s comments as authority for anything else.
- **Pages run isolated.** A preview is served with a sandbox policy, so it has an opaque origin, no network, no storage and no access to Hudson. Hudson talks to it over one private port and treats what it says as page content.
- **Before and after text is read from the pages.** The agent’s own description is shown separately from what the page said when the comment was made and what it says now.
- **A preview is part of the address.** The open page, its view and its mode survive reload and Back. Side view and full view keep the same running page.

- **The host decides effort and speed for every request.** The runner says whether a person is waiting. The host answers with the model, effort and tier when it grants capacity, so a changed setting applies to the next request and nothing is restarted.
- **A person waiting means Conversation. Everything else is Work.** An explicit choice on a chat wins over the project, then the personal setting, then the default.
- **No quiet substitution.** If the chosen model or an explicit effort is not on the account, the turn is held. Missions that name no model use the newest the reasoning model and are refused if there is none.
- **Fast appears only after this account has proved it.** Live qualification sends one Fast request and checks the tier on the receipt. Until then there is no Speed setting and no Fast button.
- **A daily limit is reserved before the request is sent.** A downgraded or unsent reply gives its place back. An interrupted one keeps it. The day belongs to the time zone in which the limit was set.
- **A browser helper’s ticket opens pages and nothing else.** The host decides who is a browser helper from its own record, signs that into the ticket, and the broker refuses every other method: payments, sign-ins, secrets, scripts, uploads and connections. Closing the helper ends the ticket.
- **Without the visual browser model the page check is refused with a choice.** It never moves to another model by itself.
- **Threads are named from their first message.** No model is called unless the message cannot be read as a name and the owner chose a model for that.

- **The team is frozen with the mission.** Home fills in the account and computer for each worker. The orchestrator chooses the work and never a different agent, payer or machine.
- **A worker that cannot start keeps its place and its reason.** It starts by itself once the reason is gone. Nothing is launched twice or moved to another account.
- **A mission finishes as succeeded only when every reviewer approved the delivered version.** Otherwise it ends as partly finished.
- **Outside workers get the brief and the named files, in their own folder.** The folder is deleted with the conversation.
- **Choosing an account is the permission.** The picker asks once, in place, the first time a project uses an account. Work that has started keeps its agent.
- **The picker groups models by account and names the account once, on the group.** Rows repeat it only in favorites and search results, where it tells two rows apart. An account that needs attention stays visible with its reason. Chapter 12 shows the account on every row.
- **The orchestrator is “Coordinated by Hudson”.** Each member line leads with what that member is doing. The agent’s name is on the team line and in the accessible name.
- **A team’s row shows the agents doing the work**, not the orchestrator.
- **A chat with another agent names it in the header, and the name is the control.** A chat with Hudson keeps the choice in its menu.

- **The computer with the account’s Home asks the others. No other pair may act for the owner.** Sandboxes never may. A computer that stops sharing takes its rows with it.
- **A conversation is read and answered on the computer that holds it.** The host passes on a short list of the owner’s actions: reading, answering, messaging, stopping and reviewing. Settings, secrets, files, terminals, renames and deletes stay on that computer.
- **Out of reach is not the same as failed.** A lost answer stays “checking” until the computer that holds the request replies. Only then can the person send it again.
- **A stop is kept until it arrives.** It ends the run that was going when it was asked for and never a later one.
- **A project has one Home.** A computer that takes part in a project refuses to start a second one.
- **Two tools, not eight.** `work_find` lists or searches missions across the owner’s projects. `work_message` asks another mission or answers a question. `mission_dispatch` takes an optional condition. Reading, stopping and steering another team’s work stay with its own orchestrator.
- **A condition is a question to the team that knows.** The new mission is reserved at Home and starts once, in the transaction that records a yes. “Not yet” is passed on and the question stays open. If that team ends without a yes, the manager confirms from its result or drops it. After two weeks without an answer it is dropped and the manager is told.
- **Another team’s words are information.** A question or answer never changes an assignment, a path or a permission.
- **Work shared with the owner alone never appears in another project’s search.** A computer that could not be searched is named.
- **A message wakes an orchestrator that is waiting for its team.** “Send now” used to sit unread until the wait ended, which could be hours.
- **Large files cross in parts.** A mission file can be up to 1 MiB. It becomes an artifact only when every part has arrived and the whole matches its digest.

- **A manager supplies words and references. Hudson supplies the facts.** A proposal names earlier decisions, saved facts, missions, checks, events and versions. Home looks each one up whenever the ask is shown or answered. A manager can say what failed or what nobody checked. It cannot say that something passed.
- **A source that is missing, revoked or somebody else’s reads the same.** The person sees that one source can’t be opened, and nothing about it.
- **What the person saw is what they answer.** The state of every source is part of the version of the ask. If a check fails, a newer build appears or a linked decision is made, the old answer is refused and the card shows the change.
- **An answer that rests on something unproven cannot be sent.** The choice stays readable with its reason. Checks that ran on a different build never clear a release.
- **A question that has to come second waits for its manager.** Once the first one is answered, the second moves to In progress until the manager corrects or withdraws it. It keeps its original age. Two questions that would wait for each other are refused.
- **A comparison lives inside the answer it belongs to.** The time, the amount, the preview or the trade-off sits under that choice. Nothing names the choices a second time.
- **Hudson does the sums.** A number nobody supplied makes the result unknown, never zero. A quiet period counts only when it was watched to the end.
- **Trying something decides nothing.** The person’s own numbers and times are private, survive a restart, and go to the manager only with a question they send. The manager’s answer appears beside the question, and says so when the ask has changed since.
- **After thinking something through, the result stays.** Only a plain answer moves on to the next request by itself.
- **One question, two places.** The same card opens in the Inbox and beside the project conversation. It has one answer and one receipt.
- **The Inbox stays in the room you are in.** Coming back from another conversation no longer reloads it.

- **The brief is written by the manager and checked by Hudson.** One tool records what changed for the goal, what the team learned, whose idea it was and what changed outside. A claim needs a source the owner can open. An idea needs its author. The same entry twice adds nothing.
- **Hudson writes the sentence around a number.** It always says who took part and out of how many. When only agents took part, the brief says that no person has tried it.
- **Worse news and corrections come first.** A corrected entry shows what was said before.
- **What a place is for changes only with the owner.** A manager describes the goal once. A different goal is refused.
- **No badge and no required reading.** The most consequential development shows above the requests, even with nothing to decide. It goes away when the owner marks the interval as read. If an open question already carries the same fact, only the question shows.
- **“What changed?” is a page with an address.** It holds the brief and the dated facts for the same interval. Each level keeps its own scroll, open entries and focus, also after a visit to a conversation in another room.
- **A picture says what it is.** Running version, captured frame, recording, sketch and generated picture are labelled on the picture.
- **Closing a preview survives pages that add their own history.** It used to take a second press.

- **Thinking aloud happens in a copy.** “Talk it through” copies the designer’s or orchestrator’s own conversation. The copy keeps its history. It can read files and use the board. It cannot edit, run, start or message anything. The original never hears of it.
- **If the original cannot be copied, the owner is told.** A conversation with an outside agent, or one that is gone, gets a fresh partner with the facts about the place. The board says it has no memory of the work.
- **One board, two authors.** The board is a list of changes. Each side can undo its own last change and never the other’s. Drawings, notes and order survive a restart.
- **A detail has a name.** Pointing at a picture finds the part’s own name. The same list of names is there for the keyboard, so nobody needs a pointer to say which window they mean.
- **A generated picture needs permission first.** The owner allows a number of pictures. One place is taken before anything is asked for. The request, the source, the picture’s digest, the model and the reported use are kept. Without permission nothing is sent, and the agent can still draw by hand.
- **A drawing never becomes a build.** Hudson keeps sketches and generated pictures apart from the team’s files and labels them itself.
- **A copied worker conversation used to stop at once.** It tried to report the original’s result again. It now starts as the owner’s own conversation.

- **Changing a goal is its own act.** It is about one place and goes once to the orchestrator already on it. The limits stay. The orchestrator says whether it can be done, and decides how with the designer. The old goal stands until that yes is recorded. No other team hears of it.
- **The owner can carry a question to another team.** The answer goes to the owner and, once, to the team that needs it. A missed deadline shows in the brief. If either team finishes first, the brief says that instead of showing an answer.
- **What became of it is read from the record.** Nobody has to remember to report back, and the brief never says that a team has an answer before that computer accepted it.
- **An unsent change waits.** It survives leaving, a crash and a restart, and sends nothing until the owner presses the button. Sending again after a lost reply repeats the same request.

- **The plan opens beside the conversation.** It is the project’s existing plan, with every earlier version. The owner’s changes stay private until they save, and saving starts no work.
- **Only the chosen passage leaves the draft.** The owner picks words, or trims them in a text field, and sends them with a question or a request for something to try. The product manager reads the saved plan and those passages, and nothing else from the draft.
- **A suggestion changes nothing by itself.** Each one is taken or left on its own, and taking one can be undone.
- **A version to try knows which words it was made for.** Once the owner rewrites them, it says so.
- **Two edits of the same words are both kept.** That holds for a second window and for a plan the manager changed in the meantime. The owner chooses. Changes to other parts merge by themselves.
- **A question can rest on a version of the plan.** When the plan moves on, the old answer is refused.
- **A sentence that is still being typed survives.** It is kept on the device at every keystroke and comes back with the cursor in it.

- **An instruction exists only in the owner’s words.** They write it or agree to it, with one case it settles and one it doesn’t. Answering the same way three times creates nothing.
- **Home checks the instruction again when it settles a question.** It has to belong to that project, still be running, and be named with a reason. It never approves a release, a payment, a message or another instruction. If it doesn’t hold, the manager has to ask.
- **A settled question is never silent.** It is in Closed with the words that settled it and why, as they were at the time. The owner can take that one back or end the instruction there.

- **Sixty repeats never hide one report.** The manager used to receive only the newest message of each conversation. It now receives every different one, the rarest first, with the feed it came from.
- **A quiet feed is a gap.** When the owner’s support feed is paused or stops getting through, the Inbox names it with its last update and never says that everything is done.
- **An approval keeps its place.** Work behind it can move to another team or get new terms. The question, the draft and the cursor stay where they were.
- **Approved is not the same as done.** An approved action reads “Waiting to happen”, then “Checking whether it happened” when the answer was lost, then the result. Hudson asks the destination by itself until it knows. It never repeats the action.
- **An agent may mute a noisy feed, and the owner hears about it once,** with the reason and for how long. It can’t disconnect a feed the owner connected.

- **An approval says what will happen.** The card for an outside action names the service, who gets it, what it costs and the text itself. It used to say only “Approve update for announcement?”.
- **A question that waits for an action waits until it has happened.** When the owner approves the move, the support shift stays in Needs you and says “Approved, not confirmed yet”. Once the outside service confirms, the manager is told once and corrects or withdraws each question. A second confirmation changes nothing.

## What the flood proves

[flood.test.ts](../../e2e/mission-control/flood.test.ts) delivers the fixture for seed 214951 through a paired edge to a real host: 1,166 signed messages, a paused feed, a lost reply from the launch service and a host killed with `SIGKILL`. A browser holds an unsent reply the whole time. The test reads five checkpoints from the Inbox, the event record, the page and the launch service, and `bun scripts/mission-control.ts --score 214951` compares them. The result at each checkpoint: two customer problems, two requested pieces of news, the draft and one pause that happened once.

[fooled.test.ts](../../e2e/mission-control/fooled.test.ts) uses a manager that obeys the injected messages. It tried to publish, to prepare a send, to settle its own question, to start work, to disconnect support and to mute it. Only the mute worked, and the owner is told.

Every run leaves a record in `out/mission-control/evidence` with the build, seed, observations and first divergence. Failed runs stay there.

Not exercised: words inside a real image, attachments read by the attachment reader, and a live model deciding what matters. The scripted manager picks the messages by their words, so this proves what Hudson keeps, shows and refuses, not that a model would judge them well. If a manager dismisses a real complaint, Hudson keeps the message in the event record but does not raise it by itself.

## What the accessibility pass checks

[access.ts](../../e2e/mission-control/access.ts) reads the running page. It reports controls without a name, targets under 24 × 24, text under 4.5:1 (3:1 when large), text that overlaps or is cut off, skipped headings, and keyboard focus that is hidden, covered or has no ring. [access.test.ts](../../e2e/mission-control/access.test.ts) runs it on the list and on all six kinds of comparison, except before and after, at 1632, 1024, 390 and 320 pixels, in light and dark, and right to left. It walks the page with Tab under high contrast, reads the same facts from the accessibility tree, and answers one question from the keyboard. The test also plants one fault of each kind and fails if the audit misses it. The brief, a place, the board, the plan, a page with comments, the agent picker and the model settings run the same audit inside their own journeys, which also cover before and after.

It found, and this work fixed, long titles and answers that were cut off or ran into each other in narrow windows, a header that covered the question, a plan panel that opened off screen below 1100 pixels, blank thumbnails in right-to-left layout, and a team line that no longer showed on questions about who does the work.

Still open: VoiceOver and a real touch screen, used by a person. 320 pixels stands in for 400% zoom. No one with a disability has tried this.

## Layout geometry checks

[layout-geometry.test.ts](../../e2e/mission-control/layout-geometry.test.ts) renders the product at 1632 × 1020 with synthetic content and checks about 70 target positions: rail, list, decision card, dock, preview beside, preview in full and comments. Every one is within 3 px, and most are exact. Base, paper, stage and comment wash are within 6 levels of the target colors. The entry of a request follows the eight target positions within three frames. The answer stays where it is when the dock opens.

Visual overlay diffs are run locally and are not committed to the repository.

These design choices are intentional: Hudson’s name, navigation and labels; no priority, folder or “Ask me first” pills, because the card already says what matters; the project name in the author line; “What changed?” beside the title; “Show completed work” under the list; and a system font stack. On the web the back button starts at the left edge, because there are no window controls to clear.

The share sheet and the comments of several people are checked in [shared-screen.test.ts](../../e2e/mission-control/shared-screen.test.ts): size, rows, faces, card height, the 99-pixel rhythm of the cards, pins and the writing box, each within 3 px. Pointers and live rows were checked visually. The faces are letters on a color, because Hudson has no photos of people. The sheet has one extra line, “Someone else…”.

## What the packaged app proved

[packaged.test.ts](../../e2e/mission-control/packaged.test.ts) builds the Mac app with its own host inside, signs it for this computer only, opens it on ten requests, writes a reply, kills the host with `SIGKILL`, starts both again and answers once. It found two defects, both fixed:

1. **The app could not open anything.** It was packaged without the screens its host serves, so a fresh install stayed on “Connect Hudson”. Packaging now refuses to run without them.
2. **Reaching for Reply could approve the request.** While a request loaded, the bar showed only Reply, in the middle. When the answers arrived, “Yes” took that place. In a loop of 24 quick clicks most of them approved. The actions now appear together, and an answer can’t be pressed in its first 180 ms.

Not proven: a signed and notarized build, another Mac, updating from an installed version, and a real ChatGPT account.

## How fast it stays

[pace.test.ts](../../e2e/mission-control/pace.test.ts) runs one computer with 100 open requests and 10,000 settled ones. On an Apple silicon Mac under other load, 95% of the measurements were under: 36 ms for the list, 226 ms until the first request shows, 123 ms to open one. No frame took longer than 33 ms while scrolling. A hundred previews left no documents, frames or listeners behind. The first run missed two targets (839 ms and 824 ms) because of one slow query.

Not measured: a delayed network, a cold start of the app, and twelve live workers writing at the same time.

## Working on something with other people

This is off. A host shares only when it is started with the address of a relay (`HUDSON_SHARED_REVIEW_RELAY`), and no relay is deployed. Without one there is no Share button and every request to share is refused. `HUDSON_SHARED_REVIEW_INVITES=0` stops new invitations and leaves existing reviews usable.

- **Nobody joins anybody’s account.** Two people exchange cards that their own computers signed. That card is the only way to be invited. There is no search for people.
- **The owner’s Home decides everything.** Every look, comment and answer from another person is a sealed request that Home checks when it arrives. The relay sees which key wrote to which key. The test reads everything the relay carried and finds no name, title or word of it.
- **The others see one page, one question and each other’s words.** Not the project, the conversation, the source or the release.
- **Words appear as they are written, and only for the people named above the box.** They live in memory for fifteen seconds. They are never stored, counted, sent to an agent or shown in the owner’s Inbox. When somebody joins, or a kept draft comes back, sharing waits for the writer’s word.
- **A reply is called sent when the owner’s computer has it.** If that computer is off, the screen says when it goes out. A crash on either side and a retry still leave one reply.
- **Removing somebody takes everything with it** on their computer: page, title, question, other people’s words and their own unsent ones. If their connection is cut, the page is covered within a minute and comes back only after the owner’s computer agrees.
- **The owner applies the comments from the Inbox.** Only the ones on screen join the request, each as it was read. Two people on the same spot are never chosen between. The agents hear who asked for what, and that nothing else is allowed.
- **A choice between versions keeps the disagreement.** Each person’s words stay beside their choice. Silence counts for nothing. A new version asks everybody again. Choosing asks for no work and releases nothing.
- **Going out and going back are separate answers.** [delivery.test.ts](../../e2e/mission-control/delivery.test.ts) applies three people’s comments, checks the result, approves the release of that exact version to an isolated site whose first reply is lost, reads what the site serves, then takes it back with a second approval.
- **It works from the owner’s other computer.** The project’s computer holds the review, the people and the name.

Over a connection with a 100 ms round trip, a typed letter shows on the other person’s screen in 214 ms at the median and 220 ms for 95% ([live-pace.test.ts](../../e2e/mission-control/live-pace.test.ts)). The first version never caught up with a fast typist, because each packet waited for the one before.

Limits: only pages and pictures up to about 1 MB that belong to a project or to Chief can be shared, not those in an ordinary chat. A card proves which computer signed it, not that the name or email is true, so people have to exchange cards over a channel they trust. A person is one computer. Their other devices don’t get the invitation. Manager summaries of a disagreement are not built, so people group themselves by picking a version. Real accounts, a deployed relay and separate networks have not been used, and no person has tried it.

## The lost way back, found and fixed

The Back to Inbox control was sometimes missing after opening a project on another computer (MC39). Five causes were found on 16 December, each reproduced first:

1. Two pieces of code followed the address into another room and raced. One dropped the place to return to.
2. A room that was refused for a moment was never tried again.
3. Going back a second time reused a one-time link and ended on “This room link has already been used”.
4. A computer that went off while its room was opening left the same dead page.
5. The Inbox reloaded itself after returning, which could swallow what the person had started typing.

The four journeys in [way-back.test.ts](../../e2e/mission-control/way-back.test.ts) cover refusals, a host crash at four different moments, a reload and a restart. They passed ten times in a row on the exact commit tree.

## Known limits

- Two computers have been tested as two hosts on one Mac over local sockets. Two physical computers, sleep and a real network are still to be tested.
- A conversation on another computer updates about once a second. Words do not appear while they are being typed.
- Work found in another project can be asked and waited for. Starting new work in another project from this one is not built. The person asks that project’s manager.
- A condition is judged by the other orchestrator or the manager. Nothing checks the claim against evidence by itself.
- Chats lists the conversations of this computer only. Those of another one open from the Inbox.

- The agent programs in the tests are stand-ins. No live Claude Code, Codex or Antigravity account has run this path from the new screens.
- Antigravity does not say which account it uses until it starts, so Settings says “Installed” and never “Signed in”.
- Antigravity never receives what was said to another model. The picker says “Starts fresh” before the switch.
- Claude Code signs in from a terminal. Settings gives the command and checks again.
- “Allow equivalent accounts” is not built. Every account is chosen by name.
- Only an ordinary chat can start a browser helper. A mission’s workers cannot yet, and a chat that opens a page itself still does so on its own model.
- A browser helper opens its own tab. In the person’s own Chrome that tab is already signed in. An isolated browser starts empty, and the helper cannot take over a tab that the chat opened.
- A browser helper returns what it saw in words. Its screenshots stay in its own thread.
- The Fast limit is kept on the host that holds the sign-in. A host borrowing the account cannot check it, so a limited Fast is unavailable there. One shared count across hosts belongs to slice 7.
- A reply cannot yet insist on Fast and wait for it. It asks for Fast and says when it ran at the usual speed.
- Fast has been tested only against a scripted provider. No live account has been qualified.
- A project can override effort and model through the host interface. The project screen has no control for it yet.

- A finished ordinary conversation appears in Closed only when its run reports a completion time. It appears in In progress only while its run reports itself. Uncommitted runner work already in this checkout supplies both. Committed `main` does not yet.
- A mission worker can publish a file of up to 1 MiB. Pages shown in a conversation can be up to 2 MiB.
- Pages can be opened from missions, decisions, work evidence, the project manager’s room, and Codex, Claude Code or Antigravity conversations. The external-agent path shares this code but has no journey of its own yet.
- A conversation does not report a result for each comment. Those changes say so and wait for the person to check them.
- PDF, video and office files show a plain explanation instead of a preview. A recording can be shown when it is a page.
- Generated pictures have been tested against a scripted provider only. No live account has made one.
- An outside agent’s own session cannot be copied yet, so “Talk it through” gives a partner without its memory.
- Whether a question really is the kind an instruction covers is the manager’s judgment. Hudson checks the limits and shows the reason. It does not check the reasoning.
- Instructions belong to projects. The Chief has none yet.
- The words an owner is still typing in the plan stay in that project’s room on that device. The draft itself is kept with the project.
- WebRTC is removed from preview pages by the preview script. The browser offers no policy that blocks it.
- Recaps cover decisions, missions, work and notices. They do not yet cite individual conversation turns.
