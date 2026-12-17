import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { startEngine } from "./engine.ts";

test("MC25 models are explained in three lines, change in place and go back to the default", async () => {
	await using clean = new AsyncDisposableStack();
	const engine = await startEngine(clean);
	const { page } = await chromeRoom(clean, engine.host, (await engine.chat("Move")).threadId);
	await page.goto(new URL("/settings/models", page.url()).href);
	const roles = page.getByRole("group", { name: "How Hudson uses models" });
	await roles.waitFor();
	expect(await roles.locator("summary").allTextContents()).toEqual([
		"ConversationGPT-5.2 Pro · Medium",
		"WorkGPT-5.2 Pro · High",
		"BrowserGPT-5.1 Vision · Low",
	]);
	expect(await page.getByLabel("Speed").count()).toBe(0);
	await roles.getByText("Work", { exact: true }).click();
	await roles.getByRole("combobox", { name: "Effort" }).selectOption("xhigh");
	await roles.getByText("GPT-5.2 Pro · Extra high").waitFor();
	expect((await engine.policy()).roles[1]).toMatchObject({ effort: "xhigh", changed: true });
	await page.reload();
	await roles.getByText("GPT-5.2 Pro · Extra high").waitFor();
	await roles.getByText("Work", { exact: true }).click();
	await roles.getByRole("button", { name: "Restore default" }).click();
	await roles.getByText("GPT-5.2 Pro · High").waitFor();
	expect(await roles.getByRole("button", { name: "Restore default" }).count()).toBe(0);
	engine.qualifyFast();
	await page.reload();
	await page.getByLabel("Speed").selectOption("conversation");
	await page.getByLabel("Fast replies a day").selectOption("10");
	await page.getByText(/^0 used\. Starts again /u).waitFor();
	expect(await everyWay(page, "models", '[data-slot="model-roles"]')).toEqual([]);
	expect((await engine.policy()).speed).toMatchObject({ choice: "conversation", perDay: 10 });
}, 120_000);

test("MC25 one press makes one reply fast, and the reply says how it ran", async () => {
	await using clean = new AsyncDisposableStack();
	const engine = await startEngine(clean);
	engine.qualifyFast();
	const { page } = await chromeRoom(clean, engine.host, (await engine.chat("Move")).threadId);
	const box = page.getByRole("textbox", { name: /message|ask/iu }).last();
	const fast = page.getByRole("button", { name: "Fast reply" });
	await fast.waitFor();
	const armed = page.getByRole("button", { name: "Fast reply", pressed: true });
	expect(await armed.count()).toBe(0);
	const send = async (text: string) => {
		const before = engine.sent().length;
		await box.fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
		return until(async () =>
			engine
				.sent()
				.slice(before)
				.find((request) => JSON.stringify(request.input).includes(text)),
		);
	};
	await fast.click();
	await armed.waitFor();
	expect((await send("Is Thursday safe?")).service_tier).toBe("fast");
	await page.getByText("All set.").first().waitFor();
	expect(await armed.count()).toBe(0);
	await page.getByRole("button", { name: "How this ran" }).first().click();
	const ran = page.locator('[data-slot="response-ran"]:popover-open');
	expect(await ran.textContent()).toBe("GPT-5.2 Pro · medium effort · fast");
	await page.keyboard.press("Escape");
	expect((await send("And Friday?")).service_tier).toBeUndefined();
}, 120_000);
