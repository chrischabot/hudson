import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");

const CODE = "export const add = (a: number, b: number) => a + b;\nconsole.log(add(1, 2));";

const ANSWER = [
	"Euler says $e^{i\\pi} + 1 = 0$ and the integral is:",
	"",
	"$$",
	"\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
	"$$",
	"",
	"```mermaid",
	"flowchart TD",
	"  Alpha[Start here] --> Beta{Decide}",
	"  Beta -->|yes| Gamma[Finish]",
	"```",
	"",
	"```mermaid",
	"sequenceDiagram",
	"  Ada->>Bob: Hello Bob",
	"  Bob-->>Ada: Hi Ada",
	"```",
	"",
	"```ts",
	CODE,
	"```",
	"",
	"- outer item",
	"  1. nested ordered",
	"- [x] finished task",
	"",
	"Use _read_file_ and __write_file__ with max_output_tokens and id__part__name.",
	"",
	"See https://example.org/docs_(v2) for more.",
].join("\n");

function runCli(home: string, ...args: string[]) {
	const result = Bun.spawnSync([process.execPath, join(REPO, "apps/cli/src/main.ts"), ...args], {
		cwd: REPO,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
	});
	if (result.exitCode !== 0) {
		throw new Error(`CLI failed (${result.exitCode}): ${args.join(" ")}\n${result.stderr}`);
	}
	return result.stdout.toString();
}

const diagramPaint = (page: Page) =>
	page.evaluate(() => {
		const [flow, sequence] = Array.from(
			document.querySelectorAll<HTMLElement>('[data-slot="md-mermaid-block"]'),
		);
		const paint = (element: Element | null | undefined) =>
			element
				? { fill: getComputedStyle(element).fill, stroke: getComputedStyle(element).stroke }
				: null;
		const shape = flow?.querySelector(".node :is(rect, polygon, circle, path)");
		const label = Array.from(flow?.querySelectorAll("text") ?? []).find(
			(text) => text.textContent?.trim() === "Start here",
		);
		return {
			shape: paint(shape),
			label: paint(label),
			labelBox: label?.getBoundingClientRect().width ?? 0,
			edge: paint(flow?.querySelector(".flowchart-link")),
			message: paint(sequence?.querySelector('[class^="messageLine"]')),
			sequenceText: sequence?.textContent ?? "",
		};
	});

