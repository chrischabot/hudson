import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { buildWebApp } from "../src/index.ts";

test("Open Search with the keyboard, navigate a result and dismiss it", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hudson-palette-"));
	let browser;
	try {
		const build = await buildWebApp(directory);
		browser = await chromium.launch();
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		page.setDefaultTimeout(5000);
		await page.route("https://palette.test/**", async (route) => {
			const path = new URL(route.request().url()).pathname;
			const file = Bun.file(path.includes(".") ? join(directory, path) : build.indexHtmlPath);
			if (!(await file.exists())) return route.fulfill({ status: 404, body: "" });
			return route.fulfill({ contentType: file.type, body: Buffer.from(await file.arrayBuffer()) });
		});
		await page.goto("https://palette.test/today");
		await page.locator('[data-hydrated="true"]').waitFor();
		const trigger = page.getByRole("button", { name: "Search", exact: true });
		for (const modifier of ["Meta", "Control"]) {
			await trigger.focus();
			await page.keyboard.press(`${modifier}+k`);
			const search = page.getByRole("combobox", { name: "Search commands and threads" });
			await search.waitFor();
			await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "combobox");
			await search.fill("> keyboard shortcuts");
			await page.getByRole("option", { name: "Keyboard shortcuts", exact: true }).waitFor();
			await page.keyboard.press("Escape");
			await page.getByRole("dialog", { name: "Search Hudson" }).waitFor({ state: "hidden" });
			await page.waitForFunction(() => document.activeElement?.textContent === "Search");
		}
		await page.keyboard.press("Control+k");
		const search = page.getByRole("combobox", { name: "Search commands and threads" });
		await search.fill(">");
		await page.getByRole("option", { name: "Keyboard shortcuts", exact: true }).waitFor();
		const options = await page.getByRole("option").allTextContents();
		expect(options).toHaveLength(15);
		expect(options.some((label) => label.includes("New local debug thread"))).toBe(true);
		expect(options.some((label) => label.includes("Privacy & telemetry settings"))).toBe(true);
		expect(options.some((label) => label.includes("Sortie fleet globe"))).toBe(true);
		expect(options.some((label) => label.includes("Mod+"))).toBe(false);
		await search.fill("> keyboard shortcuts");
		await page.getByRole("option", { name: "Keyboard shortcuts", exact: true }).click();
		await page.getByRole("textbox", { name: "Find a shortcut" }).waitFor();
	} finally {
		await browser?.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 25000);
