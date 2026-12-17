import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6HE1PER000000000000A1";
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

test("a helper's report reads as a notice from the helper, not as something the owner said, and the composer shows focus on its frame", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((i) => i.role === "user")?.content ?? "");
		const done = new Set(input.flatMap((i) => (i.call_id ? [i.call_id] : [])));
		if (said.includes("Assignment for helper")) return "Scout counted 3 files.";
		if (said.includes("Send a scout")) {
			if (!done.has("spawn"))
				return [
					{
						name: "spawn_agent",
						id: "spawn",
						args: { task_name: "scout", agent_type: "explorer", message: "Count the files." },
					},
				];
			return "The scout is on its way.";
		}
		return "Noted the scout's report.";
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
		title: "Scouting",
		harness: "native",
		inferenceProfileId: PROFILE,
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.focus();
	const focus = await composer.evaluate((el) => ({
		outline: getComputedStyle(el).outlineStyle,
		frame: getComputedStyle(el.closest('[data-slot="composer"]') as Element).boxShadow,
	}));
	expect(focus.outline).toBe("none");
	expect(focus.frame).not.toBe("none");

	await composer.fill("Send a scout");
	await page.keyboard.press("Enter");
	await page.getByText("Started helper scout").first().waitFor({ timeout: 60000 });
	const notice = page.locator('[data-row-kind="wake"]', { hasText: "Helper scout finished" });
	await notice.waitFor({ timeout: 60000 });
	expect(await notice.textContent()).toContain("Scout counted 3 files.");
	await page.getByText("Noted the scout's report.").first().waitFor({ timeout: 60000 });
	const userRows = await page.locator('[data-row-kind="user"]').allInnerTexts();
	expect(userRows.some((text) => text.includes("finished"))).toBe(false);
	expect(userRows.some((text) => text.includes("Send a scout"))).toBe(true);
}, 240000);
