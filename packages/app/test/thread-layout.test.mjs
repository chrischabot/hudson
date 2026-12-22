import { afterAll, beforeAll, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(new URL("../../../apps/web/package.json", import.meta.url))(
	"playwright",
);
let browser;
let resources;
beforeAll(async () => {
	const build = await Bun.build({
		entrypoints: ["thread-layout-session.js", "rolling-transcript-session.js"].map((name) =>
			join(import.meta.dir, name),
		),
		target: "browser",
		format: "esm",
		minify: true,
		splitting: true,
	});
	if (!build.success)
		throw new AggregateError(build.logs, "Could not build the mounted thread scenario");
	resources = new Map(build.outputs.map((asset) => [asset.path.replace(/^\.\//, ""), asset]));
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
});
async function serveFixture(page, entryName) {
	await page.route("https://hawk.test/**", async (route) => {
		const path = new URL(route.request().url()).pathname.slice(1);
		if (!path)
			return route.fulfill({
				contentType: "text/html",
				body:
					'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/globals.css"><div id="root"></div><script type=module src="/' +
					entryName +
					'"></script>',
			});
		if (path === "globals.css")
			return route.fulfill({
				contentType: "text/css",
				body: await Bun.file(new URL("../../ui/src/styles/globals.css", import.meta.url)).text(),
			});
		const res = resources.get(path);
		if (!res) return route.fulfill({ status: 404, body: "" });
		return route.fulfill({ contentType: "text/javascript", body: await res.text() });
	});
}
for (const [width, height, count] of [
	[1024, 768, 150],
	[900, 640, 400],
	[768, 1024, 500],
	[375, 667, 400],
]) {
	test(`Streaming and settling diffs keeps the composer pinned at ${width}×${height} across ${count} turns`, async () => {
		const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 768 });
		try {
			await serveFixture(page, "thread-layout-session.js");
			await page.goto(`https://hawk.test/?count=${count}`);

			const handle = await page.waitForFunction(() => document.body.dataset.layoutResult);
			const result = JSON.parse(await handle.jsonValue());
			expect(result).toMatchObject({
				streamingRenders: 0,
				repeatedSettledRenders: 0,
				mutations: 0,
				displacement: 0,
				fitsViewport: true,
				transcriptScrollable: true,
				wrappedActions: true,
				actionsFit: true,
				inspectorFits: true,
				readingPositionPreserved: true,
				followedStream: true,
			});
			expect(result.layoutShift).toBeLessThan(0.1);
		} finally {
			await page.close();
		}
	});
}

for (const [width, height] of [
	[1440, 900],
	[375, 667],
]) {
	test(`Evicting streamed turns preserves transcript geometry at ${width}×${height}`, async () => {
		const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 768 });
		try {
			await serveFixture(page, "rolling-transcript-session.js");
			await page.goto("https://hawk.test/");
			await page.waitForFunction(() => !!window.replay);
			await page.addStyleTag({
				content: '[data-slot="message-scroller-viewport"]::-webkit-scrollbar { width: 15px }',
			});
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
			);
			const viewport = page.locator('[data-slot="message-scroller-viewport"]');
			const initialWidth = await viewport.evaluate((el) => el.clientWidth);
			const result = await page.evaluate(() => window.replay.run(18));
			expect(await viewport.evaluate((el) => el.clientWidth)).toBe(initialWidth);
			expect(result).toMatchObject({
				displacement: 0,
				mutations: 0,
				repeatedRows: [],
				regenerateRows: ["resp:73"],
				evicted: true,
			});
			expect(result.visibleDiffFrames).toBeGreaterThan(0);
			expect(result.shift).toBeLessThan(0.1);
			await viewport.hover();
			await page.evaluate(() => {
				window.scrolled = new Promise((resolve) =>
					document
						.querySelector('[data-slot="message-scroller-viewport"]')
						.addEventListener("scrollend", () => resolve(), { once: true }),
				);
			});
			await page.mouse.wheel(0, -260);
			await page.evaluate(() => window.scrolled);
			const before = await page.evaluate(() => window.replay.readerRow());
			await page.evaluate(() => window.replay.feedTurn());
			const after = await page.evaluate(() => window.replay.readerRow());
			expect(after.key).toBe(before.key);
			expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
			await page.getByRole("button", { name: "Jump to latest" }).click();
			await page.waitForFunction(() => {
				const viewport = document.querySelector('[data-slot="message-scroller-viewport"]');
				return Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop) <= 1;
			});
			await page.evaluate(() => window.replay.dispose());
		} finally {
			await page.close();
		}
	});
}

