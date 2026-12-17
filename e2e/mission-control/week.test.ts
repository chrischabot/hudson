import { expect, test } from "bun:test";
import type { InboxItem, InboxMember, InboxUpdate } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { floodedMorning } from "./flood.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const YES = "Yes, for this project";

const needs = async ({ host }: Pick<Morning, "host">) =>
	((await host.call("inbox.list", {})) as unknown as { items: readonly InboxItem[] }).items;
const asked = (morning: Pick<Morning, "host">, words: string) =>
	until(async () => (await needs(morning)).find(({ ask }) => ask.includes(words)), 90_000);
const detailOf = async ({ host }: Pick<Morning, "host">, itemId: string) =>
	(await host.call("inbox.get", { itemId })) as unknown as {
		readonly item: InboxItem | null;
		readonly team: readonly InboxMember[];
	};

test("MC09 MC24 J31 six results from three programs open one after another, each in its own conversation, and each leads back to the same place", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({
		builders: ["dates", "teams", "links", "status"].map((name) => `Build part ${name}`),
		reviewers: ["Check the numbers."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [
		{ stage: "build", count: 4, agent: "Gemini 2.5 Pro" },
		{ stage: "review", count: 1, agent: "Opus" },
	]);
	await morning.decide((await asked(morning, "build this?")).itemId, YES);
	await morning.decide((await asked(morning, "review this?")).itemId, YES);
	const done = await until(async () => {
		const detail = await detailOf(morning, itemId);
		return detail.item?.tab === "closed" ? detail : undefined;
	}, 120_000);
	const members = done.team.filter(({ role }) => role !== "orchestrator");
	expect(new Set(members.map(({ harness }) => harness))).toEqual(
		new Set(["antigravity", "native", "claude"]),
	);
	expect(members).toHaveLength(6);

	const { page } = await chromeRoom(clean, morning.host, finance.manager);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(
		new URL(`/needs-you?tab=closed&item=${encodeURIComponent(itemId)}`, page.url()).href,
	);
	const heading = page.getByRole("heading", { name: "Plan the office move.", level: 1 });
	const opened: string[] = [];
	for (let index = 0; index < members.length; index += 1) {
		await heading.waitFor();
		const team = page.getByText("Team", { exact: true });
		const rows = page.getByRole("button", { name: /^Chat with (?!the coordinator)/u });
		if (!(await rows.first().isVisible())) await team.click();
		const row = rows.nth(index);
		const name = /^Chat with (.+?) · /u.exec((await row.getAttribute("aria-label")) ?? "")?.[1];
		await row.click();
		await page.waitForURL((url) => url.pathname.startsWith("/t/"));
		await page.getByPlaceholder(`Reply to ${name}…`).waitFor();
		opened.push(new URL(page.url()).pathname.slice("/t/".length));
		await page.keyboard.press("Escape");
	}
	await heading.waitFor();
	expect(new Set(opened)).toEqual(new Set(members.map(({ threadId }) => threadId)));
}, 240_000);

test("MC25 J32 a model tried on one task is not the model of the next one", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({ builders: ["Build part dates"], reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const build = [{ stage: "build", count: 1, agent: "Gemini 2.5 Pro" }];
	await dispatchTeam(morning, build);
	await morning.decide((await asked(morning, "build this?")).itemId, "Just this once");
	const spawns = async () =>
		(await agents.events()).filter(({ event }) => event === "spawn").length;
	await until(async () => ((await spawns()) === 1 ? true : undefined), 60_000);

	await dispatchTeam(morning, build);
	await asked(morning, "build this?");
	expect(await spawns()).toBe(1);
	const { accounts } = (await morning.host.call("agents.list", { scope: fieldnotes.id })) as {
		accounts: readonly { allowed: boolean }[];
	};
	expect(accounts.filter(({ allowed }) => allowed)).toEqual([]);
}, 180_000);

test("MC02 MC41 A56 a notice for something in another account shows nothing of it", async () => {
	await using clean = new AsyncDisposableStack();
	const theirs = await startMorning(clean);
	await theirs.ask("finance", "secret", "Close the Lisbon office?", ["Yes", "No"], {
		card: { title: "Lisbon" },
	});
	const stranger = `decision:proj_${"Z".padStart(26, "0")}/secret`;
	const { page } = await chromeRoom(clean, theirs.host, finance.manager);
	for (const itemId of [stranger, `decision:${finance.id}/never`]) {
		await page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href);
		await page.getByRole("heading", { name: "This is no longer available" }).waitFor();
		const main = (await page.getByRole("main").textContent()) ?? "";
		expect(main).not.toContain("secret");
		expect(main).not.toContain("Lisbon");
	}
}, 90_000);

test("MC12 A48 with a product manager that can’t answer, the question and a serious report still arrive in their own words", async () => {
	await using clean = new AsyncDisposableStack();
	let answers = true;
	const morning = await floodedMorning(clean, (_turn, role) =>
		role === "manager" && !answers
			? (new Response("{}", { status: 503 }) as unknown as string)
			: undefined,
	);
	const { ask, connect, deliver, feeds, host, stored, target } = morning;
	await until(async () => ((await needs(morning)).length === 1 ? true : undefined), 30_000);
	answers = false;
	await connect("support");
	await host.call("events.rule.put", {
		target,
		rule: {
			priority: 20,
			kind: "severity",
			match: { sourceId: feeds.get("support")?.sourceId },
			action: { severity: 4 },
		},
	});
	const words = "Nobody in Berlin can sign in";
	expect(
		await deliver([{ id: "berlin", source: "support", body: words, topic: "berlin", revision: 1 }]),
	).toBe(1);
	await stored(1);
	await ask("fieldnotes", "trial", "Extend the trial for Berlin?", ["Yes", "No"]);
	expect((await asked(morning, "Extend the trial for Berlin?")).ask).toBe(
		"Extend the trial for Berlin?",
	);
	for (let quarter = 0; quarter < 4; quarter += 1) await host.advance(16 * 60_000);
	const report = await until(async () => {
		const { updates } = (await host.call("inbox.updates", {})) as unknown as {
			updates: readonly InboxUpdate[];
		};
		return updates.find(({ subject }) => subject.includes(words));
	}, 60_000);
	expect(report).toMatchObject({ subject: words, unseen: true });
	expect((await needs(morning)).length).toBeGreaterThanOrEqual(2);
}, 180_000);
