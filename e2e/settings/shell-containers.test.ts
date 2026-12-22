import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright";
import { openRoom, startDaemon } from "./room.ts";

const inViewport = async (page: Page, target: Locator) => {
	const box = await target.boundingBox();
	const view = page.viewportSize();
	expect(box).not.toBeNull();
	expect(view).not.toBeNull();
	if (!box || !view) return;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.y).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(view.width);
	expect(box.y + box.height).toBeLessThanOrEqual(view.height);
};

test(
	"Settings and search open as centred dialogs over the room and close back to it",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		await page.setViewportSize({ width: 1440, height: 900 });
		const brand = page.locator('[data-slot="sidebar"]').getByText("Hudson", { exact: true });
		const brandTop = (await brand.boundingBox())?.y ?? -1;

		await page.locator("#sidebar-settings-trigger").click();
		const settings = page.getByRole("dialog", { name: "Settings" });
		await settings.getByRole("navigation", { name: "Settings sections" }).waitFor();
		await inViewport(page, settings);
		expect((await brand.boundingBox())?.y).toBe(brandTop);
		await page.keyboard.press("Escape");
		await settings.waitFor({ state: "detached" });
		expect(await page.evaluate(() => document.activeElement?.id)).toBe("sidebar-settings-trigger");

		await page
			.getByRole("navigation", { name: "Primary navigation" })
			.getByRole("button", { name: "Search" })
			.click();
		const search = page.getByRole("dialog", { name: "Search Hudson" });
		await search.waitFor();
		await inViewport(page, search);
		expect((await brand.boundingBox())?.y).toBe(brandTop);
		await page.keyboard.press("Escape");
		await search.waitFor({ state: "detached" });
	},
	{ timeout: 180000 },
);

test(
	"With the System theme the room follows the computer's light and dark setting without a reload",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		const shell = page.locator('[data-slot="hudson-app-shell"]');
		await page.emulateMedia({ colorScheme: "light" });
		await page.locator('[data-slot="hudson-app-shell"][data-theme="light"]').waitFor();
		await page.emulateMedia({ colorScheme: "dark" });
		await page.locator('[data-slot="hudson-app-shell"][data-theme="dark"]').waitFor();
		await page.locator("#sidebar-settings-trigger").click();
		await page
			.locator('[data-slot="settings-nav"]')
			.getByRole("button", { name: "Appearance", exact: true })
			.click();
		await page
			.getByRole("group", { name: "Theme mode" })
			.getByRole("button", { name: "Light" })
			.click();
		await page.emulateMedia({ colorScheme: "light" });
		await page.emulateMedia({ colorScheme: "dark" });
		expect(await shell.getAttribute("data-theme")).toBe("light");
	},
	{ timeout: 180000 },
);

