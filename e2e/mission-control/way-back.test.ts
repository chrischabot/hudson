import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { startMachines } from "./machines.ts";
import { CHIEF, PROJECTS } from "./morning.ts";

const { fieldnotes } = PROJECTS;
const QUIET = /^This isn’t answering/u;
const WAITING = "This isn’t answering yet. It opens by itself when it does.";

const openFieldnotes = async (
	page: Page,
	name: string | RegExp = /^Open the conversation with/u,
) => {
	await page.getByRole("main").getByRole("button", { name }).click();
	await page.waitForURL((url) => url.pathname === `/p/${fieldnotes.id}`);
};
const wayBack = (page: Page) =>
	page
		.getByRole("navigation", { name: "Back to Inbox" })
		.getByRole("button", { name: "Inbox", exact: true });
const talking = (page: Page) =>
	page.getByRole("textbox", { name: "Message composer" }).waitFor({ timeout: 60_000 });
const onQuestion = async (page: Page) => {
	await page.waitForURL((url) => url.pathname === "/needs-you", { timeout: 30_000 });
	await page
		.getByRole("main")
		.getByRole("button", { name: "Yes", exact: true })
		.waitFor({ timeout: 30_000 });
};

const morning = async (clean: AsyncDisposableStack) => {
	const machines = await startMachines(clean);
	await machines.askFieldnotes("links", "Keep the old links?");
	await machines.shows(machines.laptop, `decision:${fieldnotes.id}/links`);
	const { page } = await chromeRoom(clean, machines.laptop, CHIEF);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.getByRole("button", { name: "Keep the old links?" }).click();
	await onQuestion(page);
	return { ...machines, page };
};

test("MC39 the way back from a project on the other computer is there every time, with the button and with Escape", async () => {
	await using clean = new AsyncDisposableStack();
	const { page } = await morning(clean);
	for (const leave of ["button", "escape", "button", "escape"]) {
		await openFieldnotes(page);
		await talking(page);
		await wayBack(page).waitFor();
		await (leave === "button" ? wayBack(page).click() : page.keyboard.press("Escape"));
		await onQuestion(page);
	}
	await page.getByRole("button", { name: "Inbox", exact: true }).first().click();
	await openFieldnotes(page, "Open your product manager for Fieldnotes");
	await talking(page);
	await wayBack(page).click();
	const row = page.getByRole("main").getByRole("button", { name: "Keep the old links?" });
	await until(
		async () =>
			(await row.evaluate((el) => el === el.ownerDocument.activeElement).catch(() => false)) ||
			undefined,
	);
}, 180_000);

test("MC39 a project room that is refused at first opens by itself, and the way back is there while it waits and afterwards", async () => {
	await using clean = new AsyncDisposableStack();
	const { page } = await morning(clean);
	let refusals = 4;
	await page
		.context()
		.route("**/room/thread", (route) =>
			refusals-- > 0
				? route.fulfill({ status: 503, json: { error: "This room could not be opened." } })
				: route.continue(),
		);
	await openFieldnotes(page);
	await page.getByText(WAITING).waitFor();
	await wayBack(page).click();
	await onQuestion(page);

	refusals = 2;
	await openFieldnotes(page);
	await talking(page);
	expect(await page.getByText(WAITING).count()).toBe(0);
	await wayBack(page).click();
	await onQuestion(page);
}, 180_000);

test("MC39 opening a project while its computer is off waits for it, survives a reload and a restart, and still leads back", async () => {
	await using clean = new AsyncDisposableStack();
	const { decide, laptop, page, shows, studio } = await morning(clean);
	await studio.crash();
	await openFieldnotes(page);
	await page.getByText(QUIET).waitFor({ timeout: 60_000 });
	await page.reload();
	await page.getByText(QUIET).waitFor({ timeout: 60_000 });
	await wayBack(page).waitFor();
	await studio.restart();
	await talking(page);
	await wayBack(page).click();
	await onQuestion(page);
	await decide(laptop, `decision:${fieldnotes.id}/links`, "Yes");
	await shows(studio, `decision:${fieldnotes.id}/links`, "closed");
}, 240_000);

test("MC39 a computer that goes off while its project is opening never strands the person", async () => {
	await using clean = new AsyncDisposableStack();
	const { page, studio } = await morning(clean);
	for (const pause of [0, 60, 150, 400]) {
		const opening = openFieldnotes(page);
		await Bun.sleep(pause);
		await studio.crash();
		await opening;
		await page.getByText(QUIET).waitFor({ timeout: 60_000 });
		await wayBack(page).waitFor();
		await studio.restart();
		await talking(page);
		await page.getByText(QUIET).waitFor({ state: "hidden", timeout: 60_000 });
		await wayBack(page).click();
		await onQuestion(page);
	}
}, 300_000);
