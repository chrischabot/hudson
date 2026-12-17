import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { measure, SAID, SHARE, strays } from "./layout-geometry.ts";
import type { Machine } from "./machines.ts";
import { PROJECTS } from "./morning.ts";
import { type Name, startShared } from "./shared.ts";
import { buildDashboard, type Result, studio } from "./studio.ts";

const REVISED = {
	time: "THU",
	note: "Done Thursday at 4pm",
	flags: { Finance: "Next", Marketing: "Behind" },
};
const DONE: readonly Result[] = [1, 2, 3].map((number) => ({
	number,
	outcome: "applied",
	detail: "Done.",
}));
const SIZE = { width: 1632, height: 1020 };

const frameOf = (page: Page) => page.frameLocator('[data-slot="review-frame"]');
const spot = async (page: Page, selector: string) => {
	const box = await frameOf(page).locator(selector).boundingBox();
	if (!box) throw new Error(`${selector} is not on the page.`);
	return [box.x + box.width * 0.7, box.y + box.height * 0.6] as const;
};

test("MC35 MC36 MC37 MC38 three people comment on one page while it is still being written, and the owner applies it from the Inbox", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: REVISED, results: DONE });
	const room = await startShared(clean, reply);
	const built = await buildDashboard(room);
	await room.ask(
		"fieldnotes",
		"move",
		"The move dashboard is built. Want people to try it?",
		["Yes", "Not yet"],
		{
			recommendation: "Yes",
			card: {
				title: "Move dashboard",
				evidence: [{ label: "Move dashboard", outcome: "passed", artifact: built.digest }],
			},
		},
	);
	const sit = async (host: Machine, thread: string) => {
		const { page } = await chromeRoom(clean, host, thread);
		await page.setViewportSize(SIZE);
		await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
		return page;
	};
	const chief = (index: number) => `thr_${String(index).padStart(26, "0")}`;
	const alex = await sit(room.owner, PROJECTS.finance.manager);
	const guest: Partial<Record<Name, Page>> = {};
	for (const [index, name] of (["Meher", "Paloma", "Ruben"] as const).entries())
		guest[name] = await sit(room.guests[name], chief(index + 1));
	const { Meher, Paloma, Ruben } = guest as Record<Name, Page>;

	await alex.getByRole("button", { name: "Move dashboard", exact: true }).click();
	await alex.getByRole("button", { name: "Open Move dashboard in full" }).click();
	const mine = alex.getByRole("dialog", { name: "Move dashboard preview" });
	await mine.waitFor();
	await frameOf(alex).locator("#marketing").waitFor();
	await mine.getByRole("button", { name: "Share", exact: true }).click();
	const sheet = alex.getByRole("dialog", { name: "Share Move dashboard" });
	for (const name of ["Meher", "Ruben", "Paloma"])
		await sheet.getByRole("checkbox", { name }).click();
	await sheet
		.getByRole("textbox", { name: "What should they look at?" })
		.fill("Can you all try it?");
	await sheet.getByRole("button", { name: "Send to Meher, Ruben and Paloma" }).waitFor();
	expect(strays(await alex.evaluate(measure, SHARE))).toEqual([]);
	expect(await everyWay(alex, "share sheet", '[aria-label="Share Move dashboard"]')).toEqual([]);
	await sheet.getByRole("button", { name: "Send to Meher, Ruben and Paloma" }).click();
	await mine.getByText("Live with Meher, Ruben and Paloma").waitFor();

	const enter = async (page: Page) => {
		await page.getByRole("button", { name: "Move dashboard", exact: true }).click();
		await page.getByRole("heading", { name: "Can you all try it?" }).waitFor();
		await page.getByRole("button", { name: "Open it" }).click();
		await frameOf(page).locator("#marketing").waitFor();
		return page.getByRole("dialog", { name: "Move dashboard preview" });
	};
	const meher = await enter(Meher);
	const paloma = await enter(Paloma);
	const ruben = await enter(Ruben);
	await meher.getByText("Live with Alex, Ruben and Paloma").waitFor();

	const marketing = await spot(Meher, "#marketing");
	const pointer = Paloma.locator('[data-slot="shared-pointer"] b:visible', { hasText: "Meher" });
	await until(async () => {
		await Meher.mouse.move(marketing[0] - 20 * Math.random(), marketing[1]);
		return (await pointer.count()) > 0 ? true : undefined;
	});
	await Meher.mouse.click(...marketing);
	const composer = meher.getByRole("textbox", { name: "Add a comment" });
	await composer.pressSequentially("Make the late teams stend");
	const writing = paloma.getByRole("list", { name: "Being written now" });
	await writing.getByText("Make the late teams stend").waitFor();
	await writing.getByText("Writing").waitFor();
	await mine.getByText("Make the late teams stend").waitFor();
	await Paloma.locator('[data-pin^="live-"]:visible').waitFor();
	await composer.press("Backspace");
	await composer.press("Backspace");
	await composer.press("Backspace");
	await composer.pressSequentially("and out");
	await writing.getByText("Make the late teams stand out").waitFor();
	expect(await everyWay(Paloma, "someone writing", '[role="dialog"]')).toEqual([]);
	expect((await room.list(room.owner)).filter((item) => item.itemId.startsWith("shared:"))).toEqual(
		[],
	);
	await composer.press("Enter");
	await writing.getByText("Draft").waitFor();
	await meher.getByRole("button", { name: /^Send 1 comment to Alex/u }).click();
	await meher.getByText("Sent to Alex").waitFor();
	const theirs = paloma.getByRole("list", { name: "Comments" });
	await theirs.getByText("Make the late teams stand out").waitFor();
	await writing.waitFor({ state: "detached" });

	const say = async (page: Page, dialog: typeof meher, where: string, words: string) => {
		await page.mouse.click(...(await spot(page, where)));
		await dialog.getByRole("textbox", { name: "Add a comment" }).fill(words);
		await page.keyboard.press("Enter");
		await dialog.getByRole("button", { name: /^Send 1 comment to Alex/u }).click();
		await dialog.getByText("Sent to Alex").waitFor();
	};
	await say(Paloma, paloma, "#time-left", "Show the finish day, not days left");
	await say(Ruben, ruben, "#finance", "Say which team moves next");
	expect(strays(await Ruben.evaluate(measure, SAID))).toEqual([]);
	const cards = await Ruben.locator('[data-slot="review-note"]').evaluateAll((all) =>
		all.map((card) => card.getBoundingClientRect().top),
	);
	expect(Math.abs((cards[1] ?? 0) - (cards[0] ?? 0) - 99)).toBeLessThanOrEqual(2);
	expect(await everyWay(Ruben, "three comments", '[role="dialog"]')).toEqual([]);

	await mine.getByRole("button", { name: "Close the preview" }).click();
	await alex.goto(new URL("/needs-you", alex.url()).href, {
		waitUntil: "domcontentloaded",
	});
	await alex
		.locator('[data-slot="inbox-row"]', { hasText: "left 3 comments" })
		.locator('[data-slot="inbox-subject"]')
		.click();
	await alex
		.getByRole("heading", { name: "Meher, Paloma and Ruben left 3 comments. Apply them?" })
		.waitFor();
	expect(await everyWay(alex, "three comments in the Inbox")).toEqual([]);
	await alex.getByRole("button", { name: "Apply all 3 comments" }).click();
	await until(async () => {
		const items = await room.list(room.owner);
		return items.find(({ ask }) => ask === "All 3 changes are in. Does it look right?");
	}, 60_000);
}, 180_000);
