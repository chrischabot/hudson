import { expect, test } from "bun:test";
import { encodeUlidAt } from "@hudson/shared/identity";
import { until } from "../executive/driver/host.ts";
import {
	askIdIn,
	desk,
	itemOf,
	park,
	settle,
	startWork,
	submissionIn,
	type Turn,
	tool,
} from "./asks.ts";
import { startMachines } from "./machines.ts";
import { CHIEF, type Morning, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const GOAL = "Ask billing whether annual plans are ready. If they are, start the pricing page.";
const BILLING = "Move billing to annual plans";
const PRICING = "Build the pricing page with the current prices";
const QUESTION = "Are annual plans ready for new and existing customers?";

const item = async (host: Morning["host"], itemId: string) =>
	(
		(await host.call("inbox.get", { itemId })) as unknown as {
			readonly item: { readonly ask: string; readonly status: string; readonly tab: string } | null;
		}
	).item;
const heard = async (host: Morning["host"], thread: string) =>
	JSON.stringify(
		await host
			.call("thread.entries", { thread, conversation: "active", bodies: "full" })
			.catch(() => []),
	);

const startWhenReady = ({ json, output, text }: Turn, role: string) => {
	if (role !== "manager" || !text.includes(GOAL)) return undefined;
	if (output("words") === undefined)
		return tool("history_search", "words", {
			threadId: fieldnotes.manager,
			query: "annual plans",
		});
	if (output("look") === undefined) return tool("work_find", "look", { query: "billing" });
	const work = json("look").work as { title: string; missionId: string }[];
	const billing = work.find(({ title }) => title === BILLING);
	if (output("dispatch") !== undefined) return undefined;
	return tool("mission_dispatch", "dispatch", {
		owner_submission_ref: submissionIn(output("words")),
		terms: {
			brief: PRICING,
			audience: ["owner", "manager"],
			when: `${billing?.missionId}: ${QUESTION}`,
		},
	});
};

test("MC27 the pricing page waits for the billing team, survives a restart and starts once when they confirm", async () => {
	await using clean = new AsyncDisposableStack();
	const starts: string[] = [];
	let found: Record<string, unknown> = {};
	const morning = await startMorning(
		clean,
		desk({
			missions: {
				[PRICING]: ({ output, text }) => {
					if (output("settle") === undefined) {
						starts.push(text);
						return settle("The pricing page is up.");
					}
					return "Done.";
				},
				[BILLING]: ({ output, text }) => {
					if (output("park") === undefined) return park("park");
					if (output("partly") === undefined)
						return tool("work_message", "partly", {
							askId: askIdIn(text),
							text: "Ready for existing customers. New signups still need a check.",
							holds: false,
						});
					if (output("park-again") === undefined) return park("park-again");
					if (output("ready") === undefined)
						return tool("work_message", "ready", {
							askId: askIdIn(text),
							text: "Annual plans are live for everyone.",
							holds: true,
						});
					return output("park-last") === undefined ? park("park-last") : "Done.";
				},
			},
			front: (turn, role) => {
				const step = startWhenReady(turn, role);
				if (turn.output("look")) found = turn.json("look");
				return step ?? (turn.text.includes(GOAL) ? "I asked billing." : undefined);
			},
		}),
	);
	const { host } = morning;
	const billing = await startWork(host, "finance", BILLING);
	const secret = encodeUlidAt(Date.now());
	await morning.homes.finance.op("mission_dispatch", {
		missionId: secret,
		missionThreadId: `thr_${secret}`,
		opsThreadId: finance.ops,
		causeKey: secret,
		brief: "Billing cuts to the team",
		targetHostId: host.hostId,
		audience: ["owner"],
	});
	await startWork(host, "fieldnotes", "Write the billing help page");
	await host.call("thread.submit", { thread: fieldnotes.manager, text: GOAL });

	const pricing = await itemOf(
		host,
		({ ask, subject }) => subject === PRICING && ask.includes(BILLING),
	);
	expect(
		(found.work as { title: string; project: string }[])
			.map(({ project, title }) => [project, title])
			.sort(),
	).toEqual([
		["Fieldnotes", "Write the billing help page"],
		["Finance move", BILLING],
	]);
	expect(JSON.stringify(found)).not.toContain("cuts");
	expect(await item(host, pricing.itemId)).toMatchObject({
		status: "Not started",
		ask: `Starts when “${BILLING}” confirms: ${QUESTION}`,
	});
	await until(async () =>
		(await heard(host, fieldnotes.manager)).includes("New signups still need a check")
			? true
			: undefined,
	);
	expect(starts).toEqual([]);

	await host.crash();
	await host.restart();
	expect(await item(host, pricing.itemId)).toMatchObject({ status: "Not started" });
	await host.call("thread.submit", {
		thread: billing.threadId,
		text: "Everything is live now.",
		whenBusy: "steer",
	});
	const confirmation = "Annual plans are live for everyone.";
	const transcript = await until(async () => {
		if ((await item(host, pricing.itemId))?.tab !== "closed") return;
		const entries = await heard(host, fieldnotes.manager);
		return entries.includes(confirmation) ? entries : undefined;
	}, 60_000);
	expect(starts).toHaveLength(1);
	expect(starts[0]).toContain(confirmation);
	expect(transcript).toContain(confirmation);
}, 180_000);

test("MC27 work whose condition is never confirmed does not start, and dropping it leaves nothing behind", async () => {
	await using clean = new AsyncDisposableStack();
	let started = false;
	let dropped: Record<string, unknown> = {};
	const { host } = await startMorning(
		clean,
		desk({
			missions: {
				[PRICING]: () => {
					started = true;
					return "Done.";
				},
				[BILLING]: ({ output }) => {
					if (output("park") === undefined) return park("park");
					return output("settle") === undefined
						? settle("Annual plans moved to the spring.")
						: "Done.";
				},
			},
			front: (turn, role) => {
				const step = startWhenReady(turn, role);
				if (step) return step;
				if (!turn.text.includes("has not started. If this settles it")) return "I asked billing.";
				if (turn.output("load") === undefined)
					return tool("tool_search", "load", { query: "work_message" });
				if (turn.output("drop") === undefined)
					return tool("work_message", "drop", {
						askId: askIdIn(turn.text),
						text: "Annual plans are not coming yet.",
						withdraw: true,
					});
				dropped = turn.json("drop");
				return "Billing finished without annual plans, so I dropped the pricing page.";
			},
		}),
	);
	await startWork(host, "finance", BILLING);
	await host.call("thread.submit", { thread: fieldnotes.manager, text: GOAL });
	const { itemId } = await itemOf(host, ({ subject }) => subject === PRICING, "closed");
	expect(await item(host, itemId)).toMatchObject({ status: "Stopped" });
	await until(async () => (dropped.state === undefined ? undefined : true));
	expect(dropped).toMatchObject({ state: "withdrawn" });
	expect(await heard(host, fieldnotes.manager)).toContain("Annual plans moved to the spring.");
	expect(started).toBe(false);
}, 120_000);

test("MC27 two teams that need each other are told so, and the answer still arrives", async () => {
	await using clean = new AsyncDisposableStack();
	const seen: Record<string, unknown>[] = [];
	const copy = "Write the launch copy";
	const legal = "Check the launch terms";
	let ids: Record<string, string> = {};
	const morning = await startMorning(
		clean,
		desk({
			missions: {
				[copy]: ({ output }) => {
					if (output("park") === undefined) return park("park");
					if (output("ask") === undefined)
						return tool("work_message", "ask", {
							missionId: ids.legal,
							text: "Which terms apply in France?",
						});
					return output("park-again") === undefined ? park("park-again") : "Thanks.";
				},
				[legal]: ({ json, output, text }) => {
					if (output("park") === undefined) return park("park");
					if (output("back") === undefined)
						return tool("work_message", "back", {
							missionId: ids.copy,
							text: "Which claims does the copy make?",
						});
					if (output("answer") === undefined) {
						seen.push(json("back"));
						return tool("work_message", "answer", { askId: askIdIn(text), text: "French law." });
					}
					return output("park-again") === undefined ? park("park-again") : "Done.";
				},
			},
		}),
	);
	const { host } = morning;
	const first = await startWork(host, "fieldnotes", copy);
	const second = await startWork(host, "finance", legal);
	ids = { copy: first.missionId, legal: second.missionId };
	await host.call("thread.submit", {
		thread: first.threadId,
		text: "Go ahead.",
		whenBusy: "steer",
	});
	await until(async () =>
		(await heard(host, first.threadId)).includes(`“${legal}” answered: French law.`)
			? true
			: undefined,
	);
	expect(seen[0]).toMatchObject({ state: "circular", title: copy });
}, 120_000);

test("MC27 the chief finds and asks work on another computer, and says which computer it could not search", async () => {
	await using clean = new AsyncDisposableStack();
	const found: Record<string, unknown>[] = [];
	const plan = "Plan the office move";
	const machines = await startMachines(
		clean,
		desk({
			missions: {
				[plan]: ({ output, text }) => {
					if (output("park") === undefined) return park("park");
					return text.includes("Is Thursday still fine?") && output("answer") === undefined
						? tool("work_message", "answer", {
								askId: askIdIn(text),
								text: "Yes, Thursday holds.",
							})
						: "On it.";
				},
			},
			front: ({ json, output, text }, role) => {
				if (role !== "chief") return undefined;
				const round = text.includes("Look again") ? "again" : "first";
				if (!text.includes("office move")) return undefined;
				if (output(round) === undefined) return tool("work_find", round, { query: "office" });
				found.push(json(round));
				const [work] = (json("first").work ?? []) as { missionId: string }[];
				if (output("load") === undefined)
					return tool("tool_search", "load", { query: "work_message" });
				if (round === "first" && output("ask") === undefined)
					return tool("work_message", "ask", {
						missionId: work?.missionId,

						text: "Is Thursday still fine?",
					});
				return "I will tell you.";
			},
		}),
	);
	const { laptop, studio } = machines;
	await startWork(studio, "fieldnotes", plan);
	await laptop.call("thread.submit", {
		thread: CHIEF,
		text: "Does the office move still land on Thursday?",
	});
	await until(
		async () => ((await heard(laptop, CHIEF)).includes("Yes, Thursday holds.") ? true : undefined),
		60_000,
	);
	expect(found[0]).toMatchObject({
		work: [{ title: plan, project: "Fieldnotes", state: "working" }],
	});
	await studio.crash();
	await until(async () => {
		const { coverage } = await machines.inbox(laptop);
		return coverage.sources.some((s) => s.sourceId === studio.hostId && s.state === "unavailable")
			? true
			: undefined;
	});
	await laptop.call("thread.submit", { thread: CHIEF, text: "Look again for the office move." });
	await until(async () => (found.some((result) => result.notSearched) ? true : undefined));
	expect(found.at(-1)).toMatchObject({ work: [], notSearched: ["Studio Mac"] });
}, 180_000);
