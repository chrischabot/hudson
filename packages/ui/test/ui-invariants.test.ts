import { describe, expect, test } from "bun:test";
import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import * as HtmlLocator from "@effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "@effect/ui/html/testing/HtmlScene";
import * as Ssr from "@effect/ui/html/testing/Ssr";
import * as TestHtmlHost from "@effect/ui/html/testing/TestHtmlHost";
import * as TestHost from "@effect/ui/testing/TestHost";
import * as UiSchema from "@effect/ui/UiSchema";
import { hudsonUiComponentNames } from "@hudson/shared/ui-catalog";
import {
	HUDSON_CATALOG_COMPONENT_COUNT,
	ShowcaseEvents,
	UI_SPEC_CASES,
	UiSpecShowcase,
} from "@hudson/ui/ui-spec-showcase";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import { Window } from "happy-dom";
import {
	AlertDialog,
	arbitrateEscapeKey,
	CompactDrawer,
	ConnectedViewerHost,
	ContextMenu,
	commitSidebarWidth,
	commitSplitUserResize,
	computeCompactBackdropOpacity,
	computeCompactExitDurationMs,
	computeRubberBand,
	computeSwipeVelocity,
	contrastRatio,
	createCompactDrawerGestureController,
	createConnectedViewerHost,
	createFocusGuardController,
	createMessageScrollerController,
	createOverlayBackCoordinator,
	createRowHeightCache,
	createSidebarState,
	createSplitPanelState,
	createToastController,
	DARK_TOKENS,
	Dialog,
	Drawer,
	DropdownMenu,
	FOCUS_GUARD_LABELS,
	getOverlayBackCoordinator,
	HudsonToasterWithRelay,
	handleNestedIframeFocusBoundary,
	handleSidebarResizeKeydown,
	handleSplitKeydown,
	ICON_NAMES,
	LIGHT_TOKENS,
	MESSAGE_SCROLLER_HEIGHT_CACHE_MAX,
	MESSAGE_SCROLLER_RESTORE_NEIGHBORS,
	MessageScroller,
	QuestionnaireView,
	ResizableSplitPanel,
	reconcileSidebarViewport,
	reconcileSplitViewport,
	renderIcon,
	resolveInspectorDockOpen,
	resolveSidebarMode,
	restoreFocusWithFallback,
	type ScrollerRowDescriptor,
	Sheet,
	SIDEBAR_MAIN_FLOOR_PX,
	Sidebar,
	SkeletonRow,
	SPLIT_PANEL_DEFAULTS,
	sampleCompactSwipe,
	shouldDismissCompactSwipe,
	shouldStartToastSwipe,
	TOAST_DEFAULT_TIMEOUT_MS,
	TOAST_MAX_VISIBLE,
	ToastService,
	ToggleGroup,
	themeColorForMode,
	toastLiveRegionFor,
	trapFocusInContainer,
} from "../src/index.ts";

function withHappyDom<T>(fn: (win: Window, doc: Document) => T): T {
	const win = new Window({ url: "https://hudson.local/" });
	const prevWindow = globalThis.window;
	const prevDocument = globalThis.document;
	const prevHTMLElement = globalThis.HTMLElement;
	const prevElement = globalThis.Element;
	const prevNode = globalThis.Node;
	const prevKeyboardEvent = globalThis.KeyboardEvent;
	const prevEvent = globalThis.Event;
	const prevCustomEvent = globalThis.CustomEvent;
	const prevMutationObserver = globalThis.MutationObserver;
	Object.assign(globalThis, {
		window: win,
		document: win.document,
		HTMLElement: win.HTMLElement,
		Element: win.Element,
		Node: win.Node,
		KeyboardEvent: win.KeyboardEvent,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		MutationObserver: win.MutationObserver,
	});
	try {
		return fn(win, win.document as unknown as Document);
	} finally {
		Object.assign(globalThis, {
			window: prevWindow,
			document: prevDocument,
			HTMLElement: prevHTMLElement,
			Element: prevElement,
			Node: prevNode,
			KeyboardEvent: prevKeyboardEvent,
			Event: prevEvent,
			CustomEvent: prevCustomEvent,
			MutationObserver: prevMutationObserver,
		});
		void win.happyDOM.close();
	}
}

const flushMount = Effect.promise(
	() =>
		new Promise<void>((resolveTick) => {
			setTimeout(resolveTick, 20);
		}),
);

const shows = (app: Element, selector: string, present: boolean) =>
	Effect.promise(async () => {
		const deadline = performance.now() + 10_000;
		while (Boolean(app.querySelector(selector)) !== present) {
			if (performance.now() > deadline)
				throw new Error(`${selector} ${present ? "never appeared" : "never went away"}`);
			await Bun.sleep(5);
		}
	});

async function withHappyDomAsync<T>(fn: (win: Window, doc: Document) => Promise<T>): Promise<T> {
	const win = new Window({ url: "https://hudson.local/" });
	const keys = [
		"window",
		"document",
		"CSS",
		"HTMLElement",
		"Element",
		"Node",
		"SVGElement",
		"HTMLButtonElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"KeyboardEvent",
		"PointerEvent",
		"MouseEvent",
		"FocusEvent",
		"Event",
		"CustomEvent",
		"MutationObserver",
		"DOMParser",
		"Comment",
		"Text",
		"DocumentFragment",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
	] as const;
	const g = globalThis as Record<string, unknown>;
	const w = win as unknown as Record<string, unknown>;
	const prev = new Map<string, unknown>();
	for (const key of keys) {
		prev.set(key, g[key]);
		if (key === "window") {
			g[key] = win;
		} else if (key === "CSS") {
			g[key] = w[key] ?? {
				escape: (value: string) => value.replace(/([^\w-])/g, "\\$1"),
			};
		} else if (key === "requestAnimationFrame") {
			g[key] = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0);
		} else if (key === "cancelAnimationFrame") {
			g[key] = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
		} else if (w[key] !== undefined) {
			g[key] = w[key];
		}
	}
	try {
		return await fn(win, win.document as unknown as Document);
	} finally {
		for (const key of keys) {
			g[key] = prev.get(key);
		}
		await win.happyDOM.close();
	}
}

describe("DESIGN.md tokens, stylesheet, and static SVG icons", () => {
	test("reference light and dark palettes with readable attention states", () => {
		expect(LIGHT_TOKENS.background).toBe("#ffffff");
		expect(LIGHT_TOKENS.sidebar).toBe("#ececec");
		expect(LIGHT_TOKENS.card).toBe("#f8f8f8");
		expect(LIGHT_TOKENS.popover).toBe("#ffffff");
		expect(LIGHT_TOKENS.salver).toBe("#ffffff");
		expect(LIGHT_TOKENS.brandBrass).toBe("#805400");
		expect(LIGHT_TOKENS.brandBaize).toBe("#185eaa");

		expect(DARK_TOKENS.background).toBe("#191919");
		expect(DARK_TOKENS.sidebar).toBe("#262626");
		expect(DARK_TOKENS.card).toBe("#252525");
		expect(DARK_TOKENS.popover).toBe("#1f1f1f");
		expect(DARK_TOKENS.salver).toBe("#1f1f1f");
		expect(DARK_TOKENS.brandBrass).toBe("#f0c674");
		expect(DARK_TOKENS.brandBaize).toBe("#8ebeff");

		expect(themeColorForMode("light")).toBe("#ffffff");
		expect(themeColorForMode("dark")).toBe("#191919");

		expect(contrastRatio(LIGHT_TOKENS.brandBrass, LIGHT_TOKENS.background)).toBeGreaterThanOrEqual(
			4.5,
		);
		expect(contrastRatio(LIGHT_TOKENS.brandBrass, LIGHT_TOKENS.sidebar)).toBeGreaterThanOrEqual(
			4.5,
		);
		expect(contrastRatio(DARK_TOKENS.brandBrass, DARK_TOKENS.background)).toBeGreaterThanOrEqual(
			4.5,
		);
		expect(contrastRatio(DARK_TOKENS.brandBrass, DARK_TOKENS.sidebar)).toBeGreaterThanOrEqual(4.5);
	});

	test("static SVG icon registry renders crisp decorative and named controls with RTL mirror", async () => {
		const IconHost = Html.component({
			name: "IconHost",
			model: Schema.Null,
			message: Schema.Never,
		}).make({
			init: () => null,
			update: ($) => $.model,
			view: (h) =>
				h.div(
					renderIcon(h, "bell", { size: 18 }),
					renderIcon(h, "chevron-right", { label: "Next step" }),
				),
		});
		const { html } = await Effect.runPromise(HtmlServer.renderToHtml(IconHost, {}));
		expect(ICON_NAMES.length).toBeGreaterThanOrEqual(35);
		expect(html).toContain('viewBox="0 0 24 24"');
		expect(html).toContain('stroke="currentColor"');
		expect(html).toContain('data-icon="bell"');
		expect(html).toContain('aria-hidden="true"');
		expect(html).toContain('data-icon="chevron-right"');
		expect(html).toContain('data-rtl-mirror="true"');
		expect(html).toContain('role="img"');
		expect(html).toContain('aria-label="Next step"');
	});
});

