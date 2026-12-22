import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as Effect from "effect/Effect";
import { chromium, type Page } from "playwright";

const REPO = resolve(import.meta.dir, "../..");
const APP_DIR = resolve(REPO, "packages/app");

interface Wave1MountedController {
	readonly hydrateClient: () => Effect.Effect<void>;
	readonly navigate: (href: string) => Effect.Effect<void>;
	readonly dispatchWorkbenchAction: (action: Record<string, unknown>) => void;
	readonly placeThreadWithUndo: (
		threadId: string,
		target: "active" | "backlog" | "retired",
	) => Effect.Effect<void>;
	readonly undoThreadPlacement: () => Effect.Effect<void>;
	readonly createDebugThread: () => Effect.Effect<string>;
	readonly handleSplitKey: (role: "inspector" | "bottom", key: string) => void;
	readonly getState: () => { readonly workspace: { readonly activeThreadId: string | null } };
}

interface Wave1BrowserBridge {
	readonly Effect: typeof Effect;
	readonly renderView: (
		el: HTMLElement,
		build: (h: unknown) => unknown,
	) => Promise<() => Promise<void>>;
	readonly mountHudsonApp: (
		el: HTMLElement,
		opts: Record<string, unknown>,
	) => Effect.Effect<{
		readonly controller: Wave1MountedController;
		readonly dispose: () => Effect.Effect<void>;
	}>;
	readonly createThreadViewData: (opts: Record<string, unknown>) => unknown;
	readonly AnalyticsView: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly DailyView: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly MilestoneEditor: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly DecisionDockView: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly visibleDockRows: (items: readonly unknown[]) => readonly unknown[];
	readonly OrphanDraftsView: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly creativeCanvasBar: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly OnboardingWizardView: (h: unknown, p: Record<string, unknown>) => unknown;
	readonly filterTabSearchItems: (
		q: string,
		m: "tabs" | "quick-open",
		o: readonly unknown[],
		c: readonly unknown[],
		f: readonly unknown[],
	) => readonly unknown[];
	readonly TabSearchModal: (h: unknown, p: Record<string, unknown>) => unknown;
}

declare global {
	interface Window {
		__w1: Wave1BrowserBridge;
	}
}

export async function openWave1Browser(
	stack: AsyncDisposableStack,
	initialPathname = "/needs-you",
): Promise<{ readonly page: Page; readonly url: string; readonly pageErrors: string[] }> {
	const dir = await mkdtemp(join(tmpdir(), "hh-wave1-browser-"));
	stack.defer(() => rm(dir, { recursive: true, force: true }));
	const entryPath = join(dir, "entry.ts");
	const globalsCss = (
		await readFile(resolve(REPO, "packages/ui/src/styles/globals.css"), "utf8")
	).replace(/url\([^)]+\)/gu, 'url("data:,")');
	const shellCss = await readFile(resolve(REPO, "packages/app/src/shell/shell.css"), "utf8");

	const entryCode = `
import * as BrowserHost from "${Bun.resolveSync("@effect/ui/html/BrowserHost", APP_DIR)}";
import * as Html from "${Bun.resolveSync("@effect/ui/html/Html", APP_DIR)}";
import * as Effect from "${Bun.resolveSync("effect/Effect", APP_DIR)}";
import * as Exit from "${Bun.resolveSync("effect/Exit", APP_DIR)}";
import * as Schema from "${Bun.resolveSync("effect/Schema", APP_DIR)}";
import * as Scope from "${Bun.resolveSync("effect/Scope", APP_DIR)}";
import { mountHudsonApp, createThreadViewData } from "${resolve(REPO, "packages/app/src/index.ts")}";
import { AnalyticsView } from "${resolve(REPO, "packages/app/src/analytics.ts")}";
import { DailyView } from "${resolve(REPO, "packages/app/src/daily.ts")}";
import { MilestoneEditor } from "${resolve(REPO, "packages/app/src/document/milestones.ts")}";
import { DecisionDockView, visibleDockRows } from "${resolve(REPO, "packages/app/src/inbox/decision-dock.ts")}";
import { OrphanDraftsView } from "${resolve(REPO, "packages/app/src/orphan-drafts.ts")}";
import { creativeCanvasBar } from "${resolve(REPO, "packages/app/src/studio/creative-canvas.ts")}";
import { OnboardingWizardView } from "${resolve(REPO, "packages/app/src/workspace-views/onboarding.ts")}";
import { filterTabSearchItems, TabSearchModal } from "${resolve(REPO, "packages/elements/src/tab-search.ts")}";

const mountedCleanups = new WeakMap<HTMLElement, () => Promise<void>>();

async function renderView(el: HTMLElement, build: (h: unknown) => unknown) {
	const prev = mountedCleanups.get(el);
	if (prev) {
		mountedCleanups.delete(el);
		await prev();
	}
	el.innerHTML = "";
	const Comp = Html.component({
		name: "Wave1View",
		model: Schema.Null,
		message: Schema.String,
	}).make({
		init: () => null,
		update: ($) => $.model,
		view: (h) => build(h) as never,
	});
	const scope = Effect.runSync(Scope.make());
	await Effect.runPromise(BrowserHost.mountEffect(Comp, {}, el).pipe(Scope.provide(scope)));
	let closed = false;
	const cleanup = async () => {
		if (closed) return;
		closed = true;
		if (mountedCleanups.get(el) === cleanup) mountedCleanups.delete(el);
		await Effect.runPromise(Scope.close(scope, Exit.void));
	};
	mountedCleanups.set(el, cleanup);
	return cleanup;
}

Object.assign(window, {
	__w1: {
		Effect,
		renderView,
		mountHudsonApp,
		createThreadViewData,
		AnalyticsView,
		DailyView,
		MilestoneEditor,
		DecisionDockView,
		visibleDockRows,
		OrphanDraftsView,
		creativeCanvasBar,
		OnboardingWizardView,
		filterTabSearchItems,
		TabSearchModal,
	},
});
`;
	await writeFile(entryPath, entryCode, "utf8");
	const built = await Bun.build({
		entrypoints: [entryPath],
		root: REPO,
		target: "browser",
		format: "esm",
		minify: false,
	});
	if (!built.success) {
		throw new Error(`Wave 1 browser bundle failed: ${built.logs.map((l) => l.message).join("\n")}`);
	}
	const jsArtifact = built.outputs.find((o) => o.path.endsWith(".js"));
	if (!jsArtifact) throw new Error("Missing bundled entry script");
	const jsText = await jsArtifact.text();

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === "/entry.js") {
				return new Response(jsText, {
					headers: { "content-type": "application/javascript; charset=utf-8" },
				});
			}
			if (path === "/styles.css") {
				return new Response(`${globalsCss}\n${shellCss}`, {
					headers: { "content-type": "text/css; charset=utf-8" },
				});
			}
			return new Response(
				`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head><body><div id="app"></div><script type="module" src="/entry.js"></script></body></html>`,
				{ headers: { "content-type": "text/html; charset=utf-8" } },
			);
		},
	});
	stack.defer(() => server.stop(true));

	const browser = await chromium.launch();
	stack.defer(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	const pageErrors: string[] = [];
	page.on("pageerror", (err) => pageErrors.push(err.message));
	page.on("console", (msg) => {
		if (msg.type() === "error") pageErrors.push(msg.text());
	});
	const url = `${server.url.origin}${initialPathname}`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => Boolean(window.__w1));
	return { page, url, pageErrors };
}
