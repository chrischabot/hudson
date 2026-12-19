import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { appsSandboxWorker } from "@hudson/control/apps-sandbox";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium, type Page } from "playwright";
import { newThreadId, ownerRenderRule, profileId, startHarnessHost } from "../harness/driver.ts";

async function assertNoHorizontalOverflow(page: Page, label: string) {
	const metrics = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		innerWidth: window.innerWidth,
	}));
	expect({ label, ...metrics, overflows: metrics.scrollWidth > metrics.innerWidth }).toEqual({
		label,
		scrollWidth: metrics.scrollWidth,
		innerWidth: metrics.innerWidth,
		overflows: false,
	});
}

async function navigateInApp(page: Page, pathname: string) {
	await page.evaluate((to) => {
		window.history.pushState(null, "", to);
		window.dispatchEvent(new PopStateEvent("popstate"));
	}, pathname);
}

test("UJ-28 real Chromium browser harness: status, tool/diff/Markdown, Allow & Deny, isolated HTML sandbox, desktop + mobile", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await startHarnessHost();
	clean.defer(() => host.stop());

	const init = await host.cli("init", "--no-login", "--name", "Ada", "--timezone", "UTC");
	expect(init.code).toBe(0);

	const threadId = newThreadId();
	await host.call("thread.create", {
		threadId,
		title: "UJ-28 Browser Harness",
		harness: "claude",
		inferenceProfileId: profileId,
	});

	const out = await mkdtemp(join(tmpdir(), "hh-uj28-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const assets = await buildWebApp(out);
	const room = await serveOwnerRoom({ home: host.home, assets, threadId });
	clean.defer(() => room.close());

	const browser = await chromium.launch();
	clean.defer(() => browser.close());

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	clean.defer(() => context.close());
	const page = await context.newPage();
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	const connected = page.waitForResponse((r) => r.ok() && r.url().endsWith("/room/info"));
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	await connected;
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20_000 });

	await context.addCookies([
		{
			name: "hudson_parent_cookie",
			value: "parent_only_cookie_sentinel",
			url: new URL(room.url).origin,
		},
	]);
	await page.evaluate(() => {
		window.localStorage.setItem("hudson_parent_storage", "parent_only_storage_sentinel");
	});
	expect(await page.evaluate(() => document.cookie)).toContain(
		"hudson_parent_cookie=parent_only_cookie_sentinel",
	);

	const { harnesses } = (await host.call("harness.list")) as {
		readonly harnesses: readonly { readonly harness: string; readonly available: boolean }[];
	};
	expect(harnesses.map((entry) => entry.harness)).toEqual(
		expect.arrayContaining(["native", "codex", "claude", "antigravity"]),
	);

	await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: "Models", exact: true })
		.click();
	const hostScreen = page.locator('[data-slot="host-screen"]');
	const agents = hostScreen.getByRole("group", { name: "Your accounts" });
	await agents.waitFor({ timeout: 20_000 });
	for (const name of ["Codex", "Claude Code", "Antigravity"])
		await agents.getByText(name, { exact: true }).waitFor();
	await assertNoHorizontalOverflow(page, "desktop-models-settings");

	await navigateInApp(page, `/t/${threadId}`);
	const composer = page.getByRole("textbox", { name: "Message composer" });
	const send = page.getByRole("button", { name: "Send message" });
	await composer.waitFor({ timeout: 15_000 });

	await composer.fill("Run [showcase] report");
	await send.click();

	await page.locator('[data-slot="tool-step-inline-diff"]').first().waitFor({ timeout: 30_000 });
	const diffText =
		(await page.locator('[data-slot="tool-step-inline-diff"]').first().textContent()) ?? "";
	expect(diffText).toContain("src/greeting.ts");
	expect(diffText).toContain("return 'hello world';");

	const toolSteps = await page.locator('[data-slot="tool-step"]').allTextContents();
	expect(toolSteps.join("\n")).toContain("Edited src/greeting.ts");
	expect(toolSteps.join("\n")).toContain("Showed “Isolated Harness Card”");

	await page.getByRole("heading", { name: "Harness Report" }).waitFor({ timeout: 20_000 });
	const transcriptTable = page
		.locator('[data-slot="response-text-block"] table[data-slot="md-table"]')
		.first();
	await transcriptTable.waitFor({ timeout: 15_000 });
	expect((await transcriptTable.textContent()) ?? "").toContain("claude");
	const codeBlock = page.locator('[data-slot="response-text-block"] pre code').first();
	await codeBlock.waitFor({ timeout: 15_000 });
	expect((await codeBlock.textContent()) ?? "").toContain("export const greeting");

	const artifactIframe = page
		.locator('[data-slot="response-html-render"] iframe[data-slot="artifact-iframe"]')
		.first();
	await artifactIframe.waitFor({ timeout: 20_000 });
	expect(await artifactIframe.getAttribute("sandbox")).toBe("");
	const artifactViewerCsp = await page
		.locator('[data-slot="response-html-render"] [data-slot="artifact-viewer"]')
		.first()
		.getAttribute("data-csp");
	expect(artifactViewerCsp ?? "").toContain("script-src 'none'");
	expect(artifactViewerCsp ?? "").not.toContain("script-src 'unsafe-inline'");
	expect(await artifactIframe.getAttribute("referrerpolicy")).toBe("no-referrer");

	const uiView = page.locator('[data-slot="response-ui-spec"] [data-slot="ui-spec-root"]');
	await uiView
		.locator('[data-slot="ui-spec-element"][data-ui-type="Metric"]')
		.getByText("Harnesses ready")
		.waitFor({ timeout: 20_000 });
	expect(await uiView.count()).toBe(1);

	const frameHandle = await artifactIframe.elementHandle();
	const artifactFrame = await frameHandle?.contentFrame();
	expect(artifactFrame).not.toBeNull();
	if (!artifactFrame) {
		throw new Error("Expected artifact iframe contentFrame");
	}
	await artifactFrame.locator("#isolated-card").waitFor({ timeout: 15_000 });
	expect((await artifactFrame.locator("#isolated-card").textContent()) ?? "").toContain(
		"Isolated Harness Card",
	);

	const isolation = await artifactFrame.evaluate(() => {
		let cookieBlocked = false;
		let cookieValue = "";
		try {
			cookieValue = document.cookie;
		} catch {
			cookieBlocked = true;
		}
		let storageBlocked = false;
		let storageValue: string | null = null;
		try {
			storageValue = window.localStorage.getItem("hudson_parent_storage");
		} catch {
			storageBlocked = true;
		}
		let parentDocBlocked = false;
		try {
			void window.parent.document.cookie;
		} catch {
			parentDocBlocked = true;
		}
		return {
			origin: window.origin,
			cookieBlocked,
			cookieValue,
			storageBlocked,
			storageValue,
			parentDocBlocked,
		};
	});
	expect(isolation.origin).toBe("null");
	expect(
		isolation.cookieBlocked || !isolation.cookieValue.includes("parent_only_cookie_sentinel"),
	).toBe(true);
	expect(
		isolation.storageBlocked || isolation.storageValue !== "parent_only_storage_sentinel",
	).toBe(true);
	expect(isolation.parentDocBlocked).toBe(true);

	await assertNoHorizontalOverflow(page, "desktop-thread-showcase");

	await host.call("rules.set", ownerRenderRule());

	await composer.fill("Please [render] the claude card.");
	await send.click();
	await navigateInApp(page, "/needs-you");
	await page.locator('[data-slot="inbox-subject"]').first().click({ timeout: 30_000 });
	await page.getByRole("button", { name: "Review request" }).click();
	await page.getByRole("button", { name: "Allow once", exact: true }).click();
	await navigateInApp(page, `/t/${threadId}`);
	await page
		.getByText("claude answered bridge rendered.", { exact: false })
		.first()
		.waitFor({ timeout: 30_000 });

	await composer.fill("Please [render] the denied card.");
	await send.click();
	await navigateInApp(page, "/needs-you");
	await page.locator('[data-slot="inbox-subject"]').first().click({ timeout: 30_000 });
	await page.getByRole("button", { name: "Review request" }).click();
	await page.getByRole("button", { name: "Decline", exact: true }).click();
	await navigateInApp(page, `/t/${threadId}`);
	await page
		.getByText("claude answered bridge refused:", { exact: false })
		.first()
		.waitFor({ timeout: 30_000 });

	const switched = await host.cli("harness", "switch", threadId, "codex", "--json");
	expect(switched.code).toBe(0);
	expect(JSON.parse(switched.stdout).appliesAt).toBe("next_load");
	await composer.fill("Follow up on Codex.");
	await send.click();
	await page.getByText("codex answered.", { exact: false }).first().waitFor({ timeout: 30_000 });

	await assertNoHorizontalOverflow(page, "desktop-post-approvals-and-switch");

	const sandboxEnv = {
		DEPLOYMENT_ORIGIN: "https://app.hudson.example",
		APPS_ORIGIN: "https://hudson-sandbox.net",
	};
	expect(
		appsSandboxWorker.fetch(new Request("https://app.hudson.example/html-frame.html"), sandboxEnv)
			.status,
	).toBe(404);
	const sandboxOrigin = sandboxEnv.APPS_ORIGIN;
	const sandboxPage = await context.newPage();
	clean.defer(() => sandboxPage.close());
	await sandboxPage.route("https://hudson-sandbox.net/**", async (route) => {
		const res = appsSandboxWorker.fetch(new Request(route.request().url()), sandboxEnv);
		const headersObj: Record<string, string> = {};
		res.headers.forEach((value, key) => {
			if (key.toLowerCase() !== "content-security-policy") headersObj[key] = value;
		});
		await route.fulfill({ status: res.status, headers: headersObj, body: await res.text() });
	});
	await sandboxPage.route("https://app.hudson.example/**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "text/html",
			body: '<!doctype html><html><body><iframe id="uj28-second-origin-frame" src="https://hudson-sandbox.net/html-frame.html" sandbox="allow-scripts allow-same-origin" style="width:320px;height:160px"></iframe></body></html>',
		});
	});
	await sandboxPage.goto("https://app.hudson.example/", { waitUntil: "domcontentloaded" });
	await context.addCookies([
		{
			name: "hudson_parent_cookie",
			value: "parent_only_cookie_sentinel",
			url: "https://app.hudson.example/",
		},
	]);
	await sandboxPage.evaluate((origin) => {
		window.localStorage.setItem("hudson_parent_storage", "parent_only_storage_sentinel");
		const win = window as unknown as { __uj28SandboxMsgs?: unknown[] };
		win.__uj28SandboxMsgs = [];
		window.addEventListener("message", (event) => {
			if (event.origin === origin) win.__uj28SandboxMsgs?.push(event.data);
		});
	}, sandboxOrigin);
	expect(await sandboxPage.evaluate(() => document.cookie)).toContain(
		"hudson_parent_cookie=parent_only_cookie_sentinel",
	);

	const secondOriginHandle = await sandboxPage.locator("#uj28-second-origin-frame").elementHandle();
	const secondOriginFrame = await secondOriginHandle?.contentFrame();
	expect(secondOriginFrame).not.toBeNull();
	if (!secondOriginFrame) {
		throw new Error("Expected second-origin iframe contentFrame");
	}
	await secondOriginFrame
		.locator("#hudson-html-frame")
		.waitFor({ state: "attached", timeout: 10_000 });
	await sandboxPage.evaluate((origin) => {
		const frame = document.getElementById("uj28-second-origin-frame") as HTMLIFrameElement;
		frame.contentWindow?.postMessage(
			{
				type: "hudson:render",
				nonce: "uj28-n1",
				html: '<script>window.__blockedScript=1</script><button id="sandbox-btn" data-hudson-action="ping">Ping</button>',
			},
			origin,
		);
	}, sandboxOrigin);
	await secondOriginFrame.locator("#sandbox-btn").waitFor({ timeout: 10_000 });
	expect(await secondOriginFrame.locator("#hudson-html-frame script").count()).toBe(0);

	const secondOriginIsolation = await secondOriginFrame.evaluate(() => {
		let parentDocBlocked = false;
		try {
			void window.parent.document.cookie;
		} catch {
			parentDocBlocked = true;
		}
		return {
			origin: window.origin,
			cookieHasParentSecret: document.cookie.includes("parent_only_cookie_sentinel"),
			storageHasParentSecret:
				window.localStorage.getItem("hudson_parent_storage") === "parent_only_storage_sentinel",
			parentDocBlocked,
		};
	});
	expect(secondOriginIsolation.origin).toBe(sandboxOrigin);
	expect(secondOriginIsolation.origin).not.toBe(sandboxEnv.DEPLOYMENT_ORIGIN);
	expect(secondOriginIsolation.cookieHasParentSecret).toBe(false);
	expect(secondOriginIsolation.storageHasParentSecret).toBe(false);
	expect(secondOriginIsolation.parentDocBlocked).toBe(true);

	await secondOriginFrame.locator("#sandbox-btn").click();
	await sandboxPage.waitForFunction(() => {
		const msgs = (window as unknown as { __uj28SandboxMsgs?: Record<string, unknown>[] })
			.__uj28SandboxMsgs;
		return Boolean(msgs?.some((msg) => msg?.type === "hudson:action" && msg?.action === "ping"));
	});

	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForTimeout(150);
	await page.getByRole("heading", { name: "Harness Report" }).waitFor();
	await assertNoHorizontalOverflow(page, "mobile-thread-390x844");

	await navigateInApp(page, "/needs-you");
	await page.waitForTimeout(150);
	await assertNoHorizontalOverflow(page, "mobile-needs-you-390x844");

	await navigateInApp(page, "/settings/models");
	await page.locator('[data-slot="host-screen"]').waitFor({ timeout: 15_000 });
	await assertNoHorizontalOverflow(page, "mobile-models-390x844");

	expect(pageErrors).toEqual([]);
}, 180_000);

