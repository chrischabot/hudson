import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { startHost, until } from "../driver/host.ts";
import { profileId, projectCli } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

async function firstRun(clean: AsyncDisposableStack) {
	const model = startResponses(() => "Happy to help. What would you like first?");
	clean.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin, "unqualified", undefined, true);
	clean.defer(() => host.stop());
	const init = Bun.spawnSync(
		[
			process.execPath,
			new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
			"init",
			"--no-login",
			"--profile",
			profileId,
			"--name",
			"Owner",
			"--timezone",
			"UTC",
			"--json",
		],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: host.home } },
	);
	expect(init.exitCode, init.stderr.toString()).toBe(0);
	const { accountId } = JSON.parse(init.stdout.toString()) as { accountId: string };
	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	await page.goto((await projectCli(host, "open", "chief")).url, {
		waitUntil: "domcontentloaded",
	});
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.waitFor();
	return { model, host, accountId, page, composer, main: page.getByRole("main") };
}

const menuActions = async (page: import("playwright").Page) => {
	await page.getByRole("button", { name: "More thread actions" }).click();
	const menu = page.getByRole("group", { name: "Thread actions" });
	await menu.getByRole("button", { name: "Saved memories" }).waitFor();
	const named = async (disabled: boolean) =>
		(await menu.getByRole("button", { disabled }).allInnerTexts()).map((name) => name.trim());
	const actions = { offered: await named(false), greyed: await named(true) };
	await page.keyboard.press("Escape");
	return actions;
};

test("A new owner's Chief room explains itself, offers only actions that apply and shows readable session details", async () => {
	await using clean = new AsyncDisposableStack();
	const { page, composer, main } = await firstRun(clean);

	await main.getByRole("heading", { name: "Your Chief of staff" }).waitFor();
	expect(await composer.getAttribute("placeholder")).toBe(
		"Ask for anything, or type / for commands…",
	);
	expect(await menuActions(page)).toEqual({
		offered: ["Sources", "Saved memories", "New project"],
		greyed: [],
	});

	await main.getByRole("button", { name: "Session details" }).click();
	const inspector = page.getByRole("complementary", { name: "Inspector panel" });
	await inspector.getByText("Chief of staff").waitFor();
	const details = await inspector.textContent();
	expect(details).toContain("This computer");
	expect(details).not.toMatch(/thr_|host_/u);

	await composer.fill("Good morning.");
	await page.getByRole("button", { name: "Send message" }).click();
	await main.getByText("Happy to help. What would you like first?").waitFor();
	await main.getByRole("heading", { name: "Your Chief of staff" }).waitFor({ state: "detached" });
	await until(async () => {
		const actions = await menuActions(page);
		return actions.offered.includes("Regenerate") ? actions : undefined;
	}).then((actions) =>
		expect(actions).toEqual({
			offered: ["Sources", "Saved memories", "New project", "Regenerate", "Rewind", "Fork"],
			greyed: ["Interrupt", "Continue"],
		}),
	);
}, 120000);

test("The Chief's Backstage names the Chief, and its History and Log read as labelled entries instead of raw records", async () => {
	await using clean = new AsyncDisposableStack();
	const { page, composer, main } = await firstRun(clean);
	for (const [text, replies] of [
		["Good morning.", 1],
		["Second message here.", 2],
	] as const) {
		await composer.fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
		await until(async () =>
			(await main.getByText("Happy to help. What would you like first?").count()) >= replies
				? true
				: undefined,
		);
	}
	await page.getByRole("button", { name: /specialists? active/ }).click();
	const drawer = page.getByRole("complementary", { name: "Backstage Drawer" });
	await drawer.getByText("Your Chief of staff has not written down a plan or goals yet.").waitFor();
	expect(await drawer.textContent()).not.toContain("project manager");
	const inspector = drawer.getByRole("region", { name: "Inspector" });

	await drawer.getByRole("button", { name: "History", exact: true }).click();
	await inspector.getByRole("heading", { name: "History, newest first" }).waitFor();
	const history = (await inspector.locator("pre").textContent()) ?? "";
	expect(history).toMatch(/^You · .+\nSecond message here\.\n\nYou · .+\nGood morning\.$/u);

	await drawer.getByRole("button", { name: "Log", exact: true }).click();
	await inspector.getByRole("heading", { name: "Activity log" }).waitFor();
	const log = (await inspector.locator("pre").textContent()) ?? "";
	expect(log).toContain("Owner\nGood morning.");
	expect(log).toContain("Reply\nHappy to help. What would you like first?");
	expect(log).toContain("Run finished.");
	expect(log).not.toMatch(/[{}]|"kind"|requestId|cache_break|^\d+ (user|assistant)/mu);
}, 120000);

