import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium } from "playwright";
import {
	BREAK_UI_FIXTURES,
	startWorkbenchServer,
	type WorkbenchServerHandle,
} from "../src/index.ts";

let server: WorkbenchServerHandle;
let browser: Browser;

beforeAll(async () => {
	server = await startWorkbenchServer({ port: 0 });
	browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.close();
});

async function openScene(pathname: string, viewport = { width: 1440, height: 900 }) {
	const context = await browser.newContext({ viewport });
	const page = await context.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error:${msg.text()}`);
	});
	const response = await page.goto(`${server.origin}${pathname}`, {
		waitUntil: "domcontentloaded",
	});
	expect(response?.status()).toBe(200);
	await page.locator('#workbench-root[data-hydrated="true"]').waitFor({ timeout: 20_000 });
	return { context, page, errors };
}

describe("apps/workbench routable browser scenes", () => {
	test("rejects unknown routes with 404", async () => {
		const missing = await fetch(`${server.origin}/definitely-not-a-workbench-route`);
		expect(missing.status).toBe(404);
	});

	test("renders /, /ui-spec, and /worst-case in Chromium with visible controls and mode toggle", async () => {
		const rootScene = await openScene("/");
		try {
			await rootScene.page.locator('[data-slot="workbench-nav"]').waitFor();
			expect(await rootScene.page.locator('[data-slot="workbench-ui-spec-case"]').count()).toBe(30);
			expect(await rootScene.page.locator('[data-slot="break-ui-worst-case-panel"]').count()).toBe(
				0,
			);
			await rootScene.page.getByRole("button", { name: "Worst case", exact: true }).click();
			await rootScene.page.locator('[data-slot="break-ui-worst-case-panel"]').waitFor();
			expect(new URL(rootScene.page.url()).pathname).toBe("/worst-case");
			expect(rootScene.errors).toEqual([]);
		} finally {
			await rootScene.context.close();
		}

		const uiSpec = await openScene("/ui-spec");
		try {
			expect(await uiSpec.page.locator('[data-slot="workbench-ui-spec-case"]').count()).toBe(30);
			expect(uiSpec.errors).toEqual([]);
		} finally {
			await uiSpec.context.close();
		}

		const worst = await openScene("/worst-case");
		try {
			await worst.page.locator('[data-slot="break-ui-worst-case-panel"]').waitFor();
			expect(
				await worst.page.locator('[data-slot="workbench-ui-spec"]').getAttribute("data-mode"),
			).toBe("worst-case");
			const text =
				(await worst.page.locator('[data-slot="break-ui-worst-case-panel"]').textContent()) ?? "";
			expect(text).toContain(BREAK_UI_FIXTURES.ultraLongUnbreakableName);
			expect(text).toContain(BREAK_UI_FIXTURES.ultraLongEmail);
			expect(worst.errors).toEqual([]);
		} finally {
			await worst.context.close();
		}
	}, 60_000);

	test("renders /app/chief, /app/t/<id>, and /app/settings/general with interactive navigation", async () => {
		const chief = await openScene("/app/chief");
		try {
			await chief.page.locator('[data-slot="workbench-live-app"]').waitFor();
			await chief.page.locator('[data-slot="primary-nav"]').waitFor();
			await chief.page.locator("#sidebar-settings-trigger").click();
			await chief.page.locator('[data-settings-save="general"]').waitFor();
			await chief.page.locator('[data-settings-save="general"]').click();
			expect(chief.errors).toEqual([]);
		} finally {
			await chief.context.close();
		}

		const threadScene = await openScene("/app/t/thr_scene_42");
		try {
			await threadScene.page.locator('[data-slot="workbench-live-app"]').waitFor();
			expect(new URL(threadScene.page.url()).pathname).toBe("/app/t/thr_scene_42");
			const chiefButton = threadScene.page
				.locator('[data-slot="primary-nav"]')
				.getByRole("button", { name: "Chief", exact: true });
			await chiefButton.click();
			await threadScene.page.waitForFunction(() => window.location.pathname === "/app/chief");
			expect(threadScene.errors).toEqual([]);
		} finally {
			await threadScene.context.close();
		}

		const settings = await openScene("/app/settings/general");
		try {
			await settings.page.locator('[data-settings-save="general"]').waitFor();
			expect(settings.errors).toEqual([]);
		} finally {
			await settings.context.close();
		}
	}, 60_000);

	test("renders /bench and /b1-audit and supports interactive workbench nav transitions", async () => {
		const bench = await openScene("/bench");
		try {
			const panel = bench.page.locator('[data-slot="workbench-bench"]');
			await panel.waitFor();
			expect(await panel.getAttribute("data-bench-state")).toBe("unrun");
			expect((await panel.textContent()) ?? "").toContain("Benchmarks not run yet");

			await bench.page
				.locator('[data-slot="workbench-nav"]')
				.getByRole("button", { name: "/b1-audit (B1 Privacy)", exact: true })
				.click();
			await bench.page.locator('[data-slot="workbench-b1-audit"]').waitFor();
			expect(new URL(bench.page.url()).pathname).toBe("/b1-audit");
			expect(bench.errors).toEqual([]);
		} finally {
			await bench.context.close();
		}

		const audit = await openScene("/b1-audit");
		try {
			const panel = audit.page.locator('[data-slot="workbench-b1-audit"]');
			await panel.waitFor();
			expect(await panel.getAttribute("data-b1-state")).toBe("unrun");
			expect((await panel.textContent()) ?? "").toContain("B1 privacy audit not run yet");

			await audit.page
				.locator('[data-slot="workbench-nav"]')
				.getByRole("button", { name: "/ui-spec (30 widgets)", exact: true })
				.click();
			await audit.page.locator('[data-slot="workbench-ui-spec"]').waitFor();
			expect(new URL(audit.page.url()).pathname).toBe("/ui-spec");
			expect(audit.errors).toEqual([]);
		} finally {
			await audit.context.close();
		}
	}, 60_000);
});
