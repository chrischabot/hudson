import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { openWave1Browser } from "./wave1-browser.ts";

test("6-concept calm navigation chrome hides Backstage Ops, staff_seats/work_items/barriers, raw JSON dumps & uncollapsed Space SQL", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	await morning.ask("fieldnotes", "calm-1", "Confirm launch checklist?", ["Confirm", "Hold"], {
		recommendation: "Confirm",
		card: { title: "Launch checklist" },
	});

	const { page } = await chromeRoom(clean, morning.host, PROJECTS.fieldnotes.manager);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	const nav = page.getByRole("navigation", { name: "Primary navigation" });
	await nav.waitFor();
	const navText = (await nav.textContent()) ?? "";
	expect(navText).not.toContain("Backstage Ops");
	expect(navText).not.toContain("staff_seats");
	expect(navText).not.toContain("work_items");
	expect(navText).not.toContain("barriers");

	const bodyText = (await page.locator("body").textContent()) ?? "";
	expect(bodyText).not.toContain("Backstage Ops");
	expect(await page.locator("textarea[data-space-sql]:visible").count()).toBe(0);

	await page.locator('[data-hydrated="true"]').waitFor();
	const go = (to: string) =>
		page.evaluate((path) => {
			history.pushState(null, "", path);
			dispatchEvent(new PopStateEvent("popstate"));
		}, to);

	await go("/today");
	await page
		.locator(
			'[data-slot="frontstage-room"], [data-slot="daily-view"], [data-slot="today-workspace"]',
		)
		.first()
		.waitFor();

	await go("/settings/usage");
	await page.locator('[data-slot="settings-screen"]').waitFor();
	await page.locator('[data-slot="host-screen"]').waitFor();
	await page.keyboard.press("Escape");

	await go("/spaces");
	await page.locator('[data-slot="spaces-index"]').waitFor();

	await go(`/p/${PROJECTS.fieldnotes.id}`);
	await page.locator('[data-slot="frontstage-room"]').waitFor();
}, 120_000);

