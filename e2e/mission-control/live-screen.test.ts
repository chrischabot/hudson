import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { startShared } from "./shared.ts";
import { buildDashboard, studio } from "./studio.ts";

test("J17 a sentence in another language, a newcomer, a second window and a changed mind never show anybody more than the writer meant", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: { time: "THU", note: "" }, results: [] });
	const room = await startShared(clean, reply);
	const { follow, guests, joined, keys, owner, start } = room;
	const built = await buildDashboard(room);
	const scope = built.source;
	const review = await start(built, ["Meher", "Paloma"], { question: "Anything off?" });
	const { page } = await chromeRoom(clean, guests.Meher, `thr_${"1".padStart(26, "0")}`);
	await page.setViewportSize({ width: 1632, height: 1020 });
	const open = async (at: Page, first: string) => {
		await at.goto(new URL(`/needs-you?preview=full~comment~~shared:${review}`, at.url()).href, {
			waitUntil: "domcontentloaded",
		});
		const dialog = at.getByRole("dialog", { name: "Move dashboard preview" });
		await dialog.getByText(first).waitFor();
		return dialog;
	};
	const dialog = await open(page, "Live with Alex and Paloma");
	await joined(guests.Paloma, review);
	const composer = dialog.getByRole("textbox", { name: "Add a comment" });
	const seen = async (name: "Paloma" | "Ruben") =>
		(await follow(guests[name], review)).live.map(({ text }) => text);
	const shows = (name: "Paloma" | "Ruben", expected: readonly string[]) =>
		until(async () =>
			JSON.stringify(await seen(name)) === JSON.stringify(expected) ? true : undefined,
		);

	await composer.fill("予算は");
	await shows("Paloma", ["予算は"]);
	await composer.evaluate((node: HTMLTextAreaElement) => {
		node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		node.value = "予算はmokuyou";
		node.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
	});
	await page.waitForTimeout(600);
	expect(await seen("Paloma")).toEqual(["予算は"]);
	await composer.evaluate((node: HTMLTextAreaElement) => {
		node.value = "予算は木曜日";
		node.dispatchEvent(new InputEvent("input", { bubbles: true }));
		node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	await shows("Paloma", ["予算は木曜日"]);

	await owner.call("shared.people", { scope, review, add: [keys.Ruben], remove: [] });
	await dialog.getByText("This is now for Alex, Paloma and Ruben.").waitFor();
	await joined(guests.Ruben, review);
	await composer.fill("予算は木曜日。Only for the first two");
	await page.waitForTimeout(600);
	expect(await seen("Ruben")).toEqual([]);
	expect(await seen("Paloma")).toEqual([]);
	await composer.fill("予算は木曜日。For all three");
	await dialog.getByRole("button", { name: "Share it live" }).click();
	await shows("Ruben", ["予算は木曜日。For all three"]);

	const second = await page.context().newPage();
	await second.goto(page.url());
	const other = await open(second, "Only you can see your draft.");
	await other.getByRole("button", { name: "Share it live" }).click();
	await other.getByRole("textbox", { name: "Add a comment" }).fill("Written in the second window");
	await shows("Ruben", ["Written in the second window"]);
	await composer.fill("The first window is behind");
	await page.waitForTimeout(600);
	expect(await seen("Ruben")).toEqual(["Written in the second window"]);

	await other.getByRole("textbox", { name: "Add a comment" }).fill("");
	await shows("Ruben", []);
	expect((await follow(owner, review, scope)).view?.comments).toEqual([]);
	expect((await room.list(owner)).filter(({ itemId }) => itemId.startsWith("shared:"))).toEqual([]);
}, 120_000);
