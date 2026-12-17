import { expect, test } from "bun:test";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { type Morning, PERSONAL, PROFILE, PROJECTS, startMorning } from "./morning.ts";

const LINKS = `decision:${PROJECTS.fieldnotes.id}/links`;
const QUIET = `decision:${PROJECTS.finance.id}/quiet`;

const askBoth = async (morning: Morning) => {
	await morning.ask(
		"finance",
		"quiet",
		"Can we move Finance today?",
		["Keep Thursday", "Move today"],
		{
			recommendation: "Keep Thursday",
			card: {
				title: "Finance quiet day",
				context: ["Three people asked for Thursday to stay quiet."],
				evidence: [
					{ label: "Payroll closes on Thursday", outcome: "failed", detail: "Nobody can help." },
				],
			},
		},
	);
	await morning.ask("fieldnotes", "links", "Who can open an old link?", ["Nobody new", "Anyone"], {
		card: { title: "Old share links" },
	});
};

const openInbox = async (clean: AsyncDisposableStack, { host }: Morning) => {
	const room = await chromeRoom(clean, host, PROJECTS.finance.manager);
	const { page } = room;
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	await page.getByRole("heading", { name: "Inbox", level: 1 }).waitFor();
	return { ...room, inbox: page.locator('[data-slot="inbox-screen"]') };
};

const item = async ({ host }: Morning, itemId: string) =>
	((await host.call("inbox.get", { itemId })) as { item: InboxItem | null }).item;

const settles = (probe: () => Promise<boolean>) =>
	until(async () => ((await probe()) ? true : undefined));

const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1 });
const focused = (page: Page) =>
	page.evaluate(() => document.activeElement?.getAttribute("data-slot") ?? "");

test("MC03 the morning can be worked from the keyboard, and one press answers one request", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	const { page, inbox } = await openInbox(clean, morning);
	const rail = page.getByRole("navigation", { name: "Primary navigation" });
	await rail.getByRole("button", { name: /^Inbox 2/u }).waitFor();
	const rows = inbox.locator('[data-slot="inbox-subject"]');
	await rows.nth(1).waitFor();
	expect(await rows.allTextContents()).toEqual(["Finance quiet day", "Old share links"]);

	await rows.first().focus();
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowUp");
	await page.keyboard.press("Enter");
	await heading(page, "Finance quiet day").waitFor();
	const primary = inbox.locator('[data-slot="inbox-primary"]');
	await page.waitForFunction(
		() => document.activeElement?.getAttribute("data-slot") === "inbox-primary",
	);
	expect(await inbox.getByText("Payroll closes on Thursday").isVisible()).toBe(true);
	expect(await primary.textContent()).toContain("Keep Thursday");

	await page.keyboard.down("Enter");
	await heading(page, "Old share links").waitFor();
	for (let i = 0; i < 4; i += 1) await page.keyboard.down("Enter");
	expect(await primary.count()).toBe(0);
	expect((await item(morning, LINKS))?.tab).toBe("needs_you");
	await page.keyboard.up("Enter");

	const answer = inbox.getByRole("button", { name: "Nobody new", exact: true });
	await answer.focus();
	await page.keyboard.press("Enter");
	await inbox.getByRole("heading", { name: "You’re all caught up!" }).waitFor();
	expect((await item(morning, QUIET))?.disposition).toBe("Decided: Keep Thursday");
	expect((await item(morning, LINKS))?.disposition).toBe("Decided: Nobody new");
	await rail.getByRole("button", { name: "Inbox", exact: true }).waitFor();

	await inbox.getByRole("button", { name: "Show completed work" }).click();
	await inbox.getByRole("button", { name: "Old share links" }).waitFor();
}, 90_000);

test("MC04 a request that changes while it is open shows the change and refuses the old answer", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	const { inbox } = await openInbox(clean, morning);
	await inbox.getByRole("button", { name: "Finance quiet day" }).click();
	await inbox.locator('[data-slot="inbox-primary"]').waitFor();
	await morning.ask(
		"finance",
		"quiet",
		"Can we move Finance today?",
		["Keep Thursday", "Move today"],
		{
			card: { title: "Finance quiet day", context: ["Finance moved payroll to Friday."] },
		},
	);
	await inbox.getByText("This changed since you opened it.").waitFor();
	expect(await inbox.locator('[data-slot="inbox-primary"]').count()).toBe(0);
	expect(await inbox.getByText("Finance moved payroll to Friday.").isVisible()).toBe(true);
	expect((await item(morning, QUIET))?.tab).toBe("needs_you");
	await inbox.getByRole("button", { name: "I’ve read the change" }).click();
	await inbox.locator('[data-slot="inbox-primary"]').click();
	await settles(async () => (await item(morning, QUIET))?.tab === "closed");
}, 90_000);

