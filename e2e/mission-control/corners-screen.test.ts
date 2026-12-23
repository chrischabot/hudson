import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveWebPushClick } from "@hudson/platform/web-sw";
import type { ReviewNote } from "@hudson/protocol/ssp/review";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { desk, park, startWork } from "./asks.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, FIRST, studio } from "./studio.ts";

const frameOf = (page: Page) => page.frameLocator('[data-slot="review-frame"]');

test("MC33 A43 J08 three comments on one point stay apart, and turning a phone keeps each on what it is about", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: FIRST, results: [] });
	const morning = await startMorning(clean, reply);
	const built = await buildDashboard(morning);
	const anchor = {
		label: "Time left",
		target: "#time-left",
		quote: "Time left 2.5",
		x: 5_000,
		y: 5_000,
		route: "",
		viewport: "desktop",
	} as const;
	for (const [noteId, text] of [
		["one", "Show the finish day"],
		["two", "Is this the slowest team?"],
		["three", "Use the same orange as Moved"],
	] as const)
		await morning.host.call("review.note", {
			source: built.source,
			digest: built.digest,
			noteId,
			expectedRevision: 0,
			state: "staged",
			text,
			anchor,
		} satisfies Partial<ReviewNote> & Record<string, unknown>);
	const { page } = await chromeRoom(clean, morning.host, PROJECTS.finance.manager);
	const at = new URL(`/needs-you?preview=full~comment~${built.digest}~${built.source}`, page.url())
		.href;
	await page.goto(at, { waitUntil: "domcontentloaded" });
	const card = frameOf(page).locator("#time-left");
	const pins = page.locator('[data-slot="review-pin"]:visible');
	const settled = (count: number) =>
		until(async () => {
			const box = await card.boundingBox();
			const spots = await pins.evaluateAll((all) =>
				all.map((pin) => {
					const { bottom, left, right } = pin.getBoundingClientRect();
					return { left, right, bottom };
				}),
			);
			return box && spots.length === count ? { box, spots } : undefined;
		});
	const check = ({ box, spots }: Awaited<ReturnType<typeof settled>>) => {
		const sorted = spots.toSorted((a, b) => a.left - b.left);
		for (const [i, spot] of sorted.entries()) {
			expect(spot.left - (sorted[i - 1]?.left ?? spot.left - 26)).toBeGreaterThanOrEqual(24);
			expect(spot.bottom).toBeGreaterThan(box.y);
			expect(spot.bottom).toBeLessThan(box.y + box.height);
		}
	};
	await page.setViewportSize({ width: 1440, height: 900 });
	check(await settled(3));

	for (const phone of [
		{ width: 390, height: 844 },
		{ width: 844, height: 390 },
		{ width: 390, height: 844 },
	]) {
		await page.setViewportSize(phone);
		await page
			.getByRole("button", { name: /3 comments|Notes|Comments/u })
			.first()
			.waitFor();
		await card.scrollIntoViewIfNeeded();
		const spread = await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		);
		expect(spread).toBeLessThanOrEqual(0);
		expect(await page.getByRole("button", { name: "Open directory" }).isVisible()).toBe(false);
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	check(await settled(3));
	const { notes } = (await morning.host.call("review.get", {
		source: built.source,
		digest: built.digest,
	})) as { notes: readonly ReviewNote[] };
	expect(notes.map((note) => note.anchor?.target)).toEqual(Array(3).fill("#time-left"));
}, 110_000);

test("MC11 J02 A10 a notice opens the exact question with the unsent words in it, even on a computer that refuses notices", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const itemId = `decision:${PROJECTS.finance.id}/quiet`;
	await morning.ask("finance", "quiet", "Can we move Finance today?", ["Wait", "Move"], {
		card: { title: "Finance quiet day" },
	});
	const { page } = await chromeRoom(clean, morning.host, PROJECTS.fieldnotes.manager);
	expect(await page.evaluate(() => Notification.permission)).not.toBe("granted");
	await page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href);
	const reply = page.getByRole("textbox", { name: "Reply to your product manager" });
	await page.getByRole("button", { name: /^Reply to your product manager/u }).click();
	await reply.fill("Ask Priya before");
	await until(async () => {
		const { draft } = (await morning.host.call("inbox.get", { itemId })) as {
			draft: { text: string } | null;
		};
		return draft?.text === "Ask Priya before" ? true : undefined;
	});
	await page.goto(new URL(`/t/${PROJECTS.fieldnotes.manager}`, page.url()).href);

	const notice = (route: string) =>
		resolveWebPushClick({
			appOrigin: new URL(page.url()).origin,
			notificationId: "notice-1",
			route,
			clients: [],
		});
	expect(notice("https://elsewhere.example/needs-you").kind).toBe("suppress_invalid_route");
	const opened = notice(`/needs-you?item=${encodeURIComponent(itemId)}`);
	if (opened.kind !== "open_window") throw new Error(opened.kind);
	await page.goto(new URL(opened.url, page.url()).href, { waitUntil: "domcontentloaded" });
	await page.getByRole("heading", { name: "Finance quiet day", level: 1 }).waitFor();
	await reply.waitFor();
	expect(await reply.inputValue()).toBe("Ask Priya before");
}, 90_000);

