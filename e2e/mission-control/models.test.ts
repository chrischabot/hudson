import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { PRO_MODEL, startEngine } from "./engine.ts";
import { startMorning } from "./morning.ts";
import { buildDashboard, studio } from "./studio.ts";

test("MC25 talking gets a quicker effort than work, and the reply records what actually ran", async () => {
	await using clean = new AsyncDisposableStack();
	const engine = await startEngine(clean);
	const { roles, speed } = await engine.policy();
	expect(
		roles.map(({ available, effort, model, role }) => [role, model.slug, effort, available]),
	).toEqual([
		["conversation", PRO_MODEL, "medium", true],
		["work", PRO_MODEL, "high", true],
		["browser", "gpt-5.1-vision", "low", true],
	]);
	expect(speed.available).toBe(false);
	const chat = await engine.chat("Move");
	const reply = await chat.say("Can we still move Finance on Thursday?");
	expect(reply).toMatchObject({
		modelId: PRO_MODEL,
		run: { role: "conversation", effort: "medium", speed: "standard", served: "standard" },
	});
	expect(engine.sent()).toHaveLength(1);
	expect(engine.sent()[0]).toMatchObject({ model: PRO_MODEL, reasoning: { effort: "medium" } });
	expect(engine.sent()[0]).not.toHaveProperty("service_tier");
	await engine.change({ role: { role: "conversation", effort: "high" } });
	await chat.say("And Marketing?");
	expect(engine.sent().at(-1)?.reasoning?.effort).toBe("high");
	await engine.host.call("thread.configure", { threadId: chat.threadId, effort: "low" });
	await chat.say("Only this chat, quickly.");
	expect(engine.sent().at(-1)?.reasoning?.effort).toBe("low");
	const restored = await engine.change({ role: { role: "conversation", effort: null } });
	expect(restored.roles[0]).toMatchObject({ effort: "medium", changed: false });
}, 120_000);

test("MC25 delegated work runs on Pro at high effort without being asked, and never borrows a chat's speed", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: { time: "THU", note: "Done" }, results: [] });
	const morning = await startMorning(clean, reply);
	await buildDashboard(morning);
	const work = morning.model.requests
		.map((raw) => JSON.parse(raw))
		.filter((request) => JSON.stringify(request.input).includes("Build the move dashboard."));
	expect(work.length).toBeGreaterThan(2);
	for (const request of work) {
		expect(request.model).toBe(PRO_MODEL);
		expect(request.reasoning.effort).toBe("high");
		expect(request).not.toHaveProperty("service_tier");
	}
}, 120_000);

test("MC25 Fast covers one reply, a setting covers conversations, and an unconfirmed speed is never called fast", async () => {
	await using clean = new AsyncDisposableStack();
	let served: string | undefined = "priority";
	const engine = await startEngine(clean, { tier: (asked) => (asked ? served : "default") });
	const chat = await engine.chat("Move");
	expect((await chat.say("Quick one.", { speed: "fast" })).run).toMatchObject({
		speed: "fast",
		served: "standard",
		note: "fast_unavailable",
	});
	expect(engine.sent()[0]).not.toHaveProperty("service_tier");
	engine.qualifyFast();
	expect((await engine.policy()).speed).toMatchObject({ available: true, choice: "standard" });
	expect((await chat.say("Quick one, please.", { speed: "fast" })).run).toMatchObject({
		served: "fast",
	});
	expect(engine.sent()[1]).toMatchObject({
		service_tier: "fast",
		model: PRO_MODEL,
		reasoning: { effort: "medium" },
	});
	expect((await chat.say("No rush.")).run).toMatchObject({ speed: "standard" });
	expect(engine.sent()[2]).not.toHaveProperty("service_tier");
	await engine.change({ speed: "conversation" });
	served = undefined;
	expect((await chat.say("What changed?")).run).toMatchObject({
		speed: "fast",
		served: "unconfirmed",
	});
	served = "default";
	expect((await chat.say("What else?")).run).toMatchObject({ speed: "fast", served: "standard" });
	expect((await chat.say("Take your time.", { speed: "standard" })).run).toMatchObject({
		speed: "standard",
	});
	expect(engine.sent()).toHaveLength(6);
}, 120_000);

