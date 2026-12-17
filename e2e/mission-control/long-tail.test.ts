import { expect, test } from "bun:test";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const FIVE = ["First", "Second", "Third", "Fourth", "Fifth"] as const;
const items = async ({ host }: Morning, tab: InboxItem["tab"]) =>
	((await host.call("inbox.list", { tab })) as unknown as { items: readonly InboxItem[] }).items;

test("J20 J52 five answers in a row by keyboard while the amount of detail changes, then one finished item is opened and left again", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { ask, host } = morning;
	for (const name of FIVE)
		await ask(
			"fieldnotes",
			name.toLowerCase(),
			`Go ahead with the ${name.toLowerCase()} one?`,
			["Go ahead", "Leave it"],
			{
				recommendation: "Go ahead",
				card: { title: `${name} question` },
			},
		);
	const { page } = await chromeRoom(clean, host, finance.manager);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	const inbox = page.locator('[data-slot="inbox-screen"]');
	const subjects = inbox.locator('[data-slot="inbox-subject"]');
	await subjects.nth(4).waitFor();
	const order = await subjects.allTextContents();
	await subjects.first().focus();
	await page.keyboard.press("Enter");
	for (const [index, title] of order.entries()) {
		await page.getByRole("heading", { name: title, level: 1 }).waitFor();
		await page.waitForFunction(
			() => document.activeElement?.getAttribute("data-slot") === "inbox-primary",
		);
		await host.call("inbox.preferences.set", {
			scope: "all",
			action: "fix",
			dimension: "detail",
			level: index % 2 === 0 ? "less" : "more",
		});
		await page.waitForTimeout(300);
		expect((await items(morning, "closed")).length).toBe(index);
		await page.keyboard.press("Enter");
		await until(async () =>
			(await items(morning, "closed")).length === index + 1 ? true : undefined,
		);
	}
	expect(
		(await items(morning, "closed")).every(
			({ disposition }) => disposition === "Decided: Go ahead",
		),
	).toBe(true);

	await inbox.getByRole("heading", { name: "You’re all caught up!" }).waitFor();
	const expand = inbox.getByRole("button", { name: "Show completed work" });
	await expand.click();
	const third = inbox.getByRole("button", { name: "Third question", exact: true });
	await third.click();
	await page.getByRole("heading", { name: "Third question", level: 1 }).waitFor();
	await page.keyboard.press("Escape");
	await third.waitFor();
	expect(await inbox.getByRole("button", { name: "Hide completed work" }).count()).toBe(1);
	await inbox.getByRole("button", { name: "Hide completed work" }).click();
	await third.waitFor({ state: "detached" });
}, 90_000);

test("J64 J12 an older question stays ahead of newer liked ones, and an archived project keeps its snoozed question and the time it comes back", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { ask, homes, host } = morning;
	await ask("finance", "older", "Which day does Finance move?", ["Thursday", "Friday"], {
		card: { title: "Finance day" },
	});
	await Bun.sleep(1_100);
	for (const name of FIVE) await ask("fieldnotes", name, `Use the ${name} layout?`, ["Yes", "No"]);
	for (let again = 0; again < 6; again++)
		await host.call("inbox.preferences.set", {
			scope: `project:${fieldnotes.id}`,
			action: "observe",
			dimension: "guidance",
			direction: "more",
			itemId: `decision:${fieldnotes.id}/First`,
		});
	const [first, ...rest] = await items(morning, "needs_you");
	expect(first?.subject).toBe("Finance day");
	expect(rest).toHaveLength(5);

	const older = `decision:${finance.id}/older`;
	const until24 = Date.now() + 86_400_000;
	await host.call("inbox.mark", {
		itemId: older,
		revision: first?.revision ?? 0,
		mark: "snooze",
		until: until24,
	});
	const gone = await homes.finance.op("project_archive", {});
	expect(gone.status).toBe("applied");
	const list = (await host.call("inbox.list", { tab: "needs_you" })) as unknown as {
		readonly snoozed: number;
		readonly nextSnoozeAt: number | null;
		readonly items: readonly InboxItem[];
	};
	expect(list.items.some(({ itemId }) => itemId === older)).toBe(false);
	expect(list.snoozed).toBe(1);
	expect(list.nextSnoozeAt).toBe(until24);
	await host.call("inbox.mark", { itemId: older, revision: first?.revision ?? 0, mark: "wake" });
	expect((await items(morning, "needs_you")).some(({ itemId }) => itemId === older)).toBe(true);
}, 60_000);
