import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import { minifyCss } from "@hudson/shared/css";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Scope from "effect/Scope";
import threadLayoutCss from "../thread-layout.css" with { type: "text" };
import { createHudsonAppController } from "./controller.ts";
import { HudsonAppRoot } from "./root.ts";
import { AppRootMsg } from "./root-messages.ts";
import shellCss from "./shell.css" with { type: "text" };
import type {
	CreateHudsonAppControllerOptions,
	HudsonAppController,
	HudsonAppSsrResult,
	MountedHudsonApp,
} from "./types.ts";

const THREAD_LAYOUT_STYLE_ATTR = "data-hudson-thread-layout";
const THREAD_LAYOUT_STYLE_SELECTOR = `style[${THREAD_LAYOUT_STYLE_ATTR}="1"]`;
const MINIFIED_THREAD_LAYOUT_CSS = minifyCss(`${threadLayoutCss}\n${shellCss}`);
const threadLayoutMounts = new WeakMap<
	Document,
	{ count: number; owned: boolean; style: HTMLStyleElement }
>();

export function mountHudsonApp(
	container: HTMLElement,
	options: CreateHudsonAppControllerOptions & {
		readonly controller?: HudsonAppController;
	} = {},
): Effect.Effect<MountedHudsonApp> {
	return Effect.gen(function* () {
		const controller =
			options.controller ??
			(yield* createHudsonAppController({
				...options,
				ssrMode: false,
				rootDocument: options.rootDocument ?? container.ownerDocument,
			}));
		const mountScope = yield* Scope.make();
		const doc = container.ownerDocument;
		const head = doc.head ?? doc.documentElement;
		const hostWindow =
			doc.defaultView ?? (typeof globalThis.window !== "undefined" ? globalThis.window : null);
		const mark = (el: Element | null, a: string, on: unknown) =>
			el && (on ? el.setAttribute(a, "1") : el.removeAttribute(a));
		const q = (s: string, r: ParentNode = container) => r.querySelector(`[data-slot="${s}"]`);
		const syncAttrs = () => {
			const shell = q("hudson-app-shell");
			if (shell) {
				mark(shell, "data-has-notice", q("deployment-notice-host", shell));
				mark(shell, "data-has-signin", q("openai-signin-banner", shell));
				mark(shell, "data-has-thread-screen", q("thread-screen", shell));
			}
			const dock = q("inbox-dock");
			if (dock) {
				const tools = q("inbox-dock-tools", dock);
				mark(dock, "data-no-primary", !q("inbox-primary", dock));
				mark(dock, "data-dock-expanded", dock.querySelector('[aria-expanded="true"]'));
				mark(dock, "data-has-dock-link", tools && q("inbox-link", tools));
				mark(dock, "data-no-dock-tools", !tools);
			}
		};
		const onFocus = (e: Event) => {
			const dock = q("inbox-dock");
			if (dock)
				mark(dock, "data-dock-kbd", e.type === "focusin" && dock.querySelector(":focus-visible"));
		};
		yield* Effect.acquireRelease(
			Effect.sync(() => {
				const entry = threadLayoutMounts.get(doc);
				const found = entry?.style.isConnected
					? entry.style
					: doc.querySelector<HTMLStyleElement>(THREAD_LAYOUT_STYLE_SELECTOR);
				const style = found ?? doc.createElement("style");
				if (!found) {
					style.setAttribute(THREAD_LAYOUT_STYLE_ATTR, "1");
					style.textContent = MINIFIED_THREAD_LAYOUT_CSS;
				}
				if (head && style.parentNode !== head) head.append(style);
				if (entry && found === entry.style) entry.count += 1;
				else threadLayoutMounts.set(doc, { count: 1, owned: !found, style });
				const detach = hostWindow ? controller.attachBrowserWindow(hostWindow) : null;
				const ObserverCtor = hostWindow?.MutationObserver ?? globalThis.MutationObserver;
				const ac = new AbortController();
				const mo = typeof ObserverCtor === "function" ? new ObserverCtor(syncAttrs) : null;
				mo?.observe(container, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: ["aria-expanded"],
				});
				for (const ev of ["focusin", "focusout"] as const)
					container.addEventListener?.(ev, onFocus, { signal: ac.signal });
				return { detach, mo, ac };
			}),
			({ detach, mo, ac }) =>
				Effect.sync(() => {
					mo?.disconnect();
					ac.abort();
					detach?.();
					const entry = threadLayoutMounts.get(doc);
					if (entry && --entry.count <= 0) {
						threadLayoutMounts.delete(doc);
						if (entry.owned) entry.style.remove();
					}
				}),
		).pipe(Effect.provideService(Scope.Scope, mountScope));
		const envLayer = Layer.mergeAll(
			Layer.succeed(AtomRegistry.AtomRegistry, controller.atomRegistry),
			controller.toasterLayer,
		);
		const root = yield* BrowserHost.mountEffect(
			HudsonAppRoot,
			{ controllerId: controller.controllerId },
			container,
			{ key: options.windowId ?? controller.controllerId },
		).pipe(Effect.provide(envLayer), Effect.provideService(Scope.Scope, mountScope));

		mark(doc.body, "data-hudson-shell", true);
		syncAttrs();

		const href = () => hostWindow?.location?.href ?? "";
		let refreshQueued = false;
		let throttled = false;
		let disposed = false;
		let lastHref = href();
		let cancelScheduled: (() => void) | null = null;
		const defer = (fn: () => void): (() => void) | null => {
			if (doc.visibilityState === "hidden") {
				const id = setTimeout(fn, 250);
				return () => clearTimeout(id);
			}
			const raf = hostWindow?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
			if (typeof raf === "function") {
				const id = raf(fn);
				return () => (hostWindow?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame)?.(id);
			}
			queueMicrotask(fn);
			return null;
		};
		const refresh = () => {
			cancelScheduled?.();
			cancelScheduled = null;
			refreshQueued = false;
			if (!disposed) {
				lastHref = href();
				root.send(AppRootMsg.Refresh());
				syncAttrs();
			}
		};
		const scheduleRefresh = () => {
			if (disposed) return;
			if (href() !== lastHref) return refresh();
			if (refreshQueued) return;
			refreshQueued = true;
			if (!throttled) {
				throttled = true;
				return queueMicrotask(() => {
					if (!disposed) {
						refresh();
						defer(() => {
							throttled = false;
						});
					}
				});
			}
			cancelScheduled = defer(refresh);
		};
		const unsubscribe = controller.subscribe(scheduleRefresh);

		return {
			controller,
			mountEl: container,
			refresh,
			dispose: () =>
				Effect.gen(function* () {
					disposed = true;
					cancelScheduled?.();
					unsubscribe();
					yield* Scope.close(mountScope, Exit.void);
					mark(doc.body, "data-hudson-shell", q("hudson-app-shell", doc));
					if (options.controller === undefined) yield* controller.dispose();
				}),
		};
	});
}

export function renderHudsonAppSsr(
	options: CreateHudsonAppControllerOptions = {},
): Effect.Effect<HudsonAppSsrResult> {
	return Effect.gen(function* () {
		// invariant(BP05-2.3/B1): SSR always boots with ClientBootGate locked in ssrMode so private row bodies, drafts, and share query payloads never serialize
		const controller = yield* createHudsonAppController({
			...options,
			ssrMode: true,
		});
		const envLayer = Layer.mergeAll(
			Layer.succeed(AtomRegistry.AtomRegistry, controller.atomRegistry),
			controller.toasterLayer,
		);
		const rendered = yield* HtmlServer.renderToHtml(HudsonAppRoot, {
			controllerId: controller.controllerId,
		}).pipe(Effect.provide(envLayer));
		const historyState = controller.getSanitizedHistoryState();
		const serializedState = HtmlServer.serializeState(rendered.state);
		yield* controller.dispose();
		return {
			html: `<style ${THREAD_LAYOUT_STYLE_ATTR}="1">${MINIFIED_THREAD_LAYOUT_CSS}</style>${rendered.html}`,
			serializedState,
			historyState,
			failures: rendered.failures,
		};
	});
}