test(
	"On a phone, settings and hosts open as titled pages with a way back to where the owner was",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page, go } = await openRoom(stack, daemon, { width: 390, height: 844 });
		const start = await page.evaluate(() => location.pathname);

		await page.getByRole("button", { name: "Open directory" }).click();
		const recent = page.getByRole("list", { name: "Threads" }).getByRole("button").first();
		const spoken = (await recent.getAttribute("aria-label")) ?? "";
		expect(spoken).toStartWith("Settings scene, ");
		expect(spoken).not.toContain(daemon.hostId);
		expect(spoken).not.toContain("Ordinary");
		await page.getByRole("button", { name: "Close directory" }).click();
		const trigger = page.getByRole("button", { name: "Open directory" });
		const bannerTitle = page.getByText("Connect your ChatGPT subscription", { exact: true });
		const clear = async () => {
			const t = await trigger.boundingBox();
			const b = await bannerTitle.boundingBox();
			if (!t || !b) throw new Error("Expected the directory button and the sign-in banner");
			return { overlapsRow: b.y < t.y + t.height, gap: b.x - (t.x + t.width) };
		};
		const inThread = await clear();
		if (inThread.overlapsRow) expect(inThread.gap).toBeGreaterThanOrEqual(0);

		await page.getByRole("button", { name: "Open directory" }).click();
		await page.getByRole("button", { name: "Settings", exact: true }).last().click();
		const heading = page.getByRole("heading", { name: "Settings", level: 1, exact: true });
		await heading.waitFor();
		await inViewport(page, heading);
		await page.getByRole("combobox", { name: "Settings section" }).selectOption("account");
		await page.getByRole("textbox", { name: "Your name" }).waitFor();
		await page.getByRole("combobox", { name: "Settings section" }).selectOption("storage");
		await page.locator('[data-settings-screen="storage"]').waitFor();
		const done = page.getByRole("button", { name: "Done", exact: true });
		await inViewport(page, done);
		expect((await done.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24);
		await done.click();
		await heading.waitFor({ state: "detached" });
		expect(await page.evaluate(() => location.pathname)).toBe(start);

		await go("/hosts");
		await page.getByRole("heading", { name: "Hosts", level: 1, exact: true }).waitFor();
		const onPage = await clear();
		expect(onPage.overlapsRow).toBe(false);
		expect((await bannerTitle.boundingBox())?.x).toBe(
			(await page.getByRole("heading", { name: "Hosts", level: 1, exact: true }).boundingBox())?.x,
		);
		await page.getByRole("button", { name: "Open This computer" }).click();
		await page.getByRole("heading", { name: "This computer", level: 1 }).waitFor();
		expect(await page.evaluate(() => location.pathname)).toBe("/hosts/local");
		await page.getByRole("button", { name: "All computers" }).click();
		await page.getByRole("heading", { name: "Hosts", level: 1, exact: true }).waitFor();
		expect(await page.evaluate(() => location.pathname)).toBe("/hosts");
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			390,
		);
	},
	{ timeout: 180000 },
);

test(
	"Narrowing a desktop window to phone width keeps the room in view, and widening it brings the sidebar back",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		const sidebarNav = page
			.locator('[data-slot="sidebar"]')
			.getByRole("navigation", { name: "Primary navigation" });
		await sidebarNav.waitFor();
		await page.setViewportSize({ width: 390, height: 844 });
		const trigger = page.getByRole("button", { name: "Open directory" });
		await trigger.waitFor();
		await page.getByRole("textbox", { name: "Message composer" }).waitFor();
		expect(await page.getByRole("dialog", { name: "Hudson" }).count()).toBe(0);
		await trigger.click();
		await page.getByRole("dialog", { name: "Hudson" }).waitFor();
		await page.getByRole("button", { name: "Close directory" }).click();
		await page.getByRole("dialog", { name: "Hudson" }).waitFor({ state: "detached" });
		await page.setViewportSize({ width: 1280, height: 720 });
		await sidebarNav.waitFor();
		const box = await page.locator('[data-slot="sidebar"]').boundingBox();
		expect(box?.width ?? 0).toBeGreaterThan(200);
	},
	{ timeout: 180000 },
);

test(
	"The keyboard screen lists the shortcuts that work in this browser, spelled for this computer",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		await room.page.locator("#sidebar-settings-trigger").click();
		await room.page
			.locator('[data-slot="settings-nav"]')
			.getByRole("button", { name: "Keyboard", exact: true })
			.click();
		const list = room.page.locator('[data-slot="keyboard-bindings-list"]');
		const newThread = list
			.getByRole("listitem")
			.filter({ has: room.page.getByText("New thread", { exact: true }) });
		await newThread.waitFor();
		expect(await newThread.textContent()).toMatch(/⌘⇧O|Ctrl\+Shift\+O/u);
		expect(await list.textContent()).not.toContain("Mod");
		const search = list
			.getByRole("listitem")
			.filter({ has: room.page.getByText("Search Hudson", { exact: true }) });
		expect(await search.textContent()).toMatch(/(⌘K|Ctrl\+K)or(⌘⇧P|Ctrl\+Shift\+P)/u);
		expect(
			await list
				.getByRole("listitem")
				.filter({ hasText: /^Settings/u })
				.count(),
		).toBe(0);
	},
	{ timeout: 180000 },
);