test("GAP-018 Chromium: 5 Mermaid diagram types render without foreignObject and adversarial Markdown/KaTeX/Mermaid/ArtifactViewer fail safe", async () => {
	await using clean = new AsyncDisposableStack();
	const workDir = await mkdtemp(join(tmpdir(), "hh-gap018-chromium-"));
	clean.defer(() => rm(workDir, { recursive: true, force: true }));

	const elementsDir = resolve(import.meta.dir, "../../packages/elements");
	const elementsEntry = resolve(elementsDir, "src/index.ts");
	const browserHostEntry = Bun.resolveSync("@effect/ui/html/BrowserHost", elementsDir);
	const htmlEntry = Bun.resolveSync("@effect/ui/html/Html", elementsDir);
	const effectEntry = Bun.resolveSync("effect/Effect", elementsDir);
	const schemaEntry = Bun.resolveSync("effect/Schema", elementsDir);

	const entryFile = join(workDir, "entry.ts");
	const outDir = join(workDir, "dist");
	const harnessSource = [
		`import * as BrowserHost from ${JSON.stringify(browserHostEntry)};`,
		`import * as Html from ${JSON.stringify(htmlEntry)};`,
		`import * as Effect from ${JSON.stringify(effectEntry)};`,
		`import * as Schema from ${JSON.stringify(schemaEntry)};`,
		`import {`,
		`	ArtifactViewer,`,
		`	buildArtifactSrcdoc,`,
		`	MarkdownView,`,
		`	parseMarkdown,`,
		`	renderMath,`,
		`	sanitizeHtml,`,
		`	sanitizeMathHtml,`,
		`	sanitizeMermaidSvg,`,
		`} from ${JSON.stringify(elementsEntry)};`,
		`const md = [`,
		`	"$$",`,
		`	"\\\\frac{a}{b}",`,
		`	"$$",`,
		`	"",`,
		`	"\`\`\`mermaid",`,
		`	"flowchart TD; AlphaNode[Alpha] --> BetaNode[Beta];",`,
		`	"\`\`\`",`,
		`	"",`,
		`	"\`\`\`mermaid",`,
		`	"sequenceDiagram",`,
		`	"Alice->>Bob: HelloBob",`,
		`	"\`\`\`",`,
		`	"",`,
		`	"\`\`\`mermaid",`,
		`	"classDiagram",`,
		`	"class Animal {",`,
		`	"+String name",`,
		`	"+makeSound()",`,
		`	"}",`,
		`	"\`\`\`",`,
		`	"",`,
		`	"\`\`\`mermaid",`,
		`	"stateDiagram-v2",`,
		`	"[*] --> Still",`,
		`	"Still --> Moving: go",`,
		`	"\`\`\`",`,
		`	"",`,
		`	"\`\`\`mermaid",`,
		`	"erDiagram",`,
		`	"CUSTOMER ||--o{ ORDER : places",`,
		`	"\`\`\`",`,
		`].join("\\n");`,
		`const snap = parseMarkdown(md);`,
		`const Host = Html.component({`,
		`	name: "Gap018ChromiumHost",`,
		`	model: Schema.Null,`,
		`	message: Schema.String,`,
		`}).make({`,
		`	init: () => null,`,
		`	update: ($) => $.model,`,
		`	view: (h) => h.div.children(`,
		`		MarkdownView(h, { snapshot: snap, theme: "dark" }),`,
		`		ArtifactViewer(h, {`,
		`			viewerId: "gap018-chromium-art",`,
		`			title: "Chromium Artifact",`,
		`			revision: 1,`,
		`			html: "<h1 id=\\"safe-art\\">Safe Artifact</h1><script>window.__xss=9<\\/script><img src=x onerror=\\"window.__xss=10\\"><iframe srcdoc=\\"<script>window.__xss=11<\\/script>\\"></iframe>",`,
		`		}),`,
		`	),`,
		`});`,
		`async function run() {`,
		`	const cleanMxss = await sanitizeHtml('<noscript><p title="</noscript><img src=x onerror=\\'window.__xss=1\\'>"></p></noscript><p>Safe</p><p>{{7*7}} <%= 1 %> \${1+1}</p>');`,
		`	const cleanSvg = await sanitizeMermaidSvg('<svg viewBox="0 0 200 80" onload="window.__xss=2"><style>body{display:none}</style><g><foreignObject><div>Alpha<script>window.__xss=3<\\/script></div></foreignObject></g><g><text onclick="window.__xss=4"><tspan>Beta</tspan></text></g></svg>');`,
		`	const mathOut = await renderMath("\\\\frac{a}{b}", true);`,
		`	const cleanMath = await sanitizeMathHtml(mathOut.html + '<script>window.__xss=5<\\/script>');`,
		`	const srcdocOut = await buildArtifactSrcdoc('<h1>Ready</h1><script>window.__xss=6<\\/script>', 'dark');`,
		`	const root = document.getElementById("root")!;`,
		`	await Effect.runPromise(Effect.scoped(Effect.gen(function* () {`,
		`		yield* BrowserHost.mountEffect(Host, {}, root);`,
		`		(window as unknown as { __gap018Probes?: unknown }).__gap018Probes = { cleanMxss, cleanSvg, mathOut, cleanMath, srcdocOut };`,
		`		yield* Effect.never;`,
		`	})));`,
		`}`,
		`void run();`,
	].join("\n");
	await writeFile(entryFile, harnessSource, "utf8");

	const build = await Bun.build({
		entrypoints: [entryFile],
		outdir: outDir,
		splitting: true,
		format: "esm",
		target: "browser",
	});
	expect(build.success).toBe(true);

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	clean.defer(() => context.close());
	const page = await context.newPage();
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.route("https://gap018.hudson.local/**", async (route) => {
		const url = new URL(route.request().url());
		if (url.pathname === "/" || url.pathname === "/index.html") {
			await route.fulfill({
				status: 200,
				contentType: "text/html",
				body: '<!doctype html><html><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>',
			});
			return;
		}
		const rel = url.pathname.replace(/^\/+/, "");
		const targetPath = join(outDir, rel);
		try {
			const bytes = await readFile(targetPath);
			const ext = extname(targetPath);
			const contentType =
				ext === ".js"
					? "text/javascript; charset=utf-8"
					: ext === ".css"
						? "text/css; charset=utf-8"
						: "application/octet-stream";
			await route.fulfill({ status: 200, contentType, body: bytes });
		} catch {
			await route.fulfill({ status: 404, body: "Not found" });
		}
	});

	await page.goto("https://gap018.hudson.local/", { waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		() => (window as unknown as { __gap018Probes?: unknown }).__gap018Probes !== undefined,
		undefined,
		{ timeout: 20_000 },
	);

	await page.waitForFunction(
		() =>
			document.querySelectorAll('[data-slot="md-mermaid-block"][data-engine="mermaid"] svg')
				.length === 5,
		undefined,
		{ timeout: 30_000 },
	);
	await page.locator('[data-slot="md-math-block"][data-engine="katex"] .katex').waitFor({
		timeout: 15_000,
	});

	const mermaidCount = await page.locator('[data-slot="md-mermaid-block"]').count();
	expect(mermaidCount).toBe(5);
	expect(await page.locator('[data-slot="md-mermaid-block"] foreignObject').count()).toBe(0);
	const allMermaidText = (
		await page.locator('[data-slot="md-mermaid-block"]').allTextContents()
	).join("\n");
	for (const label of [
		"Alpha",
		"Beta",
		"Alice",
		"Bob",
		"HelloBob",
		"Animal",
		"makeSound",
		"Still",
		"Moving",
		"CUSTOMER",
		"ORDER",
		"places",
	]) {
		expect(allMermaidText).toContain(label);
	}

	expect(await page.locator('[data-slot="md-math-block"] math').count()).toBeGreaterThan(0);
	expect(await page.locator('[data-slot="md-math-block"] mfrac').count()).toBeGreaterThan(0);

	const probes = await page.evaluate(
		() =>
			(
				window as unknown as {
					__gap018Probes: {
						cleanMxss: string;
						cleanSvg: string;
						mathOut: { engine: string; html: string };
						cleanMath: string;
						srcdocOut: string;
					};
					__xss?: unknown;
				}
			).__gap018Probes,
	);
	expect(probes.cleanMxss).toContain("Safe");
	expect(probes.cleanMxss).not.toContain("<img");
	expect(probes.cleanMxss).not.toContain("onerror");
	expect(probes.cleanMxss).not.toContain("{{7*7}}");
	expect(probes.cleanMxss).not.toContain("<%= 1 %>");
	expect(probes.cleanMxss).not.toContain(`$${"{1+1}"}`);

	expect(probes.cleanSvg).toContain("<svg");
	expect(probes.cleanSvg).toContain("Beta");
	expect(probes.cleanSvg).not.toContain("<style");
	expect(probes.cleanSvg).not.toContain("<foreignObject");
	expect(probes.cleanSvg).not.toContain("Alpha");
	expect(probes.cleanSvg).not.toContain("<script");
	expect(probes.cleanSvg).not.toContain("onload");
	expect(probes.cleanSvg).not.toContain("onclick");

	expect(probes.mathOut.engine).toBe("katex");
	expect(probes.cleanMath).toContain("<mfrac");
	expect(probes.cleanMath).not.toContain("<script");

	expect(probes.srcdocOut).toContain("script-src 'none'");
	expect(probes.srcdocOut).not.toContain("script-src 'unsafe-inline'");
	expect(probes.srcdocOut).toContain("<h1>Ready</h1>");
	expect(probes.srcdocOut).not.toContain("<script");

	const artIframe = page.locator('[data-slot="artifact-iframe"]');
	await artIframe.waitFor({ timeout: 15_000 });
	expect(await artIframe.getAttribute("sandbox")).toBe("");
	await page.waitForFunction(
		() => {
			const el = document.querySelector('[data-slot="artifact-iframe"]');
			return (el?.getAttribute("srcdoc") ?? "").includes("Safe Artifact");
		},
		undefined,
		{ timeout: 15_000 },
	);
	const artSrcdoc = (await artIframe.getAttribute("srcdoc")) ?? "";
	expect(artSrcdoc).toContain("script-src 'none'");
	expect(artSrcdoc).not.toContain("script-src 'unsafe-inline'");
	expect(artSrcdoc).not.toContain("<script");
	expect(artSrcdoc).not.toContain("onerror");
	expect(artSrcdoc).not.toContain("<iframe");

	const artHandle = await artIframe.elementHandle();
	const artFrame = await artHandle?.contentFrame();
	expect(artFrame).not.toBeNull();
	if (artFrame === null || artFrame === undefined) {
		throw new Error("Expected ArtifactViewer contentFrame");
	}
	await artFrame.locator("#safe-art").waitFor({ timeout: 10_000 });
	expect((await artFrame.locator("#safe-art").textContent()) ?? "").toBe("Safe Artifact");
	expect(
		await artFrame.evaluate(() => (window as unknown as { __xss?: unknown }).__xss),
	).toBeUndefined();
	expect(
		await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss),
	).toBeUndefined();
	expect(pageErrors).toEqual([]);
}, 120_000);
