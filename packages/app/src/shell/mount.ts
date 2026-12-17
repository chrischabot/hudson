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
		yield* Effect.acquireRelease(
			Effect.sync(() => {
				const doc = container.ownerDocument;
				const head = doc.head ?? doc.documentElement;
				const existingEntry = threadLayoutMounts.get(doc);
				if (existingEntry?.style.isConnected) {
					if (head && existingEntry.style.parentNode !== head) {
						head.append(existingEntry.style);
					}
					existingEntry.count += 1;
					return doc;
				}
				const existingStyle =
					head?.querySelector<HTMLStyleElement>(THREAD_LAYOUT_STYLE_SELECTOR) ??
					doc.querySelector<HTMLStyleElement>(THREAD_LAYOUT_STYLE_SELECTOR);
				if (existingStyle) {
					if (head && existingStyle.parentNode !== head) {
						head.append(existingStyle);
					}
					threadLayoutMounts.set(doc, { count: 1, owned: false, style: existingStyle });
					return doc;
				}
				const style = doc.createElement("style");
				style.setAttribute(THREAD_LAYOUT_STYLE_ATTR, "1");
				style.textContent = MINIFIED_THREAD_LAYOUT_CSS;
				head?.append(style);
				threadLayoutMounts.set(doc, { count: 1, owned: true, style });
				return doc;
			}),
			(doc) =>
				Effect.sync(() => {
					const entry = threadLayoutMounts.get(doc);
					if (!entry) return;
					entry.count -= 1;
					if (entry.count <= 0) {
						threadLayoutMounts.delete(doc);
						if (entry.owned) entry.style.remove();
					}
				}),
		).pipe(Effect.provideService(Scope.Scope, mountScope));
		const hostWindow =
			container.ownerDocument.defaultView ??
			(typeof globalThis.window !== "undefined" ? globalThis.window : null);
		if (hostWindow !== null) {
			yield* Effect.acquireRelease(
				Effect.sync(() => controller.attachBrowserWindow(hostWindow)),
				(detach) => Effect.sync(detach),
			).pipe(Effect.provideService(Scope.Scope, mountScope));
		}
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

		const refresh = () => {
			root.send(AppRootMsg.Refresh());
		};
		const unsubscribe = controller.subscribe(refresh);

		return {
			controller,
			mountEl: container,
			refresh,
			dispose: () =>
				Effect.gen(function* () {
					unsubscribe();
					yield* Scope.close(mountScope, Exit.void);
					if (options.controller === undefined) {
						yield* controller.dispose();
					}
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
