import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6QVEVE0000000000000Q1";

test("a follow-up queued during a run leaves the queue once it is sent, and Stop hands it back to the composer", async () => {
	await using clean = new AsyncDisposableStack();
	let thinking = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async (body) => {
		const said = JSON.stringify(body.input ?? []);
		const latest = said.lastIndexOf("Think slowly");
		const follow = Math.max(
			said.lastIndexOf("Then add tests"),
			said.lastIndexOf("Also write docs"),
		);
		if (latest > follow) {
			await thinking.promise;
			return "Slow answer finished.";
		}
		return follow === said.lastIndexOf("Then add tests") ? "Tests added." : "Docs written.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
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
		title: "Queue journey",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	const queued = page.locator('[data-slot="thread-screen"]').getByText("Queued", { exact: true });

	await composer.fill("Think slowly");
	await page.keyboard.press("Enter");
	await page.locator('[data-running="true"]').first().waitFor({ timeout: 20000 });
	await composer.fill("Then add tests");
	await page.keyboard.press("Enter");
	await queued.first().waitFor({ timeout: 10000 });
	expect(await composer.inputValue()).toBe("");
	await page.keyboard.type("Keep this draft");
	expect(await composer.inputValue()).toBe("Keep this draft");
	thinking.resolve();
	thinking = Promise.withResolvers<void>();
	await page.getByText("Tests added.").first().waitFor({ timeout: 30000 });
	await queued.first().waitFor({ state: "detached", timeout: 10000 });
	expect(await composer.inputValue()).toBe("Keep this draft");
	await page.keyboard.type(" too");
	expect(await composer.inputValue()).toBe("Keep this draft too");

	await composer.fill("Think slowly");
	await page.keyboard.press("Enter");
	await page.locator('[data-running="true"]').first().waitFor({ timeout: 20000 });
	await composer.fill("Also write docs");
	await page.keyboard.press("Enter");
	await queued.first().waitFor({ timeout: 10000 });
	await page.getByRole("button", { name: /stop/i }).first().click();
	await queued.first().waitFor({ state: "detached", timeout: 15000 });
	expect(await composer.inputValue()).toBe("Also write docs");
	expect(await page.getByText("Docs written.").count()).toBe(0);
}, 180000);

test("messages typed and sent in quick succession each arrive whole, in order, and leave the composer empty", async () => {
	await using clean = new AsyncDisposableStack();
	const firstThree = ["First message", "Second message", "Third message"];
	const fourth = "Entered before the next frame — 文字";
	const expected = [...firstThree, fourth];
	const prompts: string[][] = [];
	const { endpoint } = startResponses(async (body) => {
		if (JSON.stringify(body.input ?? []).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Rapid sends" });
		const input = body.input as { role?: string; content?: { type: string; text: string }[] }[];
		const messages = input
			.filter((item) => item.role === "user")
			.flatMap(
				(item) =>
					item.content?.filter((part) => part.type === "input_text").map((part) => part.text) ?? [],
			);
		prompts.push(messages);
		await Bun.sleep(1500);
		return messages.includes(fourth) ? "Fourth message received." : "Answered.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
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
	const thread = "thr_01J9G6QVEVE0000000000000Q2";
	await host.call("thread.create", {
		threadId: thread,
		title: "Rapid sends",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: thread });
	const posted: { requestId: string; content: unknown }[] = [];
	const accepted: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/room/submit")) posted.push(request.postDataJSON());
	});
	page.on("response", (response) => {
		if (response.ok() && response.url().endsWith("/room/submit"))
			accepted.push(response.request().postDataJSON().requestId);
	});
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.click();
	for (const text of firstThree) {
		await page.keyboard.type(text);
		await page.keyboard.press("Enter");
	}
	const sent = async () => {
		const read = (await host.call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: { text?: string } }[] };
		return read.entries.filter((e) => e.kind === "user").map((e) => e.payload.text);
	};
	const deadline = Date.now() + 60000;
	while ((await sent()).length < 3 && Date.now() < deadline) await Bun.sleep(500);
	expect(await sent()).toEqual(firstThree);
	expect(await composer.inputValue()).toBe("");
	await page.waitForTimeout(1000);
	expect(await sent()).toHaveLength(3);

	const consumed = await composer.evaluate((field, message) => {
		if (!(field instanceof HTMLTextAreaElement)) throw new Error("Expected the message composer");
		field.focus();
		field.setRangeText(message, 0, field.value.length, "end");
		field.dispatchEvent(
			new InputEvent("input", { bubbles: true, data: message, inputType: "insertText" }),
		);
		const press = { key: "Enter", code: "Enter", bubbles: true, cancelable: true };
		const handled = !field.dispatchEvent(new KeyboardEvent("keydown", press));
		field.dispatchEvent(new KeyboardEvent("keyup", press));
		return handled;
	}, fourth);
	expect(consumed).toBe(true);
	await page
		.getByText("Fourth message received.", { exact: true })
		.first()
		.waitFor({ timeout: 30000 });
	expect(await composer.inputValue()).toBe("");
	await composer.press("Enter");
	await page.waitForTimeout(1000);
	expect(await composer.inputValue()).toBe("");
	expect(posted.map((request) => request.content)).toEqual(
		expected.map((text) => [{ type: "text", text }]),
	);
	expect(new Set(accepted).size).toBe(expected.length);
	expect(accepted).toEqual(posted.map((request) => request.requestId));
	for (const prompt of prompts) expect(prompt).toEqual(expected.slice(0, prompt.length));
	expect(prompts.at(-1)).toEqual(expected);
	expect(await sent()).toEqual(expected);
}, 180000);
