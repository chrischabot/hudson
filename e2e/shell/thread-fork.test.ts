import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6F0RK0000000000000A01";
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Item = { role?: string; content?: unknown };

test("a fork made from an answer opens idle and ready for the next message", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((i) => i.role === "user")?.content ?? "");
		return said.includes("Branch off") ? "Fork reply arrived." : "First answer.";
	});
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
		threadId: THREAD,
		title: "Trunk",
		harness: "native",
		inferenceProfileId: PROFILE,
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.fill("Start here");
	await page.keyboard.press("Enter");
	await page.getByText("First answer.").first().waitFor({ timeout: 60000 });
	await page.locator('[data-slot="running-status"]').waitFor({ state: "detached", timeout: 60000 });

	await page.getByRole("button", { name: "Fork" }).first().click();
	await page.waitForURL((url) => url.pathname.startsWith("/t/") && !url.pathname.endsWith(THREAD), {
		timeout: 60000,
	});
	await page
		.locator('[data-slot="thread-title"]', { hasText: "Trunk (fork)" })
		.first()
		.waitFor({ timeout: 60000 });
	await page.getByText("First answer.").first().waitFor({ timeout: 60000 });
	await Bun.sleep(1500);
	expect(await page.locator('[data-slot="running-status"]').count()).toBe(0);
	expect(await page.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0);

	await composer.fill("Branch off from here");
	await page.keyboard.press("Enter");
	await page.getByText("Fork reply arrived.").first().waitFor({ timeout: 60000 });
}, 240000);
