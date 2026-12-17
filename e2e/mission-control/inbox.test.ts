import { expect, test } from "bun:test";
import type { InboxAction, InboxItem, InboxUpdate } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { asksForDay, type Morning, PERSONAL, PROFILE, PROJECTS, startMorning } from "./morning.ts";

const HOUR = 3_600_000;

interface List {
	readonly items: readonly InboxItem[];
	readonly counts: {
		readonly needsYou: number;
		readonly inProgress: number;
		readonly closed: number;
	};
	readonly accountNeedsYou: number;
	readonly snoozed: number;
	readonly unseenUpdates: number;
	readonly leadingUpdate: InboxUpdate | null;
	readonly nextCursor?: string;
}

const lister =
	(host: Morning["host"]) =>
	async (params: Record<string, unknown> = {}): Promise<List> =>
		(await host.call("inbox.list", params)) as unknown as List;

const refusal = (work: Promise<unknown>) =>
	work.then(
		() => "accepted",
		(error: unknown) => (error as { code?: string }).code ?? String(error),
	);

const startPersonal = async (host: Morning["host"]) => {
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Phone preview",
		harness: "native",
		inferenceProfileId: PROFILE,
	});
	await host.call("thread.submit", { thread: PERSONAL, text: "Fix the date" });
};

test("Two projects and a personal question appear once each, survive a restart, and each answer settles its real source", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, asksForDay);
	const { host } = morning;
	const list = lister(host);
	const get = async (itemId: string) =>
		(await host.call("inbox.get", { itemId })) as unknown as {
			item: InboxItem;
			action: InboxAction | null;
			body: string[];
		};

	expect(await list()).toMatchObject({
		items: [],
		accountNeedsYou: 0,
		coverage: { complete: true },
	});
	await morning.ask(
		"finance",
		"quiet",
		"Can we move Finance today?",
		["Keep Thursday", "Move today"],
		{ recommendation: "Keep Thursday" },
	);
	await morning.ask("fieldnotes", "quiet", "Who can open an old link?", ["Nobody new", "Anyone"]);
	await startPersonal(host);
	const waiting = await until(async () => {
		const now = await list();
		return now.items.length === 3 ? now : undefined;
	}, 30_000);

	expect(new Set(waiting.items.map((i) => i.itemId)).size).toBe(3);
	expect(waiting.counts).toMatchObject({ needsYou: 3, inProgress: 0 });
	const scoped = await list({ filters: { projects: [PROJECTS.finance.id] } });
	expect(scoped.counts.needsYou).toBe(1);
	expect(scoped.accountNeedsYou).toBe(3);

	const finance = scoped.items[0];
	if (!finance) throw new Error("Finance never asked.");
	const detail = await get(finance.itemId);
	expect(detail.item.unseen).toBe(true);
	expect(detail.body).toEqual([]);
	const { action } = detail;
	if (action?.kind !== "decision") throw new Error("The decision lost its typed action.");

	await host.crash();
	await host.restart();
	expect((await list()).items.map((i) => i.itemId)).toEqual(waiting.items.map((i) => i.itemId));

	const answer = (digest: string, requestId: string) =>
		host.call(
			"room.answer",
			{
				scope: action.scope,
				seat: action.seat,
				thread: action.seat.thread,
				reply: {
					text: "Keep Thursday",
					displayed: [{ id: action.card.id, version: action.card.version, digest }],
					selectedId: action.card.id,
					optionIndex: 0,
				},
			},
			requestId,
		);
	expect(await answer("0".repeat(64), "stale-terms")).toMatchObject({ kind: "refresh" });
	expect((await list()).counts.needsYou).toBe(3);
	expect(await answer(action.digest, "keep-thursday")).toMatchObject({ kind: "answered" });
	expect(await answer(action.digest, "keep-thursday")).toMatchObject({ kind: "answered" });
	expect(await host.call("inbox.receipt", { itemId: finance.itemId })).toMatchObject({
		state: "accepted",
		answer: "Keep Thursday",
	});

	const personal = waiting.items.find((i) => i.projectId === null);
	if (!personal) throw new Error("The personal question is missing.");
	expect(personal).toMatchObject({
		subject: "Phone preview",
		ask: "Which day should the preview name?",
	});
	const question = (await get(personal.itemId)).action;
	if (question?.kind !== "interaction") throw new Error("The question lost its form.");
	expect(question.form).toBe("question");
	await host.call("interaction.answer", {
		threadId: question.threadId,
		interactionId: question.interactionId,
		revision: question.revision,
		resolution: {
			kind: "question",
			outcome: "answered",
			answers: { date: { selected: ["Thursday"] } },
		},
	});
	expect((await list()).items.map((i) => i.projectId)).toEqual([PROJECTS.fieldnotes.id] as never);
	await until(async () =>
		JSON.stringify(
			await host.call("thread.entries", {
				thread: PERSONAL,
				conversation: "active",
				bodies: "full",
			}),
		).includes("Thanks, going with that.")
			? true
			: undefined,
	);
	const closed = (await list({ tab: "closed" })).items;
	expect(closed.map((i) => i.subject).sort()).toEqual([finance.subject, "Phone preview"].sort());
	expect((await get(personal.itemId)).item).toMatchObject({ status: "Answered", tab: "closed" });
}, 90_000);

