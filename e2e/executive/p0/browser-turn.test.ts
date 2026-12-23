import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import { startHost, until } from "../driver/host.ts";
import { recordTrace } from "../driver/trace.ts";
import { startResponses } from "../fixtures/responses.ts";

test("the browser composer reaches a supervised runner and reloads the settled answer after SIGKILL", async () => {
	const root = await mkdtemp(join(tmpdir(), "hh-web-"));
	await using resources = new AsyncDisposableStack();
	resources.defer(() => rm(root, { recursive: true, force: true }));
	const { requests, endpoint } = startResponses();
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	const threadId = "thr_01J9MANT000000000000000001";
	await host.call("thread.create", {
		threadId,
		title: "Browser room",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const assets = await buildWebApp(root);
	const room = await serveOwnerRoom({ assets, threadId, home: host.home });
	resources.defer(room.close);
	const browser = await chromium.launch();
	resources.defer(() => browser.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(12000);
	const capture = async (step: string) => {
		const dir = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
		if (!dir) return;
		const image = await page.screenshot({ path: join(dir, `${step}.png`) });
		recordTrace("browser.screen", {
			step,
			thread: threadId,
			digest: new Bun.CryptoHasher("sha256").update(image).digest("hex"),
			accessibility: await page.locator("body").ariaSnapshot(),
		});
	};
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await capture("composer");
	await composer.fill("Verify the browser turn.");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText("Verified supervised answer.", { exact: true }).first().waitFor();
	await until(async () =>
		JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		).includes("run_end")
			? true
			: undefined,
	);
	await capture("settled");
	const info = await host.call("thread.get", { threadId });
	const runner = info.activeRunner as { pid: number };
	await page.goto("about:blank");
	process.kill(runner.pid, "SIGKILL");
	await until(async () =>
		!(await host.call("thread.get", { threadId })).activeRunner ? true : undefined,
	);
	await host.crash();
	await host.restart();
	const [baseUrl] = room.url.split("#");
	if (!baseUrl) throw new Error(`Invalid room URL: ${room.url}`);
	await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
	await page.getByText("Verified supervised answer.", { exact: true }).first().waitFor();
	expect(await page.getByText("Verified supervised answer.", { exact: true }).count()).toBe(1);
	expect(requests).toHaveLength(1);
	await capture("reopened");
}, 45000);