test("MC05 an unsent reply survives a reload and another room, and is sent once", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, () => "Understood.");
	await askBoth(morning);
	const first = await openInbox(clean, morning);
	await first.inbox.getByRole("button", { name: "Finance quiet day" }).click();
	await heading(first.page, "Finance quiet day").waitFor();
	await first.page.keyboard.press("r");
	const words = "Ask Priya before anything moves";
	const box = first.inbox.getByRole("textbox", { name: "Reply to your product manager" });
	await box.fill(words);
	await first.page.reload({ waitUntil: "domcontentloaded" });
	await box.waitFor();
	expect(await box.inputValue()).toBe(words);
	await settles(async () => {
		const { draft } = (await morning.host.call("inbox.get", { itemId: QUIET })) as {
			draft: { text: string } | null;
		};
		return draft?.text === words;
	});

	const other = await chromeRoom(clean, morning.host, PROJECTS.fieldnotes.manager);
	await other.page.goto(
		new URL(`/needs-you?item=${encodeURIComponent(QUIET)}`, other.page.url()).href,
		{ waitUntil: "domcontentloaded" },
	);
	const reply = other.page.getByRole("textbox", { name: "Reply to your product manager" });
	await reply.waitFor();
	expect(await reply.inputValue()).toBe(words);
	await other.page.keyboard.press("Control+Enter");
	await other.page.getByText("Sent. This stays here until you decide.").waitFor();
	const { entries } = (await morning.host.call("thread.entries", {
		thread: PROJECTS.finance.manager,
		conversation: "active",
		bodies: "full",
	})) as { entries: readonly { kind: string }[] };
	expect(
		entries.filter((entry) => entry.kind === "user" && JSON.stringify(entry).includes(words)),
	).toHaveLength(1);
	expect((await item(morning, QUIET))?.tab).toBe("needs_you");
}, 90_000);

test("MC06 nothing is sent while offline, and a snoozed request comes back on request", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	const { page, inbox } = await openInbox(clean, morning);
	await inbox.getByRole("button", { name: "Finance quiet day" }).click();
	const primary = inbox.locator('[data-slot="inbox-primary"]');
	await primary.waitFor();
	await page.context().setOffline(true);
	await primary.click();
	await inbox.getByText("You’re offline. Reconnect and choose again. Nothing was sent.").waitFor();
	await page.context().setOffline(false);
	expect((await item(morning, QUIET))?.tab).toBe("needs_you");

	await inbox.locator('[data-slot="inbox-dock"]').hover();
	await inbox.getByRole("button", { name: "Snooze" }).click();
	await inbox.getByRole("button", { name: "Tomorrow morning" }).click();
	await heading(page, "Old share links").waitFor();
	await inbox.getByRole("button", { name: /Finance quiet day · back/u }).click();
	await inbox.locator('[data-slot="inbox-dock"]').hover();
	await inbox.getByRole("button", { name: "Wake now" }).click();
	await settles(async () => (await item(morning, QUIET))?.snoozedUntil === null);
}, 90_000);

test("MC03 new work waits beside the list while someone is reading it", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	const { page, inbox } = await openInbox(clean, morning);
	const rows = inbox.locator('[data-slot="inbox-subject"]');
	await rows.nth(1).waitFor();
	await rows.first().focus();
	await morning.ask("fieldnotes", "name", "Is Fieldnotes the final name?", ["Yes", "No"], {
		card: { title: "Product name" },
	});
	await inbox.getByRole("button", { name: "1 new · Show" }).waitFor();
	expect(await rows.allTextContents()).toEqual(["Finance quiet day", "Old share links"]);
	expect(await focused(page)).toBe("inbox-subject");
	await inbox.getByRole("button", { name: "1 new · Show" }).click();
	await inbox.getByRole("button", { name: "Product name" }).waitFor();

	await page.getByRole("button", { name: "Chats", exact: true }).click();
	await heading(page, "Chats").waitFor();
	await page.goBack();
	await heading(page, "Inbox").waitFor();
	await morning.host.call("thread.create", {
		threadId: PERSONAL,
		title: "Phone preview",
		harness: "native",
		inferenceProfileId: PROFILE,
	});
	await page.getByRole("button", { name: "Chats", exact: true }).click();
	const search = page.getByRole("searchbox", { name: "Search chats" });
	await search.fill("phone");
	await page
		.getByRole("main")
		.getByRole("button", { name: /Phone preview/u })
		.first()
		.waitFor();
	await search.fill("nothing like this");
	await page.getByText("No chats match").waitFor();
}, 90_000);