test("A snooze holds only its own terms, marks never move backwards, and an unanswered request cannot be set aside", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { host } = morning;
	const list = lister(host);
	const mark = (kind: string, item: InboxItem, extra: Record<string, unknown> = {}) =>
		host.call("inbox.mark", { itemId: item.itemId, revision: item.revision, mark: kind, ...extra });
	await morning.ask("finance", "window", "Which window?", ["Morning", "Evening"]);
	const item = (await list()).items[0];
	if (!item) throw new Error("Nothing to snooze.");

	expect(await refusal(mark("seen", { ...item, revision: item.revision + 5 }))).toBe("invalid");
	expect(await refusal(mark("dismiss", item))).toBe("invalid");
	expect(await refusal(mark("snooze", item, { until: 1 }))).toBe("invalid");
	expect(await mark("seen", item)).toMatchObject({ seenThrough: item.revision });
	expect(await mark("seen", { ...item, revision: 0 })).toMatchObject({
		seenThrough: item.revision,
	});
	expect((await list()).items[0]).toMatchObject({ unseen: false });
	expect((await list()).counts.needsYou).toBe(1);

	const tomorrow = Date.now() + 20 * HOUR;
	await mark("snooze", item, { until: tomorrow });
	expect(await list()).toMatchObject({
		items: [],
		accountNeedsYou: 0,
		snoozed: 1,
		nextSnoozeAt: tomorrow,
	});
	expect((await list({ filters: { snoozed: true } })).items[0]).toMatchObject({
		itemId: item.itemId,
		snoozedUntil: tomorrow,
	});
	await mark("wake", item);
	expect((await list()).items).toHaveLength(1);

	await host.call("account.op", {
		op: "needs_you_snooze",
		args: { itemId: "decision:window", preset: "1h", snoozedUntil: tomorrow },
	});
	expect(await list()).toMatchObject({ items: [], snoozed: 1 });
	await mark("wake", item);
	expect((await list()).items).toHaveLength(1);
}, 60_000);

test("A watch that races the answer it waits for is delivered once and stays until it is read", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { host } = morning;
	const list = lister(host);
	await morning.ask("finance", "quiet", "Can we move Finance today?", [
		"Keep Thursday",
		"Move today",
	]);
	const asked = (await list()).items[0];
	if (!asked) throw new Error("Finance never asked.");
	const [registered, decided] = await Promise.all([
		host.call(
			"inbox.watch",
			{
				action: "create",
				itemId: asked.itemId,
				condition: "finishes",
				words: "Tell me either way",
			},
			"watch-finance",
		),
		morning.decide(asked.itemId, "Keep Thursday"),
	]);
	expect(registered.watch).toMatchObject({ itemId: asked.itemId, words: "Tell me either way" });
	expect(decided).toMatchObject({ kind: "answered" });
	expect(await list()).toMatchObject({
		items: [],
		unseenUpdates: 1,
		leadingUpdate: { reason: "watch", itemId: asked.itemId, projectName: "Finance move" },
	});
	await host.crash();
	await host.restart();
	const news = (await host.call("inbox.updates", {})) as unknown as {
		updates: InboxUpdate[];
		unseen: number;
	};
	expect(news.updates).toHaveLength(1);
	expect(news.unseen).toBe(1);
	const update = news.updates[0] as InboxUpdate;
	await host.call("inbox.mark", {
		itemId: update.updateId,
		revision: update.revision,
		mark: "seen",
	});
	expect(await list()).toMatchObject({ unseenUpdates: 0, leadingUpdate: null });
	expect((await list({ tab: "closed" })).items[0]).toMatchObject({
		itemId: asked.itemId,
		disposition: "Decided: Keep Thursday",
	});
}, 60_000);