test("MC23 A55 an account that signs out while it is selected is not replaced by its neighbour", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({ builders: ["Dates [wait]"], reviewers: ["Check it."] });
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	const folder = join(agents.root, "work-claude");
	await mkdir(folder);
	await host.call("agents.save", { harness: "claude", label: "Work", directory: folder });
	await dispatchTeam(
		morning,
		[
			{ stage: "build", count: 1, agent: "Gemini 2.5 Pro" },
			{ stage: "review", count: 1, agent: "Opus" },
		],
		{ show_first: true },
	);
	const { page } = await chromeRoom(clean, host, PROJECTS.finance.manager);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page
		.getByRole("listitem")
		.filter({ hasText: "Which Opus should review this?" })
		.getByRole("button", { name: "Plan the office move." })
		.click();
	await page.getByText("Team", { exact: true }).click();
	await page.getByRole("button", { name: /^Review with 1 × /u }).click();
	const reviewing = page.getByRole("dialog", { name: "Review with", exact: true });
	await reviewing.getByRole("searchbox", { name: "Find a model" }).fill("opus 4.5");
	const work = reviewing.getByRole("button", {
		name: "Claude Opus 4.5, Claude Code · Work",
		exact: true,
	});
	await work.focus();
	await agents.mark("signed-out-work-claude");
	await host.call("agents.list", { fresh: true });
	await page.keyboard.press("Enter");
	await reviewing.getByRole("button", { name: "Just this once" }).click();
	await reviewing
		.getByText("That account is signed out. Sign in again, or choose another.")
		.waitFor();
	await reviewing.getByText(/Work · Needs you to sign in/u).waitFor();
	expect(
		(await agents.events()).filter(
			(event) => event.harness === "claude" && event.event === "spawn",
		),
	).toEqual([]);
	const { accounts } = (await host.call("agents.list", {})) as unknown as {
		accounts: readonly { connection: { label: string }; allowed?: boolean }[];
	};
	expect(accounts.find(({ connection }) => connection.label === "Claude Code")?.allowed).not.toBe(
		true,
	);
}, 120_000);

test("MC15 A26 a time that happens twice says which one it is, and a time the clocks skip moves to one that exists", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const night = (day: number, hour: number) => Date.UTC(2027, 9, day, hour);
	await morning.ask("finance", "clocks", "When should Finance move?", ["Saturday", "Sunday"], {
		card: {
			title: "Finance move",
			view: {
				kind: "schedule",
				zones: ["Europe/London", "America/New_York"],
				windows: [],
				plans: [
					{ option: 0, from: night(30, 20), until: night(30, 21) },
					{ option: 1, from: night(31, 20), until: night(31, 21) },
				],
			},
		},
	});
	const itemId = `decision:${PROJECTS.finance.id}/clocks`;
	const { page } = await chromeRoom(clean, morning.host, PROJECTS.finance.manager);
	await page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href);
	const other = page.getByRole("group", { name: "Try another time" });
	const time = other.getByLabel("London");
	await time.fill("2027-10-31T01:30");
	await time.blur();
	const lane = other.locator('[data-slot="inbox-lane"]');
	await lane.getByText(/1:30\s?AM British Summer Time to/u).waitFor();
	await lane.getByText(/^New York: Sat, Oct 30, 8:30\s?PM/u).waitFor();
	await other.getByRole("button", { name: /^Use 1:30\s?AM Greenwich Mean Time$/u }).click();
	await lane.getByText(/1:30\s?AM Greenwich Mean Time to/u).waitFor();
	await lane.getByText(/^New York: Sat, Oct 30, 9:30\s?PM/u).waitFor();
	await page.reload({ waitUntil: "domcontentloaded" });
	await lane.getByText(/^New York: Sat, Oct 30, 9:30\s?PM/u).waitFor();

	await time.fill("2027-03-28T01:30");
	await time.blur();
	await lane.getByText(/Sun, Mar 28, 2:30\s?AM to/u).waitFor();
	expect(await other.getByRole("button", { name: /^Use / }).count()).toBe(0);
}, 90_000);

test("MC18 MC39 A34 a worker that is alive but has nothing to show is not called working", async () => {
	await using clean = new AsyncDisposableStack();
	const MOVE = "Move the archive";
	const morning = await startMorning(
		clean,
		desk({ missions: { [MOVE]: ({ output }) => (output("wait") ? "Done." : park("wait")) } }),
	);
	const { itemId, threadId: worker } = await startWork(morning.host, "fieldnotes", MOVE);
	const { page } = await chromeRoom(clean, morning.host, PROJECTS.finance.manager);
	await page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href);
	const said = page.locator('[data-slot="inbox-working"]');
	await said.getByText("Working", { exact: true }).waitFor();
	await until(async () => {
		const { thread } = (await morning.host.call("thread.get", { threadId: worker })) as {
			thread: { summary_json: string };
		};
		return JSON.parse(thread.summary_json).wake?.active === true || undefined;
	}, 60_000);
	await page.clock.setSystemTime(Date.now() + 25 * 60_000);
	await morning.host.advance(25 * 60_000);
	await page.reload({ waitUntil: "domcontentloaded" });
	await said.getByText("No news yet", { exact: true }).waitFor();
	expect(await said.textContent()).toMatch(/Last update 2\d min/u);
	const { items } = (await morning.host.call("inbox.list", { tab: "in_progress" })) as {
		items: readonly { itemId: string }[];
	};
	expect(items.map((item) => item.itemId)).toContain(itemId);
}, 90_000);