test("The Chief composer lists only the commands an owner can use and asks for the missing task instead of sending a bare command", async () => {
	await using clean = new AsyncDisposableStack();
	const { model, page, composer, main } = await firstRun(clean);

	await composer.fill("/");
	const commands = page.getByRole("listbox", { name: "command completions" });
	await commands.getByRole("option").first().waitFor();
	expect(await commands.getByRole("option").evaluateAll((o) => o.map((e) => e.ariaLabel))).toEqual([
		"/dispatch, Send a task out as a mission. Add @ and a computer to choose where it runs.",
		"/direct, Let the Chief do a small task itself for two minutes, without a mission.",
	]);

	const sent = model.requests.length;
	await composer.fill("/dispatch");
	await composer.press("Escape");
	await page.getByRole("button", { name: "Send message" }).click();
	const panel = page.getByRole("region", { name: "Confirm request" });
	await panel
		.getByRole("alert")
		.getByText("Write the task after /dispatch, for example: /dispatch Find three venues")
		.waitFor();
	expect(await composer.inputValue()).toBe("/dispatch");
	await panel.getByRole("button", { name: "Dismiss" }).click();
	await panel.waitFor({ state: "detached" });

	await composer.fill("/dispatch Find three venues for the offsite");
	await composer.press("Escape");
	await page.getByRole("button", { name: "Send message" }).click();
	await panel.getByRole("heading", { name: "Send this mission?" }).waitFor();
	expect(await panel.textContent()).toContain("Find three venues for the offsite");
	expect(await panel.textContent()).not.toMatch(/[{}]|Home objective/u);
	await panel.getByRole("button", { name: "Cancel" }).click();
	await panel.waitFor({ state: "detached" });
	expect(model.requests.length).toBe(sent);
	expect(await main.getByRole("log").textContent()).not.toContain("/dispatch");

	await page.locator('[data-slot="sidebar"]').getByRole("button", { name: "New thread" }).click();
	await main.getByRole("heading", { name: "New thread" }).waitFor();
	expect(await main.textContent()).not.toMatch(/host_[a-z2-7]{26}/u);
	await composer.fill("/");
	await page.waitForTimeout(500);
	expect(await page.getByRole("listbox", { name: "command completions" }).count()).toBe(0);
}, 120000);

test("A reused or missing room link explains how to open the room instead of showing a blank page", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, page } = await firstRun(clean);
	const link = (await projectCli(host, "open", "chief")).url as string;
	const browser = page.context().browser();
	if (!browser) throw new Error("No browser");
	const first = await (await browser.newContext()).newPage();
	await first.goto(link, { waitUntil: "domcontentloaded" });
	await first.getByRole("textbox", { name: "Message composer" }).waitFor();

	const reused = await (await browser.newContext({ colorScheme: "dark" })).newPage();
	await reused.goto(link, { waitUntil: "domcontentloaded" });
	await reused
		.getByRole("heading", { name: "This room link has already been used", level: 1 })
		.waitFor();
	expect(await reused.getByRole("main").textContent()).toContain("hudson project open");
	expect(await reused.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");

	const bare = await (await browser.newContext()).newPage();
	await bare.goto(new URL("/chief", link).href, { waitUntil: "domcontentloaded" });
	await bare.getByRole("heading", { name: "Open your room from the terminal", level: 1 }).waitFor();

	await first.reload({ waitUntil: "domcontentloaded" });
	await first.getByRole("textbox", { name: "Message composer" }).waitFor();
}, 120000);

test("A decision from the Chief waits in the Inbox, an unrelated message drops a pending confirmation, and a confirmed mission says who takes it", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, accountId, page, composer, main } = await firstRun(clean);
	const nav = page.getByRole("navigation", { name: "Primary navigation" });
	await projectCli(
		host,
		"op",
		accountId,
		"decision_open",
		JSON.stringify({
			decisionId: "venue",
			foldKey: "venue",
			question: "Which venue should I book for the offsite?",
			options: ["Lisbon", "Porto"],
			authority: "owner",
		}),
	);
	await nav.getByRole("button", { name: /^Inbox 1,/u }).click();
	await main.getByRole("button", { name: "Which venue should I book for the offsite?" }).click();
	expect(await main.textContent()).not.toMatch(/thr_|Approve|Reject/u);
	await main.getByRole("button", { name: "Porto", exact: true }).click();
	await main.getByRole("heading", { name: "You’re all caught up!" }).waitFor();
	await nav.getByRole("button", { name: "Inbox", exact: true }).waitFor();
	await nav.getByRole("button", { name: "Chief", exact: true }).click();

	const panel = page.getByRole("region", { name: "Confirm request" });
	await composer.fill("/direct Fix the typo in the invitation");
	await composer.press("Escape");
	await page.getByRole("button", { name: "Send message" }).click();
	await panel
		.getByRole("heading", { name: "Let the Chief do this directly for two minutes?" })
		.waitFor();
	await composer.fill("Actually, leave the invitation as it is");
	await page.getByRole("button", { name: "Send message" }).click();
	await panel.waitFor({ state: "detached" });
	await main
		.getByRole("log")
		.getByText("Happy to help. What would you like first?")
		.nth(1)
		.waitFor();

	await composer.fill("/dispatch Find three venues for the offsite");
	await composer.press("Escape");
	await page.getByRole("button", { name: "Send message" }).click();
	await panel.getByRole("button", { name: "Confirm", exact: true }).click();
	await main
		.getByLabel("Request status")
		.getByText("Sent. Your Chief takes it from here.", { exact: true })
		.waitFor();
	expect(await main.textContent()).not.toMatch(/\bHome\b|[{}]/u);
}, 120000);

test("A command confirmed while earlier messages are still sending is sent too, and its status does not stay on Saved on this device", async () => {
	await using clean = new AsyncDisposableStack();
	const { page, composer, main } = await firstRun(clean);
	const panel = page.getByRole("region", { name: "Confirm request" });
	const status = main.getByLabel("Request status");

	await composer.click();
	for (const text of ["Good morning.", "Here is the plan for today."]) {
		await page.keyboard.type(text);
		await page.keyboard.press("Enter");
	}
	await page.keyboard.type("/dispatch Find three venues for the offsite");
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Send message" }).click();
	await panel.getByRole("button", { name: "Confirm", exact: true }).click();
	await status.getByText("Sent. Your Chief takes it from here.", { exact: true }).waitFor({
		timeout: 20000,
	});
	await page.waitForTimeout(1500);
	expect(await status.textContent()).toBe("Sent. Your Chief takes it from here.");
	expect(await composer.inputValue()).toBe("");
	await main.getByRole("log").getByText("Here is the plan for today.", { exact: true }).waitFor();
}, 120000);