test("Detail and guidance move separately in both directions and a reset outlives a late observation", async () => {
	await using clean = new AsyncDisposableStack();
	const { host } = await startMorning(clean);
	const scope = `project:${PROJECTS.finance.id}/decision`;
	const change = (action: string, extra: Record<string, unknown> = {}) =>
		host.call("inbox.preferences.set", { scope, action, dimension: "detail", ...extra });
	const observe = async (direction: string, items: string, observedAt?: number) => {
		let last: Record<string, unknown> = {};
		for (const itemId of items)
			last = await change("observe", {
				direction,
				itemId,
				category: "overnight checks",
				...(observedAt ? { observedAt } : {}),
			});
		return last;
	};
	expect(await observe("more", "aaab")).toMatchObject({ detail: { level: "balanced" } });
	const raised = await observe("more", "c");
	expect(raised).toMatchObject({ detail: { level: "more" }, guidance: { level: "balanced" } });
	expect(JSON.stringify(raised)).toContain("overnight checks");
	expect(
		await host.call("inbox.preferences.get", {
			scope: `project:${PROJECTS.fieldnotes.id}/decision`,
		}),
	).toMatchObject({ detail: { level: "balanced" } });
	expect(await observe("less", "def")).toMatchObject({ detail: { level: "balanced" } });
	expect(await observe("less", "ghi")).toMatchObject({ detail: { level: "less" } });
	expect(await change("undo")).toMatchObject({ detail: { level: "balanced", mode: "paused" } });
	await observe("more", "jkl");
	expect(await change("resume")).toMatchObject({ detail: { level: "balanced", mode: "auto" } });
	const before = Date.now();
	await Bun.sleep(5);
	await change("reset");
	expect(await observe("more", "mnop", before)).toMatchObject({ detail: { level: "balanced" } });
	await host.call("inbox.preferences.set", {
		scope: "all",
		action: "fix",
		dimension: "detail",
		level: "less",
	});
	expect(await host.call("inbox.preferences.get", { scope })).toMatchObject({
		detail: { level: "less", mode: "fixed", source: "All projects" },
	});
}, 60_000);

test("A recap resolves calendar days in the reader's own zone across clock changes and keeps its page fixed", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { host } = morning;
	const recap = async (params: Record<string, unknown>) =>
		(await host.call("inbox.recap", params)) as unknown as {
			sinceMs: number;
			untilMs: number;
			entries: { subject: string }[];
			nextCursor?: string;
		};
	const hoursIn = async (date: string, zone?: string) => {
		const day = await recap({ since: { date }, until: { date }, ...(zone ? { zone } : {}) });
		return (day.untilMs - day.sinceMs) / HOUR;
	};
	expect(await hoursIn("2026-03-29")).toBe(23);
	expect(await hoursIn("2026-10-25")).toBe(25);
	expect(await hoursIn("2026-03-29", "America/New_York")).toBe(24);
	expect(await hoursIn("2026-09-06", "America/Santiago")).toBe(23);
	const london = await recap({ since: { date: "2026-12-08" } });
	expect(london).toMatchObject({
		zone: "Europe/London",
		zoneSource: "account",
		label: "Since Tue 8 Dec · London",
	});
	expect(new Date(london.sinceMs).toISOString()).toBe("2026-12-08T00:00:00.000Z");
	expect(await refusal(recap({ since: { date: "2026-02-30" } }))).toBe("invalid");
	expect(await refusal(recap({ zone: "Mars/Olympus" }))).toBe("invalid");

	const settle = async (id: string) => {
		await morning.ask("finance", id, `Question ${id}?`, ["Yes", "No"]);
		await morning.decide(`decision:${PROJECTS.finance.id}/${id}`, "Yes");
	};
	for (const id of ["one", "two", "three"]) await settle(id);
	const since = { date: "2026-12-08" };
	const first = await recap({ since, limit: 2 });
	expect(first.entries).toHaveLength(2);
	await settle("four");
	const second = await recap({ since, limit: 2, cursor: first.nextCursor });
	expect([...first.entries, ...second.entries].map((e) => e.subject)).toEqual([
		"Question one?",
		"Question two?",
		"Question three?",
	]);
	expect(await refusal(recap({ since: { date: "2026-12-09" }, cursor: first.nextCursor }))).toBe(
		"conflict",
	);
}, 60_000);
