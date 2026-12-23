import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentAccount, TeamPlan } from "@hudson/protocol/ssp/agents";
import type {
	InboxAction,
	InboxEvidence,
	InboxItem,
	InboxMember,
} from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";

interface Detail {
	readonly item: InboxItem | null;
	readonly action: InboxAction | null;
	readonly team: readonly InboxMember[];
	readonly plan: TeamPlan | null;
	readonly evidence: readonly InboxEvidence[];
	readonly artifacts: readonly { readonly digest: string }[];
}

const GEMINI = "Gemini 2.5 Pro";
const YES = "Yes, for this project";
const build = (count: number) => ({ stage: "build", count, agent: "Gemini 2.5 Pro" });
const review = (count: number) => ({ stage: "review", count, agent: "Opus" });
const parts = (names: readonly string[], wait = true) =>
	names.map((name) => `Build part ${name}${wait ? " [wait]" : ""}`);

const detailOf = async ({ host }: Morning, itemId: string) =>
	(await host.call("inbox.get", { itemId })) as unknown as Detail;

const seeing = (morning: Morning, itemId: string, when: (detail: Detail) => boolean) =>
	until(async () => {
		const detail = await detailOf(morning, itemId);
		return when(detail) ? detail : undefined;
	}, 90_000);

const asked = (morning: Morning, text: string) =>
	until(async () => {
		const { items } = (await morning.host.call("inbox.list", { tab: "needs_you" })) as {
			items: readonly InboxItem[];
		};
		return items.find((item) => item.ask.includes(text));
	}, 90_000);

const approve = async (morning: Morning, text: string, option = YES) =>
	morning.decide((await asked(morning, text)).itemId, option);

const accounts = async ({ host }: Morning, scope?: string, fresh = false) =>
	(
		(await host.call("agents.list", { fresh, ...(scope ? { scope } : {}) })) as {
			accounts: readonly AgentAccount[];
		}
	).accounts;

const builders = (detail: Detail) => detail.team.filter((member) => member.role === "builder");

test("MC24 four Gemini agents build, one worker combines, two Opus agents check it twice, and one answer is left for the person", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply, settled } = crew({
		builders: parts(["dates", "teams", "links", "status"]),
		reviewers: ["Check the numbers. [strict]", "Check the words."],
		rounds: 2,
		early: true,
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	await host.call("agents.save", { harness: "antigravity", profileId: "default", atOnce: 2 });
	const { itemId, missionId } = await dispatchTeam(morning, [build(4), review(2)], {
		show_first: true,
	});
	await approve(morning, `Can ${GEMINI} on Antigravity build this?`);
	await approve(morning, "Can Claude Opus 4.5 on Claude Code review this?");
	const started = await seeing(
		morning,
		itemId,
		(detail) =>
			builders(detail).filter((member) => member.state === "working").length === 2 &&
			builders(detail).filter((member) => member.hold === "queued").length === 2,
	);
	expect(started.plan?.stages.map(({ count, name, stage }) => [stage, count, name])).toEqual([
		["build", 4, GEMINI],
		["review", 2, "Claude Opus 4.5"],
	]);
	expect(started.item?.sources).toEqual(["antigravity"]);
	expect((await agents.events()).filter((event) => event.harness === "claude")).toEqual([]);

	await agents.go();
	const ready = await asked(morning, "Can it go out?");
	const last = await detailOf(morning, ready.itemId);
	expect(ready.subject).toBe("Plan the office move.");
	expect(ready.sources).toEqual(["antigravity", "claude", "native"]);
	expect(last.evidence[0]).toMatchObject({
		label: "Checked by 2 × Claude Opus 4.5",
		detail:
			"An earlier version was sent back and fixed: The small preview says Friday and the page says Thursday.",
	});
	expect(last.artifacts).toHaveLength(1);
	expect(settled[0]).toContain("review 1 has no verdict");
	expect(settled[1]).toContain("accepted");

	const events = await agents.events();
	const spawned = events.filter((event) => event.event === "spawn");
	expect(spawned.filter((event) => event.harness === "antigravity")).toHaveLength(4);
	expect(spawned.filter((event) => event.harness === "claude")).toHaveLength(4);
	const folders = new Set(spawned.map((event) => event.cwd));
	expect(folders.size).toBe(8);
	for (const folder of folders) expect(folder).toContain(`${host.home}-work/`);
	const reviews = events.filter((event) => event.name === "work_review");
	expect(reviews).toHaveLength(4);
	expect(reviews.every((event) => event.ok)).toBe(true);

	const { team } = await detailOf(morning, `mission:${itemId.slice("mission:".length)}`);
	const threads = team.length > 0 ? team : started.team;
	const worker = threads.find((member) => member.role === "builder")?.threadId ?? "";
	using db = new Database(join(host.home, "threads", worker, "thread.sqlite"), {
		readwrite: true,
		create: false,
	});
	const [brief] = db
		.query<{ human: number; mission: string | null }, []>(
			"SELECT json_extract(payload_json,'$.humanVerified') AS human,json_extract(payload_json,'$.mission') AS mission FROM thread_submissions LIMIT 1",
		)
		.all();
	expect(brief).toEqual({ human: 0, mission: missionId });
	await morning.decide(ready.itemId, "Yes, this version");
	await until(async () => {
		const { items } = (await host.call("inbox.list", { tab: "needs_you" })) as {
			items: readonly InboxItem[];
		};
		return items.length === 0 ? true : undefined;
	});
}, 240_000);

