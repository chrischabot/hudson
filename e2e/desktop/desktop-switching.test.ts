import { expect, test } from "bun:test";
import type { ElectronApplication, Page } from "playwright";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { prepareIsolatedDesktopEnv } from "./isolated-desktop.ts";

const RIVERS = "thr_01J9G6SW1TCH000000000000A1";
const PLANTS = "thr_01J9G6SW1TCH000000000000B2";

interface DesktopWindow {
	getTitle(): string;
	readonly contentView: {
		readonly children: readonly {
			getVisible(): boolean;
			readonly webContents: { getURL(): string };
		}[];
	};
}

const row = (page: Page, threadId: string) =>
	page.locator(`[data-slot="directory-row"][data-thread-id="${threadId}"]`);
const views = (app: ElectronApplication) =>
	app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows().flatMap((window: DesktopWindow) =>
			window.contentView.children.map((view) => ({
				url: view.webContents.getURL(),
				visible: view.getVisible(),
			})),
		),
	);
const pathOf = (url: string) => new URL(url).pathname;
const shownAfter = (app: ElectronApplication, before: Page, threadId: string) =>
	until(async () => {
		const [view] = await views(app);
		if (!view?.visible || pathOf(view.url) !== `/t/${threadId}`) return undefined;
		return app.windows().find((page) => page !== before && page.url() === view.url);
	});

async function desktop(stack: AsyncDisposableStack) {
	const { endpoint } = startResponses((request) =>
		JSON.stringify(request).includes("Water them") ? "Twice a week." : "Noted.",
	);
	stack.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin, "unqualified", undefined, true);
	stack.defer(() => host.stop());
	for (const [threadId, title, text] of [
		[RIVERS, "Rivers", "The Nile is long."],
		[PLANTS, "Plants", "The fern is dry."],
	] as const) {
		await host.call("thread.create", { threadId, title, inferenceProfileId: profileId });
		await host.call("thread.submit", { threadId, text });
	}
	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-switch-", {
		hudsonHome: host.home,
	});
	const opened = (await host.call("room.open", { scope: RIVERS, surface: "desktop" })) as {
		url: string;
	};
	const { app, page } = await env.launch([`--owner-room=${opened.url}`]);
	await row(page, PLANTS).waitFor();
	return { host, app, page };
}

test("a thread under the pointer is loaded out of sight, a click shows it at once, and the window keeps working in it", async () => {
	await using stack = new AsyncDisposableStack();
	const { host, app, page } = await desktop(stack);
	await page.getByText("The Nile is long.").first().waitFor();

	const loading = app.waitForEvent("window");
	await row(page, PLANTS).hover();
	const plants = await loading;
	await plants.getByText("The fern is dry.").first().waitFor({ state: "attached" });
	expect(await views(app)).toEqual([{ url: plants.url(), visible: false }]);
	expect(pathOf(page.url())).toBe(`/t/${RIVERS}`);

	await plants.evaluate(() => {
		Object.assign(window, { loadedAhead: true });
	});
	await row(page, PLANTS).click();
	expect(await shownAfter(app, page, PLANTS)).toBe(plants);
	expect(await plants.evaluate(() => "loadedAhead" in window)).toBe(true);
	await until(async () => (page.url() === "about:blank" ? true : undefined));
	expect(
		await app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows().map((window: DesktopWindow) => window.getTitle()),
		),
	).toEqual([await plants.title()]);

	await plants.getByRole("textbox", { name: "Message composer" }).fill("Water them how often?");
	await plants.getByRole("button", { name: "Send message" }).click();
	await plants.getByText("Twice a week.").first().waitFor();

	const size = () => plants.evaluate(() => [innerWidth, innerHeight]);
	const before = await size();
	await app.evaluate(({ BrowserWindow }) => {
		const [window] = BrowserWindow.getAllWindows();
		const [width = 0, height = 0] = window?.getSize() ?? [];
		window?.setSize(width - 120, height - 60);
	});
	await until(async () => {
		const [width, height] = await size();
		return width === (before[0] ?? 0) - 120 && height === (before[1] ?? 0) - 60 ? true : undefined;
	});

	await row(plants, RIVERS).hover();
	await row(plants, RIVERS).click();
	const rivers = await shownAfter(app, plants, RIVERS);
	await rivers.getByText("The Nile is long.").first().waitFor();
	await until(async () => (app.windows().includes(plants) ? undefined : true));
	expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
	expect(
		((await host.call("thread.list", {})) as { threads: unknown[] }).threads.length,
	).toBeGreaterThan(1);
}, 120_000);

test("a thread loaded ahead but not opened goes away, and an ordinary click still opens the next one", async () => {
	await using stack = new AsyncDisposableStack();
	const { app, page } = await desktop(stack);
	await page.getByText("The Nile is long.").first().waitFor();
	const loading = app.waitForEvent("window");
	await row(page, PLANTS).hover();
	const plants = await loading;
	await plants.getByText("The fern is dry.").first().waitFor({ state: "attached" });
	await page.getByRole("button", { name: "Chief", exact: true }).first().click();
	await until(async () => (app.windows().includes(plants) ? undefined : true));
	await page.evaluate((threadId) => {
		document
			.querySelector<HTMLElement>(`[data-thread-id="${threadId}"] button`)
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	}, PLANTS);
	await page.waitForURL((url) => url.pathname === `/t/${PLANTS}`);
	expect(await views(app)).toEqual([]);
	await page.getByText("The fern is dry.").first().waitFor();
}, 120_000);