describe("30-case ui-spec registry, SSR/hydration, and interactive actions", () => {
	test("all 30 UI_SPEC_CASES match hudsonUiComponentNames 1-to-1 and render cleanly on the server", async () => {
		expect(UI_SPEC_CASES).toHaveLength(30);
		expect(HUDSON_CATALOG_COMPONENT_COUNT).toBe(30);
		expect(new Set(UI_SPEC_CASES.map((entry) => entry.id)).size).toBe(30);
		expect(UI_SPEC_CASES.map((entry) => entry.widget)).toEqual([...hudsonUiComponentNames]);

		const { html } = await Effect.runPromise(HtmlServer.renderToHtml(UiSpecShowcase, {}));
		for (const entry of UI_SPEC_CASES) {
			expect(html).toContain(`data-case-id="${entry.id}"`);
			expect(html).toContain(`data-widget="${entry.widget}"`);
		}
		expect(html).toContain('data-surface="salver"');
		expect(html).toContain('data-surface="foam"');
		expect(html).toContain('data-slot="ui-chart"');
		expect(html).toContain('data-slot="ui-stage-track"');
		expect(html).toContain('data-slot="ui-gauge"');
		expect(html).toContain('data-slot="ui-provenance-footer"');

		const PrimitivesCheck = Html.component({
			name: "PrimitivesCheck",
			model: Schema.Null,
			message: Schema.Never,
		}).make({
			init: () => null,
			update: ($) => $.model,
			view: (h) =>
				h.div(
					ToggleGroup(h, {
						key: "tg",
						ariaLabel: "Diff mode",
						value: ["split"],
						items: [
							{ value: "split", label: "Split" },
							{ value: "unified", label: "Unified" },
						],
					}),
					SkeletonRow(h, { lines: 2, showAvatar: true }),
					ResizableSplitPanel(h, {
						role: "inspector",
						state: createSplitPanelState(400, 1200, SPLIT_PANEL_DEFAULTS.inspector),
						primary: h.div.children("Primary"),
						secondary: h.div.children("Secondary"),
					}),
				),
		});
		const primitivesHtml = (await Effect.runPromise(HtmlServer.renderToHtml(PrimitivesCheck, {})))
			.html;
		expect(primitivesHtml).toContain("data-baize-door");
		expect(primitivesHtml).toContain('data-slot="toggle-group"');
		expect(primitivesHtml).toContain('data-slot="skeleton-row"');
	});

	test("SSR and client hydration agree on UiSpecShowcase inside happy-dom", async () => {
		await withHappyDomAsync(async () => {
			const result = await Effect.runPromise(
				Ssr.ssr(UiSpecShowcase, { caseId: "Card" }).pipe(
					Effect.scoped,
					Effect.provide(Layer.mergeAll(TestHost.layer(), TestHtmlHost.layer(), TestClock.layer())),
				),
			);
			expect(result.html).toContain('data-case-id="Card"');
			expect(result.adopted).toContain("/UiSpecShowcase");
		});
	});

	test("HtmlScene drives interactive action forwarding, live Sheet toggle, and QuestionnaireView controlled callbacks", async () => {
		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(UiSpecShowcase, { caseId: "Button" });
			scene
				.click(HtmlLocator.role("button", { name: "Approve" }))
				.emitted(
					ShowcaseEvents.ForwardedAction({
						caseId: "Button",
						action: "sendMessage",
						detail: "approve",
					}),
				)
				.expect(HtmlLocator.role("status"))
				.toHaveText("Button:sendMessage:approve");
		}).pipe(Effect.scoped, Effect.runSync);

		await withHappyDomAsync(async (_win, doc) => {
			const app = doc.createElement("div");
			doc.body.appendChild(app);
			await Effect.runPromise(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(UiSpecShowcase, { caseId: "Button" }, app);
					yield* flushMount;
					const openBtn = app.querySelector<HTMLButtonElement>('[data-slot="sheet-trigger"]');
					expect(openBtn).not.toBeNull();
					expect(Boolean(app.querySelector('[data-slot="sheet-popup"]'))).toBe(false);
					openBtn?.click();
					yield* shows(app, '[data-slot="sheet-popup"]', true);
					const closeBtn = app.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]');
					closeBtn?.click();
					yield* shows(app, '[data-slot="sheet-popup"]', false);
				}).pipe(Effect.scoped),
			);
		});

		const QMsg = UiSchema.TaggedEnum({
			Picked: { value: Schema.String },
			Submitted: {},
		});
		const QDemo = Html.component({
			name: "QDemo",
			model: Schema.Struct({
				selected: Schema.NullOr(Schema.String),
				submitted: Schema.Boolean,
			}),
			message: QMsg,
		}).make({
			init: () => ({ selected: "studio", submitted: false }),
			update: {
				Picked: ($, { value }) => $.evolve({ selected: value }),
				Submitted: ($) => $.evolve({ submitted: true }),
			},
			view: (h, model) =>
				h.div(
					QuestionnaireView(h, {
						key: "demo",
						questions: [
							{
								id: "host",
								title: "Select host",
								kind: "single",
								options: [
									{ value: "studio", label: "Mac Studio" },
									{ value: "dev", label: "Linux Dev" },
								],
							},
						],
						stepIndex: 0,
						answers: { host: { single: model.selected } },
						onSelectSingle: (_id, value) => QMsg.Picked({ value }),
						onChangeMulti: () => QMsg.Picked({ value: "studio" }),
						onChangeText: () => QMsg.Picked({ value: "studio" }),
						onSubmit: QMsg.Submitted(),
					}),
					h.output.attr("role", "status").children(model.submitted ? "sent" : "draft"),
				),
		});

		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(QDemo, {});
			scene
				.click(HtmlLocator.role("button", { name: "Submit" }))
				.expect(HtmlLocator.role("status"))
				.toHaveText("sent");
		}).pipe(Effect.scoped, Effect.runSync);
	});
});

describe("Focus-cohort AT verification and 441-588 LOC pilot audit", () => {
	test("Dialog, AlertDialog, DropdownMenu, and ContextMenu render full AT semantics and named focus guards", async () => {
		const CohortDemo = Html.component({
			name: "CohortDemo",
			model: Schema.Null,
			message: Schema.Literal("confirm"),
		}).make({
			init: () => null,
			update: ($) => $.model,
			view: (h) =>
				h.div(
					Dialog(h, {
						key: "d1",
						open: true,
						title: "Workspace Settings",
						description: "Configure workspace defaults.",
						children: h.button.children("Save"),
					}),
					AlertDialog(h, {
						key: "a1",
						open: true,
						title: "Delete thread?",
						description: "This action cannot be undone.",
						confirmLabel: "Delete",
						destructive: true,
						onConfirm: "confirm",
					}),
					DropdownMenu(h, {
						key: "m1",
						open: true,
						triggerLabel: "Actions",
						items: [
							{ value: "pin", label: "Pin", kind: "checkbox", checked: true },
							{ value: "archive", label: "Archive", separatorBefore: true },
						],
					}),
					ContextMenu(h, {
						key: "c1",
						open: true,
						triggerContent: h.span.children("Item"),
						items: [{ value: "copy", label: "Copy" }],
					}),
				),
		});

		const { html } = await Effect.runPromise(HtmlServer.renderToHtml(CohortDemo, {}));
		expect(html).toContain('role="dialog"');
		expect(html).toContain('role="alertdialog"');
		expect(html).toContain(`aria-label="${FOCUS_GUARD_LABELS.start}"`);
		expect(html).toContain(`aria-label="${FOCUS_GUARD_LABELS.end}"`);
		expect(html).toContain('role="menuitemcheckbox"');
		expect(html).toContain('role="menuitem"');
	});

	test("Tab/Shift-Tab wrapping, missing-trigger fallback to <main>, nested iframe reclaim, and Escape arbitration", () => {
		withHappyDom((win, doc) => {
			const main = doc.createElement("main");
			const trigger = doc.createElement("button");
			trigger.textContent = "Open";
			main.appendChild(trigger);

			const bgIframe = doc.createElement("iframe");
			doc.body.appendChild(main);
			doc.body.appendChild(bgIframe);

			const popup = doc.createElement("div");
			const first = doc.createElement("button");
			first.textContent = "First";
			const disabled = doc.createElement("button");
			disabled.setAttribute("disabled", "");
			const last = doc.createElement("button");
			last.textContent = "Last";
			popup.append(first, disabled, last);
			doc.body.appendChild(popup);

			trigger.focus();
			const controller = createFocusGuardController(popup, { modal: true });
			controller.captureOrigin();

			last.focus();
			const tabForward = trapFocusInContainer(popup, last, false);
			expect(tabForward.handled).toBe(true);
			expect(tabForward.target).toBe(first);
			expect(doc.activeElement).toBe(first);

			const tabBackward = trapFocusInContainer(popup, first, true);
			expect(tabBackward.handled).toBe(true);
			expect(tabBackward.target).toBe(last);
			expect(doc.activeElement).toBe(last);

			controller.handleDocumentFocusIn(first);
			expect(controller.state().lastFocusedInside).toBe(first);

			bgIframe.focus();
			const reclaimed = handleNestedIframeFocusBoundary(popup, bgIframe, first);
			expect(reclaimed).toBe(first);
			expect(doc.activeElement).toBe(first);

			const guardEnd = controller.handleGuardFocus("end");
			expect(guardEnd).toBe(first);
			const guardStart = controller.handleGuardFocus("start");
			expect(guardStart).toBe(last);

			trigger.remove();
			const restored = controller.restoreFocus();
			expect(restored).toBe(main);
			expect(doc.activeElement).toBe(main);
			expect(main.getAttribute("tabindex")).toBe("-1");

			const explicitFallback = doc.createElement("section");
			explicitFallback.id = "custom-fallback";
			doc.body.appendChild(explicitFallback);
			const restoredExplicit = restoreFocusWithFallback({
				origin: trigger,
				fallbackSelector: "#custom-fallback",
				rootDocument: doc,
			});
			expect(restoredExplicit).toBe(explicitFallback);

			const nonModal = createFocusGuardController(popup, { modal: false });
			const tabEvent = new win.KeyboardEvent("keydown", { key: "Tab" });
			expect(nonModal.handleKeyDown(tabEvent as unknown as KeyboardEvent).handled).toBe(false);

			expect(
				arbitrateEscapeKey({
					key: "Escape",
					defaultPrevented: false,
					layerId: "top",
					activeStack: ["base", "top"],
				}),
			).toBe(true);
			expect(
				arbitrateEscapeKey({
					key: "Escape",
					defaultPrevented: false,
					layerId: "base",
					activeStack: ["base", "top"],
				}),
			).toBe(false);
			expect(
				arbitrateEscapeKey({
					key: "Escape",
					defaultPrevented: false,
					isComposing: true,
					layerId: "top",
					activeStack: ["top"],
				}),
			).toBe(false);
			expect(
				arbitrateEscapeKey({
					key: "Escape",
					defaultPrevented: false,
					keyCode: 229,
					layerId: "top",
					activeStack: ["top"],
				}),
			).toBe(false);
		});
	});
});

