import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6APPR0VE00000000000A1";
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

test("a command that needs the owner's permission asks inside the thread, and Deny or Run it decides it there", async () => {
	await using clean = new AsyncDisposableStack();
	let marker = "";
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((i) => i.role === "user")?.content ?? "");
		const turn = input.filter((i) => i.role === "user").length;
		const id = `mark-${turn}`;
		const output = input.find((i) => i.call_id === id && i.output !== undefined)?.output;
		if (!said.includes("Mark the log")) return "Nothing to do.";
		if (output === undefined)
			return [{ name: "exec_command", id, args: { cmd: `echo ran-${turn} >> ${marker}` } }];
		return `Turn ${turn} finished: ${String(output).slice(0, 80)}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin, "unqualified");
	clean.defer(() => host.stop());
	marker = join(host.home, "marker.log");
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
		title: "Logbook",
		harness: "native",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId: THREAD, setting: { level: "full" } });
	await host.call("rules.set", {
		rule: {
			id: "rs_01J9G6APPR0VE00000000000R1",
			statement: "Ask me before running commands.",
			scope: { kind: "thread", thread: THREAD },
			match: { tools: ["exec_command"] },
			effect: "ask",
			createdAt: new Date().toISOString(),
		},
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	const card = page.getByRole("region", { name: "Hudson needs your permission" });

	await composer.fill("Mark the log once");
	await page.keyboard.press("Enter");
	await card.waitFor({ timeout: 60000 });
	expect(await card.textContent()).toContain("Run this command?");
	expect(await card.textContent()).toContain(`echo ran-1 >> ${marker}`);
	await card.getByRole("button", { name: "Deny" }).click();
	await card.waitFor({ state: "detached", timeout: 60000 });
	await page.getByText("Turn 1 finished").first().waitFor({ timeout: 60000 });
	expect(existsSync(marker)).toBe(false);
	await page.getByText("The owner declined, so this did not run.").first().waitFor();
	expect(await page.locator('[data-slot="thread-screen"]').textContent()).not.toContain("int_");

	await composer.fill("Mark the log again");
	await page.keyboard.press("Enter");
	await card.waitFor({ timeout: 60000 });
	await card.getByRole("button", { name: "Run it" }).click();
	await card.waitFor({ state: "detached", timeout: 60000 });
	await page.getByText("Turn 2 finished").first().waitFor({ timeout: 60000 });
	expect((await readFile(marker, "utf8")).trim()).toBe("ran-2");
}, 240000);