test("MC25 two chats racing for the last fast reply get one, and a downgraded reply gives its place back", async () => {
	await using clean = new AsyncDisposableStack();
	let served = "priority";
	const both = Promise.withResolvers<void>();
	clean.defer(() => both.resolve());
	let waiting = 0;
	const engine = await startEngine(clean, {
		tier: (asked) => (asked ? served : "default"),
		before: async () => {
			waiting += 1;
			if (waiting === 2) both.resolve();
			await both.promise;
		},
	});
	engine.qualifyFast();
	const limited = await engine.change({ speed: "conversation", fastPerDay: 1 });
	expect(limited.speed).toMatchObject({ perDay: 1, used: 0, limitHolds: true });
	expect(limited.speed.resetsAt).toBeGreaterThan(Date.now());
	const chats = [await engine.chat("One"), await engine.chat("Two")];
	const runs = await Promise.all(chats.map(async (chat) => (await chat.say("Now?")).run));
	expect(runs.map((run) => run?.served).sort()).toEqual(["fast", "standard"]);
	expect(runs.find((run) => run?.served === "standard")?.note).toBe("fast_limit");
	expect(engine.sent().filter((request) => request.service_tier === "fast")).toHaveLength(1);
	expect((await engine.policy()).speed.used).toBe(1);
	await engine.change({ fastPerDay: 2 });
	served = "default";
	await chats[0]?.say("Again?");
	await until(async () => (await engine.policy()).speed.used === 1);
	await engine.host.crash();
	await engine.host.restart();
	expect((await engine.policy()).speed).toMatchObject({ perDay: 2, used: 1 });
}, 120_000);

test("MC25 an account without Pro holds the question and sends it to nobody else", async () => {
	await using clean = new AsyncDisposableStack();
	const engine = await startEngine(clean, { families: ["gpt-5.2-codex", "gpt-5-mini"] });
	const view = await engine.policy();
	expect(view.roles.map(({ available, role }) => [role, available])).toEqual([
		["conversation", false],
		["work", false],
		["browser", false],
	]);
	const chat = await engine.chat("Move");
	await engine.host.call("thread.submit", { thread: chat.threadId, text: "Can we move?" });
	const ended = await until(async () =>
		(await engine.entries(chat.threadId)).find((entry) => entry.kind === "notice"),
	);
	expect(JSON.stringify(ended.payload)).toContain("model_not_found");
	expect(engine.sent()).toHaveLength(0);
	await engine.change({ role: { role: "conversation", model: "gpt-5.2-codex" } });
	expect((await engine.policy()).roles[0]).toMatchObject({ available: true, changed: true });
	expect((await chat.say("Try again.")).modelId).toBe("gpt-5.2-codex");
	await expect(
		engine.change({ role: { role: "conversation", model: "gpt-9-codex" } }),
	).rejects.toThrow();
}, 120_000);

test("MC25 a thread is named from its first message without a model call, and Mini only helps when that cannot be read", async () => {
	await using clean = new AsyncDisposableStack();
	const engine = await startEngine(clean);
	const titleOf = async (threadId: string) =>
		((await engine.host.call("thread.get", { threadId })) as { thread: { title: string } }).thread
			.title;
	const named = await engine.chat();
	await named.say("can we still move **Finance** on Thursday? They asked twice.");
	expect(await until(async () => (await titleOf(named.threadId)) || undefined)).toBe(
		"Can we still move Finance on Thursday?",
	);
	const code = await engine.chat();
	await code.say("```\nSELECT 1\n```");
	expect(engine.sent()).toHaveLength(2);
	await engine.change({ titles: "mini" });
	const again = await engine.chat();
	await again.say("```\nSELECT 2\n```");
	const title = await until(async () => engine.sent()[3]);
	expect(title).toMatchObject({ model: "gpt-5-mini", reasoning: { effort: "low" } });
	expect(
		engine
			.sent()
			.slice(0, 3)
			.every((request) => request.model === PRO_MODEL),
	).toBe(true);
}, 120_000);