test("Session details can be caught during a short swipe return and settles immediately with reduced motion", async () => {
	const page = await browser.newPage({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true,
	});
	try {
		await serveFixture(page, "rolling-transcript-session.js");
		await page.goto("https://hawk.test/");
		const opener = page.getByRole("button", { name: "Session details", exact: true });
		await opener.tap();
		const popup = page.locator('[data-slot="drawer-popup"]');
		const handle = await popup.locator('[data-slot="compact-drawer-handle"]').boundingBox();
		const close = await popup.getByRole("button", { name: "Close panel" }).boundingBox();
		expect(handle.height).toBeGreaterThanOrEqual(44);
		expect(handle.x + handle.width).toBeLessThanOrEqual(close.x);
		const cdp = await page.context().newCDPSession(page);
		const touch = (type, x) =>
			cdp.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: x === undefined ? [] : [{ x, y: handle.y + 20 }],
			});
		const offset = () => popup.evaluate((el) => el.getBoundingClientRect().left);
		const rest = await offset();
		const drag = async () => {
			await touch("touchStart", 60);
			await touch("touchMove", 150);
			expect(await offset()).toBeCloseTo(rest + 90, 0);
			await page.waitForTimeout(150);
			await touch("touchEnd");
		};
		await drag();
		await touch("touchStart", 190);
		const caught = await offset();
		expect(caught).toBeGreaterThan(rest);
		await page.waitForTimeout(80);
		expect(await offset()).toBeCloseTo(caught, 1);
		await touch("touchMove", 210);
		expect(await offset()).toBeCloseTo(caught + 20, 0);
		await page.waitForTimeout(150);
		await touch("touchEnd");
		await page.waitForFunction(
			() => !document.querySelector('[data-slot="drawer-popup"]').style.transform,
		);
		await page.emulateMedia({ reducedMotion: "reduce" });
		await drag();
		expect(await offset()).toBe(rest);
		await touch("touchStart", 60);
		await touch("touchMove", 295);
		await touch("touchEnd");
		await popup.waitFor({ state: "hidden" });
		await page.waitForFunction(
			() => document.activeElement?.getAttribute("aria-label") === "Session details",
		);
	} finally {
		await page.close();
	}
});

test("Tablet splitters resize from the original touch point and yield to compact sheets", async () => {
	const page = await browser.newPage({ viewport: { width: 1024, height: 900 }, hasTouch: true });
	try {
		await serveFixture(page, "rolling-transcript-session.js");
		await page.goto("https://hawk.test/");
		const cdp = await page.context().newCDPSession(page);
		for (const region of ["inspector", "bottom"]) {
			const handle = page.getByRole("separator", {
				name: `Resize ${region} panel`,
				exact: true,
			});
			await handle.waitFor();
			if ((await handle.getAttribute("data-collapsed")) === "true") await handle.press("Enter");
			await page.waitForFunction(
				(name) =>
					document.querySelector(`[aria-label="${name}"]`).getAttribute("data-collapsed") ===
					"false",
				`Resize ${region} panel`,
			);
			const box = await handle.boundingBox();
			const horizontal = region === "inspector";
			expect(horizontal ? box.width : box.height).toBe(44);
			const initial = Number(await handle.getAttribute("aria-valuenow"));
			const x = box.x + (horizontal ? 7 : box.width / 2);
			const y = box.y + (horizontal ? box.height / 2 : 7);
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: x - (horizontal ? 20 : 0), y: y - (horizontal ? 0 : 20) }],
			});
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			expect(Number(await handle.getAttribute("aria-valuenow"))).toBe(initial + 20);
		}
		await page.setViewportSize({ width: 375, height: 667 });
		await page
			.getByRole("separator", { name: "Resize inspector panel", exact: true })
			.waitFor({ state: "hidden" });
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
	} finally {
		await page.close();
	}
});
