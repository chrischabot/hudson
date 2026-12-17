import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { desk } from "./asks.ts";
import type { Machine } from "./machines.ts";
import { PROJECTS } from "./morning.ts";
import { startShared } from "./shared.ts";
import { publishPages } from "./versions.ts";

const chief = (index: number) => `thr_${String(index).padStart(26, "0")}`;
const frameOf = (page: Page) => page.frameLocator('[data-slot="review-frame"]');

test("J70 J06 two people try both versions and disagree in their own words, the owner decides, and somebody who is removed loses the page at once", async () => {
	await using clean = new AsyncDisposableStack();
	const room = await startShared(
		clean,
		desk({ missions: publishPages.missions, workers: publishPages.workers }),
		["Meher", "Paloma"],
	);
	const [both, stop] = await publishPages.run(room, "fieldnotes");
	await room.ask(
		"fieldnotes",
		"duplicates",
		"What should an import do with a duplicate?",
		["Keep both", "Stop the import"],
		{
			card: {
				title: "Import with duplicates",
				view: {
					kind: "versions",
					versions: [
						{ option: 0, digest: both, name: "Keep both" },
						{ option: 1, digest: stop, name: "Stop the import" },
					],
				},
			},
		},
	);
	const sit = async (host: Machine, thread: string) => {
		const { page } = await chromeRoom(clean, host, thread);
		await page.setViewportSize({ width: 1632, height: 1020 });
		await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
		return page;
	};
	const alex = await sit(room.owner, PROJECTS.finance.manager);
	const Meher = await sit(room.guests.Meher, chief(1));
	const Paloma = await sit(room.guests.Paloma, chief(2));

	await alex.getByRole("button", { name: "Import with duplicates", exact: true }).click();
	await alex.getByRole("button", { name: "Try them side by side" }).click();
	await alex.getByRole("button", { name: "Share", exact: true }).click();
	const sheet = alex.getByRole("dialog", { name: /^Share / });
	await sheet.getByRole("checkbox", { name: "Meher" }).click();
	await sheet.getByRole("checkbox", { name: "Paloma" }).click();
	await sheet
		.getByRole("textbox", { name: "What should they look at?" })
		.fill("Which one would you want?");
	await sheet.getByRole("button", { name: "Send to Meher and Paloma" }).click();
	await alex.getByText("Live with Meher and Paloma").waitFor();

	const enter = async (page: Page) => {
		await page.locator('[data-slot="inbox-row"] [data-slot="inbox-subject"]').first().click();
		await page.getByRole("button", { name: "Open it" }).click();
		await frameOf(page).getByRole("button", { name: "Import" }).waitFor();
		return page.getByRole("dialog", { name: / preview$/u });
	};
	const meher = await enter(Meher);
	const paloma = await enter(Paloma);
	const answer = async (dialog: typeof meher, option: string, why: string) => {
		await dialog.getByRole("radio", { name: option }).click();
		await dialog.getByRole("textbox", { name: "Why?" }).fill(why);
		await dialog.getByRole("button", { name: `Send “${option}”` }).click();
		await dialog.getByRole("textbox", { name: "Why?" }).waitFor({ state: "detached" });
	};
	await meher
		.getByRole("button", { name: "See Keep both" })
		.or(meher.getByRole("button", { name: "See Stop the import" }))
		.click();
	await frameOf(Meher).getByRole("heading", { name: "Keep both" }).waitFor();
	await frameOf(Meher).getByRole("button", { name: "Import" }).click();
	await frameOf(Meher).getByText("10 imported, 2 people twice").waitFor();
	await answer(meher, "Stop the import", "Nobody should overwrite a correction.");
	await answer(paloma, "Keep both", "A thousand rows shouldn’t wait for one.");
	await meher.getByText("A thousand rows shouldn’t wait for one.").waitFor();
	expect(await everyWay(Meher, "two answers", '[role="dialog"]')).toEqual([]);

	const mine = alex.getByRole("dialog", { name: / preview$/u });
	await mine.getByText("Nobody should overwrite a correction.").waitFor();
	await mine.getByRole("radio", { name: "Keep both" }).click();
	await mine.getByRole("textbox", { name: "Why?" }).fill("Show each one so nothing is lost.");
	expect(await everyWay(alex, "choosing", '[role="dialog"]')).toEqual([]);
	await mine.getByRole("button", { name: "Choose “Keep both”" }).click();
	await meher.getByText("Alex chose “Keep both”. Show each one so nothing is lost.").waitFor();
	await meher.getByText("Nobody should overwrite a correction.").waitFor();

	await Paloma.getByRole("textbox", { name: "Add a comment" }).fill("One more thing");
	await meher.getByText("One more thing").waitFor();
	await alex.getByRole("button", { name: "Share", exact: true }).click();
	const people = alex.getByRole("dialog", { name: /^Share / });
	await people.getByRole("checkbox", { name: /^Paloma/u }).click();
	await people.getByRole("button", { name: "Remove Paloma" }).click();
	await paloma.getByText("This review isn’t open to you anymore.").waitFor();
	expect(await Paloma.locator("iframe").count()).toBe(0);
	for (const words of ["Which one would you want?", "Nobody should overwrite", "One more thing"])
		await Paloma.getByText(words).waitFor({ state: "detached", timeout: 1_000 });
	await Paloma.reload({ waitUntil: "domcontentloaded" });
	await Paloma.getByText("This review isn’t open to you anymore.").waitFor();
	await meher.getByText("One more thing").waitFor({ state: "detached" });

	await meher.getByRole("textbox", { name: "Add a comment" }).fill("Kept while they were away");
	await until(async () =>
		(await room.follow(room.guests.Meher, await reviewIn(Meher))).draft ? true : undefined,
	);
	room.relay.cut();
	for (const host of [room.owner, room.guests.Meher]) await host.advance(61_000);
	room.relay.advance(61_000);
	await meher.getByText("Waiting for their computer. The page comes back by itself.").waitFor({
		timeout: 40_000,
	});
	expect(await Meher.locator('iframe[data-slot="review-frame"]').count()).toBe(0);
	room.relay.mend();
	await frameOf(Meher).getByRole("button", { name: "Import" }).waitFor({ timeout: 40_000 });
	await Meher.reload({ waitUntil: "domcontentloaded" });
	await meher.getByText("Only you can see your draft.").waitFor();
	await mine.getByText("Kept while they were away").waitFor({ state: "detached" });
	expect(await meher.getByRole("textbox", { name: "Add a comment" }).inputValue()).toBe(
		"Kept while they were away",
	);
	await meher.getByRole("button", { name: "Share it live" }).click();
	await mine.getByText("Kept while they were away").waitFor();
}, 200_000);

const reviewIn = async (page: Page) =>
	/shared:([0-9a-f-]{36})/u.exec(decodeURIComponent(page.url()))?.[1] ?? "";
