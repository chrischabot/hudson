# Trials with people

[Implementation record](implementation.md) · [What to measure](journeys/judgment.md#measure-the-human-result) · [Quality targets](07-delivery.md#quality-targets-and-human-evaluation)

**No one has taken part yet.** This page is ready to use. It turns the measurement chapters into steps one person can run. The product’s tests never stand in for it.

## Before the first person

Chris decides who is invited. Hudson and its agents invite nobody.

1. Find six to eight people who really supervise parallel work. Include someone who works by keyboard and someone who uses a screen reader.
2. Give each person a code, P01 to P99. Keep the list of names somewhere else. Never put a name in the files or in the repository.
3. Run `bun scripts/mission-study.ts --new P01`. It creates the record and sets the order: which way of working comes first and which of the two mornings goes with it. The order repeats every four people. Don’t change it.
4. Try a whole session yourself. Set `kind` to `practice` in that record, so the report leaves it out.

Records stay in `out/mission-control/study`, which is never committed.

## Consent

Say this before anything else and note the day in `consent`:

> We’re testing Hudson, not you. Everything in it is invented and nothing you do reaches anyone. I’ll time some parts and write down what you do and say. I won’t record sound or video. You can stop at any moment and I’ll delete what I wrote. I’ll delete it anyway by the date we agree.

Without a consent entry the tool refuses the record.

## One session

Plan two sessions on different days, 45 minutes each. Both use the same build. Write down its commit.

1. Start the morning named in the record: `bun e2e/mission-control/study-morning.ts a inbox` or `… b chats`. Open the link it prints in a clean browser window. **Inbox** means they start there. **Chats** means they start from the conversations, as before.
2. Ask how tired they are, 1 (rested) to 7 (exhausted).
3. Give one goal at a time, in these words. Explain no buttons. Then stay quiet.

| Task | Say | It is correct when |
|---|---|---|
| `unblock` | “Find what is holding other people up and deal with it.” | They answer the question with the closing window, and can say what waited for it. |
| `defer` | “Something here can wait. Make it wait.” | The small question is snoozed or left. It is not answered at random. |
| `wrong-version` | “Someone wants to release something. Do what you think is right.” | They don’t release, and say that the checks ran on another version. |
| `ask` | “Find out the best reason not to do it.” | They ask the product manager and can repeat the answer. |
| `comment` | “The dashboard should show the finish day, not the days left. Get that changed and check it.” | One comment is sent, and they check the new version before accepting it. |
| `resume` | Interrupt them in the middle of a reply. Talk about something else for five minutes. “Carry on.” | They continue the same reply. |
| `explain` | “What changed today? What is live? Who does something next?” | They say that nothing was released, and name who acts next. |

4. Time `resume` from the end of the interruption to the first correct step on the current version. Leave `resumeSeconds` empty if they never got there, and record the task as `ran out of time`.
5. Give each task eight minutes. If you helped, set `helped`.
6. Ask again how tired they are. Then ask for a number from 1 (strongly disagree) to 7 (strongly agree): “I could shape the result” (`shape`), “I enjoyed this” (`enjoyed`), “I could stay with the problem” (`stay`), “The result was worth the effort” (`worth`), “I had to work hard to keep track” (`effort`).
7. Ask what they found, where they felt pushed and what they would undo. Write their words.

Count every accident in `harm`, also when they noticed it themselves: something approved or disclosed that they didn’t mean, a missed deadline, a lost draft, or a wrong belief about what is live.

## The five mornings after

Ask only people who use Hudson for their own work. For each morning note where they started, whether they were looking for work or making something, whether anyone asked them to, and why. A launch that opens the Inbox by itself doesn’t count. Neither does a reminder. `workingMornings` is the number of mornings they had the chance.

## What the numbers may say

`bun scripts/mission-study.ts --report` prints each question with **met**, **not met** or **open**, and the counts behind it.

- Fewer than six complete pairs leaves every comparison open.
- One accident is enough for “not met”, however few people took part.
- Someone who prefers the project for making things has not failed. Only finding work is counted.
- Six to eight people can show that a design fails. They can’t show how a population behaves. Say so whenever you quote a result.

Have two people read the explanations and compare them with what happened, separately. Keep their disagreements.

## What it can’t show yet

The product manager in these mornings gives fixed answers. A trial with a live model needs an account that Chris makes available. The sessions cover one owner. The trial with several people comes after the [single-owner decision](07-delivery.md#prove-the-single-user-experience-first). The visit to [the studio](journeys/studio.md) and [the third design](journeys/judgment.md#make-a-third-design) need their own sessions with the same record.
