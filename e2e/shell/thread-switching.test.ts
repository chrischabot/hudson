import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const ALPHA = "thr_01J9G6SW1TCH000000000000A1";
const BETA = "thr_01J9G6SW1TCH000000000000B2";
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

async function seed(manageRooms: boolean, clean: AsyncDisposableStack) {
	const { endpoint } = startResponses((body) => {
		const raw = JSON.stringify(body);
		return raw.includes("Hello beta") ? "Beta heard you" : "Alpha heard you";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin, "unqualified", undefined, manageRooms);
	clean.defer(() => host.stop());
	const init = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "init", "--no-login", "--name", "Ada"],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: host.home,
				LANG: "en_US.UTF-8",
			},
		},
	);
	expect(init.exitCode).toBe(0);
	for (const [threadId, title] of [
		[ALPHA, "Alpha thread"],
		[BETA, "Beta thread"],
	] as const)
		await host.call("thread.create", {
			threadId,
			title,
			harness: "native",
			inferenceProfileId: PROFILE,
		});
	return host;
}

async function openFromSidebar(page: Page, title: string, threadId: string) {
	await page.locator("nav, aside").getByText(title, { exact: true }).first().click();
	await page.waitForURL((url) => url.pathname === `/t/${threadId}`, { timeout: 20000 });
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20000 });
	await page
		.locator('[data-slot="thread-title"]', { hasText: title })
		.first()
		.waitFor({ timeout: 20000 });
	expect(await page.getByText("Thread unavailable").count()).toBe(0);
}

test("an ordinary thread opened from the sidebar becomes usable, and a new thread opens once it is created", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await seed(false, clean);
	const { page } = await openRoom(clean, { home: host.home, threadId: ALPHA });

	await openFromSidebar(page, "Beta thread", BETA);
	await page.getByRole("textbox", { name: "Message composer" }).fill("Hello beta");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText("Beta heard you").first().waitFor({ timeout: 30000 });

	await openFromSidebar(page, "Alpha thread", ALPHA);

	await page.getByRole("button", { name: "New thread" }).first().click();
	await page.waitForURL((url) => url.pathname === "/new");
	await page.getByRole("textbox", { name: "Message composer" }).fill("Gamma kickoff");
	await page.keyboard.press("Enter");
	await page.waitForURL(
		(url) => /^\/t\/thr_[0-9A-Z]{26}$/u.test(url.pathname) && !url.pathname.endsWith(ALPHA),
		{ timeout: 30000 },
	);
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20000 });
	await page
		.locator('[data-slot="thread-title"]', { hasText: "Gamma kickoff" })
		.first()
		.waitFor({ timeout: 20000 });
}, 180000);

test("the daemon's room supervisor opens rooms for ordinary threads so switching threads moves between them", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await seed(true, clean);
	const opened = (await host.call("room.open", { scope: ALPHA, surface: "web" })) as {
		url: string;
	};
	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const page = await browser.newPage();
	await page.goto(opened.url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 30000 });
	await page
		.locator('[data-slot="thread-title"]', { hasText: "Alpha thread" })
		.first()
		.waitFor({ timeout: 20000 });

	await openFromSidebar(page, "Beta thread", BETA);
	const betaOrigin = new URL(page.url()).origin;
	expect(betaOrigin).not.toBe(new URL(opened.url).origin);
	expect(await host.call("room.verifyOrigin", { scope: BETA, origin: betaOrigin })).toEqual({
		valid: true,
	});
	await page.getByRole("textbox", { name: "Message composer" }).fill("Hello beta");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText("Beta heard you").first().waitFor({ timeout: 30000 });

	await openFromSidebar(page, "Alpha thread", ALPHA);
	expect(new URL(page.url()).origin).toBe(new URL(opened.url).origin);
}, 180000);
