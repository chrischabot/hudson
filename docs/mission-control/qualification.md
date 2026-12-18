# Mission Control · What is proven, and what is not

[Implementation record](implementation.md) · [Trials with people](study.md) · [Planned runs](journeys/README.md#take-one-story-into-a-test-session)

The plan has 51 journeys, 77 acceptance cases and 139 runs with something going wrong, 190 planned runs in all. [mission-coverage.ts](../../scripts/mission-coverage.ts) ties each case and each fault run to the tests that exercise it, and names what they leave out. A test can’t be named unless it exists, and a run can’t be left without an entry.

- `bun scripts/mission-control.ts --coverage` lists every run: **scripted**, **partly** with what is missing, or **open**. Add an ID such as `MC16` for one journey.
- `bun scripts/mission-qualify.ts` runs the tests and writes one record with the build, each test’s result and each run’s result. A run with a gap never counts as passed. Add an ID to run one.

A baseline run takes over every gap of its acceptance cases, so one missing check shows in several runs.

## Kinds of evidence

| Kind | What there is |
|---|---|
| Scripted | Real Hudson hosts, storage, browser windows and messages. The model, the agents and outside services are scripted. |
| Packaged | One Mac app, built and signed for this computer only, opened, killed and answered once. |
| Several hosts | Up to five hosts on one Mac, joined by local sockets or a local relay. |
| People | None. |

## The first morning

[day.test.ts](../../e2e/mission-control/day.test.ts) goes through MC03, MC02, MC16, MC34, MC05, MC39 and MC11 with one owner and the same work, and never resets. The owner looks at three questions, asks the product manager something, pauses a post whose confirmation gets lost, comments on a page, is interrupted in the middle of a sentence by a crash and forty minutes, accepts the change and ends with nothing waiting while one team keeps working.

It found that an approval for an outside action did not say what would happen. That is fixed.

## Open until somebody provides it

| Gate | What it needs | Prepared |
|---|---|---|
| The single-owner gate | Six to eight people who supervise parallel work, on two days each, then five normal mornings. Only Chris can invite them. | [Steps, records and report](study.md) |
| Sharing with other people | The gate above, then a decision to run the relay, a place to run it, and three real people with their own accounts. | Built, tested and off |
| Two computers | Two Macs on a normal network, sleep, and moving between networks | The same journeys pass with two hosts on one Mac |
| Real accounts | A ChatGPT plan with the reasoning model, the visual browser model and Fast, and signed-in Claude Code, Codex and Antigravity | Setup, holds and refusals run against stand-ins |
| How well a model judges | Live answers rated by people who don’t know which version they see | Prompt checks and scripted managers only |
| Release build | A signed and notarized app, a second Mac, and an update from an installed version | The app for this computer only |
| Accessibility by a person | VoiceOver, a touch screen, and people who rely on them | The automatic checks pass |

## What the bad days found

Each of these came from a planned fault, and each is fixed.

- One answer of more than about 130,000 letters closed its conversation for good. It now shows the beginning and the end, and says how many lines are left out.
- If the browser had no room for an unsent reply, the reply did not reach Hudson either, and nothing said so. Now it does reach Hudson. If the disk is full as well, the window says that the words are not saved yet and keeps trying.
- A picture, a file or a voice note sent through a connected chat disappeared, and a corrected message never arrived. Hudson now says what it could not open, and passes a correction on once.
- A person who was muted by mistake could not be brought back from the Inbox. **Unmute** is there now, and it brings back what they said in between.
- The Inbox could say “all caught up” while thousands of messages were still coming in. Each waiting message also slowed down the next one: 8,000 took twelve minutes, and 10,000 take four now.
- A photo in a shared page could give away where it was taken. Such a page is not shared until there is a copy without that.
- An account that had just signed out could still be chosen for a review.
- News that was written from something the owner asked Hudson to forget still repeated it. It is now a dated gap.
- A page whose stored bytes were damaged opened as if nothing had happened, with wrong or missing parts. It keeps its place and its name in every list, but it opens only when its bytes match again.
- A finished piece of work said what the team had made, and left out the risk the team reported with it. The Inbox now shows the risk under the result.
- A paused project still started new work. New missions and new helpers now wait until the owner resumes it, on whichever computer the project is by then.
- After a project moved to another computer, the old one still took changes to its plan and they went nowhere. It now says that the project moved.
- An answer that finished while its conversation was moving to another computer was thrown away, and its cost was not recorded. It now arrives with the conversation.
- Plan edits the owner had not saved, and their private review notes, stayed under the old computer’s name after a project moved. They now come along.
- An account that reached its limit once stayed blocked for good. When its check is due, one request asks again, the rest wait for that answer, and nothing moves to another account.

## Open in the product

These can be closed without anybody’s help. Each one is named in the coverage list.

- Ten thousand messages in five seconds are all kept, but this Mac needs about four minutes to read them in. The Inbox says so meanwhile and answers in under a tenth of a second. `HUDSON_TORRENT=10000 bun test ./e2e/mission-control/torrent.test.ts` measures it, and the normal checks use 1,500.
- A room shows an answer when it is finished, so nobody can read along while it is written.
- One allowance for the same account across two hosts, and how old the last check of an account is.
- An edit the owner makes in a shared folder while the team works is listed with the team’s changes.
- A manager’s summary of who disagrees with whom, and correcting it.
- Private details that a picture shows, as opposed to those hidden in the file.
- Switching between two accounts on one computer. Hudson has one account there, so two planned runs have nothing to test.