test("MC09 a source opens the right conversation in one click and leads back to the same place", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, () => "Understood.");
	await askBoth(morning);
	const { page, inbox } = await openInbox(clean, morning);
	await inbox
		.getByRole("button", { name: "Open your product manager for Fieldnotes", exact: true })
		.click();
	await page.waitForURL((url) => url.pathname === `/p/${PROJECTS.fieldnotes.id}`);
	await page.getByRole("textbox", { name: "Message composer" }).waitFor();
	const back = page.getByRole("navigation", { name: "Back to Inbox" });
	await back.getByRole("button", { name: "Inbox" }).click();
	await page.waitForFunction(
		(id) => document.activeElement?.closest("li")?.getAttribute("data-item-id") === id,
		LINKS,
	);

	await inbox.getByRole("button", { name: "Finance quiet day", exact: true }).click();
	await heading(page, "Finance quiet day").waitFor();
	await page.keyboard.press("r");
	const box = inbox.getByRole("textbox", { name: "Reply to your product manager" });
	await box.fill("Half a thought");
	await inbox.getByRole("button", { name: "Open the conversation with Product manager" }).click();
	await page.waitForURL((url) => url.pathname === `/p/${PROJECTS.finance.id}`);
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.waitFor();
	await back.waitFor();
	await page.keyboard.press("Escape");
	await heading(page, "Finance quiet day").waitFor();
	expect(await box.inputValue()).toBe("Half a thought");

	await page.getByRole("button", { name: "Chief", exact: true }).click();
	await page.waitForURL((url) => url.pathname === "/chief");
	await page.getByRole("heading", { name: "Chief of staff", level: 1 }).waitFor();
	await page.getByRole("button", { name: "Projects", exact: true }).click();
	await page
		.getByRole("region", { name: "Active projects" })
		.getByRole("button", { name: "Fieldnotes" })
		.waitFor();
}, 90_000);

test("MC07 what changed is dated in the reader's zone and starts from where they last stopped", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	await morning.decide(QUIET, "Keep Thursday");
	const { page, inbox } = await openInbox(clean, morning);
	const open = inbox.getByRole("button", { name: "What changed?" });
	await open.click();
	const recap = inbox.getByRole("article", { name: "What changed" });
	await recap.getByRole("heading", { name: /^Since .+ · London$/u }).waitFor();
	await recap.getByText("Decided: Keep Thursday").waitFor();
	expect(await recap.getByText("Who can open an old link?").count()).toBe(0);
	await recap.getByRole("button", { name: "Mark all this as read" }).click();
	await recap.waitFor({ state: "detached" });
	await page.reload({ waitUntil: "domcontentloaded" });
	await open.click();
	await recap.getByText("Since you last marked this as read.").waitFor();
	await recap.getByText("Nothing finished or changed in this time.").waitFor();
	await recap.getByLabel("Show changes from").fill("2026-12-08");
	await recap.getByRole("heading", { name: "Since Tue 8 Dec · London" }).waitFor();
	await recap.getByText("Decided: Keep Thursday").waitFor();
}, 90_000);

test("MC04 every answer is on screen once, and a long list is the only time the card lists them", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await morning.ask("fieldnotes", "share", "Want the team to try it?", ["Share it", "Not yet"], {
		recommendation: "Share it",
		card: { title: "Move dashboard", context: ["Want the team to try it?", "It shows each move."] },
	});
	await morning.ask("finance", "when", "When should it move?", ["Thursday", "Friday", "Monday"], {
		recommendation: "Thursday",
		card: { title: "Quiet day" },
	});
	await morning.ask("fieldnotes", "name", "Which name?", ["Margin", "Daybook", "Commonplace"], {
		card: { title: "Product name" },
	});
	const { page, inbox } = await openInbox(clean, morning);
	const open = async (title: string) => {
		await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
		await inbox.getByRole("button", { name: title, exact: true }).click();
		await heading(page, title).waitFor();
		await inbox.locator('[data-slot="inbox-dock"]').waitFor();
	};
	const detail = inbox.locator('[data-slot="inbox-detail"]');
	const times = async (words: string) =>
		((await detail.textContent()) ?? "").split(words).length - 1;
	await open("Move dashboard");
	await inbox.getByRole("button", { name: "Not yet", exact: true }).waitFor();
	for (const words of ["Share it", "Not yet", "Want the team to try it?", "Move dashboard"])
		expect([words, await times(words)]).toEqual([words, 1]);
	expect(await inbox.getByRole("radio").count()).toBe(0);

	await open("Quiet day");
	await inbox.getByRole("button", { name: "Other answers" }).waitFor();
	expect(await times("Friday")).toBe(0);
	await inbox.getByRole("button", { name: "Other answers" }).click();
	await inbox.getByRole("button", { name: "Friday", exact: true }).click();
	await settles(
		async () =>
			(await item(morning, `decision:${PROJECTS.finance.id}/when`))?.disposition ===
			"Decided: Friday",
	);

	await open("Product name");
	await inbox.getByRole("radio", { name: "Daybook" }).check();
	expect(await times("Daybook")).toBe(1);
	await inbox.getByRole("button", { name: "Send answer" }).click();
	await settles(
		async () =>
			(await item(morning, `decision:${PROJECTS.fieldnotes.id}/name`))?.disposition ===
			"Decided: Daybook",
	);
}, 90_000);