test("MC23 a name that fits two accounts is asked once, and neither folder is changed", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({ builders: parts(["dates"], false), reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	const folder = join(agents.root, "work-claude");
	await mkdir(folder, { mode: 0o755 });
	await expect(
		host.call("agents.save", {
			harness: "claude",
			label: "Missing",
			directory: join(folder, "no"),
		}),
	).rejects.toThrow("Choose a folder that exists on this computer.");
	await host.call("agents.save", { harness: "claude", label: "Work", directory: folder });
	await approveAll(morning, await dispatchTeam(morning, [build(1), review(1)]));

	async function approveAll(
		current: Morning,
		{ itemId, scope }: Awaited<ReturnType<typeof dispatchTeam>>,
	) {
		await approve(current, GEMINI);
		const choice = await asked(current, "Which Opus should review this?");
		const { action } = await detailOf(current, choice.itemId);
		expect(action?.kind === "decision" ? action.card.options : []).toEqual([
			"Claude Code",
			"Claude Code · Work",
		]);
		await current.decide(choice.itemId, "Claude Code · Work");
		await seeing(current, itemId, (detail) => detail.item?.tab === "closed");
		const allowed = (await accounts(current, scope)).filter((entry) => entry.allowed);
		expect(allowed.map(({ connection }) => connection.label).sort()).toEqual([
			"Antigravity",
			"Work",
		]);
	}
	const used = (await agents.events()).filter(
		(event) => event.harness === "claude" && event.event === "spawn",
	);
	expect(used.map((event) => event.profile?.endsWith("/work-claude"))).toEqual([true]);
	expect(await readdir(folder)).toEqual([]);
	expect((await stat(folder)).mode & 0o777).toBe(0o755);

	const again = await dispatchTeam(morning, [build(1), review(1)]);
	await seeing(morning, again.itemId, (detail) => detail.item?.tab === "closed");
	const profile = (await accounts(morning)).find((entry) => entry.connection.label === "Work");
	await host.call("agents.remove", {
		harness: "claude",
		profileId: profile?.connection.profileId ?? "",
	});
	expect((await stat(folder)).isDirectory()).toBe(true);
}, 240_000);

test("J27 signing in again is enough for a held review to continue", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	await agents.mark("signed-out-owner");
	const { reply } = crew({ builders: parts(["dates"], false), reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [build(1), review(1)]);
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const stuck = await asked(morning, "Claude Code needs you to sign in");
	expect(stuck.itemId).toBe(itemId);
	expect((await detailOf(morning, itemId)).action).toMatchObject({
		kind: "open",
		href: "/settings/models",
	});
	await agents.unmark("signed-out-owner");
	await accounts(morning, undefined, true);
	await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
	expect(
		(await agents.events()).filter(
			(event) => event.harness === "claude" && event.event === "spawn",
		),
	).toHaveLength(1);
}, 240_000);

test("J59 a different account behind the same connection needs a new yes", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({ builders: parts(["dates"]), reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [build(1), review(1)]);
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	await agents.mark("swapped-owner");
	await accounts(morning, undefined, true);
	await agents.go();
	const again = await asked(morning, "Can Claude Opus 4.5 on Claude Code review this?");
	expect(
		(await agents.events()).filter(
			(event) => event.harness === "claude" && event.event === "spawn",
		),
	).toEqual([]);
	await morning.decide(again.itemId, "Just this once");
	await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
}, 240_000);

test("J30 stopping Hudson while agents work starts nothing twice, and only waiting work moves to another agent", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({
		builders: parts(["dates", "teams", "links"]),
		reviewers: ["Check it."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	await host.call("agents.save", { harness: "antigravity", profileId: "default", atOnce: 1 });
	const { itemId, missionId, scope } = await dispatchTeam(morning, [build(3), review(1)]);
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const before = await seeing(
		morning,
		itemId,
		(detail) => builders(detail).filter((member) => member.hold === "queued").length === 2,
	);
	await until(async () =>
		(await agents.events()).some((event) => event.event === "prompt") ? true : undefined,
	);
	await host.crash();
	await host.restart();
	const codex = (await accounts(morning, scope)).find(
		(entry) => entry.connection.harness === "codex",
	)?.connection;
	if (!codex) throw new Error("Codex was not offered.");
	const change = {
		scope,
		missionId,
		stage: "build",
		revision: before.plan?.revision ?? 0,
		agent: {
			hostId: codex.hostId,
			harness: codex.harness,
			profileId: codex.profileId,
			generation: codex.generation,
			model: codex.defaultModel,
		},
	};
	expect(await host.call("agents.assign", change)).toMatchObject({ changed: 2, kept: 1 });
	await expect(host.call("agents.assign", change)).rejects.toThrow(
		"The team changed while you were choosing.",
	);
	await agents.go();
	const done = await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
	expect(
		builders(done)
			.map((member) => [member.harness, member.state])
			.toSorted(),
	).toEqual([
		["antigravity", "finished"],
		["codex", "finished"],
		["codex", "finished"],
	]);
	const prompts = (await agents.events()).filter((event) => event.event === "prompt");
	for (const part of ["dates", "teams", "links"])
		expect(
			new Set(
				prompts
					.filter((event) => event.text?.includes(`Build part ${part}`))
					.map((event) => event.harness),
			).size,
		).toBe(1);
}, 240_000);

test("J28 a worker’s question goes to the coordinator, and its answer reaches only that worker", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({
		builders: ["Build part dates [ask]", "Build part teams"],
		reviewers: ["Check it."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [build(2), review(1)]);
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const done = await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
	expect(done.item?.disposition).toBe("Finished");
	const answered = (await agents.events()).filter((event) =>
		event.text?.includes("Weekdays only."),
	);
	expect(new Set(answered.map((event) => event.session)).size).toBe(1);
}, 240_000);

test("J38 a coordinator that keeps stopping before the review ends as partly finished, never as done", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply, seen } = crew({
		builders: parts(["dates"], false),
		reviewers: ["Check it."],
		quits: true,
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [build(1), review(1)], { show_first: true });
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const ended = await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
	expect(ended.item?.disposition).toBe("Partly finished");
	expect(seen.filter((text) => text.includes("review 1 has no verdict")).length).toBe(3);
	const { items } = (await morning.host.call("inbox.list", { tab: "needs_you" })) as {
		items: readonly InboxItem[];
	};
	expect(items).toEqual([]);
}, 240_000);

test("J26 the people in charge stay Hudson, a worker keeps its account, and deleting it clears its folder", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({ builders: parts(["dates"]), reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	const { itemId, missionId } = await dispatchTeam(morning, [build(1), review(1)]);
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const { team } = await seeing(morning, itemId, (detail) =>
		builders(detail).some((member) => member.state === "working"),
	);
	const worker = team.find((member) => member.role === "builder")?.threadId ?? "";
	const { manager, ops } = PROJECTS.fieldnotes;
	for (const threadId of [manager, ops, `thr_${missionId}`])
		await expect(host.call("thread.configure", { threadId, harness: "codex" })).rejects.toThrow(
			"always runs as Hudson",
		);
	await expect(
		host.call("thread.configure", { threadId: worker, harness: "codex" }),
	).rejects.toThrow("working for a team");
	await expect(
		host.call("thread.move", { threadId: worker, destinationHostId: `host_${"b".repeat(26)}` }),
	).rejects.toThrow("signed in on this computer");
	await agents.go();
	await seeing(morning, itemId, (detail) => detail.item?.tab === "closed");
	const folder = join(`${host.home}-work`, worker);
	expect(existsSync(folder)).toBe(true);
	await host.call("thread.delete", { threadId: worker });
	await host.advance(60 * 86_400_000);
	await host.call("host.trash.purge");
	expect(existsSync(folder)).toBe(false);
}, 240_000);

test("J25 the person says who should do it in chat, and the two in Gemini 2.5 is never read as a number of agents", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const goal =
		"Plan the office move with one Gemini 2.5 Pro agent, then have two Opus agents check it.";
	const { reply, seen } = crew({
		builders: parts(["dates"], false),
		reviewers: ["Check the dates.", "Check the words."],
		asked: {
			goal,
			team: ["1 build: Gemini 2.5 Pro", "2 review: Opus on Claude Code", "show first"],
		},
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	await morning.host.call("thread.submit", { thread: PROJECTS.fieldnotes.manager, text: goal });
	await approve(morning, GEMINI);
	await approve(morning, "Claude Opus 4.5");
	const ready = await asked(morning, "Can it go out?");
	expect((await detailOf(morning, ready.itemId)).evidence[0]?.label).toBe(
		"Checked by 2 × Claude Opus 4.5",
	);
	const built = (await agents.events()).filter(
		(event) => event.harness === "antigravity" && event.event === "spawn",
	);
	expect(built).toHaveLength(1);
	expect(seen.some((text) => text.includes("is not a team line"))).toBe(true);
}, 240_000);