describe("CompactDrawer strict boundaries, rubber-band, arbitration, and OverlayBackCoordinator", () => {
	test("strict > 40% extent and strict > 0.11 px/ms velocity thresholds", () => {
		const staticSamples = [{ position: 200, time: 100 }];
		expect(shouldDismissCompactSwipe(staticSamples, 200, 500)).toBe(false);
		expect(shouldDismissCompactSwipe(staticSamples, 200.5, 500)).toBe(true);

		const exactVelocitySamples = [
			{ position: 0, time: 100 },
			{ position: 11, time: 200 },
		];
		expect(computeSwipeVelocity(exactVelocitySamples)).toBeCloseTo(0.11, 10);
		expect(shouldDismissCompactSwipe(exactVelocitySamples, 11, 500)).toBe(false);

		const overVelocitySamples = [
			{ position: 0, time: 100 },
			{ position: 11.1, time: 200 },
		];
		expect(computeSwipeVelocity(overVelocitySamples)).toBeCloseTo(0.111, 10);
		expect(shouldDismissCompactSwipe(overVelocitySamples, 11.1, 500)).toBe(true);

		const rolling = [{ position: 0, time: 0 }];
		sampleCompactSwipe(rolling, 50, 50);
		sampleCompactSwipe(rolling, 60, 200);
		expect(rolling).toHaveLength(1);
		expect(rolling[0]?.time).toBe(200);
	});

	test("rubber-band 0.35 resistance with 28 px asymptote holds for all positive overshoots", () => {
		expect(computeRubberBand(0)).toBe(0);
		expect(computeRubberBand(-10)).toBe(0);
		expect(computeRubberBand(80)).toBeCloseTo(14, 10);

		fc.assert(
			fc.property(fc.double({ min: 0.001, max: 100_000, noNaN: true }), (overshoot) => {
				const band = computeRubberBand(overshoot, 28);
				expect(band).toBeGreaterThan(0);
				expect(band).toBeLessThan(28);
			}),
		);
	});

	test("interactive child ignored, scroll-ancestor yields, backdrop tracks drag, cancel resets, reduced-motion instant exit", () => {
		withHappyDom((_win, doc) => {
			const backdrop = doc.createElement("div");
			const popup = doc.createElement("div");
			const scrollBox = doc.createElement("div");
			const button = doc.createElement("button");
			const input = doc.createElement("input");
			const editable = doc.createElement("div");
			editable.setAttribute("contenteditable", "true");
			scrollBox.append(button, input, editable);
			popup.appendChild(scrollBox);
			doc.body.append(backdrop, popup);

			const dismissDurations: number[] = [];
			let reduced = false;
			const controller = createCompactDrawerGestureController({
				popup,
				backdrop,
				inspector: false,
				getExtentPx: () => 500,
				isReducedMotion: () => reduced,
				onDismiss: (ms) => dismissDurations.push(ms),
			});

			expect(
				controller.onPointerDown(
					{
						pointerId: 1,
						isPrimary: true,
						button: 0,
						clientX: 50,
						clientY: 50,
						timeStamp: 10,
						target: button,
					},
					false,
				),
			).toBe(false);
			expect(
				controller.onPointerDown(
					{
						pointerId: 1,
						isPrimary: true,
						button: 0,
						clientX: 50,
						clientY: 50,
						timeStamp: 10,
						target: input,
					},
					false,
				),
			).toBe(false);
			expect(
				controller.onPointerDown(
					{
						pointerId: 1,
						isPrimary: true,
						button: 0,
						clientX: 50,
						clientY: 50,
						timeStamp: 10,
						target: editable,
					},
					false,
				),
			).toBe(false);

			scrollBox.scrollTop = 24;
			expect(
				controller.onPointerDown(
					{
						pointerId: 2,
						isPrimary: true,
						button: 0,
						clientX: 50,
						clientY: 50,
						timeStamp: 10,
						target: scrollBox,
					},
					false,
				),
			).toBe(true);
			controller.onPointerMove({
				pointerId: 2,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 62,
				timeStamp: 20,
				target: scrollBox,
			});
			expect(controller.isDragging()).toBe(false);

			scrollBox.scrollTop = 0;
			controller.onPointerDown(
				{
					pointerId: 3,
					isPrimary: true,
					button: 0,
					clientX: 50,
					clientY: 100,
					timeStamp: 100,
					target: scrollBox,
				},
				true,
			);
			const negOffset = controller.onPointerMove({
				pointerId: 3,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 20,
				timeStamp: 120,
				target: scrollBox,
			});
			expect(negOffset).toBeCloseTo(-14, 10);

			controller.onPointerMove({
				pointerId: 3,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 250,
				timeStamp: 140,
				target: scrollBox,
			});
			expect(Number.parseFloat(backdrop.style.opacity)).toBeCloseTo(
				computeCompactBackdropOpacity(150, 500),
				6,
			);

			const cancelled = controller.onPointerCancel({
				pointerId: 3,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 400,
				timeStamp: 160,
				target: scrollBox,
			});
			expect(cancelled?.dismissed).toBe(false);
			expect(cancelled?.cancelled).toBe(true);
			expect(popup.style.transform).toBe("");
			expect(backdrop.style.opacity).toBe("");
			expect(dismissDurations).toHaveLength(0);

			reduced = true;
			controller.onPointerDown(
				{
					pointerId: 4,
					isPrimary: true,
					button: 0,
					clientX: 50,
					clientY: 100,
					timeStamp: 200,
					target: scrollBox,
				},
				true,
			);
			controller.onPointerMove({
				pointerId: 4,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 350,
				timeStamp: 260,
				target: scrollBox,
			});
			const dismissed = controller.onPointerUp({
				pointerId: 4,
				isPrimary: true,
				button: 0,
				clientX: 50,
				clientY: 350,
				timeStamp: 260,
				target: scrollBox,
			});
			expect(dismissed?.dismissed).toBe(true);
			expect(dismissed?.exitDurationMs).toBe(0);
			expect(dismissDurations).toEqual([0]);
			expect(computeCompactExitDurationMs(250, 0.5, false, false)).toBeGreaterThanOrEqual(150);
			expect(computeCompactExitDurationMs(250, 0.5, false, false)).toBeLessThanOrEqual(350);
		});
	});

	test("OverlayBackCoordinator guarantees 1 Back owner per Back action", () => {
		const coordinator = createOverlayBackCoordinator();
		const closed: string[] = [];
		coordinator.push({ id: "sheet", historyBacked: false, onBack: () => closed.push("sheet") });
		coordinator.push({
			id: "inspector",
			historyBacked: true,
			onBack: () => closed.push("inspector"),
		});
		expect(coordinator.consumeBack("close-watcher")).toBe("inspector");
		expect(coordinator.consumeBack("popstate")).toBeNull();
		expect(closed).toEqual(["inspector"]);
	});
});