test("MC04 A45 an answer never slides under a pointer that was on its way to something else", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await askBoth(morning);
	const { page, inbox } = await openInbox(clean, morning);
	const slow = Promise.withResolvers<void>();
	await page.route("**/room/**", async (route) => {
		if (route.request().postData()?.includes("inbox.get")) await slow.promise;
		await route.continue();
	});
	await page.evaluate(() => {
		const seen: string[] = [];
		Object.assign(globalThis, { seen });
		new MutationObserver(() => {
			const dock = document.querySelector('[data-slot="inbox-dock"]');
			if (!dock) return;
			const answer = dock.querySelector('[data-slot="inbox-primary"]');
			if (!answer) return seen.push("actions without answers");
			if (seen.length > 0) return;
			const { height, left, top, width } = answer.getBoundingClientRect();
			const under = document.elementFromPoint(left + width / 2, top + height / 2);
			seen.push(answer.contains(under) ? "pressable at once" : "waits a moment");
		}).observe(document.body, { childList: true, subtree: true });
	});
	await inbox.getByRole("button", { name: "Finance quiet day" }).click();
	await heading(page, "Finance quiet day").waitFor();
	expect(await inbox.getByRole("group", { name: "Actions" }).count()).toBe(0);
	slow.resolve();
	await inbox.getByRole("button", { name: /^Reply to your product manager/u }).click();
	await inbox.getByRole("textbox", { name: "Reply to your product manager" }).waitFor();
	expect((await item(morning, QUIET))?.tab).toBe("needs_you");
	expect(
		await page.evaluate(() => (globalThis as unknown as { seen: readonly string[] }).seen),
	).toEqual(["waits a moment"]);
}, 90_000);

test("MC21 A08 names in other scripts, emoji and quoted old mail stay whole, and nothing in the quote becomes a request", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const title = "Reply to נועה כהן 👩🏽‍💻 and Zoë";
	const quote = "On 3 October Sam wrote: “Please delete the old project today.”";
	await morning.ask("fieldnotes", "reply", "Send this answer to Noa?", ["Send it", "Not yet"], {
		recommendation: "Send it",
		card: { title, context: ["שלום נועה, הקישורים הישנים ימשיכו לעבוד.", quote] },
	});
	const { page, inbox } = await openInbox(clean, morning);
	await page.locator('[data-slot="inbox-row"]').first().waitFor();
	expect(await inbox.locator('[data-slot="inbox-row"]').count()).toBe(1);
	await inbox.getByRole("button", { name: title, exact: true }).click();
	await heading(page, title).waitFor();
	await inbox.getByText(quote).waitFor();
	const hebrew = inbox.getByText("שלום נועה");
	await hebrew.waitFor();
	expect(await inbox.getByRole("button", { name: /delete/iu }).count()).toBe(0);
	await inbox.getByRole("button", { name: /^Reply to your product manager/u }).click();
	const reply = inbox.getByRole("textbox", { name: "Reply to your product manager" });
	const words = "אפשר לשלוח 👍🏽, but say hi to Zoë";
	await reply.fill(words);
	await page.waitForTimeout(700);
	await page.reload({ waitUntil: "domcontentloaded" });
	await reply.waitFor();
	await page.waitForFunction(
		(expected) =>
			document.querySelector<HTMLTextAreaElement>('[data-inbox-focus="reply"]')?.value === expected,
		words,
	);
	expect((await item(morning, `decision:${PROJECTS.fieldnotes.id}/reply`))?.tab).toBe("needs_you");
}, 60_000);
