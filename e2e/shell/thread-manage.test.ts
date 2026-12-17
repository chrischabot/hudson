import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const ALPHA = "thr_01J9G6MANAGE0000000000000A";
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type ThreadRow = { title: string; pinned: number | boolean; lifecycle: string };

async function until(check: () => Promise<boolean>) {
	for (let i = 0; i < 80; i++) {
		if (await check()) return;
		await Bun.sleep(250);
	}
	expect(await check()).toBe(true);
}

async function menu(page: Page, label: string) {
	await page.getByRole("button", { name: "More thread actions" }).click();
	const item = page
		.getByRole("group", { name: "Thread actions" })
		.getByRole("button", { name: label, exact: true });
	await item.waitFor({ timeout: 10000 });
	await item.click();
}

test("a thread can be renamed, pinned, archived, exported, deleted and imported again under its own name", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Alpha heard you");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin, "unqualified");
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
	await host.call("thread.create", {
		threadId: ALPHA,
		title: "Alpha thread",
		harness: "native",
		inferenceProfileId: PROFILE,
	});
	const row = async () =>
		((await host.call("thread.get", { threadId: ALPHA })) as { thread: ThreadRow }).thread;

	const { page } = await openRoom(clean, { home: host.home, threadId: ALPHA });
	await page.getByRole("textbox", { name: "Message composer" }).fill("Hello alpha");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText("Alpha heard you").first().waitFor({ timeout: 30000 });

	await menu(page, "Rename…");
	const rename = page.getByRole("form", { name: "Rename thread" });
	await rename.getByRole("textbox", { name: "Thread name" }).fill("  Quarterly   plan ");
	await rename.getByRole("button", { name: "Save" }).click();
	await page
		.locator('[data-slot="thread-title"]', { hasText: "Quarterly plan" })
		.first()
		.waitFor({ timeout: 20000 });
	await page
		.locator("nav, aside")
		.getByText("Quarterly plan", { exact: true })
		.first()
		.waitFor({ timeout: 20000 });
	expect(
		await page
			.locator('[data-slot="directory-row-button"]', { hasText: "Quarterly plan" })
			.first()
			.getAttribute("title"),
	).toBe("Quarterly plan");
	expect(await rename.isVisible()).toBe(false);
	expect(await page.getByRole("group", { name: "Thread actions" }).isVisible()).toBe(false);
	await until(async () => (await row()).title === "Quarterly plan");

	await menu(page, "Pin to top");
	await until(async () => Boolean((await row()).pinned));
	await menu(page, "Unpin");
	await until(async () => !(await row()).pinned);

	await menu(page, "Archive");
	await until(async () => (await row()).lifecycle === "archived");
	await menu(page, "Restore from archive");
	await until(async () => (await row()).lifecycle === "live");

	const download = page.waitForEvent("download", { timeout: 30000 });
	await menu(page, "Export");
	const file = await download;
	expect(file.suggestedFilename()).toBe("Quarterly plan.hudson-archive");
	const saved = await file.path();
	expect((await readFile(saved)).byteLength).toBeGreaterThan(0);

	await menu(page, "Delete…");
	await page.getByText("Delete this thread?").waitFor({ timeout: 10000 });
	await page
		.getByText("The conversation and its history are removed from this computer.")
		.waitFor();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await page.getByText("Delete this thread?").waitFor({ state: "detached", timeout: 10000 });
	expect((await row()).lifecycle).not.toBe("deleted");

	await menu(page, "Delete…");
	await page.getByRole("button", { name: "Delete", exact: true }).click();
	await page.waitForURL((url) => url.pathname === "/chief", { timeout: 30000 });
	await page.getByText("Your Chief of staff").first().waitFor({ timeout: 30000 });
	expect((await row()).lifecycle).toBe("deleted");

	await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: "Storage", exact: true })
		.click();
	await page.getByLabel("Archive file").setInputFiles(saved);
	await page.getByRole("button", { name: "Import archive" }).click();
	await page.getByText("as a new thread.").first().waitFor({ timeout: 30000 });
	const listed = (await host.call("thread.list", {})) as {
		threads: { threadId: string; title: string; lifecycle: string }[];
	};
	const others = listed.threads.filter((t) => t.threadId !== ALPHA && t.lifecycle === "live");
	expect(others.some((t) => t.title === "Quarterly plan")).toBe(true);
	expect(others.some((t) => t.title.includes("thr_"))).toBe(false);
}, 240000);