describe("ResizableSplitPanel and Sidebar layout invariants", () => {
	test("ResizableSplitPanel enforces 360/360 inspector & 120/240 bottom floors, 70% cap, handle exclusion, keyboard steps, and transient clamp separation", () => {
		const insp = createSplitPanelState(480, 1002, SPLIT_PANEL_DEFAULTS.inspector);
		expect(insp.bounds.availablePx).toBe(1000);
		expect(insp.bounds.minPx).toBe(360);
		expect(insp.bounds.maxPx).toBe(640);
		expect(insp.renderedSizePx).toBe(480);

		const squeezed = reconcileSplitViewport(insp, 762, SPLIT_PANEL_DEFAULTS.inspector);
		expect(squeezed.bounds.maxPx).toBe(400);
		expect(squeezed.renderedSizePx).toBe(400);
		expect(squeezed.committedSizePx).toBe(480);

		const widened = reconcileSplitViewport(squeezed, 1202, SPLIT_PANEL_DEFAULTS.inspector);
		expect(widened.renderedSizePx).toBe(480);
		expect(widened.committedSizePx).toBe(480);

		const wideCap = createSplitPanelState(1600, 2002, SPLIT_PANEL_DEFAULTS.inspector);
		expect(wideCap.bounds.maxPx).toBe(1400);
		expect(wideCap.renderedSizePx).toBe(1400);

		const bottom = createSplitPanelState(300, 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(bottom.bounds.availablePx).toBe(600);
		expect(bottom.bounds.minPx).toBe(120);
		expect(bottom.bounds.maxPx).toBe(360);

		const afterUp = handleSplitKeydown(bottom, "ArrowUp", 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(afterUp.handled).toBe(true);
		expect(afterUp.state.renderedSizePx).toBe(316);
		const afterHome = handleSplitKeydown(afterUp.state, "Home", 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(afterHome.state.renderedSizePx).toBe(120);
		const afterEnd = handleSplitKeydown(afterHome.state, "End", 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(afterEnd.state.renderedSizePx).toBe(360);
		const collapsed = handleSplitKeydown(afterEnd.state, "Enter", 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(collapsed.state.collapsed).toBe(true);
		expect(collapsed.state.renderedSizePx).toBe(0);
		expect(collapsed.state.committedSizePx).toBe(360);
		const restored = handleSplitKeydown(collapsed.state, "Enter", 602, SPLIT_PANEL_DEFAULTS.bottom);
		expect(restored.state.collapsed).toBe(false);
		expect(restored.state.renderedSizePx).toBe(360);

		const committed = commitSplitUserResize(insp, 500, 1002, SPLIT_PANEL_DEFAULTS.inspector);
		expect(committed.committedSizePx).toBe(500);
	});

	test("Sidebar dual-mode breakpoints (<= 848 overlay 0px track vs > 848 reserved 208-480px), hysteresis, RTL keyboard resize & Escape cancel", () => {
		expect(resolveSidebarMode(767)).toBe("compact-sheet");
		expect(resolveSidebarMode(768)).toBe("overlay");
		expect(resolveSidebarMode(848)).toBe("overlay");
		expect(resolveSidebarMode(849)).toBe("reserved");

		expect(resolveInspectorDockOpen(true, 875)).toBe(false);
		expect(resolveInspectorDockOpen(true, 885)).toBe(true);
		expect(resolveInspectorDockOpen(false, 885)).toBe(false);
		expect(resolveInspectorDockOpen(false, 900)).toBe(true);

		const overlayState = createSidebarState({ open: true, viewportWidthPx: 848 });
		expect(overlayState.mode).toBe("overlay");
		expect(overlayState.reservedGridTrackPx).toBe(0);

		const overlayEsc = handleSidebarResizeKeydown(overlayState, "Escape", 848);
		expect(overlayEsc.handled).toBe(true);
		expect(overlayEsc.state.open).toBe(false);

		const reserved = createSidebarState({
			open: true,
			viewportWidthPx: 1200,
			committedWidthPx: 300,
		});
		expect(reserved.mode).toBe("reserved");
		expect(reserved.reservedGridTrackPx).toBe(300);

		const narrowed = reconcileSidebarViewport(reserved, 620);
		expect(narrowed.mode).toBe("compact-sheet");
		expect(narrowed.reservedGridTrackPx).toBe(0);
		expect(narrowed.committedWidthPx).toBe(300);

		const rtlGrow = handleSidebarResizeKeydown(reserved, "ArrowLeft", 1200, "rtl");
		expect(rtlGrow.state.renderedWidthPx).toBe(316);
		expect(rtlGrow.state.resizing).toBe(true);
		const rtlCancel = handleSidebarResizeKeydown(rtlGrow.state, "Escape", 1200, "rtl");
		expect(rtlCancel.state.renderedWidthPx).toBe(300);
		expect(rtlCancel.state.committedWidthPx).toBe(300);
		expect(rtlCancel.state.resizing).toBe(false);

		const clampedMax = commitSidebarWidth(reserved, 600, 1200);
		expect(clampedMax.renderedWidthPx).toBe(480);
		const clampedFloor = commitSidebarWidth(reserved, 480, 620, 360);
		expect(clampedFloor.renderedWidthPx).toBe(260);
	});
});

describe("MessageScroller reflow parity, 1,000-entry LRU height cache, and immediate user interrupt", () => {
	test("virtual and standard modes maintain identical anchor row key, pixel offset, and scrollTop across streaming, prepend, and dock resize", () => {
		const initialRows: ScrollerRowDescriptor[] = Array.from({ length: 60 }, (_, idx) => ({
			key: `msg-${idx}`,
			revision: 1,
			estimatedHeightPx: 40 + (idx % 3) * 15,
		}));

		const virtualCtrl = createMessageScrollerController({
			mode: "virtual",
			rows: initialRows,
			viewportHeightPx: 400,
			containerWidthPx: 720,
			initialAnchorMode: "free-scrolling",
		});
		const standardCtrl = createMessageScrollerController({
			mode: "standard",
			rows: initialRows,
			viewportHeightPx: 400,
			containerWidthPx: 720,
			initialAnchorMode: "free-scrolling",
		});

		const assertParity = () => {
			const v = virtualCtrl.snapshot();
			const s = standardCtrl.snapshot();
			expect(v.anchor?.rowKey).toBe(s.anchor?.rowKey);
			expect(v.anchor?.offsetWithinRowPx).toBe(s.anchor?.offsetWithinRowPx);
			expect(v.scrollTop).toBe(s.scrollTop);
		};

		virtualCtrl.onUserScroll(820);
		standardCtrl.onUserScroll(820);
		assertParity();
		const anchorBefore = virtualCtrl.snapshot().anchor;
		expect(anchorBefore).not.toBeNull();

		const prepended: ScrollerRowDescriptor[] = Array.from({ length: 12 }, (_, idx) => ({
			key: `older-${idx}`,
			revision: 1,
			estimatedHeightPx: 55,
		}));
		virtualCtrl.prependRows(prepended);
		standardCtrl.prependRows(prepended);
		assertParity();
		expect(virtualCtrl.snapshot().anchor?.rowKey).toBe(anchorBefore?.rowKey);
		expect(virtualCtrl.snapshot().anchor?.offsetWithinRowPx).toBe(anchorBefore?.offsetWithinRowPx);

		const streamed: ScrollerRowDescriptor[] = [
			{ key: "stream-1", revision: 1, estimatedHeightPx: 90 },
			{ key: "stream-2", revision: 1, estimatedHeightPx: 110 },
		];
		virtualCtrl.appendRows(streamed);
		standardCtrl.appendRows(streamed);
		assertParity();
		expect(virtualCtrl.snapshot().anchor?.rowKey).toBe(anchorBefore?.rowKey);

		virtualCtrl.resizeViewport(320, 540);
		standardCtrl.resizeViewport(320, 540);
		assertParity();
		expect(virtualCtrl.snapshot().anchor?.rowKey).toBe(anchorBefore?.rowKey);

		virtualCtrl.scrollToRow("msg-55");
		const revealed = virtualCtrl.snapshot();
		expect(revealed.renderedIndices).toContain(12 + 55);
		expect(revealed.renderedIndices.length).toBeGreaterThanOrEqual(
			MESSAGE_SCROLLER_RESTORE_NEIGHBORS,
		);
	});

	test("1,000-entry height cache evicts oldest LRU entry and keys by dataset/row/revision/width/fontScale", () => {
		const cache = createRowHeightCache(MESSAGE_SCROLLER_HEIGHT_CACHE_MAX);
		for (let i = 0; i < 1000; i++) {
			cache.set(
				{
					datasetGeneration: 1,
					rowKey: `row-${i}`,
					rowRevision: 1,
					containerWidthBucket: 720,
					fontScale: 1,
				},
				50 + i,
			);
		}
		expect(cache.size()).toBe(1000);
		expect(
			cache.get({
				datasetGeneration: 1,
				rowKey: "row-0",
				rowRevision: 1,
				containerWidthBucket: 720,
				fontScale: 1,
			}),
		).toBe(50);

		for (let i = 1000; i < 1050; i++) {
			cache.set(
				{
					datasetGeneration: 1,
					rowKey: `row-${i}`,
					rowRevision: 1,
					containerWidthBucket: 720,
					fontScale: 1,
				},
				50 + i,
			);
		}
		expect(cache.size()).toBe(1000);
		expect(
			cache.has({
				datasetGeneration: 1,
				rowKey: "row-0",
				rowRevision: 1,
				containerWidthBucket: 720,
				fontScale: 1,
			}),
		).toBe(true);
		expect(
			cache.has({
				datasetGeneration: 1,
				rowKey: "row-1",
				rowRevision: 1,
				containerWidthBucket: 720,
				fontScale: 1,
			}),
		).toBe(false);
		expect(
			cache.has({
				datasetGeneration: 1,
				rowKey: "row-0",
				rowRevision: 2,
				containerWidthBucket: 720,
				fontScale: 1,
			}),
		).toBe(false);
		expect(
			cache.has({
				datasetGeneration: 1,
				rowKey: "row-0",
				rowRevision: 1,
				containerWidthBucket: 736,
				fontScale: 1,
			}),
		).toBe(false);
	});

	test("user scroll input immediately halts all automated scroll writes", () => {
		const writes: number[] = [];
		const ctrl = createMessageScrollerController({
			mode: "virtual",
			rows: Array.from({ length: 40 }, (_, i) => ({
				key: `r-${i}`,
				revision: 1,
				estimatedHeightPx: 50,
			})),
			viewportHeightPx: 400,
			containerWidthPx: 720,
			initialAnchorMode: "following-bottom",
			onWriteScrollTop: (top) => writes.push(top),
		});

		ctrl.appendRows([{ key: "r-40", revision: 1, estimatedHeightPx: 50 }]);
		expect(writes.length).toBe(1);

		expect(ctrl.interruptByUserInput("keydown", "a")).toBe(false);
		expect(ctrl.interruptByUserInput("wheel")).toBe(true);
		const frozenWrites = writes.length;

		ctrl.appendRows([{ key: "r-41", revision: 1, estimatedHeightPx: 50 }]);
		ctrl.prependRows([{ key: "r-pre", revision: 1, estimatedHeightPx: 50 }]);
		ctrl.resizeViewport(350, 600);
		expect(writes.length).toBe(frozenWrites);
		expect(ctrl.snapshot().automatedWritesHalted).toBe(true);
	});
});

describe("ConnectedViewerHost live DOM continuity and single disposal", () => {
	test("dock -> parked -> maximised -> sheet -> dock keeps exact iframe/terminal DOM nodes connected with zero reparenting", () => {
		withHappyDom((_win, doc) => {
			const shellRoot = doc.createElement("div");
			doc.body.appendChild(shellRoot);

			const host = createConnectedViewerHost({ shellRoot, maxParked: 2 });

			const iframe = doc.createElement("iframe");
			iframe.setAttribute("data-live-token", "session-42");
			const terminal = doc.createElement("div");
			const termInput = doc.createElement("input");
			terminal.appendChild(termInput);

			let iframeDisposals = 0;
			let termDisposals = 0;

			const mountedIframe = host.mount({
				id: "mcp-1",
				kind: "iframe",
				element: iframe,
				placement: "dock",
				bounds: { top: 40, left: 600, width: 420, height: 600 },
				onDispose: () => {
					iframeDisposals += 1;
				},
			});
			host.mount({
				id: "term-1",
				kind: "terminal",
				element: terminal,
				placement: "dock",
				bounds: { top: 440, left: 260, width: 800, height: 240 },
				onDispose: () => {
					termDisposals += 1;
				},
			});

			let reparentMutations = 0;
			const origAppend = host.hostElement.appendChild.bind(host.hostElement);
			host.hostElement.appendChild = (<T extends Node>(node: T): T => {
				reparentMutations += 1;
				return origAppend(node);
			}) as typeof host.hostElement.appendChild;

			termInput.focus();
			expect(doc.activeElement).toBe(termInput);

			host.setPlacement("mcp-1", "parked");
			host.setPlacement("term-1", "parked");
			expect(iframe.isConnected).toBe(true);
			expect(terminal.isConnected).toBe(true);
			expect(mountedIframe.slotElement.hasAttribute("inert")).toBe(true);
			expect(mountedIframe.slotElement.style.visibility).toBe("hidden");

			host.setPlacement("mcp-1", "maximised", { top: 0, left: 0, width: 1280, height: 800 });
			expect(iframe.isConnected).toBe(true);
			expect(mountedIframe.slotElement.hasAttribute("inert")).toBe(false);
			expect(mountedIframe.slotElement.style.visibility).toBe("visible");

			host.setPlacement("mcp-1", "sheet", { top: 0, left: 400, width: 480, height: 800 });
			host.setPlacement("mcp-1", "dock", { top: 40, left: 600, width: 420, height: 600 });
			host.setPlacement("term-1", "dock", { top: 440, left: 260, width: 800, height: 240 });

			expect(reparentMutations).toBe(0);
			expect(host.get("mcp-1")?.element).toBe(iframe);
			expect(host.get("term-1")?.element).toBe(terminal);
			expect(iframe.getAttribute("data-live-token")).toBe("session-42");
			expect(doc.activeElement).toBe(termInput);

			let thirdDisposals = 0;
			host.mount({
				id: "pdf-1",
				kind: "pdf",
				element: doc.createElement("div"),
				placement: "parked",
				onDispose: () => {
					thirdDisposals += 1;
				},
			});
			host.setPlacement("mcp-1", "parked");
			host.setPlacement("term-1", "parked");
			expect(host.parkedCount()).toBe(2);
			expect(thirdDisposals).toBe(1);

			expect(host.close("mcp-1")).toBe(true);
			expect(host.close("mcp-1")).toBe(false);
			expect(iframeDisposals).toBe(1);
			host.disposeAll();
			expect(termDisposals).toBe(1);
		});
	});
});

describe("Toaster limit=2, 6000ms expiry, hover/focus pause, swipe vs button arbitration, and urgency", () => {
	test("enforces max 2 visible, preserves elapsed timer on pause/resume, arbitrates swipe vs button, and sets urgency", () => {
		const ctrl = createToastController();
		expect(TOAST_MAX_VISIBLE).toBe(2);
		expect(TOAST_DEFAULT_TIMEOUT_MS).toBe(6000);

		ctrl.add({ id: "t1", title: "Saved", type: "success" }, 0);
		ctrl.add({ id: "t2", title: "Synced", type: "default" }, 1000);
		ctrl.add({ id: "t3", title: "Offline", type: "error" }, 2000);

		expect(ctrl.visible().map((t) => t.id)).toEqual(["t3", "t2"]);
		expect(ctrl.snapshot().find((t) => t.id === "t1")?.limited).toBe(true);

		ctrl.pause(3500);
		expect(ctrl.isPaused()).toBe(true);
		expect(ctrl.tick(20_000)).toEqual([]);
		expect(ctrl.visible().map((t) => t.id)).toEqual(["t3", "t2"]);

		ctrl.resume(20_000);
		expect(ctrl.tick(23_499)).toEqual([]);
		expect(ctrl.tick(23_500)).toEqual(["t2"]);
		expect(ctrl.visible().map((t) => t.id)).toEqual(["t3", "t1"]);

		expect(toastLiveRegionFor("default")).toEqual({ role: "status", ariaLive: "polite" });
		expect(toastLiveRegionFor("error")).toEqual({ role: "alert", ariaLive: "assertive" });
		expect(toastLiveRegionFor("warning")).toEqual({ role: "alert", ariaLive: "assertive" });

		withHappyDom((_win, doc) => {
			const toastEl = doc.createElement("div");
			const textEl = doc.createElement("span");
			const actionBtn = doc.createElement("button");
			actionBtn.setAttribute("data-toast-action", "true");
			toastEl.append(textEl, actionBtn);
			doc.body.appendChild(toastEl);
			expect(shouldStartToastSwipe(actionBtn)).toBe(false);
			expect(shouldStartToastSwipe(textEl)).toBe(true);
		});
	});
});

describe("Live mounted DOM regressions for P1-1..P1-7 and P2-1..P2-2", () => {
	test("P1-1: MessageScroller live Mount sets viewport.scrollTop, inserts exact discontiguous gap spacers, caps restore reveal to <= 25 rows, and halts on user input", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const rows: ScrollerRowDescriptor[] = Array.from({ length: 250 }, (_, idx) => ({
				key: `row-${idx}`,
				revision: 1,
				estimatedHeightPx: 48,
				pinned: idx === 0,
			}));
			const ctrl = createMessageScrollerController({
				mode: "virtual",
				rows,
				viewportHeightPx: 400,
				containerWidthPx: 720,
				overscan: 2,
				initialAnchorMode: "free-scrolling",
			});
			ctrl.scrollToRow("row-125");
			const initialSnap = ctrl.snapshot();
			expect(initialSnap.scrollTop).toBe(5936);
			expect(initialSnap.totalHeightPx).toBe(12000);
			expect(initialSnap.temporaryRevealRange).not.toBeNull();
			if (initialSnap.temporaryRevealRange !== null) {
				expect(
					initialSnap.temporaryRevealRange.end - initialSnap.temporaryRevealRange.start + 1,
				).toBeLessThanOrEqual(25);
			}

			const ScrollerMsg = UiSchema.TaggedEnum({
				Interrupt: { kind: Schema.String, key: Schema.optional(Schema.String) },
				Append: {},
			});
			const LiveScroller = Html.component({
				name: "LiveScroller",
				model: Schema.Struct({ tick: Schema.Number }),
				message: ScrollerMsg,
			}).make({
				init: () => ({ tick: 0 }),
				update: {
					Interrupt: ($, { kind, key }) => {
						ctrl.interruptByUserInput(
							kind as "wheel" | "pointerdown" | "touchstart" | "keydown",
							key,
						);
						return $.evolve({ tick: $.model.tick + 1 });
					},
					Append: ($) => {
						ctrl.appendRows([{ key: `extra-${$.model.tick}`, revision: 1, estimatedHeightPx: 48 }]);
						return $.evolve({ tick: $.model.tick + 1 });
					},
				},
				view: (h) =>
					MessageScroller(h, {
						snapshot: ctrl.snapshot(),
						rows: Array.from({ length: ctrl.snapshot().totalHeightPx / 48 }, (_, idx) => ({
							key: idx < 250 ? `row-${idx}` : `extra-${idx - 250}`,
							revision: 1,
							estimatedHeightPx: 48,
							pinned: idx === 0,
						})),
						renderRow: (row) => h.div.style({ height: "48px" }).children(row.key),
						onUserInterrupt: (kind, key) => ScrollerMsg.Interrupt({ kind, key }),
					}),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveScroller, {}, app);
					yield* flushMount;

					const viewport = app.querySelector<HTMLElement>(
						'[data-slot="message-scroller-viewport"]',
					);
					expect(viewport).not.toBeNull();
					expect(viewport?.scrollTop).toBe(5936);

					const renderedItems = app.querySelectorAll('[data-slot="message-scroller-item"]');
					const spacerNodes = app.querySelectorAll<HTMLElement>(
						'[data-slot^="message-scroller-spacer"]',
					);
					let spacerSum = 0;
					for (const el of spacerNodes) {
						spacerSum += Number.parseInt(el.style.height || "0", 10);
					}
					const gapNodes = app.querySelectorAll('[data-slot="message-scroller-spacer-gap"]');
					expect(gapNodes.length).toBeGreaterThanOrEqual(1);
					expect(renderedItems.length * 48 + spacerSum).toBe(12000);

					viewport?.dispatchEvent(new win.Event("wheel") as unknown as Event);
					yield* flushMount;
					expect(ctrl.snapshot().automatedWritesHalted).toBe(true);
					expect(ctrl.snapshot().temporaryRevealRange).toBeNull();

					if (viewport !== null) viewport.scrollTop = 5800;
					root.send(ScrollerMsg.Append());
					yield* flushMount;
					expect(viewport?.scrollTop).toBe(5800);
				}).pipe(Effect.scoped),
			);
		});
	});

	test("P1-2: Sidebar enforces 640px main floor at 849px and dismisses live overlay mode via Escape and outside-press", async () => {
		expect(SIDEBAR_MAIN_FLOOR_PX).toBe(640);
		const at849 = createSidebarState({ open: true, viewportWidthPx: 849, committedWidthPx: 480 });
		expect(at849.mode).toBe("reserved");
		expect(at849.maxAllowedWidthPx).toBe(209);
		expect(at849.renderedWidthPx).toBe(209);
		expect(849 - at849.renderedWidthPx).toBe(640);

		await withHappyDomAsync(async (win, doc) => {
			const SidebarMsg = UiSchema.TaggedEnum({ SetOpen: { open: Schema.Boolean } });
			const LiveOverlaySidebar = Html.component({
				name: "LiveOverlaySidebar",
				model: Schema.Struct({ open: Schema.Boolean }),
				message: SidebarMsg,
			}).make({
				init: () => ({ open: true }),
				update: {
					SetOpen: ($, { open }) => $.evolve({ open }),
				},
				view: (h, model) =>
					h.div(
						Sidebar(h, {
							key: "live-sb",
							state: createSidebarState({
								open: model.open,
								viewportWidthPx: 800,
								committedWidthPx: 274,
							}),
							onOpenChange: (open) => SidebarMsg.SetOpen({ open }),
							children: h.button.attr("data-slot", "inside-btn").children("Thread 1"),
						}),
						h.main.attr("data-slot", "main-area").children("Main"),
					),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveOverlaySidebar, {}, app);
					yield* flushMount;

					const aside = app.querySelector<HTMLElement>('[data-slot="sidebar"]');
					const backdrop = app.querySelector<HTMLElement>('[data-slot="sidebar-overlay-backdrop"]');
					expect(aside?.getAttribute("data-sidebar-mode")).toBe("overlay");
					expect(aside?.getAttribute("data-reserved-track")).toBe("0");
					expect(aside?.style.position).toBe("fixed");
					expect(backdrop).not.toBeNull();

					const inside = app.querySelector<HTMLElement>('[data-slot="inside-btn"]');
					inside?.dispatchEvent(
						new win.Event("pointerdown", { bubbles: true }) as unknown as Event,
					);
					yield* flushMount;
					expect(root.model()?.open).toBe(true);

					backdrop?.dispatchEvent(
						new win.Event("pointerdown", { bubbles: true }) as unknown as Event,
					);
					yield* flushMount;
					expect(root.model()?.open).toBe(false);

					root.send(SidebarMsg.SetOpen({ open: true }));
					yield* flushMount;
					expect(root.model()?.open).toBe(true);

					doc.dispatchEvent(
						new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
					);
					yield* flushMount;
					expect(root.model()?.open).toBe(false);
				}).pipe(Effect.scoped),
			);
		});
	});

	test("phone home opens the closed directory sheet and returns to its trigger", async () => {
		await withHappyDomAsync(async (_window, doc) => {
			for (const width of [375, 430]) {
				const Home = Html.component({
					name: `CompactHome${width}`,
					model: Schema.Boolean,
					message: Schema.Boolean,
				}).make({
					init: () => false,
					update: (_state, open) => open,
					view: (h, open) =>
						Sidebar(h, {
							state: createSidebarState({ open, viewportWidthPx: width }),
							onOpenChange: (next) => next,
							children: h.nav.children("Projects"),
						}),
				});
				const app = doc.body.appendChild(doc.createElement("div"));
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(Home, {}, app);
						yield* flushMount;
						const trigger = app.querySelector<HTMLButtonElement>(
							'button[aria-label="Open directory"]',
						);
						expect(trigger?.getAttribute("aria-expanded")).toBe("false");
						expect(Boolean(app.querySelector('[role="dialog"]'))).toBe(false);
						trigger?.click();
						yield* shows(app, '[role="dialog"] nav', true);
						expect(app.querySelector('[role="dialog"] nav')?.textContent).toBe("Projects");
						expect(trigger?.getAttribute("aria-expanded")).toBe("true");
						app.querySelector<HTMLButtonElement>('button[aria-label="Close directory"]')?.click();
						yield* shows(app, '[role="dialog"]', false);
						yield* shows(app, 'button[aria-label="Open directory"][aria-expanded="false"]', true);
					}).pipe(Effect.scoped),
				);
				app.remove();
			}
		});
	});

	test("P1-3: ResizableSplitPanel auto-collapses below floor at 600px and binds live pointer drag + ResizeObserver", async () => {
		const initial = createSplitPanelState(480, 1002, SPLIT_PANEL_DEFAULTS.inspector);
		const squeezed600 = reconcileSplitViewport(initial, 600, SPLIT_PANEL_DEFAULTS.inspector);
		expect(squeezed600.bounds.exceedsCapacity).toBe(true);
		expect(squeezed600.collapsedBySpace).toBe(true);
		expect(squeezed600.renderedSizePx).toBe(0);
		expect(squeezed600.committedSizePx).toBe(480);

		const restored = reconcileSplitViewport(squeezed600, 1002, SPLIT_PANEL_DEFAULTS.inspector);
		expect(restored.collapsedBySpace).toBe(false);
		expect(restored.renderedSizePx).toBe(480);

		await withHappyDomAsync(async (win, doc) => {
			let resizeCallback:
				| ((entries: readonly { contentRect: { width: number; height: number } }[]) => void)
				| null = null;
			class FakeResizeObserver {
				constructor(
					cb: (entries: readonly { contentRect: { width: number; height: number } }[]) => void,
				) {
					resizeCallback = cb;
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			}
			(win as unknown as Record<string, unknown>).ResizeObserver = FakeResizeObserver;

			let state = createSplitPanelState(400, 1002, SPLIT_PANEL_DEFAULTS.inspector);
			const SplitMsg = UiSchema.TaggedEnum({
				PointerResize: { requestedSizePx: Schema.Number, containerSizePx: Schema.Number },
				ContainerResize: { containerSizePx: Schema.Number },
			});
			const LiveSplit = Html.component({
				name: "LiveSplit",
				model: Schema.Struct({
					renderedSizePx: Schema.Number,
					collapsedBySpace: Schema.Boolean,
				}),
				message: SplitMsg,
			}).make({
				init: () => ({
					renderedSizePx: state.renderedSizePx,
					collapsedBySpace: state.collapsedBySpace,
				}),
				update: {
					PointerResize: ($, { requestedSizePx, containerSizePx }) => {
						state = commitSplitUserResize(
							state,
							requestedSizePx,
							containerSizePx,
							SPLIT_PANEL_DEFAULTS.inspector,
						);
						return $.evolve({
							renderedSizePx: state.renderedSizePx,
							collapsedBySpace: state.collapsedBySpace,
						});
					},
					ContainerResize: ($, { containerSizePx }) => {
						state = reconcileSplitViewport(state, containerSizePx, SPLIT_PANEL_DEFAULTS.inspector);
						return $.evolve({
							renderedSizePx: state.renderedSizePx,
							collapsedBySpace: state.collapsedBySpace,
						});
					},
				},
				view: (h) =>
					ResizableSplitPanel(h, {
						role: "inspector",
						state,
						primary: h.div.children("Primary"),
						secondary: h.div.children("Secondary"),
						onPointerResize: (requestedSizePx, containerSizePx) =>
							SplitMsg.PointerResize({ requestedSizePx, containerSizePx }),
						onContainerResize: (containerSizePx) => SplitMsg.ContainerResize({ containerSizePx }),
					}),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveSplit, {}, app);
					yield* flushMount;

					const panel = app.querySelector<HTMLElement>('[data-slot="split-panel"]');
					const handle = app.querySelector<HTMLElement>('[data-slot="split-handle"]');
					expect(panel).not.toBeNull();
					expect(handle).not.toBeNull();

					const capturedPointers: number[] = [];
					if (handle !== null) {
						handle.setPointerCapture = (id: number) => {
							capturedPointers.push(id);
						};
						handle.releasePointerCapture = () => {};
					}
					if (panel !== null) {
						panel.getBoundingClientRect = () =>
							({
								left: 0,
								right: 1002,
								top: 0,
								bottom: 600,
								width: 1002,
								height: 600,
								x: 0,
								y: 0,
								toJSON: () => ({}),
							}) as DOMRect;
					}

					const down = new win.Event("pointerdown", { bubbles: true }) as unknown as Record<
						string,
						unknown
					>;
					down.button = 0;
					down.isPrimary = true;
					down.pointerId = 7;
					down.clientX = 602;
					handle?.dispatchEvent(down as unknown as Event);
					expect(capturedPointers).toEqual([7]);

					const move = new win.Event("pointermove", { bubbles: true }) as unknown as Record<
						string,
						unknown
					>;
					move.pointerId = 7;
					move.clientX = 482;
					handle?.dispatchEvent(move as unknown as Event);
					yield* flushMount;
					expect(root.model()?.renderedSizePx).toBe(520);
					expect(state.committedSizePx).toBe(520);

					const up = new win.Event("pointerup", { bubbles: true }) as unknown as Record<
						string,
						unknown
					>;
					up.pointerId = 7;
					handle?.dispatchEvent(up as unknown as Event);

					expect(resizeCallback).not.toBeNull();
					resizeCallback?.([{ contentRect: { width: 600, height: 600 } }]);
					yield* flushMount;
					expect(root.model()?.collapsedBySpace).toBe(true);
					expect(root.model()?.renderedSizePx).toBe(0);
					expect(panel?.getAttribute("data-space-collapsed")).toBe("true");
					expect(state.committedSizePx).toBe(520);
				}).pipe(Effect.scoped),
			);
		});
	});

	test("P1-4: CompactDrawer defers pointer capture past 8px + horizontal scroll arbitration, honors matchMedia & dataset reduced motion, and OverlayBackCoordinator deduplicates Sheet over history-backed Drawer", async () => {
		const backCoord = createOverlayBackCoordinator();
		const closedIds: string[] = [];
		backCoord.push({ id: "drawer", historyBacked: true, onBack: () => closedIds.push("drawer") });
		backCoord.push({ id: "sheet", historyBacked: false, onBack: () => closedIds.push("sheet") });
		expect(backCoord.consumeBack("close-watcher")).toBe("sheet");
		expect(backCoord.consumeBack("popstate")).toBeNull();
		expect(closedIds).toEqual(["sheet"]);
		expect(backCoord.activeIds()).toEqual(["drawer"]);
		expect(backCoord.consumeBack("popstate")).toBe("drawer");
		expect(closedIds).toEqual(["sheet", "drawer"]);

		await withHappyDomAsync(async (win, doc) => {
			const CompactMsg = UiSchema.TaggedEnum({ SetOpen: { open: Schema.Boolean } });
			const LiveCompact = Html.component({
				name: "LiveCompact",
				model: Schema.Struct({ open: Schema.Boolean }),
				message: CompactMsg,
			}).make({
				init: () => ({ open: true }),
				update: { SetOpen: ($, { open }) => $.evolve({ open }) },
				view: (h, model) =>
					CompactDrawer(h, {
						key: "cd-horiz",
						open: model.open,
						inspector: true,
						title: "Inspector",
						onOpenChange: (open) => CompactMsg.SetOpen({ open }),
						children: h.div.attr("data-slot", "horiz-scroller").children("Wide table"),
					}),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveCompact, {}, app);
					yield* flushMount;

					const popup = app.querySelector<HTMLElement>('[data-slot="drawer-popup"]');
					const scroller = app.querySelector<HTMLElement>('[data-slot="horiz-scroller"]');
					expect(popup?.style.touchAction).toBe("pan-y");
					expect(scroller).not.toBeNull();

					let captureCalls = 0;
					if (popup !== null) {
						popup.setPointerCapture = () => {
							captureCalls += 1;
						};
						popup.getBoundingClientRect = () =>
							({
								left: 0,
								right: 400,
								top: 0,
								bottom: 600,
								width: 400,
								height: 600,
								x: 0,
								y: 0,
								toJSON: () => ({}),
							}) as DOMRect;
					}
					if (scroller !== null) scroller.scrollLeft = 40;

					const mkPtr = (type: string, x: number, y: number) => {
						const ev = new win.Event(type, { bubbles: true }) as unknown as Record<string, unknown>;
						ev.pointerId = 1;
						ev.isPrimary = true;
						ev.button = 0;
						ev.clientX = x;
						ev.clientY = y;
						return ev as unknown as Event;
					};

					scroller?.dispatchEvent(mkPtr("pointerdown", 100, 100));
					expect(captureCalls).toBe(0);
					scroller?.dispatchEvent(mkPtr("pointermove", 140, 100));
					expect(captureCalls).toBe(0);
					scroller?.dispatchEvent(mkPtr("pointerup", 140, 100));
					yield* flushMount;
					expect(root.model()?.open).toBe(true);
				}).pipe(Effect.scoped),
			);

			const popupEl = doc.createElement("div");
			doc.body.appendChild(popupEl);
			const durations: number[] = [];
			const gestureCtrl = createCompactDrawerGestureController({
				popup: popupEl,
				inspector: true,
				getExtentPx: () => 400,
				onDismiss: (ms) => durations.push(ms),
			});

			doc.documentElement.dataset.motion = "reduced";
			gestureCtrl.onPointerDown(
				{
					pointerId: 9,
					isPrimary: true,
					button: 0,
					clientX: 0,
					clientY: 0,
					timeStamp: 0,
					target: popupEl,
				},
				true,
			);
			gestureCtrl.onPointerMove({
				pointerId: 9,
				isPrimary: true,
				button: 0,
				clientX: 220,
				clientY: 0,
				timeStamp: 50,
				target: popupEl,
			});
			const d1 = gestureCtrl.onPointerUp({
				pointerId: 9,
				isPrimary: true,
				button: 0,
				clientX: 220,
				clientY: 0,
				timeStamp: 50,
				target: popupEl,
			});
			expect(d1?.exitDurationMs).toBe(0);

			delete doc.documentElement.dataset.motion;
			(win as unknown as Record<string, unknown>).matchMedia = (query: string) => ({
				matches: query === "(prefers-reduced-motion: reduce)",
				media: query,
			});
			gestureCtrl.onPointerDown(
				{
					pointerId: 10,
					isPrimary: true,
					button: 0,
					clientX: 0,
					clientY: 0,
					timeStamp: 100,
					target: popupEl,
				},
				true,
			);
			gestureCtrl.onPointerMove({
				pointerId: 10,
				isPrimary: true,
				button: 0,
				clientX: 220,
				clientY: 0,
				timeStamp: 150,
				target: popupEl,
			});
			const d2 = gestureCtrl.onPointerUp({
				pointerId: 10,
				isPrimary: true,
				button: 0,
				clientX: 220,
				clientY: 0,
				timeStamp: 150,
				target: popupEl,
			});
			expect(d2?.exitDurationMs).toBe(0);

			const StackMsg = UiSchema.TaggedEnum({
				SetDrawer: { open: Schema.Boolean },
				SetSheet: { open: Schema.Boolean },
			});
			const LayeredOverlays = Html.component({
				name: "LayeredOverlays",
				model: Schema.Struct({ drawerOpen: Schema.Boolean, sheetOpen: Schema.Boolean }),
				message: StackMsg,
			}).make({
				init: () => ({ drawerOpen: true, sheetOpen: true }),
				update: {
					SetDrawer: ($, { open }) => $.evolve({ drawerOpen: open }),
					SetSheet: ($, { open }) => $.evolve({ sheetOpen: open }),
				},
				view: (h, model) =>
					h.div(
						Drawer(h, {
							id: "hist-drawer",
							key: "hist-drawer",
							open: model.drawerOpen,
							historyBacked: true,
							title: "History Drawer",
							onOpenChange: (open) => StackMsg.SetDrawer({ open }),
							children: h.p.children("Drawer body"),
						}),
						Sheet(h, {
							id: "top-sheet",
							key: "top-sheet",
							open: model.sheetOpen,
							side: "right",
							historyBacked: false,
							title: "Top Sheet",
							onOpenChange: (open) => StackMsg.SetSheet({ open }),
							children: h.p.children("Sheet body"),
						}),
					),
			});

			const stackHost = doc.createElement("div");
			doc.body.appendChild(stackHost);
			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LayeredOverlays, {}, stackHost);
					yield* flushMount;

					const docCoord = getOverlayBackCoordinator(doc);
					expect(docCoord.activeIds()).toEqual(["hist-drawer", "top-sheet"]);

					docCoord.consumeBack("close-watcher");
					win.dispatchEvent(new win.Event("popstate"));
					yield* flushMount;
					expect(root.model()?.sheetOpen).toBe(false);
					expect(root.model()?.drawerOpen).toBe(true);
					expect(docCoord.activeIds()).toEqual(["hist-drawer"]);

					win.dispatchEvent(new win.Event("popstate"));
					yield* flushMount;
					expect(root.model()?.drawerOpen).toBe(false);
				}).pipe(Effect.scoped),
			);
		});
	});

	test("P1-5: ConnectedViewerHost enforces strict parkedCap on remount and mounts live DOM slots via ConnectedViewerHostMount", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const controller = createConnectedViewerHost({ rootDocument: doc, maxParked: 1 });
			const iframeA = doc.createElement("iframe");
			iframeA.setAttribute("data-token", "viewer-a");
			const termB = doc.createElement("div");
			termB.setAttribute("data-token", "viewer-b");

			let disposedA = 0;
			let disposedB = 0;

			controller.mount({
				id: "v-a",
				kind: "iframe",
				element: iframeA,
				placement: "parked",
				onDispose: () => {
					disposedA += 1;
				},
			});
			controller.mount({
				id: "v-b",
				kind: "terminal",
				element: termB,
				placement: "dock",
				onDispose: () => {
					disposedB += 1;
				},
			});
			expect(controller.parkedCount()).toBe(1);

			controller.mount({
				id: "v-b",
				kind: "terminal",
				element: termB,
				placement: "parked",
				onDispose: () => {
					disposedB += 1;
				},
			});
			expect(controller.parkedCount()).toBe(1);
			expect(disposedA).toBe(1);
			expect(disposedB).toBe(0);
			expect(controller.get("v-a")).toBeUndefined();
			expect(controller.get("v-b")?.placement).toBe("parked");

			const ViewerMsg = UiSchema.TaggedEnum({
				SetPlacement: { placement: Schema.Literals(["dock", "sheet", "maximised", "parked"]) },
			});
			const LiveViewerHost = Html.component({
				name: "LiveViewerHost",
				model: Schema.Struct({
					placement: Schema.Literals(["dock", "sheet", "maximised", "parked"]),
				}),
				message: ViewerMsg,
			}).make({
				init: () => ({ placement: "dock" }),
				update: { SetPlacement: ($, { placement }) => $.evolve({ placement }) },
				view: (h, model) =>
					ConnectedViewerHost(h, {
						controller,
						viewers: [
							{
								id: "v-b",
								kind: "terminal",
								placement: model.placement,
								title: "Terminal",
								bounds:
									model.placement === "maximised"
										? { top: 0, left: 0, width: 1280, height: 800 }
										: { top: 40, left: 200, width: 640, height: 400 },
							},
						],
					}),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveViewerHost, {}, app);
					yield* flushMount;

					const mountedTerm = app.querySelector('[data-token="viewer-b"]');
					expect(mountedTerm).toBe(termB);
					expect(controller.get("v-b")?.slotElement.style.left).toBe("200px");

					root.send(ViewerMsg.SetPlacement({ placement: "maximised" }));
					yield* flushMount;
					expect(app.querySelector('[data-token="viewer-b"]')).toBe(termB);
					expect(controller.get("v-b")?.slotElement.style.width).toBe("1280px");
				}).pipe(Effect.scoped),
			);

			controller.disposeAll();
			expect(disposedB).toBe(1);
		});
	});

	test("P1-6: HudsonToaster enforces <= 2 visible DOM toasts and resumes exact remainingMs after pause", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const dismissed: string[] = [];
			const ToastApp = Html.component({
				name: "ToastApp",
				model: Schema.Null,
				message: UiSchema.TaggedEnum({ Dismissed: { id: Schema.String } }),
			}).make({
				init: () => null,
				update: {
					Dismissed: ($, { id }) => {
						dismissed.push(id);
						return $.model;
					},
				},
				view: (h) =>
					HudsonToasterWithRelay(h, {
						key: "live-toaster",
						limit: 2,
						timeout: 6000,
						topLayer: false,
						onDismiss: (id) => ({ _tag: "Dismissed" as const, id }),
					}),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const toaster = yield* ToastService;
					yield* BrowserHost.mountEffect(ToastApp, {}, app);
					yield* flushMount;

					yield* toaster.add({ id: "t1", title: "Toast 1", type: "default" });
					yield* toaster.add({ id: "t2", title: "Toast 2", type: "success" });
					yield* toaster.add({ id: "t3", title: "Toast 3", type: "error" });
					yield* flushMount;

					const visibleBefore = app.querySelectorAll('[data-slot="toast"]');
					expect(visibleBefore.length).toBe(2);

					yield* TestClock.adjust("5000 millis");
					yield* flushMount;
					expect(dismissed).toEqual([]);

					const viewport = app.querySelector<HTMLElement>('[data-slot="toast-viewport"]');
					expect(viewport).not.toBeNull();
					viewport?.dispatchEvent(
						new win.Event("pointerenter", { bubbles: false }) as unknown as Event,
					);
					yield* flushMount;

					yield* TestClock.adjust("20000 millis");
					yield* flushMount;
					expect(dismissed).toEqual([]);
					expect(app.querySelectorAll('[data-slot="toast"]').length).toBe(2);

					viewport?.dispatchEvent(
						new win.Event("pointerleave", { bubbles: false }) as unknown as Event,
					);
					yield* flushMount;

					yield* TestClock.adjust("999 millis");
					yield* flushMount;
					expect(dismissed).toEqual([]);

					yield* TestClock.adjust("1 millis");
					yield* flushMount;
					expect(dismissed.length).toBeGreaterThanOrEqual(2);
					expect(dismissed).toContain("t2");
					expect(dismissed).toContain("t3");
				}).pipe(
					Effect.scoped,
					Effect.provide(Layer.mergeAll(ToastService.layer, TestClock.layer())),
				),
			);
		});
	});

	test("P2-1: Nonmodal Dialog with disablePointerDismissal ignores focus-out, and AlertDialog renders pending disabled state & accessible error alert", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const DialogMsg = UiSchema.TaggedEnum({
				SetOpen: { open: Schema.Boolean },
				Confirm: {},
			});
			let confirmCount = 0;
			const LiveFocusCohort = Html.component({
				name: "LiveFocusCohort",
				model: Schema.Struct({
					dialogOpen: Schema.Boolean,
					alertPending: Schema.Boolean,
					alertError: Schema.NullOr(Schema.String),
				}),
				message: DialogMsg,
			}).make({
				init: () => ({
					dialogOpen: true,
					alertPending: true,
					alertError: "Failed to archive thread",
				}),
				update: {
					SetOpen: ($, { open }) => $.evolve({ dialogOpen: open }),
					Confirm: ($) => {
						confirmCount += 1;
						return $.model;
					},
				},
				view: (h, model) =>
					h.div(
						h.button.attr("data-slot", "outside-btn").children("Outside"),
						Dialog(h, {
							key: "nonmodal-guarded",
							open: model.dialogOpen,
							modal: false,
							disablePointerDismissal: true,
							title: "Pinned panel",
							onOpenChange: (open) => DialogMsg.SetOpen({ open }),
							children: h.button.children("Inside"),
						}),
						AlertDialog(h, {
							key: "pending-alert",
							open: true,
							title: "Delete thread?",
							description: "Permanent action.",
							confirmLabel: "Delete",
							cancelLabel: "Cancel",
							destructive: true,
							pending: model.alertPending,
							error: model.alertError,
							onConfirm: DialogMsg.Confirm(),
						}),
					),
			});

			const app = doc.createElement("div");
			doc.body.appendChild(app);

			await Effect.runPromise(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(LiveFocusCohort, {}, app);
					yield* flushMount;

					const outsideBtn = app.querySelector<HTMLButtonElement>('[data-slot="outside-btn"]');
					expect(outsideBtn).not.toBeNull();
					outsideBtn?.focus();
					outsideBtn?.dispatchEvent(
						new win.Event("focusin", { bubbles: true }) as unknown as Event,
					);
					yield* flushMount;
					expect(root.model()?.dialogOpen).toBe(true);

					const alertPopup = app.querySelector<HTMLElement>('[data-slot="alert-dialog-popup"]');
					expect(alertPopup?.getAttribute("data-pending")).toBe("true");
					expect(alertPopup?.getAttribute("aria-busy")).toBe("true");
					const alertError = app.querySelector<HTMLElement>('[data-slot="alert-dialog-error"]');
					expect(alertError?.getAttribute("role")).toBe("alert");
					expect(alertError?.textContent).toBe("Failed to archive thread");

					const alertButtons = alertPopup?.querySelectorAll("button") ?? [];
					expect(alertButtons.length).toBe(2);
					for (const btn of alertButtons) {
						expect(
							btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true",
						).toBe(true);
						btn.click();
					}
					yield* flushMount;
					expect(confirmCount).toBe(0);
				}).pipe(Effect.scoped),
			);
		});
	});
});

describe("Clean-room boundary & import hygiene audit", () => {});
