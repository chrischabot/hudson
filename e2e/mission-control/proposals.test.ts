import { expect, test } from "bun:test";
import type {
	InboxAction,
	InboxEvidence,
	InboxItem,
	InboxProposal,
} from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { desk, park, settle, startWork, type Turn, tool } from "./asks.ts";
import { ACCOUNT, CHIEF, type Morning, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const PILOT = "Try it with 20 people";
const EVERYONE = "Open it to everyone";
const SHA = "f".repeat(64);

interface Shown {
	readonly item: InboxItem | null;
	readonly body: readonly string[];
	readonly evidence: readonly InboxEvidence[];
	readonly proposal: InboxProposal | null;
	readonly action: InboxAction | null;
}

const shown = (host: Morning["host"], itemId: string) =>
	host.call("inbox.get", { itemId }) as unknown as Promise<Shown>;
const waitsFor = (host: Morning["host"], itemId: string, ready: (detail: Shown) => boolean) =>
	until(async () => {
		const detail = await shown(host, itemId).catch(() => undefined);
		return detail?.item && ready(detail) ? detail : undefined;
	}, 60_000);
const say = (host: Morning["host"], thread: string, text: string) =>
	host.call("thread.submit", { thread, text });
const itemOf = (scope: string, id: string) => `decision:${scope}/${id}`;

const after = (decision: string, reason: string) =>
	JSON.stringify({ related: [{ decision, reason, first: true }] });

const pm =
	(steps: Readonly<Record<string, () => Record<string, unknown>>>) =>
	(turn: Turn): ReturnType<typeof tool> | undefined => {
		for (const [words, args] of Object.entries(steps))
			if (turn.text.includes(words) && turn.output(words) === undefined)
				return tool("decision_propose", words, args());
		return undefined;
	};

test("MC03 a manager's own proposal arrives with its sources checked, and an unproven choice cannot be made from anywhere", async () => {
	await using clean = new AsyncDisposableStack();
	const refs = { good: "", bad: "" };
	const replies: string[] = [];
	const proposal = (extra: Record<string, unknown> = {}) => ({
		decisionId: "rollout",
		question: "Who should see the new link page first?",
		options: [PILOT, EVERYONE],
		recommendation: PILOT,
		sources: ["decision:small-first", `mission:${refs.good}`, `decision:${SHA}`],
		detail: JSON.stringify({
			title: "The new link page",
			context: ["The page is built. Support asked us to start small."],
			gaps: ["Nobody has tried it on a phone."],
			why: "It keeps the promise to Support and still shows us real use.",
			doubt: "Twenty people may not include anyone with a shared link.",
			waiting: "The old page keeps losing about three links a day.",
			outcomes: [
				{ option: 0, result: "20 people see it on Thursday.", needs: ["decision:small-first"] },
				{
					option: 1,
					result: "Everyone sees it on Thursday.",
					risk: "Shared links could break for 400 people.",
					needs: [`mission:${refs.bad}`],
				},
			],
		}),
		...extra,
	});
	const morning = await startMorning(
		clean,
		desk({
			missions: {
				"Check the page on every browser": ({ output }) =>
					output("settle") === undefined ? settle("It works in all four browsers.") : "Done.",
				"Check shared links": ({ output }) =>
					output("park") === undefined ? park("park") : "Done.",
			},
			front: (turn, role) => {
				if (role !== "manager") return undefined;
				for (const id of ["Claim it passed", "Propose the rollout", "What shapes"]) {
					const said = turn.output(id);
					if (said && !replies.includes(said)) replies.push(said);
				}
				return pm({
					"What shapes": () => proposal({ detail: "?" }),
					"Claim it passed": () =>
						proposal({
							card: { evidence: [{ label: "All checks passed", outcome: "passed" }] },
						}),
					"Propose the rollout": () => proposal(),
					"Ask it better": () =>
						proposal({ question: "Who should see the new link page on Thursday?" }),
				})(turn);
			},
		}),
	);
	const { host } = morning;
	refs.good = (
		await startWork(host, "fieldnotes", "Check the page on every browser", "closed")
	).missionId;
	refs.bad = (await startWork(host, "fieldnotes", "Check shared links")).missionId;
	await morning.ask("fieldnotes", "small-first", "Should new pages start with a small group?", [
		"Yes, up to 20 people",
		"No",
	]);
	await morning.decide(itemOf(fieldnotes.id, "small-first"), "Yes, up to 20 people");
	const itemId = itemOf(fieldnotes.id, "rollout");

	await say(host, fieldnotes.manager, "What shapes");
	await until(async () => replies.some((text) => text.includes('"kind":"schedule"')) || undefined);
	await say(host, fieldnotes.manager, "Claim it passed");
	await until(async () => replies.length === 2 || undefined);
	expect((await shown(host, itemId)).item).toBeNull();

	await say(host, fieldnotes.manager, "Propose the rollout");
	const asked = await waitsFor(host, itemId, ({ item }) => item?.tab === "needs_you");
	expect(asked.item).toMatchObject({
		subject: "The new link page",
		ask: "Who should see the new link page first?",
		projectName: "Fieldnotes",
	});
	expect(asked.proposal).toMatchObject({
		why: "It keeps the promise to Support and still shows us real use.",
		doubt: "Twenty people may not include anyone with a shared link.",
		waiting: "The old page keeps losing about three links a day.",
		outcomes: [
			{ option: 0, result: "20 people see it on Thursday.", blocked: null },
			{
				option: 1,
				risk: "Shared links could break for 400 people.",
				blocked: "Check shared links. Still running.",
			},
		],
	});
	const states = new Map(asked.evidence.map(({ label, state }) => [label, state]));
	expect(states.get("Should new pages start with a small group?")).toBe("observed");
	expect(states.get("Check the page on every browser")).toBe("observed");
	expect(states.get("Check shared links")).toBe("missing");
	expect(states.get("One source can’t be opened")).toBe("missing");
	expect(states.get("Nobody has tried it on a phone.")).toBe("missing");
	expect(JSON.stringify(asked)).not.toContain(SHA);

	expect(await morning.decide(itemId, EVERYONE)).toMatchObject({ kind: "refresh" });
	expect((await shown(host, itemId)).item).toMatchObject({ tab: "needs_you" });

	await morning.homes.fieldnotes
		.op("mission_cancel", {
			missionId: refs.bad,
			generation: 1,
			revision: 1,
		})
		.catch(() => undefined);
	const before = asked.item;
	await say(host, fieldnotes.manager, "Ask it better");
	const better = await waitsFor(
		host,
		itemId,
		({ item }) => item?.ask === "Who should see the new link page on Thursday?",
	);
	expect(better.item?.revision).toBeGreaterThan(before?.revision ?? 0);
	expect(better.item?.readyAt).toBe(before?.readyAt as number);
	if (asked.action?.kind !== "decision") throw new Error("The ask lost its answers.");
	const { action } = asked;
	expect(
		await host.call("room.answer", {
			scope: action.scope,
			seat: action.seat,
			thread: action.seat.thread,
			reply: {
				text: PILOT,
				displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
				selectedId: action.card.id,
				optionIndex: 0,
			},
		}),
	).toMatchObject({ kind: "refresh" });

	await host.crash();
	await host.restart();
	expect(await morning.decide(itemId, PILOT)).toMatchObject({ kind: "answered" });
	expect((await shown(host, itemId)).item).toMatchObject({
		tab: "closed",
		disposition: `Decided: ${PILOT}`,
	});
}, 180_000);

test("MC15 a choice that has to come second waits for its manager, keeps its age, and a needless one is retired with a reason", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(
		clean,
		desk({
			missions: {},
			front: (turn, role) =>
				role !== "manager"
					? undefined
					: pm({
							"Plan the move": () => ({
								decisionId: "day",
								question: "When should Finance move?",
								options: ["Today at 3", "Tomorrow at 9"],
							}),
							"And support": () => ({
								decisionId: "support",
								question: "Which support shift covers the move?",
								options: ["Today until 4", "Tomorrow from 9"],
								detail: after("day", "The shift has to match the day."),
							}),
							"And the note": () => ({
								decisionId: "note",
								question: "Can the announcement say today?",
								options: ["Yes", "No"],
								detail: after("day", "It names the day."),
							}),
							"Go round": () => ({
								decisionId: "day",
								question: "When should Finance move?",
								options: ["Today at 3", "Tomorrow at 9"],
								detail: after("support", "It depends on who is there."),
							}),
							"Shift again": () => ({
								decisionId: "support",
								question: "Can support cover tomorrow from 9?",
								options: ["Yes", "Find someone else"],
								detail: after("day", "The shift has to match the day."),
							}),
							"Drop the note": () => ({
								decisionId: "note",
								detail: JSON.stringify({
									withdraw: "It moves tomorrow, so the announcement was rewritten.",
								}),
							}),
						})(turn),
		}),
	);
	const { host } = morning;
	const id = (name: string) => itemOf(finance.id, name);
	const asking = ({ item }: Shown) => item?.tab === "needs_you";
	await say(host, finance.manager, "Plan the move");
	await waitsFor(host, id("day"), asking);
	await say(host, finance.manager, "And support");
	const support = await waitsFor(host, id("support"), asking);
	expect(support.proposal?.related).toMatchObject([
		{
			itemId: id("day"),
			title: "When should Finance move?",
			reason: "The shift has to match the day.",
			first: true,
			state: "open",
		},
	]);
	await say(host, finance.manager, "And the note");
	const note = await waitsFor(host, id("note"), asking);
	await say(host, finance.manager, "Go round");
	await until(async () =>
		JSON.stringify(
			await host.call("thread.entries", {
				thread: finance.manager,
				conversation: "active",
				bodies: "full",
			}),
		).includes("would wait for each other")
			? true
			: undefined,
	);

	await morning.decide(id("day"), "Tomorrow at 9");
	const held = await shown(host, id("support"));
	expect(held.item).toMatchObject({ tab: "in_progress", status: "Being updated" });
	expect(held.action).toBeNull();
	expect(held.body[0]).toBe(
		"“When should Finance move?” was settled: Tomorrow at 9. The shift has to match the day.",
	);
	for (const old of [support, note]) {
		if (old.action?.kind !== "decision") throw new Error("The ask lost its answers.");
		const { action } = old;
		expect(
			await host.call("room.answer", {
				scope: action.scope,
				seat: action.seat,
				thread: action.seat.thread,
				reply: {
					text: action.card.options[0],
					displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
					selectedId: action.card.id,
					optionIndex: 0,
				},
			}),
		).toMatchObject({ kind: "refresh" });
	}

	await say(host, finance.manager, "Shift again");
	const again = await waitsFor(host, id("support"), asking);
	expect(again.item).toMatchObject({
		ask: "Can support cover tomorrow from 9?",
		readyAt: support.item?.readyAt,
	});
	await say(host, finance.manager, "Drop the note");
	const gone = await waitsFor(host, id("note"), ({ item }) => item?.tab === "closed");
	expect(gone.item?.disposition).toBe("No longer needed");
	expect(gone.body).toContain("It moves tomorrow, so the announcement was rewritten.");
}, 180_000);