const verifyDiagramReferences = async (page: Page) => {
	const diagrams = page.locator('[data-slot="md-mermaid-block"][data-engine="mermaid"] > svg');
	await diagrams.nth(3).waitFor({ state: "attached", timeout: 30000 });
	const references = await diagrams.evaluateAll((roots) =>
		roots.map((root) => {
			const arrows = Array.from(root.querySelectorAll("[marker-end]"));
			return {
				id: root.id,
				styled: root.querySelector("style")?.textContent?.includes(`#${root.id}`),
				unique: [root, ...root.querySelectorAll("[id]")].every(
					(element) => document.getElementById(element.id) === element,
				),
				arrows: arrows.length,
				local: arrows.every((arrow) => {
					const id = /^url\(#([^)]+)\)$/u.exec(arrow.getAttribute("marker-end") ?? "")?.[1];
					return id !== undefined && root.contains(document.getElementById(id));
				}),
			};
		}),
	);
	expect(new Set(references.map((item) => item.id)).size).toBe(4);
	for (const item of references) {
		expect(item).toMatchObject({ styled: true, unique: true, local: true });
		expect(item.arrows).toBeGreaterThan(0);
	}
};

test("an answer's math, diagrams, code and lists render as such in the owner room, in both themes", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => ANSWER);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	runCli(host.home, "init", "--no-login", "--name", "Ada", "--timezone", "UTC");
	const threadId = "thr_01J9G6MDRENDER000000000001";
	await host.call("thread.create", {
		threadId,
		title: "Markdown journey",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});

	const { page } = await openRoom(clean, { home: host.home, threadId });
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(page.url()).origin,
	});
	await page.getByRole("textbox", { name: "Message composer" }).fill("Show me some markdown");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText("for more.", { exact: false }).first().waitFor({ timeout: 30000 });

	const inline = page.locator('[data-slot="math-inline"][data-engine="katex"]');
	await inline.locator("math").waitFor({ timeout: 20000 });
	expect(await inline.getAttribute("data-formula")).toBe("e^{i\\pi} + 1 = 0");

	const block = page.locator('[data-slot="md-math-block"][data-engine="katex"]');
	await block.locator('math[display="block"]').waitFor({ timeout: 20000 });
	expect(await block.locator(".katex-html").count()).toBe(0);
	expect(await block.textContent()).not.toContain("\\int");
	expect(await block.locator("mfrac").count()).toBe(1);

	await page
		.locator('[data-slot="md-mermaid-block"][data-engine="mermaid"] svg')
		.nth(1)
		.waitFor({ timeout: 30000 });
	const light = await diagramPaint(page);
	expect(light.shape?.fill).not.toBe("rgb(0, 0, 0)");
	expect(light.shape?.fill).not.toBe("none");
	expect(light.label?.fill).not.toBe(light.shape?.fill);
	expect(light.labelBox).toBeGreaterThan(0);
	expect(light.edge?.fill).toBe("none");
	expect(light.edge?.stroke).not.toBe("none");
	expect(light.message?.stroke).not.toBe("none");
	expect(light.sequenceText).toContain("Hello Bob");

	const nested = page.locator('[data-slot="md-list-item"] > ol[data-slot="md-list"] > li');
	expect(await nested.textContent()).toBe("nested ordered");
	const task = page.locator('[data-slot="md-list-item"][data-checked="true"]');
	expect(await task.evaluate((item) => getComputedStyle(item).listStyleType)).toBe("none");
	expect(await page.locator('a[href="https://example.org/docs_(v2)"]').textContent()).toBe(
		"https://example.org/docs_(v2)",
	);
	const identifiers = page
		.locator('[data-slot="markdown"] p')
		.filter({ hasText: "max_output_tokens" });
	expect(await identifiers.allTextContents()).toEqual([
		"Use read_file and write_file with max_output_tokens and id__part__name.",
	]);
	expect(await identifiers.locator("em").allTextContents()).toEqual(["read_file"]);
	expect(await identifiers.locator("strong").allTextContents()).toEqual(["write_file"]);

	await page.getByRole("button", { name: "Copy code" }).click();
	await page.getByText("Copied code", { exact: true }).waitFor({ timeout: 5000 });
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CODE);
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 800 });
		await page.getByRole("button", { name: "Copy code" }).click();
		const dismiss = page.getByRole("button", { name: "Dismiss notification" });
		const toast = page.locator('[data-slot="toast"]').filter({ has: dismiss }).first();
		const close = toast.getByRole("button", { name: "Dismiss notification" });
		await close.waitFor();
		await toast.evaluate((node) => Promise.allSettled(node.getAnimations().map((a) => a.finished)));
		const [c, t] = await close.evaluate((button) => {
			const title = button
				.closest('[data-slot="toast"]')
				?.querySelector('[data-slot="toast-title"]');
			return [button.getBoundingClientRect().toJSON(), title?.getBoundingClientRect().toJSON()];
		});
		if (!c || !t) throw new Error("Expected a notification with its close button");
		expect(c.x).toBeGreaterThanOrEqual(t.x + t.width);
		expect(Math.abs(c.y + c.height / 2 - (t.y + t.height / 2))).toBeLessThanOrEqual(2);
		const toasts = await page.locator('[data-slot="toast-viewport"]').boundingBox();
		const composer = await page.locator('[data-slot="composer"]').boundingBox();
		if (!toasts || !composer) throw new Error("Expected the notifications and the composer");
		expect(toasts.y + toasts.height).toBeLessThanOrEqual(composer.y);
		await close.click();
	}
	await page.setViewportSize({ width: 1280, height: 720 });

	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.fill("Repeat that answer");
	await composer.press("Enter");
	await verifyDiagramReferences(page);

	await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: "Appearance", exact: true })
		.click();
	await page.getByRole("button", { name: "Dark", exact: true }).click();
	await page.locator('[data-settings-save="appearance"]').click();
	await page.locator('[data-slot="settings-save-receipt"]').getByText("Saved").waitFor();
	await page.keyboard.press("Escape");
	await page.locator('[data-slot="settings-screen"]').waitFor({ state: "hidden" });
	await page.locator('[data-slot="markdown"][data-theme="dark"]').first().waitFor();
	await page.waitForFunction(
		(lightFill) => {
			const shape = document.querySelector(
				'[data-slot="md-mermaid-block"] .node :is(rect, polygon, circle, path)',
			);
			return shape !== null && getComputedStyle(shape).fill !== lightFill;
		},
		light.shape?.fill,
		{ timeout: 20000 },
	);
	const dark = await diagramPaint(page);
	expect(dark.shape?.fill).not.toBe("rgb(0, 0, 0)");
	expect(dark.label?.fill).not.toBe(dark.shape?.fill);
	expect(dark.edge?.stroke).not.toBe("none");
	await verifyDiagramReferences(page);
}, 120000);