test("unified Studio/Whiteboard creative canvas, Daily view, lockstep Analytics & hidden Space SQL disclosure render coherently", async () => {
	await using clean = new AsyncDisposableStack();
	const { page } = await openWave1Browser(clean, "/needs-you");
	const res = await page.evaluate(async () => {
		const { Effect, renderView, mountHudsonApp, creativeCanvasBar, DailyView, AnalyticsView } =
			window.__w1;
		const tick = () =>
			new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

		const container = document.getElementById("app");
		if (!container) throw new Error("Missing app root");
		const mounted = await Effect.runPromise(
			mountHudsonApp(container, {
				initialHref: "/needs-you",
				rootDocument: document,
			}),
		);
		await Effect.runPromise(mounted.controller.hydrateClient());
		await tick();

		const navText = container.querySelector('[data-slot="primary-nav"]')?.textContent ?? "";
		const waitForSlot = async (selector: string) => {
			for (let i = 0; i < 60; i += 1) {
				if (container.querySelector(selector) !== null) return true;
				await tick();
			}
			return container.querySelector(selector) !== null;
		};
		await Effect.runPromise(mounted.controller.navigate("/today"));
		const hasTodaySurface = await waitForSlot(
			'[data-slot="daily-view"], [data-slot="brief-screen"]',
		);
		await Effect.runPromise(mounted.controller.navigate("/settings/usage"));
		const hasUsageRoute = await waitForSlot(
			'[data-slot="usage-with-analytics"], [data-slot="desktop-settings-modal-body"], [data-slot="settings-screen"]',
		);
		await Effect.runPromise(mounted.dispose());

		const host = document.createElement("div");
		document.body.appendChild(host);
		const cleanups: (() => Promise<void>)[] = [];
		const renderInto = async (build: (h: unknown) => unknown) => {
			cleanups.push(await renderView(host, build));
		};

		await renderInto((h) =>
			creativeCanvasBar(h, {
				mode: "split",
				itemCount: 4,
				zoomPct: 125,
				statusLabel: "Synced",
				onModeSelect: (m: string) => `mode:${m}`,
			}),
		);
		const canvasMode = host
			.querySelector('[data-slot="creative-canvas-bar"]')
			?.getAttribute("data-canvas-mode");
		const canvasCount = host.querySelector('[data-slot="creative-canvas-count"]')?.textContent;
		const canvasModeBtns = host.querySelectorAll('[data-slot="creative-canvas-mode"]').length;

		await renderInto((h) =>
			DailyView(h, {
				dateLabel: "2026-12-20",
				entries: [
					{
						id: "run-1",
						title: "Telemetry sweep",
						summary: "Passed checks",
						timeLabel: "08:30",
						category: "run",
					},
				],
				drafts: [],
			}),
		);
		const hasDaily = host.querySelector('[data-slot="daily-view"]') !== null;
		const hasGutter = host.querySelector('[data-slot="daily-gutter"]') !== null;

		await renderInto((h) =>
			AnalyticsView(h, {
				summary: {
					totalTokens: 5000,
					totalTurns: 10,
					totalCostUsd: 0.45,
					p50LatencyMs: 120,
					p95LatencyMs: 310,
					maxLatencyMs: 490,
					series: [
						{ bucketLabel: "09:00", tokens: 2000, turns: 4, costUsd: 0.18, p95LatencyMs: 280 },
						{ bucketLabel: "10:00", tokens: 3000, turns: 6, costUsd: 0.27, p95LatencyMs: 310 },
					],
					spaceSqlQuery: "SELECT bucket, tokens FROM daily_usage;",
				},
			}),
		);
		const hasAnalytics = host.querySelector('[data-slot="analytics-view"]') !== null;
		const tracks = Array.from(
			host.querySelectorAll<HTMLElement>('[data-slot="analytics-chart-track"]'),
		);
		for (const tr of tracks) {
			tr.style.width = "120px";
			tr.style.overflowX = "auto";
			if (tr.firstElementChild instanceof HTMLElement) {
				tr.firstElementChild.style.minWidth = "400px";
				tr.firstElementChild.style.flexShrink = "0";
			}
		}
		if (tracks[0]) {
			tracks[0].scrollLeft = 24;
			tracks[0].dispatchEvent(new Event("scroll", { bubbles: false }));
		}
		const syncedTracks = tracks.map((t) => t.scrollLeft);
		const sqlDisclosure = host.querySelector<HTMLDetailsElement>(
			'[data-slot="analytics-space-sql"]',
		);
		const sqlClosedInitially = sqlDisclosure ? !sqlDisclosure.open : false;
		for (const done of cleanups) await done();

		return {
			navText,
			hasTodaySurface,
			hasUsageRoute,
			canvasMode,
			canvasCount,
			canvasModeBtns,
			hasDaily,
			hasGutter,
			hasAnalytics,
			trackCount: tracks.length,
			syncedTracks,
			sqlClosedInitially,
		};
	});

	expect(res.navText).toContain("Inbox");
	expect(res.navText).toContain("Chief");
	expect(res.navText).toContain("Chats");
	expect(res.navText).toContain("Projects");
	expect(res.navText).not.toContain("Backstage Ops");
	expect(res.navText).not.toContain("staff_seats");
	expect(res.hasTodaySurface).toBe(true);
	expect(res.hasUsageRoute).toBe(true);
	expect(res.canvasMode).toBe("split");
	expect(res.canvasCount).toBe("4 items");
	expect(res.canvasModeBtns).toBe(3);
	expect(res.hasDaily).toBe(true);
	expect(res.hasGutter).toBe(true);
	expect(res.hasAnalytics).toBe(true);
	expect(res.trackCount).toBeGreaterThanOrEqual(2);
	for (const left of res.syncedTracks) expect(left).toBe(24);
	expect(res.sqlClosedInitially).toBe(true);
}, 120_000);
