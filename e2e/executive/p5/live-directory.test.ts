import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, profileId } from "../driver/mission.ts";
import { surfaceRoom } from "../driver/surface-room.ts";

const errandId = "thr_01J9MANT000000000000000041";
const row = (page: Page, threadId: string) =>
	page.locator(`[data-slot="directory-row"][data-thread-id="${threadId}"]`);

test("J43 threads the daemon renames, archives and forks update the web and desktop sidebars live", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, submit } = await executive(stack);
	const front = await installFront(home);
	await home.call("thread.create", {
		threadId: errandId,
		title: "Quarterly vendor review",
		inferenceProfileId: profileId,
	});
	const web = (await chromeRoom(stack, home, front)).page;
	const desktop = (await surfaceRoom(stack, home, front, "desktop")).page;
	for (const page of [web, desktop])
		await row(page, errandId).getByText("Quarterly vendor review").waitFor();

	await home.call("thread.rename", { threadId: errandId, title: "Vendor review, renamed on host" });
	for (const page of [web, desktop])
		await row(page, errandId).getByText("Vendor review, renamed on host").waitFor();

	await home.call("thread.archive", { threadId: errandId });
	for (const page of [web, desktop])
		await until(async () => ((await row(page, errandId).count()) === 0 ? true : undefined));
	const listed = (await home.call("thread.list", { limit: 500 })).threads as {
		threadId: string;
		lifecycle: string;
	}[];
	expect(listed.find((t) => t.threadId === errandId)?.lifecycle ?? "archived").toBe("archived");

	await submit(front, "Summarise the vendor contract.");
	await web.getByText("Summarise the vendor contract.").first().waitFor();
	const forked = await forkFromMenu(web);
	expect(forked.status()).toBe(200);
	const created = (await forked.json()).result.thread as string;
	for (const page of [web, desktop])
		await row(page, created).getByText("Project room (fork)", { exact: true }).waitFor();
	const thread = (await home.call("thread.get", { threadId: created })).thread as {
		kind: string;
		role: string;
		project_id: string | null;
	};
	expect([thread.kind, thread.role, thread.project_id]).toEqual(["direct", "assistant", null]);
}, 120000);

const forkFromMenu = async (page: Page) => {
	const response = page.waitForResponse((r) => r.url().endsWith("/room/mutate"));
	await page.locator("[data-slot=thread-menu-trigger]").first().click();
	await page
		.getByRole("group", { name: "Thread actions" })
		.getByRole("button", { name: "Fork" })
		.click();
	return response;
};
const forks = async (home: Awaited<ReturnType<typeof executive>>["home"]) =>
	((await home.call("thread.list", { limit: 500 })).threads as { title: string }[]).filter(
		(t) => t.title === "Project room (fork)",
	).length;

test("J44 a fork lost before or after the host applied it settles exactly once after the window closes and reopens", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, submit } = await executive(stack);
	const front = await installFront(home);
	await submit(front, "Draft the renewal memo.");
	for (const cut of ["before-delivery", "after-apply"] as const) {
		const before = await forks(home);
		const room = await chromeRoom(stack, home, front);
		let page = room.page;
		const reopenAt = page.url();
		let attempts = 0;
		await page.route("**/room/mutate", async (route) => {
			attempts += 1;
			if (cut === "after-apply") await route.fetch();
			await route.abort("connectionreset");
		});
		const lost = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/room/mutate"));
		await page.locator("[data-slot=thread-menu-trigger]").first().click();
		await page
			.getByRole("group", { name: "Thread actions" })
			.getByRole("button", { name: "Fork" })
			.click();
		await lost;
		expect(await forks(home)).toBe(before + (cut === "after-apply" ? 1 : 0));
		const context = page.context();
		await page.close();
		page = await context.newPage();
		const replayed = page.waitForResponse((r) => r.url().endsWith("/room/mutate") && r.ok());
		await page.goto(reopenAt, { waitUntil: "domcontentloaded" });
		const replay = await replayed;
		expect(replay.request().postDataJSON().method).toBe("thread.fork");
		await until(async () => ((await forks(home)) === before + 1 ? true : undefined));
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator("[data-slot=thread-menu-trigger]").first().waitFor();
		expect(await forks(home)).toBe(before + 1);
		expect(attempts).toBeGreaterThanOrEqual(1);
	}
}, 120000);
