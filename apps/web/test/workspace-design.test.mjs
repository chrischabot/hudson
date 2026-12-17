import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { buildWebApp } from "../src/index.ts";

let directory;
let build;
let browser;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hudson-design-"));
	build = await buildWebApp(directory);
	browser = await chromium.launch();
});

afterAll(async () => {
	await browser?.close();
	if (directory) await rm(directory, { recursive: true, force: true });
});

for (const width of [375, 1440]) {
	test(`Navigate the workspace, edit a draft and choose a theme at ${width}px`, async () => {
		const phone = width === 375;
		const page = await browser.newPage({
			viewport: { width, height: phone ? 667 : 900 },
			hasTouch: phone,
			colorScheme: "light",
			serviceWorkers: "block",
		});
		try {
			await page.route("https://workspace.test/**", async (route) => {
				const path = new URL(route.request().url()).pathname;
				const file = Bun.file(path.includes(".") ? join(directory, path) : build.indexHtmlPath);
				if (!(await file.exists())) return route.fulfill({ status: 404, body: "" });
				return route.fulfill({
					contentType: file.type,
					body: Buffer.from(await file.arrayBuffer()),
				});
			});
			await page.goto("https://workspace.test/today");
			await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });
			const fonts = await page.evaluate(async () => {
				const faces = await Promise.all(
					['14px "PT Serif"', '14px "Inter Variable"', '14px "Geist Mono Variable"'].map((font) =>
						document.fonts.load(font),
					),
				);
				return faces.every(
					(list) => list.length > 0 && list.every((face) => face.status === "loaded"),
				);
			});
			expect(fonts).toBe(true);
			async function navigate(name) {
				if (phone) await page.getByRole("button", { name: "Open directory", exact: true }).click();
				const navigation = page.getByRole("button", { name, exact: true });
				await navigation.first().click();
				if (phone)
					await page
						.locator('[data-slot="sheet-popup"]')
						.waitFor({ state: "hidden", timeout: 15_000 });
			}
			await navigate("New thread");
			const composer = page.getByRole("textbox", { name: "Message composer" });
			await composer.pressSequentially("Review the changes", { delay: 15 });
			expect(await composer.inputValue()).toBe("Review the changes");
			const textarea = await composer.boundingBox();
			const send = await page.getByRole("button", { name: "Send message" }).boundingBox();
			expect(textarea.y).toBe(send.y);
			expect(textarea.height).toBe(send.height);
			expect(
				await composer.evaluate((field) => {
					const style = getComputedStyle(field);
					return (
						Number.parseFloat(style.lineHeight) + Number.parseFloat(style.paddingTop) * 2 ===
							field.clientHeight && style.paddingTop === style.paddingBottom
					);
				}),
			).toBe(true);
			await composer.press("Shift+Enter");
			await composer.pressSequentially("Include the tests");
			expect(await composer.inputValue()).toBe("Review the changes\nInclude the tests");
			const box = await page.locator('[data-slot="composer"]').boundingBox();
			expect(box.y + box.height).toBeLessThanOrEqual(phone ? 667 : 900);
			await navigate("Projects");
			await page
				.getByRole("heading", { name: "Projects", exact: true })
				.waitFor({ timeout: 15_000 });
			await navigate("Settings");
			if (phone) {
				await page.getByRole("combobox", { name: "Settings section" }).selectOption("appearance");
			} else {
				const filter = page.getByRole("searchbox", { name: "Search settings" });
				await filter.fill("appear");
				const nav = page.getByRole("navigation", { name: "Settings sections" });
				await nav
					.getByRole("button", { name: "General", exact: true })
					.waitFor({ state: "hidden", timeout: 15_000 });
				await nav.getByRole("button", { name: "Appearance" }).click();
			}
			await page.getByRole("button", { name: "Dark", exact: true }).click();
			const shell = page.locator('[data-slot="hudson-app-shell"][data-theme="dark"]');
			await shell.waitFor({ timeout: 15_000 });
			expect(await shell.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
				"rgb(25, 25, 25)",
			);
			expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
			const size = page.getByRole("group", { name: "Conversation text size" });
			await size.getByRole("button", { name: "115%" }).click();
			const receipt = page.locator('[data-slot="settings-save-receipt"]');
			expect(await receipt.getAttribute("aria-live")).toBe("polite");
			await page.getByRole("button", { name: "Save changes", exact: true }).click();
			await receipt.getByText("Saved", { exact: true }).waitFor({ timeout: 15_000 });
			await size.getByRole("button", { name: "100%" }).click();
			await receipt
				.getByText("Saved", { exact: true })
				.waitFor({ state: "hidden", timeout: 15_000 });
			await page.goto("https://workspace.test/settings/notifications");
			await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });
			const toggle = page.getByRole("switch").first();
			await toggle.waitFor({ timeout: 15_000 });
			await page.evaluate(() => document.fonts.ready);
			await toggle.scrollIntoViewIfNeeded();
			const target = await toggle.boundingBox();
			const track = await toggle.locator('[data-slot="switch-track"]').boundingBox();
			expect([track.width, track.height]).toEqual([36, 20]);
			expect(track.y + track.height / 2).toBe(target.y + target.height / 2);
			if (phone) {
				expect(target.width).toBeGreaterThanOrEqual(44);
				expect(target.height).toBeGreaterThanOrEqual(44);
			}
			const thumb = toggle.locator('[data-slot="switch-thumb"]');
			const duration = () => thumb.evaluate((el) => getComputedStyle(el).transitionDuration);
			await page.emulateMedia({ reducedMotion: "reduce" });
			expect(await duration()).toBe("0s");
			await page.emulateMedia({ reducedMotion: "no-preference" });
			await page.evaluate(() => {
				document.documentElement.dataset.motion = "reduce";
			});
			expect(await duration()).toBe("0s");
			const initial = await toggle.getAttribute("aria-checked");
			await toggle.press("Space");
			await page.waitForFunction(
				(value) =>
					document.querySelector('[role="switch"]')?.getAttribute("aria-checked") !== value,
				initial,
				{ timeout: 15_000 },
			);
			await page.goto(`https://workspace.test/missing/${"session".repeat(32)}`);
			await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });
			await page.getByRole("heading", { name: "Page not found" }).waitFor({ timeout: 15_000 });
			const pane = page.locator('[data-slot="hudson-main"]');
			expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
			await page.getByRole("button", { name: "Back to Today" }).click();
			await page.getByRole("heading", { name: "Today" }).waitFor({ timeout: 15_000 });
		} finally {
			await page.close();
		}
	}, 45000);
}