test("J66 the Chief proposes a choice of its own, and what it rests on is checked the same way", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(
		clean,
		desk({
			missions: {},
			front: (turn, role) =>
				role === "chief" && turn.text.includes("Plan Thursday") && turn.output("plan") === undefined
					? tool("decision_propose", "plan", {
							decisionId: "thursday",
							question: "Should Thursday stay free for the launch?",
							options: ["Keep it free", "Leave it as it is"],
							recommendation: "Keep it free",
							sources: [`decision:${SHA}`],
							detail: JSON.stringify({
								why: "Two launches slipped when the day was full.",
								doubt: "The dentist only has Thursday.",
								gaps: ["Nobody has asked the dentist."],
								outcomes: [{ option: 0, result: "Two meetings move.", needs: [`decision:${SHA}`] }],
							}),
						})
					: undefined,
		}),
	);
	const { host } = morning;
	await say(host, CHIEF, "Plan Thursday");
	const itemId = itemOf(ACCOUNT, "thursday");
	const asked = await waitsFor(host, itemId, ({ item }) => item?.tab === "needs_you");
	expect(asked.item).toMatchObject({
		projectName: null,
		actor: { kind: "chief", threadId: CHIEF },
	});
	expect(asked.proposal).toMatchObject({
		why: "Two launches slipped when the day was full.",
		doubt: "The dentist only has Thursday.",
	});
	expect(asked.evidence.map(({ label, state }) => [label, state])).toEqual(
		expect.arrayContaining([
			["Nobody has asked the dentist.", "missing"],
			["One source can’t be opened", "missing"],
		]),
	);
	expect(await morning.decide(itemId, "Keep it free")).toMatchObject({ kind: "refresh" });
	expect(await morning.decide(itemId, "Leave it as it is")).toMatchObject({ kind: "answered" });
	expect((await shown(host, itemId)).item).toMatchObject({
		tab: "closed",
		disposition: "Decided: Leave it as it is",
	});
}, 120_000);
